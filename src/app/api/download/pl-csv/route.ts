import { logError } from "@/lib/log";
import { storeLabel } from "@/lib/constants";
import { NextRequest, NextResponse } from "next/server";
import { requireAdmin } from "@/lib/auth";
import { yenToThousand } from "@/lib/pl-data";
import { loadPlMonthlyFromScreen, normalizeStoreParam, type PlScreenMonth } from "@/lib/pl-screen-data";
import { prisma } from "@/lib/prisma";
import { fiscalTermLabel, fiscalTermFileLabel } from "@/lib/fiscal-term";

/**
 * 損益計算書 (PL) CSV エクスポート（依頼④・CSV版）。
 * クライアント提供テンプレ「予算実績対比表 / 損益計算書」シートの行構造に合わせて、
 * 10月〜9月の月次値＋合計を1ファイルで出力する。単位は千円。
 *
 *   /api/download/pl-csv?year=2026&store=東日本橋
 */

const COLUMN_HEADERS = [
  "10月",
  "11月",
  "12月",
  "1月",
  "2月",
  "3月",
  "4月",
  "5月",
  "6月",
  "7月",
  "8月",
  "9月",
  "合計",
];

const EXPENSE_CATEGORY_ORDER = [
  "広告宣伝費",
  // 給与関係はPayrollDataから別途
  "修繕費",
  "減価償却費",
  "賃借料",
  "消耗品費",
  "備品費",
  "電気料",
  "上下水道料",
  "通信費",
  "研修費",
  "支払手数料",
  "リース料",
  "委託料",
  "保険料",
  "接待交際費",
  "開発費償却",
  "租税公課",
];

function esc(v: string | number): string {
  const s = String(v ?? "");
  if (s.includes(",") || s.includes('"') || s.includes("\n")) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

function fmt(value: number): string {
  if (!Number.isFinite(value) || value === 0) return "";
  return String(value);
}

export async function GET(request: NextRequest) {
  try {
    const auth = await requireAdmin();
    if (auth.error) return auth.error;

    const { searchParams } = request.nextUrl;
    const fiscalYear = parseInt(searchParams.get("year") ?? "", 10);
    const store = searchParams.get("store") ?? "";
    // period: annual(既定) / h1(上期 10-3月) / h2(下期 4-9月)
    const periodParam = (searchParams.get("period") ?? "annual").toLowerCase();

    if (isNaN(fiscalYear)) {
      return NextResponse.json(
        { error: "year is required" },
        { status: 400 },
      );
    }

    // 画面（期間ビュー）と同じ集計から作る。以前は別の簡略計算で、画面と数字が食い違っていた。
    const screenMonths = await loadPlMonthlyFromScreen(request, fiscalYear, store);
    const storeKey = normalizeStoreParam(store);
    const storeDisplayName = storeKey
      ? ((await prisma.storeDisplayName.findUnique({ where: { storeName: storeKey } }))?.displayName ?? storeLabel(storeKey))
      : "全体";

    // 表示対象の fiscalIdx を判定（period に応じて絞り込み）
    // fiscalIdx 0=10月, 1=11月, ..., 11=9月
    const allowedIdx = new Set<number>();
    if (periodParam === "h1") {
      for (let i = 0; i <= 5; i++) allowedIdx.add(i);
    } else if (periodParam === "h2") {
      for (let i = 6; i <= 11; i++) allowedIdx.add(i);
    } else {
      for (let i = 0; i <= 11; i++) allowedIdx.add(i);
    }

    // 空スロット
    const EMPTY_SLOT: PlScreenMonth = {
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
      screen: { revenue: 0, labor: 0, expense: 0, operatingProfit: 0 },
    };

    // fiscalIdx 0-11 の各月データ。期間外は空スロットに置換（合計の計算からも除外）。
    // ※ 同じ EMPTY_SLOT を複数月で共有すると months.indexOf が最初の月を返すため、月ごとに複製する。
    const months: PlScreenMonth[] = Array.from({ length: 12 }, (_, i) =>
      allowedIdx.has(i) ? (screenMonths[i] ?? { ...EMPTY_SLOT }) : { ...EMPTY_SLOT },
    );

    // 行ビルダー
    const lines: string[] = [];

    // タイトル
    const periodLabel =
      periodParam === "h1" ? "上期" : periodParam === "h2" ? "下期" : "通期";
    lines.push(
      `${fiscalTermLabel(fiscalYear)}　損益計算書（${periodLabel}）,${storeDisplayName},,,,,,,,,,,社外秘,単位：千円`,
    );
    lines.push("");
    lines.push("," + COLUMN_HEADERS.join(","));

    type RowGetter = (m: PlScreenMonth) => number;
    const addRow = (label: string, getValue: RowGetter) => {
      const vals = months.map((m) => yenToThousand(getValue(m)));
      const sum = vals.reduce((s, v) => s + v, 0);
      lines.push(
        esc(label) + "," + vals.map(fmt).join(",") + "," + fmt(Math.round(sum * 10) / 10),
      );
    };

    // 売上
    addRow("パーソナル・物販・その他収入", (m) => m.salesPersonalAndProduct);
    addRow("月会費収入", (m) => m.salesMembership);
    addRow("サービス収入", (m) => m.salesService);
    addRow("自販機手数料収入", (m) => m.salesVending);
    lines.push("");

    // 純売上高
    const netSales = months.map(
      (m) =>
        m.salesPersonalAndProduct +
        m.salesMembership +
        m.salesService +
        m.salesVending,
    );
    addRow("◆純売上高", (m) => {
      const i = months.indexOf(m);
      return netSales[i];
    });

    // 売上原価
    addRow("仕入高", (m) => m.cogs);
    addRow("◆売上原価", (m) => m.cogs);

    // 売上総利益
    const grossProfit = netSales.map((s, i) => s - months[i].cogs);
    addRow("◆売上総利益", (m) => {
      const i = months.indexOf(m);
      return grossProfit[i];
    });

    // 販管費（経費勘定科目 + 人件費）
    addRow("広告宣伝費", (m) => m.expenses["広告宣伝費"] ?? 0);
    addRow("正社員・契約社員給与", (m) => m.payrollFulltime);
    addRow("賞　与", (m) => m.payrollBonus);
    addRow("通勤手当", (m) => m.payrollCommute);
    addRow("法定福利費", (m) => m.payrollLegalWelfare);
    addRow("福利厚生費", (m) => m.payrollWelfare);

    for (const cat of EXPENSE_CATEGORY_ORDER) {
      if (cat === "広告宣伝費") continue; // 上で出力済
      addRow(cat, (m) => m.expenses[cat] ?? 0);
    }
    // 書式に行が無い費目（雑費・その他・未分類など）をまとめる。画面の経費合計には含まれているため、
    // 落とすと販管費・営業利益が画面とずれる。
    const otherExpense = (m: PlScreenMonth) =>
      Object.entries(m.expenses)
        .filter(([cat]) => !EXPENSE_CATEGORY_ORDER.includes(cat))
        .reduce((s, [, v]) => s + v, 0);
    addRow("その他経費（上記以外の費目）", otherExpense);
    lines.push("");

    // 販管費合計
    const sgaPerMonth = months.map((m) => {
      const payroll =
        m.payrollFulltime +
        m.payrollBonus +
        m.payrollCommute +
        m.payrollLegalWelfare +
        m.payrollWelfare;
      // 全費目を足す（書式に行が無い費目も含める）
      const expenses = Object.values(m.expenses).reduce((s, v) => s + v, 0);
      return payroll + expenses;
    });
    addRow("◆販売費及び一般管理費", (m) => {
      const i = months.indexOf(m);
      return sgaPerMonth[i];
    });

    // 営業利益
    const opProfit = grossProfit.map((g, i) => g - sgaPerMonth[i]);
    addRow("◆営業利益", (m) => {
      const i = months.indexOf(m);
      return opProfit[i];
    });

    // 本部共通費（松尾さん依頼 2026-10）: 営業利益には含めず、営業利益の下に別行で出す。
    // （営業利益率の計算にも影響させない）
    addRow("本部共通費", (m) => m.hqCommonCost ?? 0);

    // 店舗利益（松尾さん依頼 2026-11-18）= 営業利益 − 本部共通費。営業利益率には影響させない。
    addRow("店舗利益", (m) => opProfit[months.indexOf(m)] - (m.hqCommonCost ?? 0));

    // 営業利益率
    const opRate = opProfit.map((p, i) => {
      const sales = netSales[i];
      if (!sales) return 0;
      return (p / sales) * 100;
    });
    const opRateVals = opRate.map((r) =>
      r === 0 ? "" : `${(Math.round(r * 10) / 10).toFixed(1)}%`,
    );
    // 通期営業利益率
    const totalNetSales = netSales.reduce((s, v) => s + v, 0);
    const totalOp = opProfit.reduce((s, v) => s + v, 0);
    const totalOpRate = totalNetSales
      ? `${(Math.round((totalOp / totalNetSales) * 1000) / 10).toFixed(1)}%`
      : "";
    lines.push("営業利益率," + opRateVals.join(",") + "," + totalOpRate);

    // 画面（ダッシュボード）との突き合わせ用。売上・経費・人件費（給与＋通勤手当）は画面と同じ値。
    // 営業利益だけは、この書式が法定福利費（会社負担）を販管費に含めるぶん、画面より小さくなる。
    lines.push("");
    addRow("（参考）ダッシュボード画面の営業利益", (m) => m.screen.operatingProfit);
    lines.push(
      esc("※上の「◆営業利益」は法定福利費（会社負担）を販管費に含めた値です。ダッシュボード画面の営業利益は法定福利費を含めないため、その分だけ差が出ます。"),
    );

    const csv = "﻿" + lines.join("\r\n") + "\r\n";

    const filename = `${fiscalTermFileLabel(fiscalYear)}_損益計算書_${periodLabel}_${storeDisplayName.replace(/[\\/:*?"<>|]/g, "_")}.csv`;
    return new NextResponse(csv, {
      status: 200,
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`,
      },
    });
  } catch (err) {
    logError("GET /api/download/pl-csv error:", err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Internal server error" },
      { status: 500 },
    );
  }
}
