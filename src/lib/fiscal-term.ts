// 会計年度（決算年＝年度末の年）→ 第N期。
//
// ハイアルチは10月始まり。今期（2026年10月〜2027年9月＝2027年度）が第11期
// （お客様から訂正 2026-12-11。それまで画面・CSVは1期少なく出していた）。
//   2026年度（2025/10〜2026/9）= 第10期 / 2027年度 = 第11期 / 2028年度 = 第12期
//
// ※ コード中の古いコメントにある「9期／10期」は、訂正前の数え方（1期少ない）のままの箇所がある。
//
// お客様の予算ファイル名「2026_9期（○○スタジオ）」の「9期」は「9月期（決算月）」の意味で、期の番号ではない。
export const FISCAL_TERM_OFFSET = 2016;

export function fiscalTermNumber(fiscalYear: number): number {
  return fiscalYear - FISCAL_TERM_OFFSET;
}

/**
 * 出力（CSV・Excel）のタイトル用。画面の年度セレクタと同じ言い方にそろえる。
 * 例: 2027 → 「2027年度（第11期・2026年10月〜2027年9月）」
 * （「2027年9月期」は決算月の言い方で、「9」が期の番号に見えて紛らわしいため使わない。2026-12-11）
 */
export function fiscalTermLabel(fiscalYear: number): string {
  return `${fiscalYear}年度（第${fiscalTermNumber(fiscalYear)}期・${fiscalYear - 1}年10月〜${fiscalYear}年9月）`;
}

/** ファイル名用（括弧・中点を避ける）。例: 2027 → 「2027年度_第11期」 */
export function fiscalTermFileLabel(fiscalYear: number): string {
  return `${fiscalYear}年度_第${fiscalTermNumber(fiscalYear)}期`;
}
