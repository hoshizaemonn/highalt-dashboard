import { filterPlanSummaries, PLAN_FILTER_NOTE } from "@/lib/plan-contracts";
import { accrualFetchYears } from "@/lib/accrual";
import { canViewAllStores } from "@/lib/permissions";
import { logError } from "@/lib/log";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { HQ_STORE, STORES, HQ_COMMON_COST_CATEGORY, isEqualSplitStore } from "@/lib/constants";
import { getHiddenStores } from "@/lib/hidden-stores";
import { memoCache } from "@/lib/memo-cache";
import { sheetJoinedByMonth, signupsForMonthWithSheet } from "@/lib/signup-count";

const CACHE_TTL_MS = 30_000;
import {
  requireSession,
  effectiveStoreScope,
  getEffectiveStoreFilter,
} from "@/lib/auth";
import { trialDateMonthWhere } from "@/lib/csv-utils";
import { summarizeTrialJoin, pickEffectiveTrial, sumEffectiveTrialByStore } from "@/lib/trial-join-rate";
import { loadSalesDetailWithSplit, storeFilterPredicate } from "@/lib/option-sales-split-loader";
import {
  parseSplitRatios,
  expenseRowShareWithCategorySplit,
  expenseRowSharesByCategory,
  expenseRowShare,
} from "@/lib/manual-expense-split";

// 自販機手数料収入（PayPay銀行入金・is_revenue=1で分類）。
// hacomono/Squareとは別経路の売上のため、他の売上4分類とは独立に集計する。
const VENDING_REVENUE_CATEGORY = "自販機手数料収入";
// PayPay銀行への直接振込による会費等（hacomono決済を経由しないため PL001/PS001 に
// 現れない）。松尾さん指摘 2026-09-24: 春日8月の¥128,300不一致のうち¥16,100分は
// この分類の入金が総売上に一切加算されていなかったことが原因の一つ。
// 自販機手数料収入と同じ「PayPay入金(is_revenue=1)を売上に加算する」パターンを適用する。
const DIRECT_SALES_REVENUE_CATEGORY = "売上";
// マシン売却（PayPay入金・is_revenue=1）。業績ダッシュボードでも売上に加算する
// （松尾さん確認 2026-12-15。PL版では「その他収入」扱いだったため内訳は「その他」に入れる）。
const MACHINE_SALE_REVENUE_CATEGORY = "マシン売却";
import {
  isPlOverrideMonth,
  PL_OVERRIDE_CATEGORIES,
  PL_ALWAYS_CATEGORIES,
} from "@/lib/pl-override";

const CALENDAR_MONTHS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];

export async function GET(request: NextRequest) {
  try {
    const auth = await requireSession();
    if (auth.error) return auth.error;

    const { searchParams } = request.nextUrl;
    const year = parseInt(searchParams.get("year") ?? "", 10);
    const monthParam = searchParams.get("month");
    const storeParam = searchParams.get("store");

    if (isNaN(year)) {
      return NextResponse.json(
        { error: "year is required and must be a number" },
        { status: 400 },
      );
    }

    const month = monthParam ? parseInt(monthParam, 10) : undefined;
    // 非adminは店舗パラメータを無視して自店舗に強制スコープ
    const requestedStore = storeParam || undefined;
    const scopedStore = effectiveStoreScope(auth.session, requestedStore);
    const store = scopedStore ?? undefined;

    // 全体集計時は 本部 + 非表示店舗（閉店/テスト）を除外
    const hiddenStores = await getHiddenStores();
    const notHqOrHidden = { notIn: [HQ_STORE, ...hiddenStores] };
    // 複数店舗マネージャー対応のフィルタ（admin: 単店 or 全店 / 店長: 担当店舗のみ）
    const storeNameFilter = getEffectiveStoreFilter(
      auth.session,
      requestedStore,
      notHqOrHidden,
    );

    // 30秒キャッシュ: 同一フィルタを共有するセッション間でキャッシュを共有
    const cacheKey = `dashboard:${year}:${month ?? "all"}:${JSON.stringify(storeNameFilter)}`;
    const responseData = await memoCache(cacheKey, CACHE_TTL_MS, async () => {

    // ── Payroll ──────────────────────────────────────────────
    const payrollWhere = {
      year,
      ...(month !== undefined && { month }),
      storeName: storeNameFilter,
    };

    const payrollRows = await prisma.payrollData.findMany({
      where: payrollWhere,
    });

    let fulltimeGross = 0;
    let parttimeGross = 0;
    let totalLaborCost = 0;
    let totalHours = 0;
    let legalWelfare = 0;
    let totalBaseSalary = 0;
    let totalPositionAllowance = 0;
    let totalOvertimePay = 0;
    let totalCommute = 0;
    let totalCommuteTaxable = 0;
    let totalTaxableTotal = 0;
    const employeeIds = new Set<string>();
    let fulltimeCount = 0;
    let parttimeCount = 0;

    for (const row of payrollRows) {
      const ratio = row.ratio / 100;
      const gross = row.grossTotal * ratio;
      totalLaborCost += gross;

      totalBaseSalary += row.baseSalary * ratio;
      totalPositionAllowance += row.positionAllowance * ratio;
      totalOvertimePay += row.overtimePay * ratio;
      totalCommute += (row.commuteTaxable + row.commuteNontax) * ratio;
      totalCommuteTaxable += row.commuteTaxable * ratio;
      totalTaxableTotal += row.taxableTotal * ratio;

      const hours =
        (row.scheduledHours + row.overtimeHours) * ratio;
      totalHours += hours;

      const welfare =
        (row.healthInsuranceCo +
          row.careInsuranceCo +
          row.pensionCo +
          row.childContributionCo +
          row.pensionFundCo +
          row.employmentInsuranceCo +
          row.workersCompCo +
          row.generalContributionCo) *
        ratio;
      legalWelfare += welfare;

      if (!employeeIds.has(row.employeeId)) {
        employeeIds.add(row.employeeId);
        if (row.contractType === "正社員") {
          fulltimeCount++;
        } else {
          parttimeCount++;
        }
      }

      if (row.contractType === "正社員") {
        fulltimeGross += gross;
      } else {
        parttimeGross += gross;
      }
    }

    // 手動人件費（人件費CSVに載らない社員・松尾さん依頼⑥）を該当店舗・月の人件費に加算。
    const manualPayrollRows = await prisma.manualPayrollEntry.findMany({
      where: {
        year,
        ...(month !== undefined && { month }),
        storeName: storeNameFilter,
      },
    });
    let manualFulltimeCount = 0;
    let manualParttimeCount = 0;
    for (const r of manualPayrollRows) {
      totalLaborCost += r.amount;
      if (r.contractType === "正社員") {
        fulltimeGross += r.amount;
        manualFulltimeCount++;
      } else {
        parttimeGross += r.amount;
        manualParttimeCount++;
      }
    }

    const payrollSummary = {
      total_labor_cost: Math.round(totalLaborCost),
      fulltime_gross: Math.round(fulltimeGross),
      parttime_gross: Math.round(parttimeGross),
      base_salary: Math.round(totalBaseSalary),
      position_allowance: Math.round(totalPositionAllowance),
      overtime_pay: Math.round(totalOvertimePay),
      commute: Math.round(totalCommute),
      // 課税支給合計から通勤手当(課税分)を除外して表示する
      // （CSVの「課税支給合計」は通勤手当課税分を含むが、運用上は基本給+役職手当+残業代のみを表示したい）
      taxable_total: Math.round(totalTaxableTotal - totalCommuteTaxable),
      total_hours: Math.round(totalHours * 10) / 10,
      employee_count: employeeIds.size + manualPayrollRows.length,
      fulltime_count: fulltimeCount + manualFulltimeCount,
      parttime_count: parttimeCount + manualParttimeCount,
      legal_welfare: Math.round(legalWelfare),
    };

    // ── Expenses ─────────────────────────────────────────────
    // 発生月対応（依頼⑥）: 内訳に "N月" 等があると accrualYear/Month に帰属月が記録される。
    // 集計は accrual を優先し、未設定なら決済年月を使う。
    // 単月クエリでも、他月決済かつ accrual=対象月 の行を拾うため広めに取得して JS で絞る。
    // 単店ビュー: target = 要求店舗、全体ビュー: target = null（全店合算）
    const expenseTarget: string | null = store && store !== "全体" ? store : null;
    const expenseFetchWhere = {
      // 前年〜翌年の決済分（前払い・後払いの跨年シフトに備える）
      year: { in: accrualFetchYears([year]) },
      // splitRatios / categorySplits あり行は店舗フィルタを跨ぐため OR で展開
      OR: [
        { storeName: storeNameFilter },
        { splitRatios: { not: null } },
        { categorySplits: { not: null } },
      ],
      isRevenue: 0,
    };

    const expenseRowsAll = await prisma.expenseData.findMany({
      where: expenseFetchWhere,
    });

    const expenseRows = expenseRowsAll.filter((row) => {
      const effYear = row.accrualYear ?? row.year;
      const effMonth = row.accrualMonth ?? row.month;
      if (effYear !== year) return false;
      if (month !== undefined && effMonth !== month) return false;
      return true;
    });

    // 自販機手数料収入（is_revenue=1側）。上と同じ accrual フィルタで拾う。
    const vendingRevenueRowsAll = await prisma.expenseData.findMany({
      where: {
        year: { in: accrualFetchYears([year]) },
        isRevenue: 1,
        category: VENDING_REVENUE_CATEGORY,
        OR: [
          { storeName: storeNameFilter },
          { splitRatios: { not: null } },
        ],
      },
    });
    const vendingRevenueRows = vendingRevenueRowsAll.filter((row) => {
      const effYear = row.accrualYear ?? row.year;
      const effMonth = row.accrualMonth ?? row.month;
      if (effYear !== year) return false;
      if (month !== undefined && effMonth !== month) return false;
      return true;
    });
    // 入金行は amount ではなく deposit 列に金額が入る（PayPay CSVの
    // 「お支払金額」列がamount、「お預り金額」列がdeposit。入金は後者のみ埋まる）。
    let salesVending = 0;
    for (const row of vendingRevenueRows) {
      salesVending += expenseRowShare(
        { storeName: row.storeName, amount: row.deposit, splitRatios: row.splitRatios },
        expenseTarget,
      );
    }

    // PayPay銀行への直接振込（category="売上", is_revenue=1）。自販機手数料収入と
    // 同じ仕組みで売上に加算する。
    const directSalesRevenueRowsAll = await prisma.expenseData.findMany({
      where: {
        year: { in: accrualFetchYears([year]) },
        isRevenue: 1,
        category: { in: [DIRECT_SALES_REVENUE_CATEGORY, MACHINE_SALE_REVENUE_CATEGORY] },
        OR: [
          { storeName: storeNameFilter },
          { splitRatios: { not: null } },
        ],
      },
    });
    const directSalesRevenueRows = directSalesRevenueRowsAll.filter((row) => {
      const effYear = row.accrualYear ?? row.year;
      const effMonth = row.accrualMonth ?? row.month;
      if (effYear !== year) return false;
      if (month !== undefined && effMonth !== month) return false;
      return true;
    });
    let salesDirectTransfer = 0;
    let salesMachineSale = 0;
    for (const row of directSalesRevenueRows) {
      const share = expenseRowShare(
        { storeName: row.storeName, amount: row.deposit, splitRatios: row.splitRatios },
        expenseTarget,
      );
      if (row.category === MACHINE_SALE_REVENUE_CATEGORY) salesMachineSale += share;
      else salesDirectTransfer += share;
    }

    const expenseByCategory: Record<string, number> = {};
    // PL反映対象月（〜2026/4）ぶんだけの内訳。
    // 年表示のとき「PL反映月だけを損益計算書で差し替え、2026/5以降の
    // ダッシュボード実績はそのまま残す」ために、置き換える金額を控えておく。
    const expenseInPlMonthsByCategory: Record<string, number> = {};
    let totalExpense = 0;

    for (const row of expenseRows) {
      const inPlMonths = isPlOverrideMonth(
        row.accrualYear ?? row.year,
        row.accrualMonth ?? row.month,
      );
      // categorySplits あれば科目別に分解、無ければ単一カテゴリで計上
      const sharesByCat = expenseRowSharesByCategory(row, expenseTarget);
      for (const [cat, share] of Object.entries(sharesByCat)) {
        expenseByCategory[cat] = (expenseByCategory[cat] || 0) + share;
        if (inPlMonths) {
          expenseInPlMonthsByCategory[cat] =
            (expenseInPlMonthsByCategory[cat] || 0) + share;
        }
        totalExpense += share;
      }
    }

    // ── 本部一括経費（admin 手動入力）を均等按分して加算 ─────────
    // 電気代・水道代・家賃など本部で一括支払いされ PayPay 銀行 CSV に現れない
    // 経費を、totalAmount / 営業店舗数 で按分する（坪井さん要望: 自動均等割で確定）。
    const manualExpenseRows = await prisma.manualExpenseEntry.findMany({
      where: {
        year,
        ...(month !== undefined && { month }),
      },
    });
    const storeCount = STORES.length;
    const isSingleStore = !!(store && store !== "全体");
    const manualExpenseByCategory: Record<string, number> = {};
    // 本部共通費は経費・営業利益に含めず、営業利益の下に別行で出す
    let hqCommonCost = 0;
    for (const row of manualExpenseRows) {
      // storeName 空 = 本部一括（均等按分 or splitRatios按分）、店舗名指定 = その店のみ計上
      let share = 0;
      const splitRatios = parseSplitRatios(row.splitRatios);
      if (row.storeName === "" && splitRatios) {
        // 手動按分（splitRatios 指定）: 比率に従って配分
        if (isSingleStore) {
          const r = splitRatios[store!] ?? 0;
          share = Math.round((row.totalAmount * r) / 100);
        } else {
          // 全体ビュー: 指定された店舗への配分合計
          const totalRatio = Object.values(splitRatios).reduce(
            (s, v) => s + v,
            0,
          );
          share = Math.round((row.totalAmount * totalRatio) / 100);
        }
      } else if (row.storeName === "") {
        // 本部一括（均等按分）: 単店ビューは均等按分、全体ビューは全額
        // オープン前の店舗（柏）には均等按分を割り当てない
        share = isSingleStore
          ? (isEqualSplitStore(store!) ? Math.round(row.totalAmount / storeCount) : 0)
          : row.totalAmount;
      } else {
        // 店舗別: 単店ビューは当該店のみ、全体ビューは全額合算
        if (isSingleStore) {
          if (row.storeName !== store) continue;
          share = row.totalAmount;
        } else {
          share = row.totalAmount;
        }
      }
      if (row.category === HQ_COMMON_COST_CATEGORY) {
        hqCommonCost += share;
        continue;
      }
      expenseByCategory[row.category] =
        (expenseByCategory[row.category] || 0) + share;
      manualExpenseByCategory[row.category] =
        (manualExpenseByCategory[row.category] || 0) + share;
      if (isPlOverrideMonth(row.year, row.month)) {
        expenseInPlMonthsByCategory[row.category] =
          (expenseInPlMonthsByCategory[row.category] || 0) + share;
      }
      totalExpense += share;
    }

    // ── クライアント公式PL（損益計算書 = pl_actuals）の反映 ──────────
    //   〜2026/4 : 経費は損益計算書の数値を正とする（PayPay自動仕分けの誤分類を避ける）
    //   2026/5〜 : 反映しない。ダッシュボード運用開始後は取り込んだ実データを正とする
    // （松尾さん決定 2026-07-17。人件費は給与データを正とするため対象外）
    const plMonths = (month !== undefined ? [month] : CALENDAR_MONTHS).filter(
      (m) => isPlOverrideMonth(year, m),
    );
    if (plMonths.length > 0) {
      const plExpRows = await prisma.plActual.findMany({
        where: {
          storeName: storeNameFilter,
          category: { in: [...PL_OVERRIDE_CATEGORIES] },
          year,
          month: { in: plMonths },
        },
        select: { category: true, amount: true },
      });
      const plByCat: Record<string, number> = {};
      for (const r of plExpRows) {
        plByCat[r.category] = (plByCat[r.category] || 0) + r.amount;
      }
      // PL反映月ぶんだけを差し替える（対象外の月の実績はそのまま残す）
      for (const [cat, plAmount] of Object.entries(plByCat)) {
        const replaced = expenseInPlMonthsByCategory[cat] || 0;
        expenseByCategory[cat] = (expenseByCategory[cat] || 0) - replaced + plAmount;
        totalExpense += plAmount - replaced;
      }
    }

    // ── 非資金支出（減価償却費・開発費償却）: カットオフを無視して常時反映 ──
    // 松尾さん・星崎さん決定 2026-09-24: PayPay/Amazon等の実データに絶対に現れず
    // 他にデータ源が無いため、上記カットオフ(〜2026/4)に関わらず全期間で
    // pl_actuals を正として反映する（5月以降への遡及反映も承認済み）。
    const allMonthsForPlAlways = month !== undefined ? [month] : CALENDAR_MONTHS;
    const plAlwaysRows = await prisma.plActual.findMany({
      where: {
        storeName: storeNameFilter,
        category: { in: [...PL_ALWAYS_CATEGORIES] },
        year,
        month: { in: allMonthsForPlAlways },
      },
      select: { category: true, amount: true },
    });
    const plAlwaysByCat: Record<string, number> = {};
    for (const r of plAlwaysRows) {
      plAlwaysByCat[r.category] = (plAlwaysByCat[r.category] || 0) + r.amount;
    }
    for (const [cat, plAmount] of Object.entries(plAlwaysByCat)) {
      // 実データ側（PayPay/Amazon/本部一括経費）にこの費目が入ることは通常無いが、
      // 念のため既存分を差し替える形にして二重計上を防ぐ。
      const replaced = expenseByCategory[cat] || 0;
      expenseByCategory[cat] = (expenseByCategory[cat] || 0) - replaced + plAmount;
      totalExpense += plAmount - replaced;
    }

    const expenseSummary = {
      total: Math.round(totalExpense),
      by_category: expenseByCategory,
      manual_by_category: manualExpenseByCategory,
    };

    // ── Revenue / Sales ──────────────────────────────────────
    const commonWhere = {
      year,
      ...(month !== undefined && { month }),
      storeName: storeNameFilter,
    };

    // オプション売上の店舗按分（I0345/I0346）を適用。ルール無効時は従来のクエリ結果そのまま。
    const sdStoreMatch = storeFilterPredicate(storeNameFilter);
    const { rows: salesDetailRows } = await loadSalesDetailWithSplit({
      years: [year],
      month,
      base: prisma.salesDetail.findMany({ where: commonWhere }),
      keep: (r) => sdStoreMatch(r.storeName),
    });

    const revenueRows = await prisma.revenueData.findMany({
      where: commonWhere,
    });

    const squareRows = await prisma.squareSales.findMany({
      where: commonWhere,
    });

    const squareTotal = squareRows.reduce((s, r) => s + r.grossSales, 0);

    // ── 店長手動追記（坪井さん要望） ─────────────────────────
    // 単月ビューは store 指定必須相当だが、全体ビューでは複数店舗を合算する
    const manualWhere = { year, ...(month !== undefined && { month }), storeName: storeNameFilter };
    const manualRows = await prisma.manualEntry.findMany({ where: manualWhere });
    const manualTrial = manualRows.reduce((s, r) => s + r.trialCount, 0);
    const manualOtherSales = manualRows.reduce((s, r) => s + r.otherSalesAmount, 0);

    // 体験者数の自動算出（坪井さん要望: hacomono CSV由来で自動、手動で上書き可）
    // ML001 は時点スナップショットのため、年月別フィルタは trialDate / firstTrialDate を
    // 直接照合する（"YYYY/MM/" or "YYYY-MM-" で始まる文字列）。
    const memberStoreFilter = { storeName: storeNameFilter };
    const autoTrialDateWhere =
      month !== undefined
        ? trialDateMonthWhere(year, month)
        : {
            OR: [
              { trialDate: { startsWith: `${year}/` } },
              { trialDate: { startsWith: `${year}-` } },
              { firstTrialDate: { startsWith: `${year}/` } },
              { firstTrialDate: { startsWith: `${year}-` } },
            ],
          };
    const autoTrialCount = await prisma.memberData.count({
      where: { ...memberStoreFilter, ...autoTrialDateWhere },
    });

    // 体験シート取込データ（山本様要望 2026-09-20: hacomonoは入会者のみのため分母が
    // 不正確。体験シートがある店舗・月はそれを最優先で使う）。
    // ※ 全体ビュー(month未指定)は年間合算、単月ビューはその月のみで判定。
    const trialSheetWhere = {
      year,
      ...(month !== undefined && { month }),
      storeName: storeNameFilter,
    };
    const trialSheetRows = await prisma.trialSheetEntry.findMany({
      where: trialSheetWhere,
      select: { storeName: true, resultType: true, year: true, month: true },
    });
    // 体験入会率（即日+後日 ÷ 体験シート件数）。表示のみで既存の体験者数の計算には使わない。
    const trialJoin = summarizeTrialJoin(trialSheetRows);
    const trialSheetByStore = new Map<string, number>();
    for (const r of trialSheetRows) {
      trialSheetByStore.set(r.storeName, (trialSheetByStore.get(r.storeName) ?? 0) + 1);
    }

    // 優先順位: 体験シート実データ > 店長手動追記 > hacomono自動算出（入会者のみ）。
    //
    // ★全体ビュー（store未指定）は店舗ごとに判定してから合算する。
    //   以前は「全店の手動入力合計」と「全店の自動算出合計」を単純比較しており、
    //   1店舗でも手動入力があると他の全店舗の自動算出が丸ごと捨てられていた
    //   （例: 東日本橋のみ手動14件 → 全体は14件のみになり、他6店舗の自動算出
    //   合計44件が消える。山本様指摘 2026-09-20、6月の入会率485%として発覚）。
    const effectiveTrialCount = !store
      ? await (async () => {
          const manualByStore = new Map<string, number>();
          for (const r of manualRows) {
            manualByStore.set(
              r.storeName,
              (manualByStore.get(r.storeName) ?? 0) + r.trialCount,
            );
          }
          const autoTrialRows = await prisma.memberData.findMany({
            where: { ...memberStoreFilter, ...autoTrialDateWhere },
            select: { storeName: true },
          });
          const autoByStore = new Map<string, number>();
          for (const r of autoTrialRows) {
            autoByStore.set(r.storeName, (autoByStore.get(r.storeName) ?? 0) + 1);
          }
          // 鮮度チェックの「体験者数の一致」確認も同じ関数を使う
          return sumEffectiveTrialByStore(trialSheetByStore, manualByStore, autoByStore);
        })()
      : pickEffectiveTrial({
          sheet: trialSheetByStore.get(store) ?? 0,
          manual: manualTrial,
          auto: autoTrialCount,
        });

    let salesTotal = 0;
    const salesByCategory: Record<string, number> = {};

    if (salesDetailRows.length > 0) {
      for (const row of salesDetailRows) {
        const cat = row.category || "その他";
        salesByCategory[cat] = (salesByCategory[cat] || 0) + row.amount;
        salesTotal += row.amount;
      }
    } else {
      for (const row of revenueRows) {
        const cat = row.category || "売上";
        salesByCategory[cat] = (salesByCategory[cat] || 0) + row.amount;
        salesTotal += row.amount;
      }
    }

    // 手動追記の「その他売上」は売上合計に含める（坪井さん要望: 請求書ベースの売上を計上）。
    // totalRevenue は Square アイテム別売上（パーソナル）を算入するため、
    // squareItemByClass の計算後（下方）で定義する。

    // ── 月会費 (PS001 商品別売上から正確に算出) ─────────────────
    // PL001 の摘要キーワードマッチでは月会費と入会金等が混ざる可能性があり、
    // 客単価実績が予算表とズレる原因になっている。
    // PS001 が取り込まれている場合はそちらを優先利用する。
    const productSalesRows = await prisma.productSales.findMany({
      where: commonWhere,
    });
    let monthlyFeeFromPs001: number | null = null;
    if (productSalesRows.length > 0) {
      monthlyFeeFromPs001 = productSalesRows
        .filter((r) => r.productName.includes("月会費"))
        .reduce((s, r) => s + r.totalAmount, 0);
    }

    // ── Square アイテム別売上（あれば パーソナル/物販/サービス を分離） ──
    // クライアントが商品名にキーワード（パーソナル/物販/サービス）を入れて
    // 運用してくれた場合、SquareItemSales.classification ベースで集計する。
    // 取り込みがない月は従来通り SquareSales 合計＝物販扱いにフォールバック。
    const squareItemRows = await prisma.squareItemSales.findMany({
      where: commonWhere,
    });
    const squareItemByClass: Record<string, number> = {};
    for (const row of squareItemRows) {
      const key = row.classification || "その他";
      squareItemByClass[key] =
        (squareItemByClass[key] || 0) + row.grossSales;
    }
    const hasSquareItem = squareItemRows.length > 0;

    // 売上4分類（坪井さん要望: 会費/パーソナル/物販/その他）
    // hacomono由来の会費（月会費+入会金）。salesOther の差し引きにはこちらを使う
    // （salesTotal に含まれるのはこの hacomono分のみのため）。
    const hacomonoMembership =
      (salesByCategory["月会費"] ?? 0) + (salesByCategory["入会金"] ?? 0);
    // PayPay直接振込（会費等・category="売上"）は「会費」の内訳表示に合算する
    // （松尾さん指摘 2026-09-25: 総売上には算入されるが内訳表示のどの項目にも
    // 現れておらず、内訳の合計(会費+パーソナル+物販+その他+自販機)が売上合計と
    // 一致しなかった。新しい内訳項目を作らず既存の「会費」に含める指示）。
    // ※ salesTotal には direct transfer は含まれないため、salesOther の差し引きには
    //   hacomonoMembership（直接振込を含まない方）を使う。ここ(表示用)だけ合算する。
    const salesMembership = hacomonoMembership + salesDirectTransfer;
    // パーソナル = hacomono売上明細のパーソナル分 ＋ Square決済のパーソナル分（松尾さん依頼 2026-07）。
    //   パーソナルは決済チャネルが hacomono / Square の2系統に分かれるため両方を合算する。
    //   hacomonoPersonal は salesTotal に含まれるが squarePersonal は含まれないため、
    //   総売上・その他の計算では両者の扱いを分ける。
    const hacomonoPersonal = salesByCategory["パーソナル"] ?? 0;
    const squarePersonal = hasSquareItem ? (squareItemByClass["パーソナル"] ?? 0) : 0;
    const salesPersonal = hacomonoPersonal + squarePersonal;
    // 物販は Square アイテム別売上が取り込まれていれば classification 由来、無ければ SquareSales 全額。
    const salesProduct = hasSquareItem
      ? squareItemByClass["物販"] ?? 0
      : squareTotal;
    const salesService = hasSquareItem
      ? squareItemByClass["サービス"] ?? 0
      : 0;
    // Squareアイテム別売上の「その他」分類（物販/サービス/パーソナルに当たらない商品名）。
    // 修正前はこの分類が総売上・内訳のどこにも加算されず取りこぼされていた
    // （松尾さん指摘 2026-09-24・春日8月で¥112,200相当）。
    const squareOther = hasSquareItem ? squareItemByClass["その他"] ?? 0 : 0;
    // その他 = hacomonoのスポット等 + 手動追記の請求書「その他」+ Squareの「その他」分類
    //   + Squareの「サービス」分類（画面に「サービス」という独立行が無いため「その他」に含める。
    //   東日本橋で毎月数千円規模発生しており、含めないと内訳合計が売上合計と一致しない）。
    //   salesTotal(=hacomono売上合計) から差し引くのは hacomono由来分のみ
    //   （squarePersonal/squareOther/salesService は salesTotal に含まれないため差し引かない）。
    const salesOther =
      salesTotal -
      hacomonoMembership -
      hacomonoPersonal +
      manualOtherSales +
      squareOther +
      salesService +
      salesMachineSale;

    // Square側の総売上への算入額。
    //   アイテム別売上(SquareItemSales)を導入済みの店舗・月は、その全分類
    //   （パーソナル/物販/サービス/その他）の合計を使う。
    //   未導入（旧SquareSales集計のみ）の場合は squareTotal（物販扱い）のみ。
    //   ※ 修正前は「squareTotal(旧テーブル。未導入店舗は0) + squarePersonal」のみを
    //     加算しており、アイテム別売上を導入した店舗の「物販/サービス/その他」分類が
    //     総売上から丸ごと漏れていた（松尾さん指摘 2026-09-24）。
    const squareRevenueForTotal = hasSquareItem
      ? squarePersonal + salesProduct + salesService + squareOther
      : squareTotal;

    // 総売上: hacomono売上 + Square(全分類) + 手動その他 + 自販機手数料収入
    //   + PayPay直接振込（会費等・category="売上"）。
    //   自販機手数料収入・PayPay直接振込は経費明細（PayPay入金）で分類された分のみで、
    //   hacomono/Squareとは無関係（松尾さん指摘 2026-09-24・春日8月で¥16,100相当）。
    const totalRevenue =
      salesTotal +
      squareRevenueForTotal +
      manualOtherSales +
      salesVending +
      salesDirectTransfer +
      salesMachineSale;

    const revenueSummary = {
      total: Math.round(totalRevenue),
      sales_total: Math.round(salesTotal),
      square_total: Math.round(squareTotal),
      by_category: salesByCategory,
      monthly_fee_ps001: monthlyFeeFromPs001,
      membership: Math.round(salesMembership),
      personal: Math.round(salesPersonal),
      product: Math.round(salesProduct),
      service: Math.round(salesService),
      other: Math.round(salesOther),
      vending: Math.round(salesVending),
      direct_transfer: Math.round(salesDirectTransfer),
      machine_sale: Math.round(salesMachineSale),
      square_item_loaded: hasSquareItem,
      square_item_by_class: squareItemByClass,
    };

    // ── Member Summary (MA002) ───────────────────────────────
    const memberWhere = {
      ...(month !== undefined && { year, month }),
      ...(month === undefined && { year }),
      storeName: storeNameFilter,
    };

    const rawMemberRows = await prisma.monthlySummary.findMany({
      where: memberWhere,
      orderBy: [{ year: "desc" }, { month: "desc" }],
    });

    // 新規入会数: 会員マスタ（契約中＋退会済み）を取り込んだ店舗は「入会日時」基準で
    // 全月算出、未取込の店舗はMA002にフォールバック（松尾さん②・マスタ方式）。
    // マスタは(year,month)スナップではないので、店舗スコープのみで取得し年月では絞らない。
    const memberDataRows = await prisma.memberData.findMany({
      where: { storeName: storeNameFilter },
      select: { joinDate: true, year: true, month: true, storeName: true, planName: true, isActive: true },
    });
    const memberRows = filterPlanSummaries(rawMemberRows, memberDataRows);
    const hasMaster = memberDataRows.length > 0;
    // 体験シートがある店舗・月は、新規入会数を体験シートの入会（即日+後日）にする（星崎さん 2026-11-01）
    const sheetJoined = sheetJoinedByMonth(trialSheetRows);
    const signupMonthKeys = new Set([
      ...memberRows.map((r) => `${r.year}-${r.month}`),
      ...sheetJoined.keys(),
    ]);
    let newSignupsTotal = 0;
    for (const key of signupMonthKeys) {
      const [yy, mm] = key.split("-").map(Number);
      const maByStore = new Map<string, number>();
      for (const r of memberRows) {
        if (r.year === yy && r.month === mm) {
          maByStore.set(r.storeName, (maByStore.get(r.storeName) ?? 0) + r.newPlanSignups);
        }
      }
      newSignupsTotal += signupsForMonthWithSheet(
        memberDataRows,
        maByStore,
        yy,
        mm,
        hasMaster,
        sheetJoined.get(key),
      );
    }

    // If multiple months, take latest; if single month, aggregate by store
    const memberSummary =
      memberRows.length > 0
        ? {
            plan_filter_note: PLAN_FILTER_NOTE,
            plan_filter_complete: memberRows.every(r => r.planFilterApplied),
            active_plan_subscribers: memberRows.reduce((s,r) => s + r.activePlanSubscribers, 0),
            plan_subscribers: memberRows.reduce((s, r) => s + r.planSubscribers, 0),
            new_plan_signups: newSignupsTotal,
            cancellations: memberRows.reduce((s, r) => s + r.cancellations, 0),
            suspensions: memberRows.reduce((s, r) => s + r.suspensions, 0),
            cancellation_rate: memberRows[0].cancellationRate,
            plan_changes: memberRows.reduce((s, r) => s + r.planChanges, 0),
            // 在籍会員数はプラン契約者数の合計を使う。
            // hacomono の「店舗全体会員数」(totalMembers) は全店合計の総会員数が各店舗行に
            // 同じ値で入っており、店舗横断で合算すると店舗数倍に膨らむため使わない
            // （2026/5: 39,816人と表示。実数はプラン契約者数 1,657人・松尾さん指摘 2026-07）
            total_members: memberRows.reduce((s, r) => s + r.planSubscribers, 0),
            // 体験者数（坪井さん要望: 店長手動追記）。入会率 = 新規入会÷体験者数 の分母。
            trial_count: effectiveTrialCount,
            // 体験シート由来の件数（体験入会率用。0 = 体験シートなし）
            trial_sheet_count: trialJoin.sheetCount,
            trial_sheet_joined_count: trialJoin.joinedCount,
          }
        : effectiveTrialCount > 0
        ? {
            plan_subscribers: 0,
            new_plan_signups: 0,
            cancellations: 0,
            suspensions: 0,
            cancellation_rate: "",
            plan_changes: 0,
            total_members: 0,
            trial_count: effectiveTrialCount,
            trial_sheet_count: trialJoin.sheetCount,
            trial_sheet_joined_count: trialJoin.joinedCount,
          }
        : null;

    // ── Budget ───────────────────────────────────────────────
    const budgetWhere = {
      year,
      ...(month !== undefined && { month }),
      storeName: storeNameFilter,
    };

    const budgetRows = await prisma.budgetData.findMany({
      where: budgetWhere,
    });

    const budgetByCategory: Record<string, number> = {};
    for (const row of budgetRows) {
      budgetByCategory[row.category] =
        (budgetByCategory[row.category] || 0) + row.amount;
    }

    // ── Operating Profit ─────────────────────────────────────
    const operatingProfit = totalRevenue - totalLaborCost - totalExpense;

    // ── 前月 / 前年同月 の合計（KPIカードの前期比表示に使う）─────
    // 月次ビューで year + month が指定されているときのみ計算する。
    // 集計のみで重い詳細は不要なので、軽量な集約クエリで取得する。
    type Totals = { revenue: number; labor: number; expense: number; profit: number };
    let prevMonthTotals: Totals | null = null;
    let prevYearTotals: Totals | null = null;
    if (month !== undefined) {
      const computeTotals = async (y: number, m: number): Promise<Totals> => {
        const sf = { storeName: storeNameFilter };
        // payroll: grossTotal × ratio/100 を集計
        const payRows = await prisma.payrollData.findMany({
          where: { year: y, month: m, ...sf },
          select: { grossTotal: true, ratio: true },
        });
        const labor = payRows.reduce(
          (s, r) => s + r.grossTotal * (r.ratio / 100),
          0,
        );

        // 発生月対応（依頼⑥）: 前年〜翌年から取得し、accrual優先で当該月の合計を算出
        // splitRatios / categorySplits あり行も拾うため OR で展開
        const expRowsForMonth = await prisma.expenseData.findMany({
          where: {
            year: { in: accrualFetchYears([y]) },
            isRevenue: 0,
            ...(store
              ? {
                  OR: [
                    { storeName: storeNameFilter },
                    { splitRatios: { not: null } },
                    { categorySplits: { not: null } },
                  ],
                }
              : {}),
          },
          select: {
            year: true,
            month: true,
            amount: true,
            storeName: true,
            splitRatios: true,
            categorySplits: true,
            accrualYear: true,
            accrualMonth: true,
          },
        });
        const expTarget: string | null = store && store !== "全体" ? store : null;
        const expenseTotal = expRowsForMonth.reduce((s, r) => {
          const ey = r.accrualYear ?? r.year;
          const em = r.accrualMonth ?? r.month;
          if (ey !== y || em !== m) return s;
          return s + expenseRowShareWithCategorySplit(r, expTarget);
        }, 0);

        // 自販機手数料収入（is_revenue=1側）。当月の売上合計に含める。
        const vendingRowsForMonth = await prisma.expenseData.findMany({
          where: {
            year: { in: accrualFetchYears([y]) },
            isRevenue: 1,
            category: VENDING_REVENUE_CATEGORY,
            ...(store
              ? { OR: [{ storeName: storeNameFilter }, { splitRatios: { not: null } }] }
              : {}),
          },
          select: {
            year: true,
            month: true,
            amount: true,
            deposit: true,
            storeName: true,
            splitRatios: true,
            accrualYear: true,
            accrualMonth: true,
          },
        });
        // 入金行は amount ではなく deposit 列に金額が入る
        const vendingTotal = vendingRowsForMonth.reduce((s, r) => {
          const ey = r.accrualYear ?? r.year;
          const em = r.accrualMonth ?? r.month;
          if (ey !== y || em !== m) return s;
          return s + expenseRowShare(
            { storeName: r.storeName, amount: r.deposit, splitRatios: r.splitRatios },
            expTarget,
          );
        }, 0);

        const cw = {
          year: y,
          month: m,
          storeName: storeNameFilter,
        };
        // 按分込みの売上明細合計（ルール無効時は従来の aggregate と同値）
        const sdMatch = store ? storeFilterPredicate(storeNameFilter) : () => true;
        const sdRowsMonth = await loadSalesDetailWithSplit({
          years: [y],
          month: m,
          base: prisma.salesDetail.findMany({ where: cw }),
          keep: (r) => sdMatch(r.storeName),
        });
        const sd = { _sum: { amount: sdRowsMonth.rows.reduce((s, r) => s + r.amount, 0) } };
        const rev = await prisma.revenueData.aggregate({
          _sum: { amount: true },
          where: cw,
        });
        const sq = await prisma.squareSales.aggregate({
          _sum: { grossSales: true },
          where: cw,
        });
        // PL001 がある月はそちら優先、無ければ revenueData
        const sales = (sd._sum.amount ?? 0) || (rev._sum.amount ?? 0);
        const square = sq._sum.grossSales ?? 0;
        const revenueTotal = sales + square + vendingTotal;

        return {
          revenue: Math.round(revenueTotal),
          labor: Math.round(labor),
          expense: Math.round(expenseTotal),
          profit: Math.round(revenueTotal - labor - expenseTotal),
        };
      };

      // 前月（月をまたぐ場合は年も繰り上げ/繰り下げ）
      const prevMonth = month === 1 ? 12 : month - 1;
      const prevMonthYear = month === 1 ? year - 1 : year;
      try {
        prevMonthTotals = await computeTotals(prevMonthYear, prevMonth);
      } catch {
        prevMonthTotals = null;
      }
      // 前年同月
      try {
        prevYearTotals = await computeTotals(year - 1, month);
      } catch {
        prevYearTotals = null;
      }
    }

    return {
      year,
      month: month ?? null,
      store: store ?? null,
      payroll: payrollSummary,
      expense: expenseSummary,
      revenue: revenueSummary,
      member: memberSummary,
      budget: budgetByCategory,
      square_total: Math.round(squareTotal),
      total_revenue: Math.round(totalRevenue),
      total_labor: Math.round(totalLaborCost),
      total_expense: Math.round(totalExpense),
      operating_profit: Math.round(operatingProfit),
      hq_common_cost: Math.round(hqCommonCost),
      prev_month_totals: prevMonthTotals,
      prev_year_totals: prevYearTotals,
    };
    });

    // 社員給与の黒塗り（安蒜さん依頼）: 店長など非admin には社員の給与額を返さない。
    // 正社員給与・基本給・役職手当・残業手当を 0 に伏せ、payroll_masked を立てる。
    // 課税支給合計（基本給+役職手当+残業代の合算・社員/アルバイト混在）は店長にも表示するため伏せない。
    // アルバイト（契約社員給与）・通勤手当・法定福利費・総勤務時間・人件費合計も従来どおり表示。
    // ※ responseData はキャッシュ共有オブジェクトのため破壊的に変更せず、コピーを返す。
    if (!canViewAllStores(auth.session.role)) {
      const masked = {
        ...responseData,
        payroll: {
          ...responseData.payroll,
          fulltime_gross: 0,
          base_salary: 0,
          position_allowance: 0,
          overtime_pay: 0,
        },
        payroll_masked: true,
      };
      return NextResponse.json(masked);
    }

    return NextResponse.json(responseData);
  } catch (error) {
    logError("Dashboard API error:", error);
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 },
    );
  }
}
