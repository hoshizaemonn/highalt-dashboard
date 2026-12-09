// PL書式（CSV / Excel）の月次データを、画面（期間ビュー）と同じ集計から作る。
//
// 以前は pl-data.ts の簡略な別計算を使っていたため、画面と数字が食い違っていた
// （10期10月・全体: 売上 画面 26,437,938 / CSV 25,247,563 など。山本さん指摘 2026-12-09）。
// 画面の期間ビューが使う /api/dashboard/annual の集計をそのまま呼び、PL書式の行に割り当てる。
// これで 売上（店長の手動追記・PayPay直接振込・Squareの分類・自販機手数料）、
// 経費（公式PLの反映・本部一括経費・減価償却費）、人件費（手動人件費を含む課税支給合計）が画面と一致する。

import { NextRequest } from "next/server";
import type { PlMonthlyData } from "@/lib/pl-xlsx";

interface AnnualMonth {
  revenue: number;
  labor_cost: number;
  expense: number;
  operating_profit: number;
  hq_common_cost: number;
  legal_welfare: number;
  commute: number;
  expense_by_category: Record<string, number>;
  sales_membership: number;
  sales_personal: number;
  sales_product: number;
  sales_other: number;
  sales_vending: number;
}

export interface PlScreenMonth extends PlMonthlyData {
  /** 画面の値（突き合わせ用）: 売上合計・人件費合計・経費合計・営業利益 */
  screen: { revenue: number; labor: number; expense: number; operatingProfit: number };
}

const COGS_CATEGORY = "仕入高";
const WELFARE_CATEGORY = "福利厚生費";

/** 画面のドロップダウンの「全体」は店舗指定なしとして扱う */
export function normalizeStoreParam(store: string): string {
  return store === "全体" ? "" : store;
}

/** annual の1か月分 → PL書式の1か月分（純関数・テスト用に分離） */
export function annualMonthToPl(m: AnnualMonth): PlScreenMonth {
  const expenses: Record<string, number> = {};
  for (const [cat, v] of Object.entries(m.expense_by_category ?? {})) {
    if (cat === COGS_CATEGORY || cat === WELFARE_CATEGORY) continue;
    expenses[cat] = v;
  }
  return {
    // 画面の売上4分類: 会費 / パーソナル / 物販 / その他（Squareのサービス分類は「その他」に含む）
    salesMembership: m.sales_membership,
    salesPersonalAndProduct: m.sales_personal + m.sales_product + m.sales_other,
    salesService: 0,
    salesVending: m.sales_vending,
    cogs: m.expense_by_category?.[COGS_CATEGORY] ?? 0,
    expenses,
    // 画面の人件費合計（課税支給合計＋手動人件費）を「給与」と「通勤手当」に分ける
    payrollFulltime: m.labor_cost - m.commute,
    payrollBonus: 0,
    payrollCommute: m.commute,
    payrollLegalWelfare: m.legal_welfare,
    payrollWelfare: m.expense_by_category?.[WELFARE_CATEGORY] ?? 0,
    hqCommonCost: m.hq_common_cost,
    screen: {
      revenue: m.revenue,
      labor: m.labor_cost,
      expense: m.expense,
      operatingProfit: m.operating_profit,
    },
  };
}

/**
 * 会計年度（10月〜9月）の月次PLを、画面と同じ集計から取得する。
 * 戻り値の添字は fiscalIdx（0=10月 … 11=9月）。
 * 認証は呼び出し元のリクエスト（Cookie）をそのまま使う。
 */
export async function loadPlMonthlyFromScreen(
  request: NextRequest,
  fiscalYear: number,
  storeParam: string,
): Promise<PlScreenMonth[]> {
  const store = normalizeStoreParam(storeParam);
  const url = new URL("/api/dashboard/annual", request.url);
  url.searchParams.set("fiscalYear", String(fiscalYear));
  if (store) url.searchParams.set("store", store);
  // 画面と同じハンドラを直接呼ぶ（HTTPを挟まない。セッションは同じリクエストの Cookie から読まれる）
  const { GET } = await import("@/app/api/dashboard/annual/route");
  const res = await GET(new NextRequest(url, { headers: request.headers }));
  if (!res.ok) {
    throw new Error(`期間集計の取得に失敗しました（${res.status}）`);
  }
  const data = (await res.json()) as { monthly_data: AnnualMonth[] };
  return data.monthly_data.map(annualMonthToPl);
}
