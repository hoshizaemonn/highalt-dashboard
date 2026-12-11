import { logError } from "@/lib/log";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requireStoreUploadAccess } from "@/lib/auth";
import {
  decodeFileBuffer,
  parseCSV,
  buildHeaderMap,
  getCell,
  safeInt,
  parseDateLoose,
  isInMonth,
} from "@/lib/csv-utils";
import { classifySquareItem } from "@/lib/square-classify";

const HACOMONO_STORE_MAP: Record<string, string> = {
  "ハイアルチ東日本橋スタジオ": "東日本橋",
  "ハイアルチ春日スタジオ": "春日",
  "ハイアルチ船橋スタジオ": "船橋",
  "ハイアルチ巣鴨スタジオ": "巣鴨",
  "ハイアルチ祖師ヶ谷大蔵スタジオ": "祖師ヶ谷大蔵",
  "ハイアルチ下北沢スタジオ": "下北沢",
  "ハイアルチ中目黒スタジオ": "中目黒",
  "ハイアルチ東陽町スタジオ": "東陽町",
  // hacomono の店舗名をそのまま短縮すると「柏/アクロスプラザ北柏」になる。内部の店舗名は「柏」に統一する
  "ハイアルチ柏/アクロスプラザ北柏スタジオ": "柏",
};

function mapHacomonoStore(fullName: string): string {
  const trimmed = fullName.trim();
  if (HACOMONO_STORE_MAP[trimmed]) return HACOMONO_STORE_MAP[trimmed];
  const short = trimmed.replace("ハイアルチ", "").replace("スタジオ", "").trim();
  return short || trimmed;
}

export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);
    const type = searchParams.get("type") || "";
    const year = parseInt(searchParams.get("year") || "", 10);
    const month = parseInt(searchParams.get("month") || "", 10);
    const store = searchParams.get("store") || "";

    // 既存件数チェック（dryRun 用）も自店舗以外は拒否する
    const auth = await requireStoreUploadAccess(store);
    if (auth.error) return auth.error;

    if (!type) {
      return NextResponse.json(
        { error: "type is required" },
        { status: 400 },
      );
    }

    let count = 0;

    if (type === "ml001") {
      if (!store) {
        return NextResponse.json(
          { error: "store is required for ML001" },
          { status: 400 },
        );
      }
      count = await prisma.memberData.count({
        where: { storeName: store },
      });
    } else if (type === "pl001") {
      if (!store || isNaN(year) || isNaN(month)) {
        return NextResponse.json(
          { error: "store, year, month are required for PL001" },
          { status: 400 },
        );
      }
      count = await prisma.salesDetail.count({
        where: { year, month, storeName: store },
      });
    } else if (type === "ma002") {
      if (!store || isNaN(year) || isNaN(month)) {
        return NextResponse.json(
          { error: "store, year, month are required for MA002" },
          { status: 400 },
        );
      }
      count = await prisma.monthlySummary.count({
        where: { year, month, storeName: store },
      });
    } else if (type === "ps001") {
      if (!store || isNaN(year) || isNaN(month)) {
        return NextResponse.json(
          { error: "store, year, month are required for PS001" },
          { status: 400 },
        );
      }
      count = await prisma.productSales.count({
        where: { year, month, storeName: store },
      });
    } else if (type === "square_item") {
      if (!store || isNaN(year) || isNaN(month)) {
        return NextResponse.json(
          { error: "store, year, month are required for square_item" },
          { status: 400 },
        );
      }
      count = await prisma.squareItemSales.count({
        where: { year, month, storeName: store },
      });
    } else {
      return NextResponse.json(
        { error: "Invalid type. Use ml001, pl001, ma002, ps001, or square_item." },
        { status: 400 },
      );
    }

    return NextResponse.json({
      exists: count > 0,
      count,
    });
  } catch (error) {
    logError("Hacomono check error:", error);
    return NextResponse.json(
      {
        error: "Internal server error",
      },
      { status: 500 },
    );
  }
}

export async function POST(request: NextRequest) {
  try {
    const formData = await request.formData();
    const file = formData.get("file") as File | null;
    const type = formData.get("type") as string; // ml001, pl001, ma002, ps001
    const store = formData.get("store") as string;
    const year = parseInt(formData.get("year") as string, 10);
    const month = parseInt(formData.get("month") as string, 10);
    // dryRun: CSV を解析して検知した (年, 月) に対する既存レコード件数だけ返し、
    // DB への書き込みは行わない。アップロード前の上書き警告用。
    const dryRun = formData.get("dryRun") === "true";

    if (!file || !type) {
      return NextResponse.json(
        { error: "file and type are required" },
        { status: 400 },
      );
    }

    // 店舗スコープを厳密に検証（非adminは自店舗以外への書き込み禁止）
    const auth = await requireStoreUploadAccess(store);
    if (auth.error) return auth.error;
    const session = auth.session;

    const { validateUploadedFile } = await import("@/lib/upload-validation");
    const fileError = validateUploadedFile(file);
    if (fileError) {
      return NextResponse.json({ error: fileError }, { status: 400 });
    }

    const buffer = await file.arrayBuffer();
    const text = decodeFileBuffer(buffer);
    const allRows = parseCSV(text);

    if (allRows.length < 2) {
      return NextResponse.json(
        { error: "CSVにデータ行がありません" },
        { status: 400 },
      );
    }

    const header = allRows[0];
    const hmap = buildHeaderMap(header);
    const dataRows = allRows.slice(1);

    // ─── ML001: Member Data ───────────────────────────────────
    if (type === "ml001") {
      // store は formData が空でも、CSV の「所属店舗名」/「メンバー所属店舗名」から
      // 行ごとに取得できるため必須にしない。formData store は CSV側が空の行のみ
      // フォールバックとして使う。

      const colIdx = (name: string, fallback: number) =>
        hmap[name] !== undefined ? hmap[name] : fallback;

      const idxMemberId = colIdx("メンバーID", 0);
      const idxMemberName = colIdx("氏名", 2);
      const idxTrialDate = colIdx("無料体験会 受講日時", 37);
      const idxFirstTrial = colIdx("トライアル 初回受講日時", 38);
      const idxJoinDate = colIdx("入会日時", 39);
      const idxMemberStore = colIdx("メンバー所属店舗名", 44);
      const idxPlanName = colIdx("契約プラン名", 47);
      const idxCurrentStore = colIdx("所属店舗名", 49);
      const idxPlanEndDate = colIdx("プラン契約適用終了日", 52);
      const idxInitialPlan = colIdx("初回契約プラン", 55);
      const idxTenure = colIdx("在籍期間", 56);
      const idxPlanContractDate = colIdx("プラン契約日", 50);
      // 会員属性カラム（hacomono CSV にあれば取込、無ければ -1 で無視）
      const idxGender = (() => {
        const candidates = ["性別", "Gender", "ジェンダー"];
        for (const c of candidates) {
          const v = hmap[c];
          if (v !== undefined) return v;
        }
        return -1;
      })();
      const idxBirthdate = (() => {
        const candidates = ["生年月日", "誕生日", "Birthday", "Birth Date"];
        for (const c of candidates) {
          const v = hmap[c];
          if (v !== undefined) return v;
        }
        return -1;
      })();

      const now = new Date();
      const effectiveYear = isNaN(year) ? now.getFullYear() : year;
      const effectiveMonth = isNaN(month) ? now.getMonth() + 1 : month;
      const today = new Date();

      interface MemberRecord {
        year: number;
        month: number;
        storeName: string;
        memberId: string | null;
        memberName: string | null;
        planName: string | null;
        joinDate: string | null;
        tenure: string | null;
        isActive: number;
        isNew: number;
        hadTrial: number;
        planEndDate: string | null;
        trialDate: string | null;
        firstTrialDate: string | null;
        initialPlan: string | null;
        gender: string | null;
        birthdate: string | null;
        ageBucket: string | null;
      }

      const records: MemberRecord[] = [];

      for (const row of dataRows) {
        if (row.length < 10) continue;

        const planName = getCell(row, idxPlanName);
        if (!planName) continue;

        let storeFull = getCell(row, idxCurrentStore);
        if (!storeFull) storeFull = getCell(row, idxMemberStore);
        const storeShort = storeFull ? mapHacomonoStore(storeFull) : store;

        const trialDateStr = getCell(row, idxTrialDate);
        const firstTrialStr = getCell(row, idxFirstTrial);
        const joinDateStr = getCell(row, idxJoinDate);
        const planEndStr = getCell(row, idxPlanEndDate);
        const planContractDateStr = getCell(row, idxPlanContractDate);
        const tenure = getCell(row, idxTenure);
        const initialPlan = getCell(row, idxInitialPlan);

        const planEndDt = parseDateLoose(planEndStr);
        const planContractDt = parseDateLoose(planContractDateStr);
        const trialDt = parseDateLoose(trialDateStr);
        const firstTrialDt = parseDateLoose(firstTrialStr);

        const isSuspended = planName.includes("休会");
        const hasEnded = planEndDt !== null && planEndDt < today;
        const isActive = isSuspended || hasEnded ? 0 : 1;

        let isNew = 0;
        if (tenure === "1ヶ月目") {
          isNew = 1;
        } else if (
          isInMonth(planContractDt, effectiveYear, effectiveMonth)
        ) {
          isNew = 1;
        }

        let hadTrial = 0;
        if (
          isInMonth(trialDt, effectiveYear, effectiveMonth) ||
          isInMonth(firstTrialDt, effectiveYear, effectiveMonth)
        ) {
          hadTrial = 1;
        }

        // 属性カラム抽出（あれば）
        const genderRaw = idxGender >= 0 ? getCell(row, idxGender) : "";
        const birthdateRaw = idxBirthdate >= 0 ? getCell(row, idxBirthdate) : "";
        // 性別正規化
        const gender = genderRaw
          ? /^(男|男性|M|male)/i.test(genderRaw)
            ? "男性"
            : /^(女|女性|F|female)/i.test(genderRaw)
              ? "女性"
              : "その他"
          : null;
        // 年代算出: 生年月日（YYYY-MM-DD or YYYY/MM/DD）から
        let ageBucket: string | null = null;
        if (birthdateRaw) {
          const bd = parseDateLoose(birthdateRaw);
          if (bd) {
            const age = Math.floor(
              (today.getTime() - bd.getTime()) / (365.25 * 24 * 3600 * 1000),
            );
            if (age < 10) ageBucket = "9歳以下";
            else if (age < 20) ageBucket = "10代";
            else if (age < 30) ageBucket = "20代";
            else if (age < 40) ageBucket = "30代";
            else if (age < 50) ageBucket = "40代";
            else if (age < 60) ageBucket = "50代";
            else if (age < 70) ageBucket = "60代";
            else ageBucket = "70代以上";
          }
        }

        records.push({
          year: effectiveYear,
          month: effectiveMonth,
          storeName: storeShort,
          memberId: getCell(row, idxMemberId) || null,
          memberName: getCell(row, idxMemberName) || null,
          planName,
          joinDate: joinDateStr || null,
          tenure: tenure || null,
          isActive,
          isNew,
          hadTrial,
          planEndDate: planEndStr || null,
          trialDate: trialDateStr || null,
          firstTrialDate: firstTrialStr || null,
          initialPlan: initialPlan || null,
          gender,
          birthdate: birthdateRaw || null,
          ageBucket,
        });
      }

      // データ消失バグ修正: deleteMany のスコープは
      // 「CSVに実在する店舗」を対象にする（formData の store ではない）。
      // 例: ユーザがUIで「東日本橋」を選んだまま、原宿のML001をアップしても、
      // 東日本橋のデータは絶対に消さない。
      const affectedStores = Array.from(
        new Set(records.map((r) => r.storeName).filter((s): s is string => !!s)),
      );

      // 防御: storeName が空のレコードがあれば取込中断（誤データ混入防止）
      const emptyStoreCount = records.filter((r) => !r.storeName).length;
      if (emptyStoreCount > 0) {
        return NextResponse.json(
          {
            error: `店舗名が特定できないレコードが ${emptyStoreCount} 件あります。CSVの「所属店舗名」列を確認するか、画面上部の「対象店舗」を指定してください。`,
          },
          { status: 400 },
        );
      }

      // dryRun: CSVの実在店舗ごとの既存件数を返す
      if (dryRun) {
        let existingCount = 0;
        const perStore: Record<string, number> = {};
        for (const s of affectedStores) {
          const c = await prisma.memberData.count({ where: { storeName: s } });
          perStore[s] = c;
          existingCount += c;
        }
        return NextResponse.json({
          dryRun: true,
          type: "ml001",
          exists: existingCount > 0,
          existingCount,
          per_store: perStore,
          affected_stores: affectedStores,
          store,
          year: effectiveYear,
          month: effectiveMonth,
        });
      }
      // 会員マスタ方式（松尾さん②・2026-08）:
      // 店舗まるごと消す(旧: 1店舗=1スナップショット)のをやめ、アップロードに含まれる
      // 会員ID分だけを置換する。これにより「契約中」CSVと「退会済み」CSVを別々に
      // 取り込んで1つのマスタに合算でき、退会者も含めて入会日時ベースで数えられる。
      // 同一会員の既存行（旧スナップショット含む・年月問わず）は会員IDで消してから入れ直す。

      // ファイル内の (店舗,会員ID) 重複を排除（unique制約違反・二重計上を防ぐ）
      const dedupMap = new Map<string, (typeof records)[number]>();
      const noIdRecords: typeof records = [];
      for (const r of records) {
        if (!r.memberId) {
          noIdRecords.push(r);
          continue;
        }
        dedupMap.set(`${r.storeName} ${r.memberId}`, r);
      }
      const dedupRecords = [...dedupMap.values(), ...noIdRecords];

      const chunk = <T,>(arr: T[], size: number): T[][] => {
        const out: T[][] = [];
        for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
        return out;
      };

      await prisma.$transaction(async (tx) => {
        // 会員IDを店舗ごとにまとめ、既存の同一会員行を削除（店舗まるごとは消さない）
        const idsByStore = new Map<string, string[]>();
        for (const r of dedupRecords) {
          if (!r.memberId) continue;
          const arr = idsByStore.get(r.storeName) ?? [];
          arr.push(r.memberId);
          idsByStore.set(r.storeName, arr);
        }
        for (const [s, ids] of idsByStore) {
          for (const c of chunk(ids, 500)) {
            await tx.memberData.deleteMany({
              where: { storeName: s, memberId: { in: c } },
            });
          }
        }

        if (dedupRecords.length > 0) {
          for (const c of chunk(dedupRecords, 500)) {
            await tx.memberData.createMany({ data: c });
          }
        }

        await tx.uploadLog.create({
          data: {
            userId: session.userId,
            userName:
              session.displayName || session.storeName || "ユーザー",
            dataType: "hacomono_ml001",
            // ログは代表店舗1つを記録（複数あればカンマ区切り）
            storeName:
              affectedStores.length > 0 ? affectedStores.join(",") : store,
            year: effectiveYear,
            month: effectiveMonth,
            fileName: file.name,
            recordCount: dedupRecords.length,
          },
        });
      });

      return NextResponse.json({
        records: dedupRecords.length,
        type: "ml001",
        affected_stores: affectedStores,
      });
    }

    // ─── PL001: Sales Detail ──────────────────────────────────
    if (type === "pl001") {
      // PL001 は CSV の「精算日時」から年月を、「購入店舗」から店舗名を取得できる。
      // formData の store/year/month は CSV側が空の場合のフォールバックなので必須にしない。

      const getVal = (row: string[], colName: string): string => {
        const idx = hmap[colName];
        return idx !== undefined && idx < row.length ? row[idx].trim() : "";
      };
      const getIntVal = (row: string[], colName: string): number => {
        return safeInt(getVal(row, colName));
      };

      interface SalesRecord {
        year: number;
        month: number;
        storeName: string;
        saleId: string | null;
        saleDate: string | null;
        paymentMethod: string | null;
        description: string | null;
        category: string | null;
        amount: number;
        tax: number;
        discount: number;
      }

      // dryRun: 先頭データ行から年月を検知し、CSV内の実在店舗ごとに既存件数を返す
      if (dryRun) {
        let detYear: number | null = null;
        let detMonth: number | null = null;
        const detectedStoreSet = new Set<string>();
        for (const row of dataRows) {
          const saleDate = getVal(row, "精算日時");
          const storeFull = getVal(row, "購入店舗");
          if (storeFull) detectedStoreSet.add(mapHacomonoStore(storeFull));
          if (detYear === null && saleDate) {
            const dt = parseDateLoose(saleDate);
            if (dt) {
              detYear = dt.getFullYear();
              detMonth = dt.getMonth() + 1;
            }
          }
        }
        if (detectedStoreSet.size === 0) detectedStoreSet.add(store);
        const y = detYear ?? (isNaN(year) ? null : year);
        const m = detMonth ?? (isNaN(month) ? null : month);
        let existingCount = 0;
        const perStore: Record<string, number> = {};
        if (y !== null && m !== null) {
          for (const s of detectedStoreSet) {
            const c = await prisma.salesDetail.count({
              where: { year: y, month: m, storeName: s },
            });
            perStore[s] = c;
            existingCount += c;
          }
        }
        return NextResponse.json({
          dryRun: true,
          type: "pl001",
          exists: existingCount > 0,
          existingCount,
          per_store: perStore,
          affected_stores: Array.from(detectedStoreSet),
          store,
          year: y,
          month: m,
        });
      }

      const records: SalesRecord[] = [];
      let detectedYear: number | null = null;
      let detectedMonth: number | null = null;

      for (const row of dataRows) {
        if (row.length < 5) continue;

        const saleId = getVal(row, "売上ID");
        const saleDate = getVal(row, "精算日時");
        const storeFull = getVal(row, "購入店舗");
        const paymentMethod = getVal(row, "支払方法");
        const description = getVal(row, "摘要");
        const amount = getIntVal(row, "合計金額");
        const tax = getIntVal(row, "内税");
        const discount = getIntVal(row, "割引金額");

        const storeShort = storeFull
          ? mapHacomonoStore(storeFull)
          : store;

        // Auto-detect year/month from first row
        if (detectedYear === null && saleDate) {
          const dt = parseDateLoose(saleDate);
          if (dt) {
            detectedYear = dt.getFullYear();
            detectedMonth = dt.getMonth() + 1;
          }
        }

        // Simple category classification based on description
        // NOTE: 月会費/月額 を 入会金 より先に判定する。hacomono の新規入会行は
        // 「初月会費(日割) + 翌月分月会費 + 入会金 + 事務手数料 ...」が 1 行にまとまっており、
        // 「入会」で先にマッチさせると月会費分まで入会金カテゴリに吸収され、客単価実績が過少になる。
        // また「入会」→「入会金」と厳密化し、プロモ名等の誤マッチを防ぐ。
        let category: string | null = null;
        if (description) {
          if (description.includes("パーソナル")) category = "パーソナル";
          else if (description.includes("体験")) category = "体験";
          else if (description.includes("月会費") || description.includes("月額"))
            category = "月会費";
          else if (description.includes("入会金")) category = "入会金";
          else if (description.includes("スポット")) category = "スポット";
          else if (description.includes("ロッカー")) category = "ロッカー";
          else if (description.includes("オプション")) category = "オプション";
          else if (description.includes("クーポン") || description.includes("割引"))
            category = "クーポン/割引";
          else category = "その他";
        }

        records.push({
          year: detectedYear || year,
          month: detectedMonth || month,
          storeName: storeShort,
          saleId: saleId || null,
          saleDate: saleDate || null,
          paymentMethod: paymentMethod || null,
          description: description || null,
          category,
          amount,
          tax,
          discount,
        });
      }

      const saveYear = detectedYear || year;
      const saveMonth = detectedMonth || month;

      if (isNaN(saveYear) || isNaN(saveMonth)) {
        return NextResponse.json(
          {
            error:
              "年月が特定できません。CSVに「精算日時」列があるか、画面上部の対象年月を指定してください。",
          },
          { status: 400 },
        );
      }

      // Override year/month on all records
      for (const r of records) {
        r.year = saveYear;
        r.month = saveMonth;
      }

      // 防御: storeName 空のレコードがあれば中断
      const emptyStoreCount = records.filter((r) => !r.storeName).length;
      if (emptyStoreCount > 0) {
        return NextResponse.json(
          {
            error: `店舗名が特定できないレコードが ${emptyStoreCount} 件あります。CSVの「購入店舗」列を確認するか、画面上部の「対象店舗」を指定してください。`,
          },
          { status: 400 },
        );
      }

      // データ消失バグ修正: deleteMany は CSV 実在店舗ベース
      const affectedStores = Array.from(
        new Set(records.map((r) => r.storeName).filter((s): s is string => !!s)),
      );
      await prisma.$transaction(async (tx) => {
        for (const s of affectedStores) {
          await tx.salesDetail.deleteMany({
            where: { year: saveYear, month: saveMonth, storeName: s },
          });
        }

        if (records.length > 0) {
          await tx.salesDetail.createMany({ data: records });
        }

        await tx.uploadLog.create({
          data: {
            userId: session.userId,
            userName:
              session.displayName || session.storeName || "ユーザー",
            dataType: "hacomono_pl001",
            storeName:
              affectedStores.length > 0 ? affectedStores.join(",") : store,
            year: saveYear,
            month: saveMonth,
            fileName: file.name,
            recordCount: records.length,
          },
        });
      });

      return NextResponse.json({
        records: records.length,
        type: "pl001",
        year: saveYear,
        month: saveMonth,
      });
    }

    // ─── MA002: Monthly Summary ───────────────────────────────
    if (type === "ma002") {
      if (!store) {
        return NextResponse.json(
          { error: "store is required for MA002" },
          { status: 400 },
        );
      }

      const getVal = (row: string[], colName: string): string => {
        const idx = hmap[colName];
        return idx !== undefined && idx < row.length ? row[idx].trim() : "";
      };
      const getIntVal = (row: string[], colName: string): number => {
        return safeInt(getVal(row, colName));
      };

      interface SummaryRecord {
        year: number;
        month: number;
        storeName: string;
        totalMembers: number;
        planSubscribers: number;
        planSubscribers1st: number;
        newRegistrations: number;
        newPlanApplications: number;
        newPlanSignups: number;
        planChanges: number;
        suspensions: number;
        cancellations: number;
        cancellationRate: string;
      }

      // dryRun: 対象年月 列から (年, 月) を抽出し、既存件数を合計して返す
      if (dryRun) {
        const periods = new Set<string>();
        for (const row of dataRows) {
          if (row.length < 3) continue;
          const targetYm = getVal(row, "対象年月");
          if (targetYm.length === 6) {
            const y = parseInt(targetYm.slice(0, 4), 10);
            const m = parseInt(targetYm.slice(4, 6), 10);
            if (!isNaN(y) && !isNaN(m)) periods.add(`${y}-${m}`);
          }
        }
        let existingCount = 0;
        let firstY: number | null = null;
        let firstM: number | null = null;
        for (const key of periods) {
          const [y, m] = key.split("-").map(Number);
          if (firstY === null) {
            firstY = y;
            firstM = m;
          }
          existingCount += await prisma.monthlySummary.count({
            where: { year: y, month: m, storeName: store },
          });
        }
        return NextResponse.json({
          dryRun: true,
          type: "ma002",
          exists: existingCount > 0,
          existingCount,
          store,
          year: firstY,
          month: firstM,
          periodCount: periods.size,
        });
      }

      const records: SummaryRecord[] = [];

      for (const row of dataRows) {
        if (row.length < 3) continue;

        // Try to detect year/month from 対象年月 column
        const targetYm = getVal(row, "対象年月");
        let rowYear = year;
        let rowMonth = month;
        if (targetYm.length === 6) {
          const y = parseInt(targetYm.slice(0, 4), 10);
          const m = parseInt(targetYm.slice(4, 6), 10);
          if (!isNaN(y) && !isNaN(m)) {
            rowYear = y;
            rowMonth = m;
          }
        }

        // NOTE: hacomono の MA002 CSV 列名が途中で変更されているため、
        // 旧名（店舗在籍〜 / プラン新規入会数）でも拾えるようフォールバックを入れる。
        const totalMembers =
          getIntVal(row, "店舗全体会員数") || getIntVal(row, "店舗在籍会員数");
        const newRegistrations =
          getIntVal(row, "店舗全体新規会員登録数") ||
          getIntVal(row, "店舗在籍新規会員登録数");
        const newPlanSignups =
          getIntVal(row, "プラン新規契約数") || getIntVal(row, "プラン新規入会数");

        records.push({
          year: rowYear,
          month: rowMonth,
          storeName: store,
          totalMembers,
          planSubscribers: getIntVal(row, "プラン契約者数"),
          planSubscribers1st: getIntVal(row, "プラン契約者数 (1日時点)"),
          newRegistrations,
          newPlanApplications: getIntVal(row, "プラン新規申込数"),
          newPlanSignups,
          planChanges: getIntVal(row, "プラン変更数"),
          suspensions: getIntVal(row, "休会数"),
          cancellations: getIntVal(row, "退会数"),
          cancellationRate: getVal(row, "退会率"),
        });
      }

      await prisma.$transaction(async (tx) => {
        // Delete existing summaries for this store and these year/month combos
        for (const rec of records) {
          await tx.monthlySummary.deleteMany({
            where: {
              year: rec.year,
              month: rec.month,
              storeName: store,
            },
          });
        }

        if (records.length > 0) {
          await tx.monthlySummary.createMany({ data: records });
        }

        await tx.uploadLog.create({
          data: {
            userId: session.userId,
            userName:
              session.displayName || session.storeName || "ユーザー",
            dataType: "hacomono_ma002",
            storeName: store,
            year: records[0]?.year || year,
            month: records[0]?.month || month,
            fileName: file.name,
            recordCount: records.length,
          },
        });
      });

      return NextResponse.json({
        records: records.length,
        type: "ma002",
      });
    }

    // ─── PS001: Product Sales (商品別売上) ───────────────────
    if (type === "ps001") {
      if (!store || isNaN(year) || isNaN(month)) {
        return NextResponse.json(
          { error: "store, year, month are required for PS001" },
          { status: 400 },
        );
      }

      const getVal = (row: string[], colName: string): string => {
        const idx = hmap[colName];
        return idx !== undefined && idx < row.length ? row[idx].trim() : "";
      };
      const getIntVal = (row: string[], colName: string): number => {
        return safeInt(getVal(row, colName));
      };

      interface ProductRecord {
        year: number;
        month: number;
        storeName: string;
        productCode: string;
        productName: string;
        totalCount: number;
        saleCount: number;
        refundCount: number;
        couponCount: number;
        totalAmount: number;
      }

      if (dryRun) {
        const existingCount = await prisma.productSales.count({
          where: { year, month, storeName: store },
        });
        return NextResponse.json({
          dryRun: true,
          type: "ps001",
          exists: existingCount > 0,
          existingCount,
          store,
          year,
          month,
        });
      }

      const records: ProductRecord[] = [];
      for (const row of dataRows) {
        if (row.length < 2) continue;
        const productCode = getVal(row, "商品コード");
        const productName = getVal(row, "商品名");
        if (!productCode || !productName) continue;

        records.push({
          year,
          month,
          storeName: store,
          productCode,
          productName,
          totalCount: getIntVal(row, "[総売上]件数"),
          saleCount: getIntVal(row, "[売上]件数"),
          refundCount: getIntVal(row, "[払い戻し・取り消し]件数"),
          couponCount: getIntVal(row, "クーポン使用件数"),
          totalAmount: getIntVal(row, "総売上金額"),
        });
      }

      await prisma.$transaction(async (tx) => {
        await tx.productSales.deleteMany({
          where: { year, month, storeName: store },
        });
        if (records.length > 0) {
          await tx.productSales.createMany({ data: records });
        }
        await tx.uploadLog.create({
          data: {
            userId: session.userId,
            userName:
              session.displayName || session.storeName || "ユーザー",
            dataType: "hacomono_ps001",
            storeName: store,
            year,
            month,
            fileName: file.name,
            recordCount: records.length,
          },
        });
      });

      return NextResponse.json({
        records: records.length,
        type: "ps001",
        year,
        month,
      });
    }

    // ─── Square Item Sales (Square POS アイテム別売上) ───────
    if (type === "square_item") {
      if (!store || isNaN(year) || isNaN(month)) {
        return NextResponse.json(
          { error: "store, year, month are required for square_item" },
          { status: 400 },
        );
      }

      // 列名は Square CSV の言語/書式揺れに対応するため、候補を「完全一致→部分一致」で解決する。
      // Square は「総売上」ではなく「総売上高」「総売上額」等の表記になることがあり、
      // 完全一致だけだと金額列を拾えず 0 になってしまうため、部分一致でも拾う。
      const headerNames = Object.keys(hmap);
      const resolveIdx = (candidates: string[]): number | undefined => {
        for (const c of candidates) {
          if (hmap[c] !== undefined) return hmap[c];
        }
        for (const c of candidates) {
          const hit = headerNames.find((n) => n.includes(c));
          if (hit !== undefined) return hmap[hit];
        }
        return undefined;
      };
      const pickCol = (row: string[], candidates: string[]): string => {
        const idx = resolveIdx(candidates);
        return idx !== undefined && idx < row.length ? row[idx].trim() : "";
      };
      const pickIntCol = (row: string[], candidates: string[]): number => {
        const idx = resolveIdx(candidates);
        return idx !== undefined ? safeInt(getCell(row, idx)) : 0;
      };

      const ITEM_COLS = ["アイテム", "アイテム名", "商品名", "Item", "Item Name"];
      const VARIATION_COLS = ["商品バリエーション", "バリエーション", "Variation", "オプション"];
      const CATEGORY_COLS = ["商品カテゴリ", "カテゴリ", "カテゴリー", "Category"];
      const QTY_COLS = ["販売商品数", "数量", "販売数", "Qty", "Quantity", "件数"];
      const GROSS_COLS = ["総売上", "売上", "Gross Sales", "Gross Sales (¥)"];
      const NET_COLS = ["純売上", "ネット売上", "Net Sales", "Net Sales (¥)"];
      const DISCOUNT_COLS = ["割引", "割引額", "Discounts"];
      const REFUND_COLS = ["払戻し", "払い戻し", "返金", "Refunds"];

      if (dryRun) {
        const existingCount = await prisma.squareItemSales.count({
          where: { year, month, storeName: store },
        });
        return NextResponse.json({
          dryRun: true,
          type: "square_item",
          exists: existingCount > 0,
          existingCount,
          store,
          year,
          month,
        });
      }

      interface SquareItemRecord {
        year: number;
        month: number;
        storeName: string;
        itemName: string;
        variation: string;
        categoryRaw: string;
        classification: string;
        quantity: number;
        grossSales: number;
        netSales: number;
        discounts: number;
        refunds: number;
      }

      // 同一 (item, variation) で複数行ある場合は集約する
      const aggregated = new Map<string, SquareItemRecord>();
      for (const row of dataRows) {
        if (row.length < 2) continue;
        const itemName = pickCol(row, ITEM_COLS);
        if (!itemName) continue;
        const variation = pickCol(row, VARIATION_COLS);
        const categoryRaw = pickCol(row, CATEGORY_COLS);
        const quantity = pickIntCol(row, QTY_COLS);
        const grossSales = pickIntCol(row, GROSS_COLS);
        const netSales = pickIntCol(row, NET_COLS) || grossSales;
        const discounts = pickIntCol(row, DISCOUNT_COLS);
        const refunds = pickIntCol(row, REFUND_COLS);
        const classification = classifySquareItem(itemName, categoryRaw);

        const key = `${itemName}__${variation}`;
        const existing = aggregated.get(key);
        if (existing) {
          existing.quantity += quantity;
          existing.grossSales += grossSales;
          existing.netSales += netSales;
          existing.discounts += discounts;
          existing.refunds += refunds;
          // カテゴリは初出のものを優先しつつ、空なら更新
          if (!existing.categoryRaw && categoryRaw) {
            existing.categoryRaw = categoryRaw;
            existing.classification = classifySquareItem(itemName, categoryRaw);
          }
        } else {
          aggregated.set(key, {
            year,
            month,
            storeName: store,
            itemName,
            variation,
            categoryRaw,
            classification,
            quantity,
            grossSales,
            netSales,
            discounts,
            refunds,
          });
        }
      }

      const records = Array.from(aggregated.values());

      // 物販売上サマリ: ダッシュボードの「物販」は square_sales.gross_sales を参照するため、
      // Square アイテム別売上のうち「物販」分類ぶんを店舗・月単位で集計して square_sales に反映する。
      // （square-classify.ts の設計どおり。パーソナルは hacomono を正とするため物販のみ集計）
      const buppan = records.filter((r) => r.classification === "物販");
      const buppanGross = buppan.reduce((s, r) => s + r.grossSales, 0);
      const buppanNet = buppan.reduce((s, r) => s + r.netSales, 0);
      const buppanQty = buppan.reduce((s, r) => s + r.quantity, 0);

      await prisma.$transaction(
        async (tx) => {
          await tx.squareItemSales.deleteMany({
            where: { year, month, storeName: store },
          });
          if (records.length > 0) {
            await tx.squareItemSales.createMany({ data: records });
          }
          // 物販サマリを作り直す（店舗・月スコープ）。物販が0件でも既存サマリは消す。
          await tx.squareSales.deleteMany({
            where: { year, month, storeName: store },
          });
          if (buppan.length > 0) {
            await tx.squareSales.create({
              data: {
                year,
                month,
                storeName: store,
                grossSales: buppanGross,
                netSales: buppanNet,
                fees: 0,
                transactionCount: buppanQty,
              },
            });
          }
          await tx.uploadLog.create({
            data: {
              userId: session.userId,
              userName:
                session.displayName || session.storeName || "ユーザー",
              dataType: "square_item",
              storeName: store,
              year,
              month,
              fileName: file.name,
              recordCount: records.length,
            },
          });
        },
        { maxWait: 10_000, timeout: 60_000 },
      );

      return NextResponse.json({
        records: records.length,
        type: "square_item",
        buppanGross,
        year,
        month,
      });
    }

    return NextResponse.json(
      { error: "Invalid type. Use ml001, pl001, ma002, ps001, or square_item." },
      { status: 400 },
    );
  } catch (error) {
    logError("Hacomono upload error:", error);
    return NextResponse.json(
      {
        error: "Internal server error",
      },
      { status: 500 },
    );
  }
}
