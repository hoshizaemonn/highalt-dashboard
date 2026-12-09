"use client";

import { useState, useEffect } from "react";
import BudgetIndicator from "./BudgetIndicator";
import { formatTrialJoinRate } from "@/lib/trial-join-rate";
import {
  COLORS,
  PIE_COLORS,
  numFormat,
  KPICard,
  SectionTitle,
  DashboardData,
  ResponsiveContainer,
  PieChart,
  Pie,
  Cell,
  Tooltip,
} from "./shared";

// ─── Plan Breakdown Pie Chart (monthly) ─────────────────

export interface PlanBreakdownPieProps {
  year: number;
  month: number;
  store: string;
}

export function PlanBreakdownPie({
  year,
  month,
  store,
}: PlanBreakdownPieProps) {
  const [plans, setPlans] = useState<{ name: string; count: number }[] | null>(null);

  useEffect(() => {
    const params = new URLSearchParams({
      year: String(year),
      month: String(month),
      store,
    });
    fetch(`/api/dashboard/plan-breakdown?${params}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (data?.plans && data.plans.length > 0) {
          setPlans(data.plans.filter((p: { count: number }) => p.count > 0));
        } else {
          setPlans(null);
        }
      })
      .catch(() => setPlans(null));
  }, [year, month, store]);

  if (!plans || plans.length === 0) return null;

  const total = plans.reduce((s, p) => s + p.count, 0);

  return (
    <>
      <SectionTitle>プラン別会員数</SectionTitle>
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <div className="bg-white rounded-lg border shadow-sm p-4">
          {/*
           * プラン名が長く、ラベル/下部Legendを出すと重なる・見切れる問題が出ていたため、
           * 円グラフ側はホバーで件数を見せるだけにし、凡例は右パネルに集約。
           * 各スライスに件数（数値のみ）をオーバーレイで表示する。
           */}
          <ResponsiveContainer width="100%" height={300}>
            <PieChart>
              <Pie
                data={plans}
                dataKey="count"
                nameKey="name"
                cx="50%"
                cy="50%"
                outerRadius={110}
                paddingAngle={1}
                isAnimationActive={false}
                label={({ value, percent }) => {
                  // 全体の3%未満のスライスはラベル無し（重なり防止）
                  if (!percent || percent < 0.03) return "";
                  return String(value);
                }}
                labelLine={false}
              >
                {plans.map((_, i) => (
                  <Cell key={i} fill={PIE_COLORS[i % PIE_COLORS.length]} />
                ))}
              </Pie>
              <Tooltip
                formatter={(value, name) => [
                  `${Number(value)}人（${((Number(value) / total) * 100).toFixed(1)}%）`,
                  String(name),
                ]}
              />
            </PieChart>
          </ResponsiveContainer>
        </div>
        <div className="bg-white rounded-lg border shadow-sm p-4">
          <p className="text-sm font-medium text-gray-600 mb-3">
            合計: {total}人
          </p>
          <div className="space-y-1.5 max-h-[280px] overflow-y-auto">
            {plans.map((p, i) => (
              <div key={p.name} className="flex items-center gap-2 text-sm">
                <span
                  className="w-3 h-3 rounded-full shrink-0"
                  style={{ backgroundColor: PIE_COLORS[i % PIE_COLORS.length] }}
                />
                <span className="flex-1 truncate">{p.name}</span>
                <span className="font-medium">{p.count}人</span>
                <span className="text-gray-400 text-xs w-12 text-right">
                  {((p.count / total) * 100).toFixed(1)}%
                </span>
              </div>
            ))}
          </div>
        </div>
      </div>
    </>
  );
}

// ─── Editable Member Section (MA002) ─────────────────────

interface MemberFields {
  total_members: number;
  plan_subscribers: number;
  new_plan_signups: number;
  cancellations: number;
  suspensions: number;
  cancellation_rate: string;
  plan_changes: number;
}

export interface EditableMemberSectionProps {
  data: DashboardData["member"];
  budget?: Record<string, number>;
  isAllStores: boolean;
  year: number;
  month: number;
  store: string;
  onSaved: () => void;
  canEdit?: boolean;
}

export function EditableMemberSection({
  data,
  budget,
  isAllStores,
  year,
  month,
  store,
  onSaved,
  canEdit = false,
}: EditableMemberSectionProps) {
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [fields, setFields] = useState<MemberFields>({
    total_members: 0,
    plan_subscribers: 0,
    new_plan_signups: 0,
    cancellations: 0,
    suspensions: 0,
    cancellation_rate: "",
    plan_changes: 0,
  });

  useEffect(() => {
    if (data) {
      setFields({
        total_members: data.total_members,
        plan_subscribers: data.plan_subscribers,
        new_plan_signups: data.new_plan_signups,
        cancellations: data.cancellations,
        suspensions: data.suspensions,
        cancellation_rate: data.cancellation_rate,
        plan_changes: data.plan_changes,
      });
    }
  }, [data]);

  const handleSave = async () => {
    setSaving(true);
    try {
      const res = await fetch("/api/dashboard/member-summary", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          year,
          month,
          storeName: store,
          fields,
        }),
      });
      if (!res.ok) throw new Error("保存に失敗しました");
      setEditing(false);
      onSaved();
    } catch {
      alert("保存に失敗しました");
    } finally {
      setSaving(false);
    }
  };

  const budgetKeys: Partial<Record<keyof MemberFields, string[]>> = {
    plan_subscribers: ["有効在籍数"],
    new_plan_signups: ["新規入会数", "新規入会"],
    cancellations: ["退会数", "退会"],
    suspensions: ["休会数", "休会"],
    cancellation_rate: ["退会率"],
  };
  const memberBudget = (key: keyof MemberFields) => {
    const keys = budgetKeys[key];
    if (!budget || !keys) return undefined;
    const raw = data?.[key];
    const actual = raw === undefined || raw === "" ? null : Number(String(raw).replace(/[%％,\s]/g, ""));
    return {
      amount: keys.map(k => budget[k]).find(v => v !== undefined) ?? null,
      actual: actual !== null && Number.isFinite(actual) ? actual : null,
      unit: key === "cancellation_rate" ? "%" as const : "人" as const,
      lowerIsBetter: ["cancellations", "suspensions", "cancellation_rate"].includes(key),
    };
  };

  const setField = (key: keyof MemberFields, value: string) => {
    setFields((prev) => ({
      ...prev,
      [key]: key === "cancellation_rate" ? value : (parseInt(value, 10) || 0),
    }));
  };

  function EditableKPI({
    title,
    fieldKey,
    color,
    isRate,
  }: {
    title: string;
    fieldKey: keyof MemberFields;
    color: string;
    isRate?: boolean;
  }) {
    const val = fields[fieldKey];
    if (!editing) {
      return (
        <KPICard
          title={title}
          budget={memberBudget(fieldKey)}
          value={isRate ? (String(val) || "-") : `${numFormat.format(Number(val))}人`}
          color={color}
        />
      );
    }
    return (
      <div className="bg-white rounded-lg border shadow-sm p-4 ring-2 ring-blue-200">
        <p className="text-xs text-gray-500 font-medium">{title}</p>
        <input
          type={isRate ? "text" : "number"}
          value={String(val)}
          onChange={(e) => setField(fieldKey, e.target.value)}
          className="text-xl font-bold mt-1 w-full border-b-2 border-blue-300 outline-none bg-transparent"
          style={{ color }}
        />
      </div>
    );
  }

  // When in "全体" mode and no editing, show read-only
  if (isAllStores) {
    // 入会率 = 新規入会数 ÷ 体験者数（山本様依頼: 全体・月次表示でも見たい）。
    // data.new_plan_signups / data.trial_count は全店舗合算済みの値
    // （dashboard/route.ts 側で 全体ビュー時は複数店舗を合算する仕様）。
    const allTrialCount = data?.trial_count ?? 0;
    const allSignupRate =
      allTrialCount > 0
        ? `${(((data?.new_plan_signups ?? 0) / allTrialCount) * 100).toFixed(1)}%`
        : "-";
    return (
      <>
        <SectionTitle>会員情報 (MA002)</SectionTitle>
        <p className="text-xs text-gray-500 mb-3">{data?.plan_filter_note}</p>
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
          <KPICard
            title="在籍会員数"
            budget={budget ? { amount: budget["在籍会員数"] ?? null, actual: data?.total_members ?? null, unit: "人" } : undefined}
            value={data ? `${numFormat.format(data.total_members)}人` : "-"}
            color={COLORS.blue}
          />
          <KPICard
            title="入会率"
            value={allSignupRate}
            color={COLORS.green}
            help="全店舗合算の新規入会数 ÷ 体験者数。"
          />
          <KPICard
            title="体験入会率"
            value={formatTrialJoinRate({
              sheetCount: data?.trial_sheet_count ?? 0,
              joinedCount: data?.trial_sheet_joined_count ?? 0,
            })}
            color={COLORS.teal}
            help="全店舗合算。体験シートの体験者のうち、入会した人（即日入会＋後日入会）の割合。体験シートの件数が分母で、検討中・入会しないは入会に数えません。体験シートがない月は「-」。新規入会数（hacomonoの入会日時ベース）÷体験者数の「入会率」とは別の指標です。"
          />
        </div>
        {/* 入退会状況（全店舗合算）。店舗別表示にはあるが全体表示で出ていなかった
            （山本さん指摘 2026-12-09: 全体にすると退会数が見えない）。値は API 側で全店舗を合算済み。 */}
        <div className="bg-white rounded-lg border shadow-sm overflow-hidden mt-3">
          <p className="text-xs font-medium text-gray-500 px-4 py-2 bg-gray-50 border-b">入退会状況（全店舗合計）</p>
          {([
            { title: "新規入会数", fieldKey: "new_plan_signups" as const, color: COLORS.green },
            { title: "退会数", fieldKey: "cancellations" as const, color: COLORS.red },
            { title: "休会数", fieldKey: "suspensions" as const, color: COLORS.gray },
          ]).map(({ title, fieldKey, color }) => (
            <div key={fieldKey} className="flex items-center justify-between px-4 py-3 border-b last:border-0">
              <span className="text-sm text-gray-600">{title}</span>
              <div className="min-w-28 text-right">
                <span className="text-xl font-bold" style={{ color }}>
                  {data ? numFormat.format(Number(data[fieldKey] ?? 0)) : "-"}
                  <span className="text-sm font-normal text-gray-500 ml-1">人</span>
                </span>
                {memberBudget(fieldKey) && <BudgetIndicator {...memberBudget(fieldKey)!} />}
              </div>
            </div>
          ))}
        </div>
      </>
    );
  }

  const memberMovementRows = [
    { title: "新規入会数", fieldKey: "new_plan_signups" as const, color: COLORS.green },
    { title: "退会数", fieldKey: "cancellations" as const, color: COLORS.red },
    { title: "休会数", fieldKey: "suspensions" as const, color: COLORS.gray },
  ];

  return (
    <>
      <div className="flex items-center gap-3 mt-8 mb-3">
        <h2 className="text-lg font-bold text-gray-700">会員情報 (MA002)</h2>
        {canEdit && (!editing ? (
          <button
            onClick={() => setEditing(true)}
            className="text-xs bg-white border rounded px-3 py-1 hover:bg-gray-50 text-gray-600"
          >
            修正
          </button>
        ) : (
          <div className="flex gap-2">
            <button
              onClick={handleSave}
              disabled={saving}
              className="text-xs bg-blue-600 text-white rounded px-3 py-1 hover:bg-blue-700 disabled:opacity-50"
            >
              {saving ? "保存中..." : "保存"}
            </button>
            <button
              onClick={() => {
                setEditing(false);
                if (data) {
                  setFields({
                    total_members: data.total_members,
                    plan_subscribers: data.plan_subscribers,
                    new_plan_signups: data.new_plan_signups,
                    cancellations: data.cancellations,
                    suspensions: data.suspensions,
                    cancellation_rate: data.cancellation_rate,
                    plan_changes: data.plan_changes,
                  });
                }
              }}
              className="text-xs bg-white border rounded px-3 py-1 hover:bg-gray-50 text-gray-600"
            >
              キャンセル
            </button>
          </div>
        ))}
      </div>

      <p className="text-xs text-gray-500 mb-3">{data?.plan_filter_note}</p>
      {/* Summary metrics row */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        <EditableKPI title="プラン契約者数" fieldKey="plan_subscribers" color={COLORS.blue} />
        <EditableKPI title="退会率" fieldKey="cancellation_rate" color={COLORS.red} isRate />
        <EditableKPI title="プラン変更" fieldKey="plan_changes" color={COLORS.orange} />
        <KPICard
          title="入会率"
          value={
            (data?.trial_count ?? 0) > 0
              ? `${((fields.new_plan_signups / data!.trial_count!) * 100).toFixed(1)}%`
              : "-"
          }
          color={COLORS.green}
          help="新規入会数 ÷ 体験者数。体験者数は下部「体験者数」欄の値（自動算出または手動入力）を使用。"
        />
        <KPICard
          title="体験入会率"
          value={formatTrialJoinRate({
            sheetCount: data?.trial_sheet_count ?? 0,
            joinedCount: data?.trial_sheet_joined_count ?? 0,
          })}
          color={COLORS.teal}
          help="体験シートの体験者のうち、入会した人（即日入会＋後日入会）の割合。体験シートの件数が分母で、検討中・入会しないは入会に数えません。体験シートがない月は「-」。新規入会数（hacomonoの入会日時ベース）÷体験者数の「入会率」とは別の指標です。"
        />
      </div>

      {/* 新規入会 / 退会 / 休会 — each displayed separately to clarify scale differences */}
      <div className="bg-white rounded-lg border shadow-sm overflow-hidden mt-3">
        <p className="text-xs font-medium text-gray-500 px-4 py-2 bg-gray-50 border-b">入退会状況</p>
        {memberMovementRows.map(({ title, fieldKey, color }) => (
          <div key={fieldKey} className="flex items-center justify-between px-4 py-3 border-b last:border-0">
            <span className="text-sm text-gray-600">{title}</span>
            {editing ? (
              <input
                type="number"
                value={String(fields[fieldKey])}
                onChange={(e) => setField(fieldKey, e.target.value)}
                className="text-xl font-bold w-24 text-right border-b-2 border-blue-300 outline-none bg-transparent"
                style={{ color }}
              />
            ) : (
              <div className="min-w-28 text-right">
                <span className="text-xl font-bold" style={{ color }}>
                  {numFormat.format(Number(fields[fieldKey]))}
                  <span className="text-sm font-normal text-gray-500 ml-1">人</span>
                </span>
                {memberBudget(fieldKey) && <BudgetIndicator {...memberBudget(fieldKey)!} />}
              </div>
            )}
          </div>
        ))}
      </div>
      <p className="text-[11px] text-gray-400 mt-1 leading-relaxed">
        ※新規入会数は、体験シートがある店舗・月は体験シートの入会（即日＋後日）を使います。体験シートが無い店舗・月は、メンバー一覧(ML001)を取り込んだ月は「入会日時」基準で集計しています（未取込の月は従来のプラン契約数ベース）。各月末にML001を取り込むと入会日時基準で正確に積み上がります。
      </p>
    </>
  );
}
