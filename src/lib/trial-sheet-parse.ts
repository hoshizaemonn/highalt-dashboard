/**
 * 体験シート（各店舗運用の Google スプレッドシート → CSV エクスポート）のパーサー。
 *
 * 背景（山本様要望 2026-09-20）:
 *   hacomono の会員エクスポート(ML001)は「最終的に入会した人」しか含まれないため、
 *   体験者数・入会率の分母が構造的に不正確（体験して入会しなかった人が漏れる）。
 *   各店舗の体験シートを正本として取り込み、1体験者=1行で保存する。
 *
 * フォーマット:
 *   ① 6店舗共通フォーマット（東日本橋・春日・巣鴨・祖師ヶ谷大蔵・下北沢・中目黒）
 *      実物確認（2026-09-20、星崎さん経由で各店舗の2026年9月分CSVを受領）の結果、
 *      店舗ごとに列の種類・並び順は大きくバラバラ（担当者/備考/入会目的/契約プラン/
 *      カウンセリング日/体験経路/紹介者名/物販/オプション/カルテ作成 等が店舗毎に異なる）
 *      だが、**列名ベースで共通するのは「日付」「氏名」「即日入会」「後日入会」
 *      「入会しない」の5列のみ**。この5列だけを列名で個別に検出し、他は無視する。
 *
 *      判定は「3列独立マーク方式」（船橋の「入会列優先方式」とは別ロジック。
 *      classifyThreeColumnIndependent 参照）: 即日入会/後日入会/入会しない の
 *      3列のうちどれか1つに〇（全角○含む）等のマークがあればそれを結果とする。
 *      いずれの列にもマークが無い行（検討中・結果未確定）は「検討中」として
 *      体験者数にはカウントするが、入会/非入会のどちらにも数えない
 *      （祖師ヶ谷大蔵・春日の実データで確認済み。備考欄に「検討」とだけ書かれている）。
 *
 *      巣鴨のシートには右側にもう1つ別表（WEB入会・再入会リスト、体験とは無関係）が
 *      あり「日付」「氏名」列が重複して存在するが、列名検出は最初に出現した列
 *      （＝1つ目の体験リストの列）を使うため誤って2つ目の表を拾うことはない。
 *
 *      東日本橋（2026年7月分で確認）のみ「日付」という列見出しが無く、氏名列の
 *      隣（左）の無名列に日付の値だけが入っている。列名検出でヒットしない場合、
 *      氏名列の左隣が空白ヘッダーかつ実データが日付形式であれば日付列とみなす
 *      救済ロジック（tryRecoverDateColumn）でフォールバックする。
 *
 *   ② 船橋専用フォーマット（実物確認済み・2026-09-20 星崎さん経由で2026年9月分CSVを受領）
 *      列: 連番 / 日付 / 氏名 / 担当 / 体験経路 / スポーツ・目的 / 入会 / 即日 / 後日 /
 *          入会種別 / 学割・ペア割 / アスリート / 後日フォロー / 備考
 *      6店舗共通フォーマットとは列名・列順が大きく異なり、船橋固有の列
 *      （担当・体験経路・スポーツ/目的・入会種別・学割ペア割・アスリート・後日フォロー・備考）
 *      が多数あるため、列名の部分一致に頼らず「入会」「即日」「後日」列を個別に検出する
 *      専用ロジックで判定する。
 *
 *      判定の正本は「入会」列（〇=入会、空欄=未入会・体験のみ）。即日/後日列は
 *      入会=〇の場合の内訳（いつ入会したか）を表す補助列に過ぎない。
 *      実データには「入会は空欄なのに後日列に〇が付いている」ような現場入力の
 *      ブレ（検討中止まりのケース等）があるため、必ず「入会」列を最優先に判定し、
 *      即日/後日列は入会=〇の時だけ参照する（矛盾データは「入会しない」扱いでよい）。
 *      「×」は明示的な「未入会」マークとして使われており、isMarked() では
 *      マーク無し（false）として扱う。
 *
 *      ヘッダー行の上に説明文・凡例行（「⇚入会」等）が複数あるため、ヘッダー行の
 *      自動検出（「日付」「氏名」を含む行を探す）は既存ロジックのまま使えるが、
 *      念のため走査行数に十分な余裕を持たせている。
 *
 * 列名は完全一致→部分一致（trim・全角スペース除去後）の順でゆらぎに対応する。
 */

import { ALL_STORES } from "@/lib/constants";
import { fixSerialDateColumn } from "@/lib/trial-sheet-date-col";

export type TrialResultType =
  | "即日入会"
  | "後日入会"
  | "入会しない"
  | "検討中";

export interface TrialSheetRecord {
  storeName: string;
  year: number;
  month: number;
  entryDate: string | null;
  memberName: string | null;
  resultType: TrialResultType;
}

export interface TrialSheetParseResult {
  records: TrialSheetRecord[];
  warnings: string[];
}

/** 全角スペース・前後空白を除去して比較用に正規化する */
function norm(s: string): string {
  return s.replace(/[　\s]/g, "").trim();
}

/** header配列から、候補キーワードのいずれかを含む列のindexを探す（完全一致優先） */
function findColumnIndex(header: string[], candidates: string[]): number {
  const normalizedHeader = header.map((h) => norm(h));
  // 完全一致
  for (const cand of candidates) {
    const idx = normalizedHeader.indexOf(norm(cand));
    if (idx !== -1) return idx;
  }
  // 部分一致（例: "検討期限 後日CP適用制度〆切日選択" に "後日" を含むなど、
  // 誤検出しやすい列は candidates の書き方側で対策する）
  for (const cand of candidates) {
    const idx = normalizedHeader.findIndex((h) => h.includes(norm(cand)));
    if (idx !== -1) return idx;
  }
  return -1;
}

/**
 * header配列から候補キーワードに完全一致する列のindexを探す（部分一致フォールバック無し）。
 * 「入会」のように単独では意味を持つが、他の列名（例: 入会種別・入会しない）の
 * 部分文字列としても現れやすい語を安全に検出するために使う。
 */
function findExactColumnIndex(header: string[], candidates: string[]): number {
  const normalizedHeader = header.map((h) => norm(h));
  for (const cand of candidates) {
    const idx = normalizedHeader.indexOf(norm(cand));
    if (idx !== -1) return idx;
  }
  return -1;
}

/**
 * セルにマーク（〇・○・レ・TRUE等）が入っているかどうか。
 * 「×」は船橋シート等で「明示的に未入会」を表す記号として使われているため、
 * マーク無し（false）として扱う。
 */
function isMarked(cell: string | undefined): boolean {
  if (!cell) return false;
  const v = cell.trim();
  if (v === "") return false;
  if (
    v === "FALSE" ||
    v === "false" ||
    v === "0" ||
    v === "-" ||
    v === "×" ||
    v === "x" ||
    v === "X"
  ) {
    return false;
  }
  return true;
}

/** "9/3" "2026/09/02" "2026-9-9" のような日付らしき文字列かどうか */
function looksLikeDate(s: string): boolean {
  const v = s.trim();
  if (!v) return false;
  return /^\d{1,4}[\/-]\d{1,2}([\/-]\d{1,2})?$/.test(v);
}

/**
 * 体験シートのヘッダー行を探す。
 * 実シートは先頭に「今月の目標入会数」等のタイトル行があるため、
 * 「日付」「氏名」を含む行をヘッダーとして探索する。
 *
 * 東日本橋のように「日付」列見出しが無い店舗があるため、まず「日付」＋「氏名」の
 * 厳格一致を試し、見つからなければ「氏名」のみを含む行にフォールバックする
 * （その場合の日付列の救済は tryRecoverDateColumn で別途行う）。
 */
function findHeaderRowIndex(rows: string[][]): number {
  const scanLimit = Math.min(rows.length, 20);
  for (let i = 0; i < scanLimit; i++) {
    const normalized = rows[i].map((c) => norm(c));
    if (normalized.some((c) => c === "日付") && normalized.some((c) => c === "氏名" || c === "名前")) {
      return i;
    }
  }
  // フォールバック: 「日付」列見出しが無い店舗（東日本橋等）用に「氏名」のみで探す
  for (let i = 0; i < scanLimit; i++) {
    const normalized = rows[i].map((c) => norm(c));
    if (normalized.some((c) => c === "氏名" || c === "名前")) {
      return i;
    }
  }
  return -1;
}

/**
 * 「日付」列見出しが検出できなかった場合の救済ロジック（東日本橋対応）。
 * 氏名列の左隣の列が空白ヘッダーかつ、その列の実データ（ヘッダー行以降の
 * 数行）が日付らしき文字列であれば、その列を日付列とみなす。
 */
function tryRecoverDateColumn(
  allRows: string[][],
  headerIdx: number,
  header: string[],
  nameIdx: number,
): number {
  const candidateIdx = nameIdx - 1;
  if (candidateIdx < 0) return -1;
  if (norm(header[candidateIdx] ?? "") !== "") return -1; // ヘッダーが空白であること

  let dateLikeCount = 0;
  let checked = 0;
  for (let i = headerIdx + 1; i < allRows.length && checked < 10; i++) {
    const cell = (allRows[i]?.[candidateIdx] ?? "").trim();
    if (!cell) continue;
    checked++;
    if (looksLikeDate(cell)) dateLikeCount++;
  }
  // チェックできた実データの過半数が日付形式なら日付列と判定
  return checked > 0 && dateLikeCount / checked >= 0.5 ? candidateIdx : -1;
}

interface ColumnMap {
  date: number;
  name: number;
  immediate: number;
  later: number;
  noJoin: number; // -1 なら該当列なし
  /** 船橋専用: 「入会」列（〇=入会、空欄=未入会）。入会有無の正本。-1なら未検出 */
  joined: number;
}

function buildColumnMap(header: string[]): ColumnMap {
  return {
    date: findColumnIndex(header, ["日付"]),
    name: findColumnIndex(header, ["氏名", "名前", "お名前"]),
    immediate: findColumnIndex(header, ["即日入会", "即日"]),
    later: findColumnIndex(header, ["後日入会", "後日"]),
    noJoin: findColumnIndex(header, ["入会しない", "非入会", "見送り"]),
    // 完全一致のみ（部分一致だと「入会種別」「入会しない」等を誤検出するため）
    joined: findExactColumnIndex(header, ["入会"]),
  };
}

/**
 * 6店舗共通フォーマット用: 「3列独立マーク方式」。
 * 「入会」という統括列は無く、即日入会/後日入会/入会しない の3列が独立していて、
 * どれか1つにマークがあればそれが結果（船橋の「入会列優先方式」とは別ロジック。
 * classifyFunabashi 参照。判定方式そのものが店舗によって異なるため関数を分離している）。
 * 3列ともマークが無い行は「検討中」（結果未確定の体験者）として扱う。
 */
function classifyThreeColumnIndependent(row: string[], cols: ColumnMap): TrialResultType {
  if (isMarked(row[cols.immediate])) return "即日入会";
  if (isMarked(row[cols.later])) return "後日入会";
  if (cols.noJoin !== -1 && isMarked(row[cols.noJoin])) return "入会しない";
  return "検討中";
}

/**
 * 船橋専用（実物確認済み・2026-09-20）:
 * 「入会」列（〇=入会、空欄=未入会）を入会有無の正本として最優先で判定する。
 * 即日/後日列は入会=〇の場合の内訳（いつ入会したか）にのみ使う。
 * 現場入力のブレ（入会が空欄なのに即日/後日にマークが付いている等の矛盾データ）は
 * 「入会」列を信頼して「入会しない」として扱う。
 *
 * 「入会」列自体を検出できなかった場合のみ、フォールバックとして
 * 即日/後日どちらかにマークがあれば入会とみなす旧ロジックを使う。
 */
function classifyFunabashi(row: string[], cols: ColumnMap): TrialResultType {
  if (cols.joined !== -1) {
    if (isMarked(row[cols.joined])) {
      if (isMarked(row[cols.immediate])) return "即日入会";
      if (isMarked(row[cols.later])) return "後日入会";
      // 入会〇だが即日/後日どちらも空欄 → 念のため即日扱い（星崎さん合意のフォールバック）
      return "即日入会";
    }
    // 入会列が空欄 = 未入会（体験のみ）。即日/後日列の値（矛盾データ含む）は無視する。
    return "入会しない";
  }
  // 「入会」列が見つからない場合のみ、即日/後日ベースの旧ロジックにフォールバック
  if (isMarked(row[cols.immediate])) return "即日入会";
  if (isMarked(row[cols.later])) return "後日入会";
  return "入会しない";
}

/**
 * entryDate の表示用正規化。店舗によって年が省略された日付（"9/3" 等）が
 * 混在するため、年が無い場合はアップロード時に指定された年（year）で補う。
 * 例: "9/3" → "2026/9/3"（year=2026）。既に年が含まれる場合はそのまま。
 * 空文字はそのまま null 扱い（呼び出し元で処理）。
 */
function normalizeEntryDate(date: string, year: number): string | null {
  const trimmed = date.trim();
  if (!trimmed) return null;
  // "M/D" のみ（年が無い）場合だけ年を補う。"YYYY/M/D" 等は変更しない。
  if (/^\d{1,2}[\/-]\d{1,2}$/.test(trimmed)) {
    const sep = trimmed.includes("-") ? "-" : "/";
    return `${year}${sep}${trimmed}`;
  }
  return trimmed;
}

/**
 * 体験シートCSVをパースする。
 * @param allRows parseCSV() の結果（デコード・CSVパース済みの2次元配列）
 * @param storeName 取込先店舗名
 * @param year 対象年（UIで選択）
 * @param month 対象月（UIで選択）
 * @param isFunabashi 船橋専用フォーマット（B案）で解釈するかどうか
 */
export function parseTrialSheetCsv(
  allRows: string[][],
  storeName: string,
  year: number,
  month: number,
  isFunabashi: boolean,
): TrialSheetParseResult {
  const warnings: string[] = [];
  const headerIdx = findHeaderRowIndex(allRows);
  if (headerIdx === -1) {
    return {
      records: [],
      warnings: ["ヘッダー行（日付・氏名を含む行）が見つかりませんでした。体験シートの体裁をご確認ください。"],
    };
  }
  const header = allRows[headerIdx];
  const cols = buildColumnMap(header);

  if (cols.name === -1) {
    return {
      records: [],
      warnings: ["「氏名」列を検出できませんでした。体験シートの体裁をご確認ください。"],
    };
  }

  // 「日付」列見出しが無い店舗（東日本橋等）向けの救済: 氏名列の左隣を日付列とみなせるか試す
  if (cols.date === -1) {
    const recovered = tryRecoverDateColumn(allRows, headerIdx, header, cols.name);
    if (recovered !== -1) {
      cols.date = recovered;
      warnings.push(
        "「日付」列見出しが見つからなかったため、氏名列の隣の無名列を日付列として扱いました。取込結果をご確認ください。",
      );
    }
  }

  // 見出し「日付」が連番列と日付列にまたがる結合セルの店舗（祖師ヶ谷大蔵・中目黒等）: 左端の連番を日付と誤認しないよう右隣へ移す
  if (cols.date !== -1) {
    const fixed = fixSerialDateColumn(allRows, headerIdx, cols.date);
    if (fixed.moved) {
      cols.date = fixed.index;
      warnings.push("「日付」列が連番列だったため、右隣の日付列を日付として読み取りました。取込結果をご確認ください。");
    }
  }

  if (cols.date === -1) {
    return {
      records: [],
      warnings: ["「日付」列を検出できませんでした。体験シートの体裁をご確認ください。"],
    };
  }
  if (cols.immediate === -1 && cols.later === -1) {
    return {
      records: [],
      warnings: ["「即日入会」「後日入会」に相当する列を検出できませんでした。"],
    };
  }
  if (!isFunabashi && cols.noJoin === -1) {
    warnings.push(
      "「入会しない」列を検出できませんでした。即日/後日どちらもマークが無い行は「検討中」として扱います。",
    );
  }
  if (isFunabashi && cols.joined === -1) {
    warnings.push(
      "「入会」列を検出できませんでした。即日/後日どちらもマークが無い行は「入会しない」として扱います（入会列を優先する判定にフォールバックできていません）。",
    );
  }

  const records: TrialSheetRecord[] = [];
  for (let i = headerIdx + 1; i < allRows.length; i++) {
    const row = allRows[i];
    if (!row || row.length === 0) continue;
    const date = (row[cols.date] ?? "").trim();
    const name = (row[cols.name] ?? "").trim();
    // 日付・氏名どちらも空 = 未記入テンプレ行（実シートに大量に存在する）→ スキップ
    if (!date && !name) continue;
    // 氏名だけでも埋まっていれば体験者としてカウントする
    // （日付未記入は転記漏れの可能性があるため警告のみ、除外はしない）
    if (!name) continue;

    const resultType = isFunabashi
      ? classifyFunabashi(row, cols)
      : classifyThreeColumnIndependent(row, cols);
    records.push({
      storeName,
      year,
      month,
      entryDate: normalizeEntryDate(date, year),
      memberName: name,
      resultType,
    });
  }

  if (records.length === 0) {
    warnings.push("取り込める体験者の行がありませんでした（氏名列が全て空）。");
  }

  return { records, warnings };
}

/**
 * 体験シートのファイル名から年月を検出する（星崎さん要望 2026-09-20）。
 *
 * 各店舗が送ってくるファイル名の年月表記は店舗ごとにバラバラで、実際に確認できた例:
 *   【中目黒】体験シート - 26.9.csv               → "26.9"（西暦下2桁.月）
 *   下北沢 体験後記入シート.xlsx - 2026年9月.csv    → "2026年9月"
 *   祖師ヶ谷大蔵　体験会情報.xlsx - 2026年9月 .csv  → "2026年9月"
 *   巣鴨体験者・入会一覧　- R8.9月体験リスト.csv     → "R8.9"（令和年.月。令和N年=2018+N年）
 *   【2022年8月～】春日スタジオ体験会情報 - 2026年9月.csv
 *     → ファイル名前半に別の年月「2022年8月～」が含まれるため、最初にマッチした
 *       ものではなく、ファイル名の末尾（拡張子）に近い方の年月表記を優先する必要がある
 *   体験会情報 - 26.7月体験者リスト .csv            → "26.7月"
 *   船橋体験会情報　- 202609.csv                   → "202609"（YYYYMM連結）
 *
 * 上記の全パターンをファイル名全体から抽出し、**最も後ろ（拡張子に近い）に
 * 出現したもの**を採用する（同じ文字列に複数の年月表記が含まれる春日のケース対応）。
 * 検出できない場合は null を返し、呼び出し側は従来通り手動選択に委ねる
 * （品質ゲート: 過去に日付取り違え事故が複数あるため、無人で確定させず
 * UI側で必ず目視確認・修正できる状態を残すこと）。
 */
export function detectYearMonthFromTrialSheetFilename(
  filename: string,
): { year: number; month: number } | null {
  type Candidate = { index: number; year: number; month: number };
  const candidates: Candidate[] = [];

  const pushIfValid = (index: number, year: number, month: number) => {
    if (year >= 2020 && year <= 2039 && month >= 1 && month <= 12) {
      candidates.push({ index, year, month });
    }
  };

  // ① YYYY年M月 / YYYY年MM月
  for (const m of filename.matchAll(/(\d{4})年(\d{1,2})月/g)) {
    pushIfValid(m.index ?? 0, parseInt(m[1], 10), parseInt(m[2], 10));
  }

  // ② 令和表記: R8.9 / Ｒ8.9 / R8.9月 など（令和N年 = 2018 + N）
  for (const m of filename.matchAll(/[Rr](\d{1,2})[.．](\d{1,2})月?/g)) {
    pushIfValid(m.index ?? 0, 2018 + parseInt(m[1], 10), parseInt(m[2], 10));
  }

  // ③ YYYYMM（6桁連結）
  for (const m of filename.matchAll(/(?<!\d)(\d{4})(\d{2})(?!\d)/g)) {
    pushIfValid(m.index ?? 0, parseInt(m[1], 10), parseInt(m[2], 10));
  }

  // ④ YY.M / YY.M月（西暦下2桁.月）。令和表記(②)と紛れないよう R/r が直前に無いものだけ。
  for (const m of filename.matchAll(/(?<![Rr\d])(\d{2})[.．](\d{1,2})月?(?!\d)/g)) {
    pushIfValid(m.index ?? 0, 2000 + parseInt(m[1], 10), parseInt(m[2], 10));
  }

  if (candidates.length === 0) return null;

  // ファイル名の末尾（拡張子）に近い＝index が最大のものを採用する
  candidates.sort((a, b) => a.index - b.index);
  const best = candidates[candidates.length - 1];
  return { year: best.year, month: best.month };
}

/**
 * 体験シートのファイル名から店舗名を検出する（星崎さん要望 2026-09-20）。
 *
 * 人件費CSV（従業員IDの千の位）とは異なり、体験シートは1ファイル=1店舗運用のため、
 * 予算CSVの店舗判定（src/lib/budget-filename.ts の parseBudgetFilename）と同じ
 * 「ファイル名に店舗名の文字列が含まれているか」で判定する方式を踏襲する。
 *
 * 実際に届いたファイル名の例:
 *   【中目黒】体験シート - 26.9.csv                    → 【】内から検出
 *   下北沢 体験後記入シート.xlsx - 2026年9月.csv         → ファイル名全体から検出
 *   祖師ヶ谷大蔵　体験会情報.xlsx - 2026年9月 .csv       → 同上
 *   巣鴨体験者・入会一覧　- R8.9月体験リスト.csv          → 同上
 *   【2022年8月～】春日スタジオ体験会情報 - 2026年9月.csv → 【】内は年月なので不一致、
 *                                                        全体検索で「春日」を検出
 *   船橋体験会情報　- 202609.csv                        → ファイル名全体から検出
 *
 * 東日本橋のように店舗名がファイル名に全く含まれないケースは null を返し、
 * 呼び出し側は従来通り手動選択に委ねる（無人確定はしない）。
 */
export function detectStoreFromTrialSheetFilename(filename: string): string | null {
  const findInText = (text: string): string | null => {
    const cleaned = text.replace(/スタジオ/g, "").trim();
    const exact = ALL_STORES.find((s) => cleaned === s);
    if (exact) return exact;
    // 祖師ヶ谷大蔵は「祖師ヶ谷」の短縮表記も許容
    return (
      ALL_STORES.find((s) => cleaned.includes(s)) ??
      (cleaned.includes("祖師ヶ谷") ? "祖師ヶ谷大蔵" : null)
    );
  };

  // ① 括弧内（【】/（）/()/[]）を優先的に検査（例:「【中目黒】体験シート...」）
  const bracketPatterns = [/【([^】]+)】/, /[（(]([^）)]+)[）)]/, /\[([^\]]+)\]/];
  for (const p of bracketPatterns) {
    const m = filename.match(p);
    if (m) {
      const matched = findInText(m[1]);
      if (matched) return matched;
    }
  }

  // ② ①で見つからなければファイル名全体から部分一致で探す
  return findInText(filename);
}

/** 体験シートの集計結果（体験者数・入会率の算出用） */
export interface TrialSheetSummary {
  trialCount: number;
  joinCount: number; // 即日入会 + 後日入会
  immediateCount: number;
  laterCount: number;
  noJoinCount: number;
  pendingCount: number; // 検討中（6店舗共通フォーマットのみ発生）
}

export function summarizeTrialSheet(records: { resultType: string }[]): TrialSheetSummary {
  const summary: TrialSheetSummary = {
    trialCount: records.length,
    joinCount: 0,
    immediateCount: 0,
    laterCount: 0,
    noJoinCount: 0,
    pendingCount: 0,
  };
  for (const r of records) {
    if (r.resultType === "即日入会") {
      summary.immediateCount++;
      summary.joinCount++;
    } else if (r.resultType === "後日入会") {
      summary.laterCount++;
      summary.joinCount++;
    } else if (r.resultType === "入会しない") {
      summary.noJoinCount++;
    } else {
      summary.pendingCount++;
    }
  }
  return summary;
}
