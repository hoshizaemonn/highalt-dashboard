// 実行: node --experimental-strip-types src/lib/fiscal-term.test.ts
// @ts-expect-error node --experimental-strip-types で直接実行するため .ts 拡張子が必要
import { fiscalTermNumber, fiscalTermLabel, fiscalTermFileLabel } from "./fiscal-term.ts";
import assert from "node:assert/strict";

// 今期（2026年10月〜2027年9月＝2027年度）は第11期（お客様から訂正 2026-12-11）
assert.equal(fiscalTermNumber(2027), 11);
assert.equal(fiscalTermNumber(2026), 10);
assert.equal(fiscalTermNumber(2028), 12);
assert.equal(fiscalTermLabel(2027), "2027年度（第11期・2026年10月〜2027年9月）");
assert.equal(fiscalTermFileLabel(2027), "2027年度_第11期");
assert.equal(fiscalTermLabel(2026), "2026年度（第10期・2025年10月〜2026年9月）");
console.log("FISCAL TERM TESTS PASSED");
