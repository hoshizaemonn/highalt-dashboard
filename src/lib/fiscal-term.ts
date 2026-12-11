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

/** 出力のタイトル・ファイル名用。例: 2027 → 「2027年9月期（第11期）」 */
export function fiscalTermLabel(fiscalYear: number): string {
  return `${fiscalYear}年9月期（第${fiscalTermNumber(fiscalYear)}期）`;
}
