// PL（損益計算書）月次集計の共通ロジック
// pl-xlsx / pl-csv 両エクスポートから利用する。

import { prisma } from "@/lib/prisma";
import { HQ_STORE, HQ_COMMON_COST_CATEGORY, STORES } from "@/lib/constants";
import { loadSalesDetailWithSplit, storeFilterPredicate } from "@/lib/option-sales-split-loader";
import { toFiscalIndex, type PlMonthlyData } from "@/lib/pl-xlsx";
import { PL_ALWAYS_CATEGORIES } from "@/lib/pl-override";
import {
  singleStoreShare,
  allStoresShare,
  expenseRowSharesByCategory,
  expenseRowShare,
} from "@/lib/manual-expense-split";

// 福利厚生費は EXPENSE_CATEGORIES / BUDGET_ITEMS 上は経費科目として選べるが、
// PL出力では人件費の内訳（正社員給与・賞与・通勤手当・法定福利費と並ぶ行）として
// 別枠 payrollWelfare に集計する（slot.expenses には入れない。pl-xlsx.ts 参照）。
const WELFARE_CATEGORY = "福利厚生費";
// 自販機手数料収入はPayPay銀行CSVの入金（is_revenue=1）で分類する売上科目。
// PL出力では salesVending（自販機手数料収入の専用行）に集計する。
const VENDING_REVENUE_CATEGORY = "自販機手数料収入";

export interface PlAggregateResult {
  fiscalYear: number;
  storeDisplayName: string;
  monthly: Map<number, PlMonthlyData>;
}

export async function aggregatePlForFiscalYear(
  fiscalYear: number,
  storeArg: string,
): Promise<PlAggregateResult> {
  // 画面のドロップダウンは全店舗を「全体」という文字列で渡す。店舗名として検索すると該当なしで
  // CSV/Excel がほぼ空になっていた（10期の全体CSVに売上・給与が出ない。山本さん指摘 2026-12-09）。
  const store = storeArg === "全体" ? "" : storeArg;
  const years = [fiscalYear - 1, fiscalYear];
  // 経費は accrual 対応のため前々年も含めて拾う
  const expenseYears = [fiscalYear - 2, fiscalYear - 1, fiscalYear, fiscalYear + 1];

  const hiddenStores = (
    await prisma.storeDisplayName.findMany({
      where: { hidden: true },
      select: { storeName: true },
    })
  ).map((r) => r.storeName);
  const notHqOrHidden = { notIn: [HQ_STORE, ...hiddenStores] };
  const plSdMatch = storeFilterPredicate(store ? store : notHqOrHidden);

  const [
    allPayroll,
    allExpenses,
    allVendingRevenue,
    allSalesDetail,
    allRevenue,
    allSquare,
    allManualExpense,
    displayNames,
  ] = await Promise.all([
    prisma.payrollData.findMany({
      where: {
        year: { in: years },
        ...(store ? { storeName: store } : { storeName: notHqOrHidden }),
      },
    }),
    prisma.expenseData.findMany({
      where: {
        year: { in: expenseYears },
        isRevenue: 0,
        // 依頼A: splitRatios / categorySplits あり行はフィルタを跨ぐため OR で展開
        OR: [
          { storeName: store ? store : notHqOrHidden },
          { splitRatios: { not: null } },
          { categorySplits: { not: null } },
        ],
      },
    }),
    // 自販機手数料収入（PayPay銀行CSVの入金・is_revenue=1）。
    // 通常の経費行とはスコープが逆（isRevenue: 1）なので別クエリで拾う。
    prisma.expenseData.findMany({
      where: {
        year: { in: expenseYears },
        isRevenue: 1,
        category: VENDING_REVENUE_CATEGORY,
        OR: [
          { storeName: store ? store : notHqOrHidden },
          { splitRatios: { not: null } },
        ],
      },
    }),
    loadSalesDetailWithSplit({
      years,
      base: prisma.salesDetail.findMany({
        where: {
          year: { in: years },
          ...(store ? { storeName: store } : { storeName: notHqOrHidden }),
        },
      }),
      keep: (r) => plSdMatch(r.storeName),
    }).then((x) => x.rows),
    prisma.revenueData.findMany({
      where: {
        year: { in: years },
        ...(store ? { storeName: store } : { storeName: notHqOrHidden }),
      },
    }),
    prisma.squareSales.findMany({
      where: {
        year: { in: years },
        ...(store ? { storeName: store } : { storeName: notHqOrHidden }),
      },
    }),
    prisma.manualExpenseEntry.findMany({
      where: { year: { in: years } },
    }),
    prisma.storeDisplayName.findMany(),
  ]);

  // 均等按分の店舗数は画面（api/dashboard）と同じ STORES 基準。
  // 以前は store_display_name の「非表示でない行数」を数えていたため、表示名を1店舗だけ登録すると
  // 店舗数=1 として按分される作りだった（登録が0件の間は既定の7で動いていた）。
  const storeCount = STORES.length;

  const displayMap = new Map(
    displayNames.map((d) => [d.storeName, d.displayName]),
  );
  const storeDisplayName = store
    ? (displayMap.get(store) ?? store)
    : "全体合計";

  const monthly = new Map<number, PlMonthlyData>();
  const ensureSlot = (idx: number): PlMonthlyData => {
    let slot = monthly.get(idx);
    if (!slot) {
      slot = {
        salesPersonalAndProduct: 0,
        salesMembership: 0,
        salesService: 0,
        salesVending: 0,
        cogs: 0,
        expenses: {},
        payrollFulltime: 0,
        payrollBonus: 0,
        payrollCommute: 0,
        payrollLegalWelfare: 0,
        payrollWelfare: 0,
        hqCommonCost: 0,
      };
      monthly.set(idx, slot);
    }
    return slot;
  };

  const salesRows = allSalesDetail.length > 0 ? allSalesDetail : allRevenue;
  for (const r of salesRows) {
    const idx = toFiscalIndex(r.year, r.month, fiscalYear);
    if (idx === null) continue;
    const slot = ensureSlot(idx);
    const cat = r.category ?? "その他";
    if (cat === "月会費" || cat === "入会金") {
      slot.salesMembership += r.amount;
    } else {
      slot.salesPersonalAndProduct += r.amount;
    }
  }

  for (const r of allSquare) {
    const idx = toFiscalIndex(r.year, r.month, fiscalYear);
    if (idx === null) continue;
    ensureSlot(idx).salesPersonalAndProduct += r.grossSales;
  }

  // 依頼A: splitRatios / categorySplits に対応した科目別配分
  const expenseTarget: string | null = store ? store : null;
  for (const r of allExpenses) {
    const ey = r.accrualYear ?? r.year;
    const em = r.accrualMonth ?? r.month;
    const idx = toFiscalIndex(ey, em, fiscalYear);
    if (idx === null) continue;
    const sharesByCat = expenseRowSharesByCategory(r, expenseTarget);
    if (Object.keys(sharesByCat).length === 0) continue;
    const slot = ensureSlot(idx);
    for (const [cat, share] of Object.entries(sharesByCat)) {
      if (cat === "仕入高") {
        slot.cogs += share;
      } else if (cat === WELFARE_CATEGORY) {
        slot.payrollWelfare += share;
      } else {
        slot.expenses[cat] = (slot.expenses[cat] ?? 0) + share;
      }
    }
  }

  // 自販機手数料収入（is_revenue=1）。
  // 入金行は amount ではなく deposit 列に金額が入る（PayPay CSVの
  // 「お支払金額」列がamount、「お預り金額」列がdeposit。入金は後者のみ埋まる）。
  for (const r of allVendingRevenue) {
    const ey = r.accrualYear ?? r.year;
    const em = r.accrualMonth ?? r.month;
    const idx = toFiscalIndex(ey, em, fiscalYear);
    if (idx === null) continue;
    const share = expenseRowShare(
      { storeName: r.storeName, amount: r.deposit, splitRatios: r.splitRatios },
      expenseTarget,
    );
    if (share === 0) continue;
    ensureSlot(idx).salesVending += share;
  }

  for (const r of allManualExpense) {
    const idx = toFiscalIndex(r.year, r.month, fiscalYear);
    if (idx === null) continue;
    const amount = store
      ? singleStoreShare(r, store, storeCount)
      : allStoresShare(r);
    if (amount === 0) continue;
    const slot = ensureSlot(idx);
    if (r.category === HQ_COMMON_COST_CATEGORY) {
      // 本部共通費は販管費に含めない（営業利益の下の別行）
      slot.hqCommonCost += amount;
    } else if (r.category === "仕入高") {
      slot.cogs += amount;
    } else if (r.category === WELFARE_CATEGORY) {
      slot.payrollWelfare += amount;
    } else {
      slot.expenses[r.category] = (slot.expenses[r.category] ?? 0) + amount;
    }
  }

  // 非資金支出（減価償却費・開発費償却）: 画面の損益計算書（api/dashboard）と同じく、
  // pl_actuals（クライアント公式PL）を正として反映する。PayPay/Amazon等の実データには現れないため、
  // ここを通さないと CSV/Excel だけ 0 円になっていた（9期は画面で月 約261万円・CSV は 0。2026-12-09）。
  // 画面と同じく、その月にPLの値があれば既存分を差し替える（二重計上防止）。
  const plAlways = await prisma.plActual.findMany({
    where: {
      storeName: store ? store : notHqOrHidden,
      category: { in: [...PL_ALWAYS_CATEGORIES] },
      year: { in: years },
    },
    select: { year: true, month: true, category: true, amount: true },
  });
  const plAlwaysByIdx = new Map<string, number>();
  for (const r of plAlways) {
    const idx = toFiscalIndex(r.year, r.month, fiscalYear);
    if (idx === null) continue;
    const k = `${idx}:${r.category}`;
    plAlwaysByIdx.set(k, (plAlwaysByIdx.get(k) ?? 0) + r.amount);
  }
  for (const [k, amount] of plAlwaysByIdx) {
    const [idxStr, cat] = k.split(":");
    ensureSlot(Number(idxStr)).expenses[cat] = amount;
  }

  for (const r of allPayroll) {
    const idx = toFiscalIndex(r.year, r.month, fiscalYear);
    if (idx === null) continue;
    const slot = ensureSlot(idx);
    slot.payrollFulltime +=
      (r.baseSalary + r.positionAllowance + r.overtimePay) * (r.ratio / 100);
    slot.payrollCommute +=
      (r.commuteTaxable + r.commuteNontax) * (r.ratio / 100);
    slot.payrollLegalWelfare +=
      (r.healthInsuranceCo +
        r.careInsuranceCo +
        r.pensionCo +
        r.childContributionCo +
        r.pensionFundCo +
        r.employmentInsuranceCo +
        r.workersCompCo +
        r.generalContributionCo) *
      (r.ratio / 100);
  }

  return { fiscalYear, storeDisplayName, monthly };
}

/**
 * 千円換算（円 → 千円、小数1位まで）
 */
export function yenToThousand(yen: number): number {
  if (!yen || !Number.isFinite(yen)) return 0;
  return Math.round(yen / 100) / 10;
}
