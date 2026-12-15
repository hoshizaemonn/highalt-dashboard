export const STORES = [
  "東日本橋",
  "春日",
  "船橋",
  "巣鴨",
  "祖師ヶ谷大蔵",
  "下北沢",
  "中目黒",
] as const;

/**
 * オープン前に追加した店舗（松尾さん依頼 2026-12-11: 柏/アクロスプラザ北柏。2027年1月オープン予定）。
 * - 店舗の選択肢・アップロード先には出す（オープン前の家賃・人件費・予算を入れられるように）。
 * - STORES には入れない。STORES は「本部一括経費を均等に割る店舗」の基準で、オープン前の店舗を入れると
 *   既存7店舗の負担が 1/7 → 1/8 に変わってしまうため（山本さんと合意 2026-12-06: オープンまでは按分に入れない）。
 *   オープン後に通常店舗として按分へ入れる時は、STORES へ移す。
 * 内部の店舗名は「柏」（広告ダッシュボードと同じ）。画面の表示名は DEFAULT_STORE_DISPLAY_NAMES。
 */
export const PREOPEN_STORES = ["柏"] as const;

/** 選択肢に出す全店舗（通常7店舗＋オープン前） */
export const ALL_STORES: readonly string[] = [...STORES, ...PREOPEN_STORES];

/** 表示名の既定値。設定→店舗名で変更した場合（store_display_name）はそちらが優先 */
export const DEFAULT_STORE_DISPLAY_NAMES: Record<string, string> = {
  柏: "柏/アクロスプラザ北柏",
};

/**
 * 画面に出す店舗名。表示名（設定→店舗名で登録）があればそれを、無ければ既定の表示名、どちらも無ければ店舗名そのまま。
 * 内部の店舗名（柏）はデータの紐付けに使うので変えず、見える名前だけ「柏/アクロスプラザ北柏」にする。
 */
export function storeLabel(store: string, displayNames?: Record<string, string>): string {
  return displayNames?.[store] ?? DEFAULT_STORE_DISPLAY_NAMES[store] ?? store;
}

/** 本部一括経費の均等按分の対象か（オープン前の店舗は対象外＝0円） */
export function isEqualSplitStore(store: string): boolean {
  return (STORES as readonly string[]).includes(store);
}

export const HQ_STORE = "本部（除外）";

/**
 * 本部共通費（松尾さん依頼 2026-10）。
 * 店舗運営に直接関わる本部機能の費用を、設定→本部一括経費に月次で手入力し、
 * 本部一括経費と同じ仕組みで各店に按分する。
 * 経費（販管費）や営業利益には含めず、PL の「営業利益」の下に別の行として表示する。
 */
export const HQ_COMMON_COST_CATEGORY = "本部共通費";

export const EXPENSE_CATEGORIES = [
  "消耗品費",
  "備品費",
  "広告宣伝費",
  "電気料",
  "上下水道料",
  "通信費",
  "賃借料",
  "リース料",
  "委託料",
  "研修費",
  "支払手数料",
  "保険料",
  "接待交際費",
  "福利厚生費",
  "修繕費",
  "減価償却費",
  "開発費償却",
  "租税公課",
  "仕入高",
  "雑費",
  "その他",
] as const;

// 入金行（is_revenue=1）用の勘定科目リスト。
// PayPay銀行CSVの入金（売上振込・補助金・雑収入等）を仕訳画面で分類する。
export const REVENUE_CATEGORIES = [
  "売上",
  "Square売上",
  "hacomono売上",
  "自販機手数料収入",
  "その他売上",
  "マシン売却", // 売上に加算（その他）。松尾さん確認 2026-12-15
  "雑収入",
  "補助金収入",
  "その他収入",
] as const;

export const THOUSAND_DIGIT_MAP: Record<number, string> = {
  1: "東日本橋",
  2: "春日",
  3: "船橋",
  4: "巣鴨",
  5: "東日本橋",
  6: "祖師ヶ谷大蔵",
  7: "下北沢",
  8: "中目黒",
  // 柏（新店舗）。従業員番号は9000番台（松尾さん・星崎さん確認 2026-12-15）
  9: "柏",
};

// Unit price budget is stored in BudgetData with this category name.
// It is excluded from the expense budget bucket in buildBudgetRows and
// preserved across CSV re-uploads.
export const BUDGET_CATEGORY_UNIT_PRICE = "客単価";

export const BUDGET_ITEMS = [
  "パーソナル・物販・その他収入",
  "月会費収入",
  "サービス収入",
  "自販機手数料収入",
  // 会員系KPI予算（坪井さん要望、CSVに含まれていれば取込）
  "新規入会数",
  "退会数",
  "休会数",
  "退会率",
  "体験者数",
  // 売上4分類の個別予算（坪井さん要望、CSV更新後に取込可能）
  "会費売上",
  "パーソナル売上",
  "物販売上",
  "その他売上",
  "仕入高",
  "広告宣伝費",
  "正社員・契約社員給与",
  "賞与",
  "通勤手当",
  "法定福利費",
  "福利厚生費",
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
] as const;

export const SALES_CATEGORIES = [
  "月会費",
  "パーソナル",
  "オプション",
  "入会金",
  "スポット",
  "体験",
  "ロッカー",
  "クーポン/割引",
  "その他",
] as const;
