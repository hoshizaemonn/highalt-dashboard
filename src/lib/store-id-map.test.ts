// 実行: node --experimental-strip-types src/lib/store-id-map.test.ts
// @ts-expect-error node --experimental-strip-types で直接実行するため .ts 拡張子が必要
import { THOUSAND_DIGIT_MAP, REVENUE_CATEGORIES, STORES } from "./constants.ts";
import assert from "node:assert/strict";

// 柏は9000番台（2026-12-15 確認）
assert.equal(THOUSAND_DIGIT_MAP[9], "柏");
// 既存の対応は変えない
assert.equal(THOUSAND_DIGIT_MAP[1], "東日本橋");
assert.equal(THOUSAND_DIGIT_MAP[8], "中目黒");
// マシン売却は入金カテゴリにある
assert.ok((REVENUE_CATEGORIES as readonly string[]).includes("マシン売却"));
// 柏は既定STORESに入れない（本部経費の按分の割り数が変わるため。データから自動検出される）
assert.ok(!(STORES as readonly string[]).includes("柏"));
console.log("store-id-map OK");
