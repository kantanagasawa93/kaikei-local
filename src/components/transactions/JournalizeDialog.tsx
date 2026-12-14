"use client";

import { useEffect, useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { AccountSelect } from "@/components/account-select";
import { db } from "@/lib/localDb";
import { DEFAULT_CATEGORY_MAP, classifyAccountCode, getAccountByCode } from "@/lib/accounts";
import { TAX_CLASSES } from "@/lib/tax-classes";
import {
  BankTxAlreadyHandledError,
  LOAN_ACCOUNT,
  TRADE_IN_ACCOUNT,
  createRuleFromChoice,
  journalizeBankTransaction,
  ruleTextFromDescription,
  suggestJournalChoice,
  taxCodeForBankChoice,
  type FixedAssetAction,
  type JournalChoiceSource,
} from "@/lib/bank-journal";
import { CARD_PAYABLE, looksLikeCardSettlement } from "@/lib/card-settlement";
import { USEFUL_LIFE_PRESETS, isFixedAssetAccount, subsidyOf } from "@/lib/fixed-assets";
import { toast } from "@/lib/toast";
import type { BankAccount, BankTransaction, FixedAsset } from "@/types";

const SELECT_CLASS =
  "h-9 w-full rounded-lg border border-input bg-transparent px-2 text-sm outline-none focus-visible:border-ring dark:bg-input/30";

/** 10 万円以上の物は、原則として固定資産 (買った年に全額を経費にしない) */
const FIXED_ASSET_HINT_AMOUNT = 100_000;

const SOURCE_LABEL: Record<JournalChoiceSource, string> = {
  rule: "自動登録ルール",
  category: "明細の分類",
  income: "入金なので売上高にしています",
  subsidy:
    "補助金・助成金の入金に見えるので、雑収入 (消費税は不課税) にしています。車などを買うための補助金なら、" +
    "その資産の科目 (車両運搬具など) を選ぶと、固定資産台帳の資産の補助金として記録します",
  card_refund: "カードの返金です。買った時の科目を選ぶと、その経費から差し引きます",
  default: "決まらなかったので雑費にしています",
};

const yen = (v: number) => v.toLocaleString("ja-JP");

interface Props {
  tx: BankTransaction | null;
  account: BankAccount | undefined;
  /** 同じ金額の領収書があれば、その説明 (二重に計上しないよう知らせる) */
  receiptHint?: string | null;
  /** 取り込んだカードの明細の請求額と同じ金額の出金なら、その根拠 (カードの引き落としを経費にしないよう知らせる) */
  settlementHint?: string | null;
  onClose: () => void;
  onDone: () => void;
}

export function JournalizeDialog({ tx, account, receiptHint, settlementHint, onClose, onDone }: Props) {
  const [accountCode, setAccountCode] = useState("");
  const [accountName, setAccountName] = useState("");
  const [taxCode, setTaxCode] = useState("OUT");
  const [description, setDescription] = useState("");
  /** 最初に出した科目の候補と、その出所 (利用者が選び直したら、出所の説明は消す。ルールの採用・却下の記録には使う) */
  const [source, setSource] = useState<{
    kind: JournalChoiceSource;
    accountCode: string;
    ruleText?: string;
    ruleId?: string;
  } | null>(null);
  const [assets, setAssets] = useState<FixedAsset[]>([]);
  /** 固定資産の購入: create / link:<id> / none */
  const [assetMode, setAssetMode] = useState("create");
  const [assetName, setAssetName] = useState("");
  const [assetYears, setAssetYears] = useState("6");
  const [assetRatio, setAssetRatio] = useState("100");
  /** 補助金の入金: "" (記録しない) / 資産の id */
  const [subsidyAssetId, setSubsidyAssetId] = useState("");
  const [subsidyName, setSubsidyName] = useState("");
  /** 固定資産を買った時の、明細のほかの支払い (下取り・ローン) と、ローンの返済のうち利息 */
  const [tradeIn, setTradeIn] = useState("");
  /** 未収入金の残高 (前の資産を台帳で「下取りに出した」にした時に立つ)。読めなかった時は null */
  const [tradeInReceivable, setTradeInReceivable] = useState<number | null>(null);
  const [loan, setLoan] = useState("");
  const [interest, setInterest] = useState("");
  const [makeRule, setMakeRule] = useState(false);
  const [ruleText, setRuleText] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const isIncome = Boolean(tx?.is_income);
  const amount = tx ? Math.abs(Math.round(tx.amount)) : 0;

  // 開いた時に、科目の候補 (自動登録ルール → 明細の分類 → 既定) と台帳の資産を読む
  useEffect(() => {
    if (!tx) return;
    let cancelled = false;
    setDescription(tx.description);
    setRuleText(ruleTextFromDescription(tx.description));
    setMakeRule(false);
    // 資産の名前は決算書の減価償却の欄に載るので、明細の摘要 (「ﾌﾘｺﾐ ｶ)…」) を入れておかない
    setAssetName("");
    setAssetYears("6");
    setAssetRatio("100");
    setSubsidyAssetId("");
    setSubsidyName("");
    setTradeIn("");
    setLoan("");
    setInterest("");
    setSource(null);
    setTradeInReceivable(null);
    void (async () => {
      const [choice, { data }, receivable] = await Promise.all([
        suggestJournalChoice(tx, account),
        db.from("fixed_assets").select("*").order("acquisition_date", { ascending: false }),
        db.from("journal_lines").select("debit_amount, credit_amount").eq("account_code", TRADE_IN_ACCOUNT.code),
      ]);
      if (cancelled) return;
      if (!receivable.error) {
        const rows = (receivable.data as Array<{ debit_amount: number; credit_amount: number }> | null) ?? [];
        setTradeInReceivable(rows.reduce((a, l) => a + (Number(l.debit_amount) || 0) - (Number(l.credit_amount) || 0), 0));
      }
      setAccountCode(choice.accountCode);
      setAccountName(choice.accountName);
      setTaxCode(choice.taxCode);
      setSource({
        kind: choice.source,
        accountCode: choice.accountCode,
        ruleText: choice.rule?.match_text,
        ruleId: choice.rule?.id,
      });
      setAssets((data as FixedAsset[] | null) ?? []);
    })().catch((e) => {
      if (!cancelled) toast.error(`科目の候補を読めませんでした: ${(e as Error)?.message ?? String(e)}`);
    });
    return () => {
      cancelled = true;
    };
  }, [tx, account]);

  const isAssetAccount = isFixedAssetAccount(accountCode);
  const kind = accountCode ? classifyAccountCode(accountCode, DEFAULT_CATEGORY_MAP) : null;
  const settlementByText = tx ? looksLikeCardSettlement(tx, account) : false;
  const settlementLike = settlementByText || Boolean(settlementHint);

  // 同じ科目の資産のうち、まだ買った時の仕訳と結び付いていないもの (取得日が近い順)。
  // 手放した資産は候補にしない (売った車の代金を、新しい車の支払いと取り違えない)
  const linkableAssets = useMemo(() => {
    if (!tx) return [];
    const t = new Date(`${tx.date}T00:00:00`).getTime();
    return assets
      .filter((a) => a.asset_account_code === accountCode && !a.purchase_journal_id && (a.status ?? "active") === "active")
      .sort(
        (a, b) =>
          Math.abs(new Date(`${a.acquisition_date}T00:00:00`).getTime() - t) -
          Math.abs(new Date(`${b.acquisition_date}T00:00:00`).getTime() - t),
      );
  }, [assets, accountCode, tx]);
  const subsidyAssets = useMemo(
    () => assets.filter((a) => a.asset_account_code === accountCode && (a.status ?? "active") === "active"),
    [assets, accountCode],
  );

  // 科目を変えたら、資産の選び方の既定を決め直す (結び付けられる資産が金額まで同じなら、それを選ぶ)
  useEffect(() => {
    if (!isAssetAccount || isIncome) return;
    const same = linkableAssets.find((a) => Math.round(Number(a.acquisition_cost)) === amount);
    setAssetMode(same ? `link:${same.id}` : "create");
  }, [isAssetAccount, isIncome, linkableAssets, amount]);

  function chooseAccount(code: string, name: string) {
    setAccountCode(code);
    setAccountName(name);
    setTaxCode(taxCodeForBankChoice(code, isIncome));
    const preset = USEFUL_LIFE_PRESETS.find((p) => p.accountCode === code);
    if (preset) setAssetYears(String(preset.years));
  }

  const linkedAsset =
    assetMode.startsWith("link:") ? assets.find((a) => a.id === assetMode.slice(5)) ?? null : null;
  const toYen = (v: string) => Math.max(0, Math.round(Number(v) || 0));
  const tradeInAmount = isAssetAccount && !isIncome ? toYen(tradeIn) : 0;
  const loanAmount = isAssetAccount && !isIncome ? toYen(loan) : 0;
  const interestAmount = accountCode === LOAN_ACCOUNT.code && !isIncome ? toYen(interest) : 0;
  /** 買った物の額 (= 台帳の取得価額) */
  const purchaseTotal = amount + tradeInAmount + loanAmount;
  const subsidyAsset = subsidyAssetId ? assets.find((a) => a.id === subsidyAssetId) ?? null : null;

  async function submit() {
    if (!tx || submitting || !accountCode) return;
    let fixedAsset: FixedAssetAction | null = null;
    if (isAssetAccount && !isIncome) {
      if (assetMode === "create") {
        const years = Math.round(Number(assetYears) || 0);
        const ratio = Math.round(Number(assetRatio));
        fixedAsset = {
          kind: "create",
          input: {
            name: assetName.trim(),
            useful_life_years: accountCode === "164" ? null : years,
            depreciation_method: accountCode === "164" ? "none" : "straight_line",
            business_ratio: ratio,
          },
        };
      } else if (linkedAsset) {
        fixedAsset = { kind: "link", assetId: linkedAsset.id };
      }
    }
    setSubmitting(true);
    try {
      await journalizeBankTransaction(tx, account, {
        choice: { accountCode, accountName, taxCode, description, ruleId: source?.ruleId ?? null },
        fixedAsset,
        subsidy: isAssetAccount && isIncome && subsidyAsset ? { assetId: subsidyAsset.id, name: subsidyName } : null,
        assetPayments: tradeInAmount > 0 || loanAmount > 0 ? { tradeIn: tradeInAmount, loan: loanAmount } : null,
        loanInterest: interestAmount > 0 ? interestAmount : null,
      });
      let ruleNote = "";
      if (makeRule && ruleText.trim()) {
        try {
          const r = await createRuleFromChoice(tx, { accountCode, accountName, taxCode }, ruleText);
          ruleNote = r === "created" ? "。自動登録ルールも作りました" : "。同じ自動登録ルールが既にあります";
        } catch (e) {
          ruleNote = `。自動登録ルールは作れませんでした (${(e as Error)?.message ?? String(e)})`;
        }
      }
      const assetNote =
        fixedAsset?.kind === "create"
          ? "。固定資産台帳に登録しました"
          : fixedAsset?.kind === "link"
            ? "。固定資産台帳の資産に結び付けました"
            : subsidyAsset
              ? `。「${subsidyAsset.name}」の補助金として記録しました`
              : "";
      toast.success(`「${accountName}」で仕訳しました${assetNote}${ruleNote}`);
      onDone();
    } catch (e) {
      if (e instanceof BankTxAlreadyHandledError) toast.info(e.message);
      else toast.error(`仕訳を作成できませんでした: ${(e as Error)?.message ?? String(e)}`);
    } finally {
      setSubmitting(false);
    }
  }

  const expenseLike = kind === "expense" || kind === "cogs";
  const assetProblem =
    interestAmount > 0 && interestAmount >= amount
      ? "利息が、返済した額以上になっています"
      : isAssetAccount && !isIncome && assetMode === "create"
      ? assetName.trim() === ""
        ? "資産の名前を入れてください (決算書の減価償却の欄に載ります)"
        : !(Number(assetRatio) >= 0 && Number(assetRatio) <= 100) || assetRatio.trim() === ""
        ? "事業で使う割合を 0〜100 で入れてください"
        : accountCode !== "164" && !(Number(assetYears) >= 2 && Number(assetYears) <= 100)
          ? "耐用年数を 2〜100 で入れてください"
          : null
      : null;

  return (
    <Dialog open={tx !== null} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>明細を仕訳にする</DialogTitle>
        </DialogHeader>
        {tx && (
          <div className="space-y-3">
            <div className="rounded-md bg-muted/40 px-3 py-2 text-sm">
              <p className="[overflow-wrap:anywhere] [word-break:break-word]">
                {tx.date} {tx.description}
              </p>
              <p className={`font-medium ${isIncome ? "text-green-700" : ""}`}>
                {isIncome ? "入金" : "出金"} {yen(amount)} 円
              </p>
            </div>

            <div className="space-y-1">
              <Label>科目 ({isIncome ? "入金の相手" : "何に払ったか"})</Label>
              <AccountSelect value={accountCode || undefined} onValueChange={chooseAccount} />
              {source && source.accountCode === accountCode && (
                <p className="text-xs text-muted-foreground">
                  {source.kind === "rule"
                    ? `${SOURCE_LABEL.rule}「${source.ruleText ?? ""}」で選びました。`
                    : source.kind === "category"
                      ? `${SOURCE_LABEL.category}から選びました。`
                      : `${SOURCE_LABEL[source.kind]}。`}
                  違う時は選び直してください。
                </p>
              )}
            </div>

            {settlementLike && accountCode !== CARD_PAYABLE.code && (
              <div className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900 space-y-1">
                {settlementHint && <p className="[overflow-wrap:anywhere]">{settlementHint}</p>}
                <p>
                  {settlementByText ? "カードの引き落としに見えます。" : "カードの引き落としなら、"}
                  カードで使った分は、領収書やカードの明細で経費になっているので、経費の科目で仕訳すると二重になります。
                </p>
                <Button
                  size="sm"
                  variant="outline"
                  className="h-6 bg-background text-xs"
                  onClick={() => chooseAccount(CARD_PAYABLE.code, getAccountByCode(CARD_PAYABLE.code)?.name ?? CARD_PAYABLE.name)}
                >
                  未払金 (カードの支払い) にする
                </Button>
              </div>
            )}
            {receiptHint && (
              <p className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900 [overflow-wrap:anywhere]">
                同じ金額の領収書を登録済みです ({receiptHint})。同じ支払いなら、ここで仕訳せずに「領収書に結び付ける」を押してください。
              </p>
            )}
            {!isIncome && expenseLike && amount >= FIXED_ASSET_HINT_AMOUNT && (
              <p className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
                {yen(amount)} 円の支払いです。車・パソコンなど 10 万円以上の物を買った時は、経費ではなく固定資産の科目
                (車両運搬具・工具器具備品など) を選ぶと、固定資産台帳に登録して耐用年数に分けて経費にします。
              </p>
            )}

            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1">
                <Label htmlFor="jz-tax">税区分</Label>
                <select id="jz-tax" className={SELECT_CLASS} value={taxCode} onChange={(e) => setTaxCode(e.target.value)}>
                  {TAX_CLASSES.map((t) => (
                    <option key={t.code} value={t.code}>
                      {t.name}
                    </option>
                  ))}
                </select>
              </div>
              <div className="space-y-1">
                <Label htmlFor="jz-desc">摘要</Label>
                <Input id="jz-desc" value={description} onChange={(e) => setDescription(e.target.value)} />
              </div>
            </div>

            {isAssetAccount && !isIncome && (
              <div className="rounded-md border px-3 py-2 space-y-2">
                <p className="text-sm font-medium">固定資産台帳</p>
                <select
                  className={SELECT_CLASS}
                  aria-label="固定資産台帳"
                  value={assetMode}
                  onChange={(e) => setAssetMode(e.target.value)}
                >
                  <option value="create">新しく登録する</option>
                  {linkableAssets.map((a) => (
                    <option key={a.id} value={`link:${a.id}`}>
                      登録済みの資産に結び付ける: {a.acquisition_date} {a.name} ({yen(Number(a.acquisition_cost))} 円)
                    </option>
                  ))}
                  <option value="none">台帳には入れない (自分で登録する)</option>
                </select>
                {assetMode === "create" && (
                  <div className="grid grid-cols-2 gap-3">
                    <div className="col-span-2 space-y-1">
                      <Label htmlFor="jz-asset-name">資産の名前</Label>
                      <Input
                        id="jz-asset-name"
                        value={assetName}
                        placeholder="例: 乗用車 / ノートパソコン"
                        onChange={(e) => setAssetName(e.target.value)}
                      />
                    </div>
                    {accountCode !== "164" && (
                      <div className="space-y-1">
                        <Label htmlFor="jz-asset-years">耐用年数</Label>
                        <select
                          id="jz-asset-years"
                          className={SELECT_CLASS}
                          value={assetYears}
                          onChange={(e) => setAssetYears(e.target.value)}
                        >
                          {[...new Set([...USEFUL_LIFE_PRESETS.map((p) => p.years), Number(assetYears)])]
                            .filter((y) => y >= 2)
                            .sort((a, b) => a - b)
                            .map((y) => (
                              <option key={y} value={String(y)}>
                                {y}年
                                {USEFUL_LIFE_PRESETS.filter((p) => p.years === y && p.accountCode === accountCode)
                                  .map((p) => ` (${p.label})`)
                                  .join("")}
                              </option>
                            ))}
                        </select>
                      </div>
                    )}
                    <div className="space-y-1">
                      <Label htmlFor="jz-asset-ratio">事業で使う割合 (%)</Label>
                      <Input
                        id="jz-asset-ratio"
                        inputMode="numeric"
                        value={assetRatio}
                        onChange={(e) => setAssetRatio(e.target.value)}
                      />
                    </div>
                    <p className="col-span-2 text-xs text-muted-foreground">
                      取得日は明細の日付 ({tx.date})、取得価額は {yen(purchaseTotal)} 円で登録します。中古・補助金・一括償却などは、登録した後に固定資産台帳の「直す」で入れられます。
                    </p>
                  </div>
                )}
                <details className="rounded-md bg-muted/30 px-2 py-1 text-xs">
                  <summary className="cursor-pointer">下取り・ローンで払った分がある</summary>
                  <div className="mt-2 grid grid-cols-2 gap-3">
                    <div className="space-y-1">
                      <Label htmlFor="jz-trade-in">下取りに出した額</Label>
                      <Input id="jz-trade-in" inputMode="numeric" placeholder="0" value={tradeIn} onChange={(e) => setTradeIn(e.target.value)} />
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor="jz-loan">ローンで払った額</Label>
                      <Input id="jz-loan" inputMode="numeric" placeholder="0" value={loan} onChange={(e) => setLoan(e.target.value)} />
                    </div>
                    <p className="col-span-2 text-muted-foreground">
                      口座から出たのが頭金だけの時に入れます。下取りの額は、前の車を固定資産台帳で「下取り」にした時の未収入金から、
                      ローンの額は長期借入金として仕訳します。ローンの返済は、毎月の出金を「長期借入金」で仕訳し、利息を分けます。
                    </p>
                  </div>
                </details>
                {(tradeInAmount > 0 || loanAmount > 0) && (
                  <p className="text-xs">
                    買った物の額 (取得価額): <b>{yen(purchaseTotal)} 円</b> = 口座から {yen(amount)} 円
                    {tradeInAmount > 0 ? ` + 下取り ${yen(tradeInAmount)} 円` : ""}
                    {loanAmount > 0 ? ` + ローン ${yen(loanAmount)} 円` : ""}
                  </p>
                )}
                {tradeInAmount > 0 &&
                  tradeInReceivable !== null &&
                  (tradeInAmount > tradeInReceivable ? (
                    <p className="text-xs text-amber-800">
                      未収入金の残高は {yen(tradeInReceivable)} 円で、下取りの額より少なくなっています。前の資産を固定資産台帳の
                      「手放す」で「下取りに出した」にすると、下取りの額が未収入金に立ちます (下取りの額から差し引かれた費用がある時は、
                      その分少なく立ちます)。まだの時は、この仕訳の後に台帳の方も入れてください
                      (入れないと、未収入金がマイナスのまま残ります)。
                    </p>
                  ) : (
                    <p className="text-xs text-muted-foreground">
                      未収入金の残高 {yen(tradeInReceivable)} 円から払います。
                    </p>
                  ))}
                {linkedAsset && Math.round(Number(linkedAsset.acquisition_cost)) !== purchaseTotal && (
                  <p className="text-xs text-amber-800">
                    台帳の取得価額 ({yen(Number(linkedAsset.acquisition_cost))} 円) と、この仕訳の額 ({yen(purchaseTotal)} 円) が違います。
                    頭金・分割の一部なら、上の「下取り・ローンで払った分」に入れるか、台帳の取得価額は買った物の全額のままにします。
                  </p>
                )}
                {assetMode === "none" && (
                  <p className="text-xs text-muted-foreground">
                    台帳に登録しないと、減価償却費が計算されません。後で固定資産台帳から登録し、「買った時の仕訳」でこの仕訳を選んでください。
                  </p>
                )}
              </div>
            )}

            {accountCode === LOAN_ACCOUNT.code && !isIncome && (
              <div className="rounded-md border px-3 py-2 space-y-2">
                <p className="text-sm font-medium">ローンの返済</p>
                <div className="grid grid-cols-2 gap-3">
                  <div className="space-y-1">
                    <Label htmlFor="jz-interest">うち利息</Label>
                    <Input id="jz-interest" inputMode="numeric" placeholder="0" value={interest} onChange={(e) => setInterest(e.target.value)} />
                  </div>
                  <p className="self-end text-xs text-muted-foreground">
                    元本 {yen(Math.max(0, amount - interestAmount))} 円は長期借入金を減らし、利息は利子割引料 (経費・消費税は非課税) にします。
                  </p>
                </div>
                <p className="text-xs text-muted-foreground">
                  利息は、ローン会社の返済予定表で確かめてください。家事でも使う車のローンの利息は、家事按分で事業の分だけを経費にします。
                </p>
              </div>
            )}

            {isAssetAccount && isIncome && (
              <div className="rounded-md border px-3 py-2 space-y-2">
                <p className="text-sm font-medium">補助金として記録する資産</p>
                <select
                  className={SELECT_CLASS}
                  aria-label="補助金として記録する資産"
                  value={subsidyAssetId}
                  onChange={(e) => setSubsidyAssetId(e.target.value)}
                >
                  <option value="">記録しない (補助金ではない)</option>
                  {subsidyAssets.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.acquisition_date} {a.name} ({yen(Number(a.acquisition_cost))} 円
                      {subsidyOf(a) > 0 ? `・補助金 ${yen(subsidyOf(a))} 円` : ""})
                    </option>
                  ))}
                </select>
                {subsidyAsset && (
                  <>
                    <Input
                      aria-label="補助金の名称"
                      value={subsidyName}
                      onChange={(e) => setSubsidyName(e.target.value)}
                      placeholder="補助金の名称 (例: クリーンエネルギー自動車導入促進補助金)"
                    />
                    <p className="text-xs text-muted-foreground">
                      「{subsidyAsset.name}」の取得価額から {yen(amount)} 円を差し引いて償却します (補助金は収入にしない代わりに、その分は経費にもなりません)。
                      仕訳化した年の償却は、固定資産台帳の「作り直す」で直してください。
                    </p>
                  </>
                )}
              </div>
            )}

            <div className="space-y-1">
              <label className="flex items-center gap-2 text-sm">
                <input type="checkbox" checked={makeRule} onChange={(e) => setMakeRule(e.target.checked)} />
                次から、同じ文字を含む{isIncome ? "入金" : "出金"}を同じ科目で仕訳する (自動登録ルール)
              </label>
              {makeRule && (
                <Input
                  aria-label="ルールの文字"
                  value={ruleText}
                  onChange={(e) => setRuleText(e.target.value)}
                  placeholder="摘要に含まれる文字"
                />
              )}
            </div>
            {assetProblem && <p className="text-xs text-destructive">{assetProblem}</p>}
          </div>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            キャンセル
          </Button>
          <Button onClick={() => void submit()} disabled={!accountCode || submitting || !!assetProblem}>
            {submitting ? "仕訳しています..." : "仕訳する"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
