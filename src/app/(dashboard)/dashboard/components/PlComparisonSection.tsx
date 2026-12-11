"use client";

import { useEffect, useState } from "react";
import { fiscalTermNumber } from "@/lib/fiscal-term";
import { formatYen, SectionTitle } from "./shared";

type MonthStatus = "none" | "partial" | "complete";

interface MonthCell {
  month: number;
  label: string;
  current: number;
  prev: number;
  yoy: number | null;
  status: MonthStatus;
  prevStatus?: MonthStatus;
  stores: number;
}
interface CategoryComp {
  category: string;
  monthly: MonthCell[];
  currentTotal: number;
  prevTotal: number;
  yoyTotal: number | null;
  /** 合計が何月ぶんの比較か（費目ごとに揃っている月が異なるため費目単位で持つ） */
  totalPeriodLabel?: string | null;
}
interface CompResponse {
  sourceLabel?: string;
  fiscalYear: number;
  store: string | null;
  needsStore?: boolean;
  hasData?: boolean;
  months: string[];
  monthStatus?: { label: string; status: MonthStatus; stores: number }[];
  expectedStores?: number;
  totalPeriodLabel?: string | null;
  categories: CategoryComp[];
}

function yoyText(yoy: number | null): string {
  if (yoy === null) return "—";
  return `${Math.round(yoy * 1000) / 10}%`;
}
// 当年の当月セル。未取込は「-」、一部店舗のみは金額＋「速報」バッジ。
function currentCell(c: MonthCell) {
  if (c.status === "none") return <span className="text-gray-400">-</span>;
  if (c.status === "partial") {
    // 一部店舗のみ取込済みの速報値。金額は出すが全店実績ではないので色で区別する。
    return <span className="text-amber-700">{formatYen(c.current)}（速報）</span>;
  }
  return formatYen(c.current);
}
// 経費系は前年比が低い（=前年より減った）方が良い → 100%以下を緑、超過を赤。
function yoyClass(yoy: number | null): string {
  if (yoy === null) return "text-gray-400";
  return yoy <= 1 ? "text-green-700" : "text-red-600";
}

/**
 * 前年比比較。9期までは確定PL、10期以降はダッシュボード取込実績を使用。
 */
export function PlComparisonSection({
  store,
  fiscalYear,
  isAllStores,
}: {
  store: string;
  fiscalYear: number;
  isAllStores: boolean;
}) {
  const [data, setData] = useState<CompResponse | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    async function load() {
      setLoading(true);
      try {
        const params = new URLSearchParams({
          fiscalYear: String(fiscalYear),
        });
        if (!isAllStores) params.set("store", store);
        const res = await fetch(`/api/dashboard/pl-comparison?${params}`);
        if (!res.ok) throw new Error("fetch failed");
        const json = await res.json();
        if (!cancelled) setData(json);
      } catch {
        if (!cancelled) setData(null);
      } finally {
        if (!cancelled) setLoading(false);
      }
    }
    load();
    return () => {
      cancelled = true;
    };
  }, [store, fiscalYear, isAllStores]);

  if (loading) {
    return (
      <div className="animate-pulse mt-8">
        <div className="h-4 bg-gray-200 rounded w-48 mb-3" />
        <div className="h-40 bg-gray-100 rounded" />
      </div>
    );
  }

  // 全体ビューや店舗未指定時 → 店舗選択を促す
  if (!data || data.needsStore || !data.store) {
    return (
      <>
        <SectionTitle>前年比比較（人件費・消耗品費・広告宣伝費）</SectionTitle>
        <p className="text-sm text-gray-500 bg-white rounded-lg border shadow-sm p-4">
          前年比比較は店舗別に表示します。上の「店舗」で店舗を選択してください。
        </p>
      </>
    );
  }

  if (data.hasData === false) {
    return (
      <>
        <SectionTitle>前年比比較（人件費・消耗品費・広告宣伝費）</SectionTitle>
        <p className="text-sm text-gray-500 bg-white rounded-lg border shadow-sm p-4">
          {data.store} の対象年度・前年度の比較データがまだありません。
          {fiscalYear >= 2027
            ? "当年は給与・経費の取込状況、前年は該当年度の実績データをご確認ください。10期（〜2026年9月）までは前年比PL、11期（2026年10月〜）以降は給与・経費データを参照します。"
            : "「アップロード → 前年比PL」から対象年度のPL実績を取り込むと表示されます。"}
        </p>
      </>
    );
  }

  return (
    <>
      <SectionTitle>前年比比較（人件費・消耗品費・広告宣伝費）</SectionTitle>
      <p className="text-xs text-gray-500 mb-2">
        {data.sourceLabel}（単位：円）。当年・前年の同じ月で比較します。
        未取込は「—」、一部店舗のみの月は速報値とし、両年のデータが揃った月だけ前年比・合計を表示します。
      </p>
      <div className="space-y-6">
        {data.categories.map((cat) => (
          <div
            key={cat.category}
            className="bg-white rounded-lg border shadow-sm overflow-x-auto"
          >
            <div className="px-4 py-2 border-b bg-gray-50 font-bold text-gray-700">
              {cat.category}
            </div>
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b bg-gray-50/50">
                  <th className="text-left px-3 py-2 font-medium text-gray-600 sticky left-0 bg-gray-50/50 min-w-[88px]">
                    区分
                  </th>
                  {data.months.map((m) => (
                    <th
                      key={m}
                      className="text-right px-3 py-2 font-medium text-gray-600 min-w-[84px]"
                    >
                      {m}
                    </th>
                  ))}
                  <th className="text-right px-3 py-2 font-medium text-gray-700 bg-gray-100 min-w-[96px]">
                    合計
                    {cat.totalPeriodLabel && (
                      <span className="block text-[10px] font-normal text-gray-500">
                        {cat.totalPeriodLabel}
                      </span>
                    )}
                  </th>
                </tr>
              </thead>
              <tbody>
                <tr className="border-b">
                  <td className="px-3 py-1.5 sticky left-0 bg-white text-gray-700">
                    当年（{fiscalTermNumber(fiscalYear)}期）
                  </td>
                  {cat.monthly.map((c) => (
                    <td key={c.month} className="px-3 py-1.5 text-right whitespace-nowrap">
                      {currentCell(c)}
                    </td>
                  ))}
                  <td className="px-3 py-1.5 text-right bg-gray-50 font-medium whitespace-nowrap">
                    {cat.totalPeriodLabel ? formatYen(cat.currentTotal) : "—"}
                  </td>
                </tr>
                <tr className="border-b">
                  <td className="px-3 py-1.5 sticky left-0 bg-white text-gray-500">
                    前年（{fiscalTermNumber(fiscalYear - 1)}期）
                  </td>
                  {cat.monthly.map((c) => (
                    <td
                      key={c.month}
                      className="px-3 py-1.5 text-right text-gray-500 whitespace-nowrap"
                    >
                      {c.prevStatus === "none" ? "—" : <>{formatYen(c.prev)}{c.prevStatus === "partial" && "（速報）"}</>}
                    </td>
                  ))}
                  <td className="px-3 py-1.5 text-right bg-gray-50 text-gray-500 whitespace-nowrap">
                    {cat.totalPeriodLabel ? formatYen(cat.prevTotal) : "—"}
                  </td>
                </tr>
                <tr className="border-b font-medium">
                  <td className="px-3 py-1.5 sticky left-0 bg-white text-gray-700">
                    前年比
                  </td>
                  {cat.monthly.map((c) => (
                    <td
                      key={c.month}
                      className={`px-3 py-1.5 text-right whitespace-nowrap ${yoyClass(c.yoy)}`}
                    >
                      {yoyText(c.yoy)}
                    </td>
                  ))}
                  <td
                    className={`px-3 py-1.5 text-right bg-gray-50 whitespace-nowrap ${yoyClass(cat.yoyTotal)}`}
                  >
                    {yoyText(cat.yoyTotal)}
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        ))}
      </div>
    </>
  );
}
