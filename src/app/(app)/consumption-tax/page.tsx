"use client";

/**
 * 消費税の試算。
 *
 * 金額は、その年の仕訳を税区分ごとに集計して出す (src/lib/consumption-tax.ts)。
 * 以前は、確定申告データがある年は「売上の合計・経費の合計」をそのまま課税売上・課税仕入として
 * 計算していて、税率も 10% だけ・2 割特例は本則課税と同じ計算だった。
 *
 * 課税方式・中間納付は年ごとに覚える (課税方式は選ぶとすぐ保存)。金額を手で変えた時は「試算」として扱い、保存しない。
 *
 * 簡易課税で売上が 2 種類以上の事業にまたがる時は、売上の科目ごとに事業区分を決める (これも年ごとに覚える)。
 * 事業区分ごとの売上・消費税額と、使える計算 (原則計算・75% の特例計算) を、付表 5-3 と同じ並びで出す。
 */

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  ASSET_SALE_KUBUN,
  BUSINESS_KUBUNS,
  SIMPLIFIED_BUSINESS_TYPES,
  aggregateConsumption,
  aggregateNotes,
  businessKubunOf,
  businessTypeOf,
  computeConsumptionTax,
  inputFromAggregate,
  interimLocalOf,
  loadConsumptionChoice,
  loadConsumptionInterim,
  methodOfChoice,
  saveConsumptionChoice,
  saveConsumptionInterim,
  scaleSalesByKubun,
  simplifiedOptionLabel,
  specialRuleFor,
  type BusinessKubun,
  type ConsumptionInterim,
  type ConsumptionAggregate,
  type ConsumptionChoice,
  type ConsumptionChoiceType,
  type ConsumptionMethod,
  type ConsumptionNote,
  type ConsumptionTaxResult,
  type RateAmounts,
  type SimplifiedBusinessType,
} from "@/lib/consumption-tax";
import { DEFAULT_ACCOUNT_DIRECTORY, loadAccountDirectory, type AccountDirectory } from "@/lib/accounts";
import { todayLocal } from "@/lib/date-utils";
import { listInvoiceReviewRows } from "@/lib/invoice-review";
import { toast } from "@/lib/toast";

interface Loaded {
  year: number;
  agg: ConsumptionAggregate;
  choice: ConsumptionChoice;
  /** 中間納付額。読めなかった時は null (0 円として計算し、保存はさせない) */
  interim: ConsumptionInterim | null;
  /** 登録番号が見当たらない 1 万円以上の領収書の仕訳 (帳簿の見直し → インボイス)。数えられない時は null */
  invoiceReview: { count: number; total: number } | null;
  /** 科目の名前 (売上の科目ごとの事業区分に出す) */
  accounts: AccountDirectory;
}

/** 手で入れた金額 (税込)。試算用で、保存しない */
interface ManualAmounts {
  sales: RateAmounts;
  purchases: RateAmounts;
}

const nativeSelect =
  "h-8 max-w-full rounded-lg border border-input bg-transparent px-2 text-sm outline-none focus-visible:border-ring dark:bg-input/30";

const yen = (n: number) => `${n < 0 ? "−" : ""}${Math.abs(n).toLocaleString("ja-JP")} 円`;

/** 1〜3 月は前の年分 (申告の時期)、4 月からはその年分を最初に出す */
function yearChoices(): { initial: number; years: number[] } {
  const today = todayLocal();
  const thisYear = Number(today.slice(0, 4));
  const month = Number(today.slice(5, 7));
  return {
    initial: month <= 3 ? thisYear - 1 : thisYear,
    years: Array.from({ length: 6 }, (_, i) => thisYear - i),
  };
}

function totalLabel(r: ConsumptionTaxResult): string {
  return r.total < 0 ? "還付される消費税" : "納める消費税";
}

export default function ConsumptionTaxPage() {
  const [{ initial, years }] = useState(yearChoices);
  const [year, setYear] = useState(initial);
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [manual, setManual] = useState<ManualAmounts | null>(null);
  const [saving, setSaving] = useState(false);
  // 中間納付の、入力中の値 (保存した値は loaded.interim)
  const [interimDraft, setInterimDraft] = useState<{ year: number; national: string; local: string } | null>(null);
  const [savingInterim, setSavingInterim] = useState(false);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const [agg, choice, interim, invoiceRows, accounts] = await Promise.all([
          aggregateConsumption(year),
          loadConsumptionChoice(year),
          loadConsumptionInterim(year).catch(() => null),
          listInvoiceReviewRows(year).catch(() => null),
          loadAccountDirectory().catch(() => DEFAULT_ACCOUNT_DIRECTORY),
        ]);
        if (cancelled) return;
        const invoiceReview = invoiceRows
          ? { count: invoiceRows.length, total: invoiceRows.reduce((t, r) => t + r.amount, 0) }
          : null;
        setLoaded({ year, agg, choice, interim, invoiceReview, accounts });
        setManual(null);
        setLoadError(null);
      } catch (e) {
        if (cancelled) return;
        setLoadError(e instanceof Error ? e.message : String(e));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [year]);

  // 年を切り替えた直後は、前の年の数字を出さない
  const data = loaded && loaded.year === year ? loaded : null;
  const special = specialRuleFor(year);

  // 課税売上を手で変えた試算では、事業区分ごとの売上を、帳簿と同じ割合で按分し直す (scaleSalesByKubun)
  const manualSalesChanged =
    !!manual &&
    !!data &&
    (manual.sales.standard !== data.agg.taxableSales.standard || manual.sales.reduced !== data.agg.taxableSales.reduced);

  const results = useMemo(() => {
    if (!data) return null;
    const base = inputFromAggregate(
      data.agg,
      data.choice.businessType,
      data.interim ?? undefined,
      data.choice.kubunByAccount,
    );
    const input = manual
      ? {
          ...base,
          taxableSales: manual.sales,
          taxablePurchases: manual.purchases,
          salesByKubun:
            manualSalesChanged && base.salesByKubun
              ? scaleSalesByKubun(
                  base.salesByKubun,
                  manual.sales,
                  businessTypeOf(data.choice.businessType).kubun as BusinessKubun,
                )
              : base.salesByKubun,
        }
      : base;
    return {
      standard: computeConsumptionTax("standard", input),
      simplified: computeConsumptionTax("simplified", input),
      special: computeConsumptionTax("special", input),
    } satisfies Record<ConsumptionMethod, ConsumptionTaxResult>;
  }, [data, manual, manualSalesChanged]);

  async function saveChoice(next: {
    type: ConsumptionChoiceType;
    businessType: SimplifiedBusinessType;
    kubunByAccount?: Record<string, BusinessKubun>;
  }) {
    if (!data || saving) return;
    const previous = data;
    // 主な事業区分と同じ区分にした科目は覚えない (主な事業区分を変えた時に付いていく。saveConsumptionChoice と同じ)
    const mainKubun = businessTypeOf(next.businessType).kubun;
    const entries = Object.entries(next.kubunByAccount ?? {}).filter(([, k]) => k !== mainKubun);
    const kubunByAccount = entries.length > 0 ? Object.fromEntries(entries) : undefined;
    setSaving(true);
    setLoaded({ ...data, choice: { type: next.type, businessType: next.businessType, kubunByAccount, source: "saved" } });
    try {
      await saveConsumptionChoice(year, { type: next.type, businessType: next.businessType, kubunByAccount });
    } catch (e) {
      setLoaded(previous);
      toast.error(`課税方式を保存できませんでした: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setSaving(false);
    }
  }

  async function choose(type: ConsumptionChoiceType, businessType?: string) {
    if (!data) return;
    await saveChoice({
      type,
      businessType: businessTypeOf(businessType ?? data.choice.businessType).value,
      kubunByAccount: data.choice.kubunByAccount,
    });
  }

  /** 売上の科目の事業区分を変える (value が空 = 主な事業区分と同じ) */
  async function setAccountKubun(accountCode: string, value: string) {
    if (!data || data.choice.type !== "simplified") return;
    const map: Record<string, BusinessKubun> = { ...(data.choice.kubunByAccount ?? {}) };
    const k = Number(value) as BusinessKubun;
    if (value !== "" && BUSINESS_KUBUNS.includes(k)) map[accountCode] = k;
    else delete map[accountCode];
    await saveChoice({ type: "simplified", businessType: data.choice.businessType, kubunByAccount: map });
  }

  const method = data ? methodOfChoice(data.choice.type) : null;
  const result = results && method ? results[method] : null;

  const options: { value: ConsumptionChoiceType; title: string; detail: string; disabled?: boolean }[] = [
    {
      value: "exempt",
      title: "免税事業者",
      detail: "消費税の申告・納付はありません。インボイス発行事業者の登録をしている人は、売上が少なくても免税事業者ではありません。",
    },
    {
      value: "special",
      title: special ? special.name : "2割特例・3割特例",
      detail: special
        ? `インボイス登録を機に、免税事業者から課税事業者になった人。売上にかかる消費税の ${special.payPercent / 10} 割を納めます。` +
          (special.payPercent === 20 ? "事前の届出は要りません (申告書で選びます)。" : "") +
          "2 年前の課税売上高が 1,000 万円を超える年分などは使えません。"
        : `${year} 年分は使えません (2割特例は 2026 年分まで・3割特例は 2027〜2028 年分)。`,
      disabled: !special,
    },
    {
      value: "simplified",
      title: "簡易課税",
      detail: "「簡易課税制度選択届出書」を出している人。売上にかかる消費税に、業種ごとの割合 (みなし仕入率) を掛けて計算します。",
    },
    {
      value: "standard",
      title: "本則課税",
      detail: "売上にかかる消費税から、仕入・経費にかかった消費税を引いて計算します。",
    },
  ];

  // 集計についての注意は集計の表の下に、計算についての注意は計算結果の下に出す
  const aggNotes: ConsumptionNote[] = data && data.choice.type !== "exempt" ? aggregateNotes(data.agg, method) : [];
  const notCovered = [
    "貸倒れにした売掛金を後で回収した時 (貸倒回収)",
    ...(method === "standard"
      ? [
          "個別対応方式",
          ...(data && data.agg.noInvoicePurchases.length > 0
            ? ["一の免税事業者などからの仕入が年 1 億円を超える時の、経過措置の上限"]
            : []),
        ]
      : []),
  ];

  // ── 簡易課税: 売上の科目ごとの事業区分 ──
  const mainBusiness = data ? businessTypeOf(data.choice.businessType) : null;
  const salesAccounts = data
    ? data.agg.salesByAccount.filter((r) => r.amounts.standard !== 0 || r.amounts.reduced !== 0)
    : [];
  const taxableAssetSales = data ? data.agg.assetSales.filter((a) => !a.exempt && a.amount > 0) : [];
  const hasAccountKubun = !!data && Object.keys(data.choice.kubunByAccount ?? {}).length > 0;
  // 売上の科目が 1 つだけで、資産の売却も無い時は、主な事業区分を選ぶだけで足りる
  const showAccountKubun =
    !!data && data.choice.type === "simplified" && (salesAccounts.length >= 2 || taxableAssetSales.length > 0 || hasAccountKubun);

  // ── 中間納付 ──
  const savedInterim = data?.interim ?? null;
  const interimShown =
    interimDraft && interimDraft.year === year
      ? interimDraft
      : { year, national: savedInterim?.national ? String(savedInterim.national) : "", local: savedInterim?.local ? String(savedInterim.local) : "" };
  const interimValue = {
    national: Math.max(0, Math.floor(Number(interimShown.national) || 0)),
    local: Math.max(0, Math.floor(Number(interimShown.local) || 0)),
  };
  const interimChanged =
    !!savedInterim && (interimValue.national !== savedInterim.national || interimValue.local !== savedInterim.local);

  async function saveInterim() {
    if (!data || !savedInterim || savingInterim) return;
    const target = data.year;
    setSavingInterim(true);
    try {
      await saveConsumptionInterim(target, interimValue);
      setLoaded((p) => (p && p.year === target ? { ...p, interim: interimValue } : p));
      setInterimDraft(null);
      toast.success(`${target} 年分の中間納付額を保存しました`);
    } catch (e) {
      toast.error(`中間納付額を保存できませんでした: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setSavingInterim(false);
    }
  }

  const bookAmounts: ManualAmounts | null = data
    ? { sales: data.agg.taxableSales, purchases: data.agg.taxablePurchases }
    : null;
  const shown = manual ?? bookAmounts;

  function setAmount(group: keyof ManualAmounts, rate: keyof RateAmounts, value: string) {
    if (!shown) return;
    const n = Math.max(0, Math.floor(Number(value) || 0));
    setManual({ ...shown, [group]: { ...shown[group], [rate]: n } });
  }

  const amountFields: { group: keyof ManualAmounts; rate: keyof RateAmounts; label: string }[] = [
    { group: "sales", rate: "standard", label: "課税売上 10% (税込)" },
    { group: "sales", rate: "reduced", label: "課税売上 軽減 8% (税込)" },
    { group: "purchases", rate: "standard", label: "課税仕入 10% (税込)" },
    { group: "purchases", rate: "reduced", label: "課税仕入 軽減 8% (税込)" },
  ];

  const compared: ConsumptionMethod[] = special ? ["special", "simplified", "standard"] : ["simplified", "standard"];

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between gap-3">
        <h1 className="text-2xl font-bold">消費税</h1>
        <Select value={year.toString()} onValueChange={(v) => v && setYear(parseInt(v))}>
          <SelectTrigger className="w-32" aria-label="年分">
            <SelectValue>{year}年分</SelectValue>
          </SelectTrigger>
          <SelectContent>
            {years.map((y) => (
              <SelectItem key={y} value={y.toString()}>
                {y}年分
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      {loadError && (
        <p className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800">
          集計できませんでした: {loadError}
        </p>
      )}

      {!data && !loadError && <p className="text-sm text-muted-foreground">集計中…</p>}

      {data && (
        <>
          {/* 課税方式 */}
          <Card>
            <CardHeader>
              <CardTitle className="text-lg">課税方式</CardTitle>
            </CardHeader>
            <CardContent className="space-y-3">
              {data.choice.type === null && (
                <p className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">
                  {year} 年分の課税方式を、まだ選んでいません。
                </p>
              )}
              <div className="space-y-2" role="radiogroup" aria-label="課税方式">
                {options.map((o) => (
                  <label
                    key={o.value}
                    className={`flex items-start gap-2 text-sm ${o.disabled ? "opacity-60" : "cursor-pointer"}`}
                  >
                    <input
                      type="radio"
                      name="consumption-tax-type"
                      className="mt-1 h-4 w-4"
                      checked={data.choice.type === o.value}
                      disabled={saving || o.disabled}
                      onChange={() => void choose(o.value)}
                    />
                    <span>
                      <span className="font-medium">{o.title}</span>
                      <span className="block text-xs text-muted-foreground">{o.detail}</span>
                    </span>
                  </label>
                ))}
              </div>

              {data.choice.type === "simplified" && (
                <div className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-muted/30 p-3 text-sm">
                  <label htmlFor="consumption-business-type">事業区分</label>
                  <select
                    id="consumption-business-type"
                    className={nativeSelect}
                    value={data.choice.businessType}
                    disabled={saving}
                    onChange={(e) => void choose("simplified", e.target.value)}
                  >
                    {SIMPLIFIED_BUSINESS_TYPES.map((b) => (
                      <option key={b.value} value={b.value}>
                        {b.label}・みなし仕入率 {b.deemedRate}%
                      </option>
                    ))}
                  </select>
                </div>
              )}

              {showAccountKubun && mainBusiness && (
                <div className="space-y-2 rounded-lg border border-border bg-muted/30 p-3 text-sm">
                  <p className="font-medium">売上の科目ごとの事業区分</p>
                  <p className="text-xs text-muted-foreground">
                    2 種類以上の事業をしている時は、売上の科目ごとに事業区分を選びます (選ばない科目は、上の事業区分)。
                    1 つの科目に 2 種類の事業の売上が混ざっている時は、売上の科目を分けて仕訳してください
                    (分けていない売上は、その中で一番低いみなし仕入率で計算する決まりです)。
                  </p>
                  <ul className="divide-y divide-border">
                    {salesAccounts.map((row) => {
                      const name = data.accounts.get(row.accountCode)?.name ?? row.accountCode;
                      const total = row.amounts.standard + row.amounts.reduced;
                      return (
                        <li key={row.accountCode} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 py-2">
                          <span className="min-w-0 [overflow-wrap:anywhere]">
                            {name}
                            <span className="ml-2 text-xs text-muted-foreground tabular-nums">税込 {yen(total)}</span>
                          </span>
                          <select
                            aria-label={`${name} の事業区分`}
                            className={nativeSelect}
                            value={data.choice.kubunByAccount?.[row.accountCode] ?? ""}
                            disabled={saving}
                            onChange={(e) => void setAccountKubun(row.accountCode, e.target.value)}
                          >
                            <option value="">上の事業区分と同じ ({mainBusiness.label.split(" ")[0]})</option>
                            {SIMPLIFIED_BUSINESS_TYPES.filter((b) => b.kubun !== mainBusiness.kubun).map((b) => (
                              <option key={b.value} value={b.kubun}>
                                {b.label}
                              </option>
                            ))}
                          </select>
                        </li>
                      );
                    })}
                    {taxableAssetSales.map((a) => (
                      <li key={`asset-${a.name}`} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 py-2">
                        <span className="min-w-0 [overflow-wrap:anywhere]">
                          固定資産の売却・下取り ({a.name})
                          <span className="ml-2 text-xs text-muted-foreground tabular-nums">税込 {yen(a.amount)}</span>
                        </span>
                        <span className="text-xs text-muted-foreground">
                          {businessKubunOf(ASSET_SALE_KUBUN).label.split(" ")[0]} (事業用の資産の売却は、どの事業でも第四種)
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              <p className="text-xs text-muted-foreground">
                {data.choice.source === "carried"
                  ? `${data.choice.carriedFrom} 年分の選択を引き継いでいます。`
                  : data.choice.source === "tax_return"
                    ? "以前に確定申告データへ保存した方式です。"
                    : "選んだ方式は、年分ごとに覚えます。"}
              </p>
            </CardContent>
          </Card>

          {data.choice.type === "exempt" && (
            <p className="rounded-lg border border-green-200 bg-green-50 px-4 py-3 text-sm text-green-800">
              免税事業者は、消費税の申告・納付がありません。
            </p>
          )}

          {/* 計算結果 */}
          {result && (
            <Card>
              <CardHeader>
                <CardTitle className="flex flex-wrap items-center gap-2 text-lg">
                  {year} 年分の消費税 ({result.methodName})
                  {manual && <Badge variant="outline">入力した金額で試算中</Badge>}
                </CardTitle>
              </CardHeader>
              <CardContent className="space-y-3">
                {result.unavailable ? (
                  <p className="text-sm text-amber-800">
                    {year} 年分は、この方式を使えません。上で、ほかの方式を選んでください。
                  </p>
                ) : (
                  <dl className="space-y-2 text-sm">
                    <ResultRow
                      label="課税売上 (税込)"
                      detail={rateDetail(shown?.sales)}
                      value={yen(Math.max(0, shown?.sales.standard ?? 0) + Math.max(0, shown?.sales.reduced ?? 0))}
                    />
                    <ResultRow label="課税標準額 (税抜・千円未満切捨て)" value={yen(result.taxBase.total)} />
                    <ResultRow
                      label="売上にかかる消費税 (国税)"
                      detail="10% のうち 7.8%・軽減 8% のうち 6.24%"
                      value={yen(result.salesTax.total)}
                    />
                    <ResultRow
                      label="控除する税額"
                      detail={
                        result.method === "standard"
                          ? `課税仕入 (税込) ${yen(
                              Math.max(0, shown?.purchases.standard ?? 0) + Math.max(0, shown?.purchases.reduced ?? 0),
                            )} に含まれる消費税 (国税分)` +
                            (result.transitional.included.total > 0
                              ? ` + インボイスの無い仕入 (税込) ${yen(result.transitional.included.total)} のうち経過措置で控除できる ${yen(result.transitional.tax.total)}`
                              : "") +
                            (result.creditBasis ? ` × ${result.creditBasis}` : "")
                          : (result.creditBasis ?? undefined)
                      }
                      value={yen(-result.credit.total)}
                    />
                    {result.badDebtTax.total > 0 && (
                      <ResultRow
                        label="貸倒れに係る税額"
                        detail="回収できなくなった売掛金 (税区分「貸倒れ」) に含まれる消費税 (国税分)"
                        value={yen(-result.badDebtTax.total)}
                      />
                    )}
                    {result.nationalRefund > 0 ? (
                      <ResultRow label="還付される税額 (国税)" value={yen(-result.nationalRefund)} />
                    ) : (
                      <ResultRow label="差引税額 (国税・百円未満切捨て)" value={yen(result.nationalDue)} />
                    )}
                    <ResultRow
                      label="地方消費税"
                      detail="国税の 22/78"
                      value={yen(result.nationalRefund > 0 ? -result.localRefund : result.localDue)}
                    />
                    {(result.interimNational > 0 || result.interimLocal > 0) && (
                      <ResultRow
                        label="中間納付した税額"
                        detail={`国税 ${yen(result.interimNational)}・地方消費税 ${yen(result.interimLocal)}`}
                        value={yen(-(result.interimNational + result.interimLocal))}
                      />
                    )}
                    <div className="flex items-baseline justify-between gap-3 border-t pt-3 text-base font-bold">
                      <dt>
                        {totalLabel(result)} (国税 + 地方消費税
                        {result.interimNational > 0 || result.interimLocal > 0 ? "・中間納付を差し引いた後" : ""})
                      </dt>
                      <dd className={`tabular-nums ${result.total < 0 ? "text-emerald-700" : "text-red-600"}`}>
                        {yen(Math.abs(result.total))}
                      </dd>
                    </div>
                  </dl>
                )}

                {!result.unavailable && result.simplified && (
                  <div className="space-y-2 rounded-lg border border-border bg-muted/30 p-3 text-sm">
                    <p className="font-medium">事業区分ごとの計算 (付表 5-3)</p>
                    <table className="w-full text-sm">
                      <thead>
                        <tr className="border-b text-left text-xs text-muted-foreground">
                          <th className="py-1.5 pr-3 font-normal">事業区分</th>
                          <th className="py-1.5 pr-3 text-right font-normal">課税売上高 (税抜)</th>
                          <th className="py-1.5 pr-3 text-right font-normal">売上割合</th>
                          <th className="py-1.5 text-right font-normal">消費税額</th>
                        </tr>
                      </thead>
                      <tbody>
                        {result.simplified.rows.map((r) => (
                          <tr key={r.kubun} className="border-b last:border-0">
                            <td className="py-1.5 pr-3">
                              {businessKubunOf(r.kubun).label.split(" ")[0]}
                              <span className="ml-2 text-xs text-muted-foreground">みなし仕入率 {r.deemedRate}%</span>
                            </td>
                            <td className="py-1.5 pr-3 text-right tabular-nums whitespace-nowrap">{yen(r.sales.total)}</td>
                            <td className="py-1.5 pr-3 text-right tabular-nums whitespace-nowrap">
                              {(r.ratioTenths / 10).toFixed(1)}%
                            </td>
                            <td className="py-1.5 text-right tabular-nums whitespace-nowrap">{yen(r.tax.total)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                    <p className="text-xs text-muted-foreground">
                      使える計算のうち、控除が一番多いものを選んでいます (どれを使うかは、申告書で選べます)。
                    </p>
                    <ul className="space-y-1">
                      {result.simplified.options.map((o) => {
                        const chosen = o === result.simplified?.chosen;
                        return (
                          <li
                            key={`${o.kind}-${o.kubuns.join("-")}`}
                            className="flex flex-wrap items-baseline justify-between gap-x-3"
                          >
                            <span className={chosen ? "font-medium" : "text-muted-foreground"}>
                              {simplifiedOptionLabel(o)}
                              {chosen && (
                                <Badge variant="secondary" className="ml-2">
                                  この計算
                                </Badge>
                              )}
                            </span>
                            <span className={`tabular-nums whitespace-nowrap ${chosen ? "font-medium" : "text-muted-foreground"}`}>
                              控除 {yen(o.credit.total)}
                            </span>
                          </li>
                        );
                      })}
                    </ul>
                  </div>
                )}

                <Notes notes={result.simplified ? result.notes.filter((n) => n.kind !== "simplified-breakdown") : result.notes} />

                {!result.unavailable && (
                  <div className="space-y-2 rounded-lg border border-border bg-muted/30 p-3 text-sm">
                    <p className="font-medium">中間納付</p>
                    <p className="text-xs text-muted-foreground">
                      前の年分の消費税 (国税) が 48 万円を超えた人は、年の途中で中間申告・納付をしています。
                      納めた額を入れると、申告の時に納める額から差し引きます (多く納めていた分は還付)。
                    </p>
                    {!savedInterim ? (
                      <p className="text-xs text-amber-800">中間納付額を読み込めませんでした。0 円として計算しています。</p>
                    ) : (
                      <div className="flex flex-wrap items-end gap-3">
                        <div className="space-y-1">
                          <Label htmlFor="consumption-interim-national">消費税 (国税)</Label>
                          <Input
                            id="consumption-interim-national"
                            className="w-36"
                            type="number"
                            min={0}
                            inputMode="numeric"
                            placeholder="0"
                            value={interimShown.national}
                            onChange={(e) => {
                              const national = e.target.value;
                              // 地方消費税を入れていない時は、国税の 22/78 を目安に入れる
                              const local =
                                interimShown.local === "" || Number(interimShown.local) === interimLocalOf(Number(interimShown.national) || 0)
                                  ? String(interimLocalOf(Number(national) || 0) || "")
                                  : interimShown.local;
                              setInterimDraft({ year, national, local });
                            }}
                          />
                        </div>
                        <div className="space-y-1">
                          <Label htmlFor="consumption-interim-local">地方消費税</Label>
                          <Input
                            id="consumption-interim-local"
                            className="w-36"
                            type="number"
                            min={0}
                            inputMode="numeric"
                            placeholder="0"
                            value={interimShown.local}
                            onChange={(e) => setInterimDraft({ year, national: interimShown.national, local: e.target.value })}
                          />
                        </div>
                        <Button size="sm" variant="outline" disabled={!interimChanged || savingInterim} onClick={() => void saveInterim()}>
                          保存
                        </Button>
                      </div>
                    )}
                    {interimChanged && (
                      <p className="text-xs text-amber-800">まだ保存していません。保存すると、上の金額と e-Tax の申告書に入ります。</p>
                    )}
                  </div>
                )}

                {!result.unavailable && (
                  <p className="text-xs text-muted-foreground">
                    この計算に入っていないもの: {notCovered.join("・")}。申告の前に、申告書の金額と見比べてください。
                  </p>
                )}
              </CardContent>
            </Card>
          )}

          {/* 方式ごとの比較 */}
          {results && data.choice.type !== "exempt" && compared.some((m) => results[m].total !== 0) && (
            <Card>
              <CardHeader>
                <CardTitle className="text-lg">方式ごとの金額</CardTitle>
              </CardHeader>
              <CardContent className="space-y-2">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b text-left text-xs text-muted-foreground">
                      <th className="py-2 pr-3 font-normal">方式</th>
                      <th className="py-2 pr-3 font-normal">控除の計算</th>
                      <th className="py-2 text-right font-normal">納める消費税</th>
                    </tr>
                  </thead>
                  <tbody>
                    {compared.map((m) => {
                      const r = results[m];
                      return (
                        <tr key={m} className="border-b last:border-0">
                          <td className="py-2 pr-3 align-top">
                            <span className="font-medium">{r.methodName}</span>
                            {method === m && (
                              <Badge variant="secondary" className="ml-2">
                                選択中
                              </Badge>
                            )}
                          </td>
                          <td className="py-2 pr-3 align-top text-xs text-muted-foreground">
                            {r.method === "standard"
                              ? (r.creditBasis ?? "仕入・経費にかかった消費税を引く")
                              : r.creditBasis}
                          </td>
                          <td className="py-2 text-right align-top tabular-nums whitespace-nowrap">
                            {r.total < 0 ? `還付 ${yen(-r.total)}` : yen(r.total)}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
                <p className="text-xs text-muted-foreground">
                  同じ売上・仕入で、方式ごとに計算した金額です。簡易課税は届出を出している人だけ、
                  {special ? `${special.name}は対象になる人だけが使えます。` : "特例は 2028 年分までです。"}
                </p>
              </CardContent>
            </Card>
          )}

          {/* 税区分ごとの集計 */}
          <Card>
            <CardHeader>
              <CardTitle className="text-lg">税区分ごとの集計 ({year} 年の仕訳から)</CardTitle>
            </CardHeader>
            <CardContent className="space-y-3">
              {data.agg.journalCount === 0 ? (
                <p className="text-sm text-muted-foreground">{year} 年の仕訳が、まだありません。</p>
              ) : data.agg.byCode.length === 0 ? (
                <p className="text-sm text-muted-foreground">
                  課税・非課税・輸出免税の税区分が付いた仕訳がありません (仕訳 {data.agg.journalCount.toLocaleString("ja-JP")} 件)。
                </p>
              ) : (
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b text-left text-xs text-muted-foreground">
                      <th className="py-2 pr-3 font-normal">税区分</th>
                      <th className="py-2 pr-3 text-right font-normal">売上 (税込)</th>
                      <th className="py-2 text-right font-normal">仕入・経費 (税込)</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.agg.byCode.map((t) => (
                      <tr key={t.code} className="border-b last:border-0">
                        <td className="py-2 pr-3">{t.name}</td>
                        <td className="py-2 pr-3 text-right tabular-nums">{t.sales !== 0 ? yen(t.sales) : "—"}</td>
                        <td className="py-2 text-right tabular-nums">{t.purchases !== 0 ? yen(t.purchases) : "—"}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
              <Notes notes={aggNotes} />
              {/* 仕入の額を使うのは本則課税だけ。方式を決めていない年も、本則になるかもしれないので出す */}
              {data.choice.type !== "exempt" &&
                (method === "standard" || method === null) &&
                data.invoiceReview &&
                data.invoiceReview.count > 0 && (
                  <p className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">
                    登録番号 (T + 13 桁) が見当たらない 1 万円以上の領収書が {data.invoiceReview.count} 件
                    (合計 {yen(data.invoiceReview.total)}) あります。いまはインボイスありとして全額を控除しています。
                    インボイスをもらえなかった仕入なら、控除できるのは経過措置の割合だけです。{" "}
                    <Link href="/review?tab=invoice" className="font-medium underline">
                      帳簿の見直し (インボイス) で確かめる
                    </Link>
                  </p>
                )}
              <p className="text-xs text-muted-foreground">
                対象外・不課税の仕訳は出していません。税区分は、仕訳ごとに直せます (
                <Link href={`/journals?from=${year}-01-01&to=${year}-12-31`} className="underline">
                  {year} 年の仕訳帳を開く
                </Link>
                )。
              </p>

              {shown && data.choice.type !== "exempt" && (
                <details className="rounded-lg border border-border p-3 text-sm">
                  <summary className="cursor-pointer">金額を変えて試算する</summary>
                  <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
                    {amountFields.map((f) => (
                      <div key={`${f.group}-${f.rate}`} className="space-y-1">
                        <Label htmlFor={`consumption-${f.group}-${f.rate}`}>{f.label}</Label>
                        <Input
                          id={`consumption-${f.group}-${f.rate}`}
                          type="number"
                          min={0}
                          inputMode="numeric"
                          value={shown[f.group][f.rate] || ""}
                          placeholder="0"
                          onChange={(e) => setAmount(f.group, f.rate, e.target.value)}
                        />
                      </div>
                    ))}
                  </div>
                  <div className="mt-3 flex flex-wrap items-center gap-2">
                    <Button size="sm" variant="outline" disabled={!manual} onClick={() => setManual(null)}>
                      帳簿の金額に戻す
                    </Button>
                    <span className="text-xs text-muted-foreground">
                      ここで変えた金額は保存しません (帳簿は変わりません)。
                    </span>
                  </div>
                  {manualSalesChanged && method === "simplified" && (showAccountKubun || taxableAssetSales.length > 0) && (
                    <p className="mt-2 text-xs text-muted-foreground">
                      課税売上を変えた試算では、事業区分ごとの売上が、帳簿と同じ割合のまま増減したものとして計算します。
                    </p>
                  )}
                </details>
              )}
            </CardContent>
          </Card>
        </>
      )}
    </div>
  );
}

function Notes({ notes }: { notes: ConsumptionNote[] }) {
  return (
    <>
      {notes.map((n) => (
        <p
          key={n.text}
          className={
            n.level === "warn"
              ? "rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900"
              : "text-xs text-muted-foreground"
          }
        >
          {n.text}
        </p>
      ))}
    </>
  );
}

function rateDetail(a: RateAmounts | undefined): string | undefined {
  if (!a || a.reduced <= 0) return undefined;
  return `10%: ${yen(Math.max(0, a.standard))}・軽減 8%: ${yen(a.reduced)}`;
}

function ResultRow({ label, detail, value }: { label: string; detail?: string; value: string }) {
  return (
    <div className="flex items-baseline justify-between gap-3">
      <dt>
        {label}
        {detail && <span className="block text-xs text-muted-foreground">{detail}</span>}
      </dt>
      <dd className="whitespace-nowrap tabular-nums">{value}</dd>
    </div>
  );
}
