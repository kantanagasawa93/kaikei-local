/**
 * 銀行・カード明細の取り込みと仕訳化 (明細取込ページの処理を切り出したもの)。
 *
 * 直した点:
 *   - 同じ期間の CSV をもう一度取り込むと、同じ明細が丸ごと二重に入っていた
 *     (銀行の CSV は期間が重なるのが普通) → 既に入っている明細は飛ばす
 *   - 「仕訳作成」を素早く 2 回押すと仕訳が 2 本できた → 処理中・仕訳済みは拒否
 *   - DB エラーを見ておらず、明細の無い仕訳が残ったまま「仕訳済み」になり得た
 *   - 消費税額を税区分に関係なく 10/110 で計算していた (対象外・軽減 8% でも 10%)
 */

import { db } from "@/lib/localDb";
import { findAccountCodeByName, getAccountByCode } from "@/lib/accounts";
import { findMatchingRule, recordRuleApplication } from "@/lib/auto-rules";
import { createJournal } from "@/lib/journal-save";
import { CARD_PAYABLE, normalizeStatementText } from "@/lib/card-settlement";
import {
  createFixedAsset,
  isFixedAssetAccount,
  linkPurchaseJournal,
  purchaseTaxCodeForAssetAccount,
  type FixedAssetInput,
} from "@/lib/fixed-assets";
import { defaultTaxCodeForAccountCode, extractTaxFromIncluded } from "@/lib/tax-classes";
import type { ParsedTransaction } from "@/lib/csv-import";
import type { AutoRule, BankAccount, BankTransaction, FixedAsset } from "@/types";

// ---------------------------------------------------------------------------
// 取り込み
// ---------------------------------------------------------------------------

/** 同じ明細かどうかを決めるキー (残高は銀行 CSV にしか無いので、あれば含める)。 */
function txKey(t: {
  date: string;
  description: string;
  amount: number;
  is_income: boolean | number;
  balance_after: number | null;
}): string {
  return [t.date, t.description, t.amount, t.is_income ? 1 : 0, t.balance_after ?? ""].join("\u0000");
}

/**
 * 取り込む明細のうち、まだ DB に無い分だけを返す (純関数)。
 * 同じ日・同じ摘要・同じ金額の明細が本当に 2 件あることもあるので、件数で比べる:
 * CSV に 3 件・DB に 1 件なら 2 件を新規として扱う。
 */
export function selectNewTransactions<T extends ParsedTransaction>(
  parsed: T[],
  existing: Pick<BankTransaction, "date" | "description" | "amount" | "is_income" | "balance_after">[],
): T[] {
  const remaining = new Map<string, number>();
  for (const e of existing) {
    const k = txKey(e);
    remaining.set(k, (remaining.get(k) ?? 0) + 1);
  }
  const out: T[] = [];
  for (const p of parsed) {
    const k = txKey(p);
    const left = remaining.get(k) ?? 0;
    if (left > 0) {
      remaining.set(k, left - 1);
      continue;
    }
    out.push(p);
  }
  return out;
}

/** CSV から読んだ明細を口座に取り込む。既に入っている明細は飛ばす。 */
export async function importBankTransactions(
  bankAccountId: string,
  parsed: ParsedTransaction[],
): Promise<{ added: number; skipped: number }> {
  if (parsed.length === 0) return { added: 0, skipped: 0 };
  const dates = parsed.map((p) => p.date).sort();
  const { data, error } = await db
    .from("bank_transactions")
    .select("date, description, amount, is_income, balance_after")
    .eq("bank_account_id", bankAccountId)
    .gte("date", dates[0])
    .lte("date", dates[dates.length - 1]);
  if (error) throw error;
  const fresh = selectNewTransactions(parsed, (data as BankTransaction[] | null) ?? []);

  let added = 0;
  for (let i = 0; i < fresh.length; i += 200) {
    const batch = fresh.slice(i, i + 200).map((t) => ({
      bank_account_id: bankAccountId,
      date: t.date,
      description: t.description,
      amount: t.amount,
      balance_after: t.balance_after,
      is_income: t.is_income,
      category: t.suggested_account_name,
      status: "unmatched",
    }));
    const { error: insertError } = await db.from("bank_transactions").insert(batch);
    if (insertError) {
      throw new Error(
        `${added} 件まで取り込んだところで失敗しました（もう一度取り込むと、残りだけが追加されます）: ${
          (insertError as Error).message ?? insertError
        }`,
      );
    }
    added += batch.length;
  }
  return { added, skipped: parsed.length - fresh.length };
}

// ---------------------------------------------------------------------------
// 仕訳化
// ---------------------------------------------------------------------------

/** 補助金の入金を、台帳の資産の補助金に足す (取得価額から差し引いて償却する額) */
async function addSubsidyToAsset(
  subsidy: { assetId: string; name?: string | null; grantor?: string | null },
  amount: number,
  date: string,
): Promise<void> {
  const { data, error } = await db.from("fixed_assets").select("*").eq("id", subsidy.assetId).single();
  if (error) throw error;
  const asset = data as FixedAsset | null;
  if (!asset) throw new Error("補助金を記録する資産が見つかりません (削除されたかもしれません)");
  const total = Math.round(Number(asset.subsidy_amount) || 0) + amount;
  if (total > Math.round(Number(asset.acquisition_cost) || 0)) {
    throw new Error(`補助金の合計 (${total.toLocaleString("ja-JP")} 円) が「${asset.name}」の取得価額を超えます`);
  }
  const { error: updateError } = await db
    .from("fixed_assets")
    .update({
      subsidy_amount: total,
      subsidy_received_on: date,
      subsidy_name: (subsidy.name ?? "").trim() || asset.subsidy_name || null,
      subsidy_grantor: (subsidy.grantor ?? "").trim() || asset.subsidy_grantor || null,
    })
    .eq("id", asset.id);
  if (updateError) throw updateError;
}

/** 明細の口座・入出金・文字で当たる自動登録ルールを作る (同じ文字・同じ科目のルールが既にあれば作らない) */
export async function createRuleFromChoice(
  tx: Pick<BankTransaction, "bank_account_id" | "is_income">,
  choice: { accountCode: string; accountName: string; taxCode: string },
  matchText: string,
): Promise<"created" | "exists"> {
  const text = matchText.trim();
  if (!text) throw new Error("ルールの文字を入れてください");
  const { data, error } = await db.from("auto_rules").select("id, match_text, account_code, bank_account_id, is_income");
  if (error) throw error;
  const key = normalizeStatementText(text);
  const exists = ((data as Pick<AutoRule, "id" | "match_text" | "account_code" | "bank_account_id" | "is_income">[] | null) ?? []).some(
    (r) =>
      normalizeStatementText(r.match_text ?? "") === key &&
      r.account_code === choice.accountCode &&
      (r.bank_account_id ?? null) === (tx.bank_account_id ?? null) &&
      (r.is_income === null || r.is_income === undefined || Boolean(r.is_income) === Boolean(tx.is_income)),
  );
  if (exists) return "exists";
  const { error: insertError } = await db.from("auto_rules").insert({
    bank_account_id: tx.bank_account_id ?? null,
    is_income: Boolean(tx.is_income) ? 1 : 0,
    match_text: text,
    match_type: "contains",
    priority: 50,
    action_type: "suggest_journal",
    account_code: choice.accountCode,
    account_name: choice.accountName,
    tax_code: choice.taxCode || null,
    partner_id: null,
  });
  if (insertError) throw insertError;
  return "created";
}

const inFlight = new Set<string>();

/** 明細の相手科目: カード明細は未払金、それ以外 (銀行) は普通預金。 */
export function counterAccountOf(account: Pick<BankAccount, "account_type"> | undefined): {
  code: string;
  name: string;
} {
  return account?.account_type === "bank" || !account
    ? { code: "110", name: "普通預金" }
    : { code: "210", name: "未払金" };
}

// ---------------------------------------------------------------------------
// 科目の候補 (仕訳にする前に、画面で見せて選び直してもらう)
// ---------------------------------------------------------------------------

/** 明細の科目をどこから決めたか */
export type JournalChoiceSource = "rule" | "category" | "income" | "subsidy" | "card_refund" | "default";

export interface JournalChoice {
  accountCode: string;
  accountName: string;
  taxCode: string;
  source: JournalChoiceSource;
  /** source = rule の時のルール */
  rule?: Pick<AutoRule, "id" | "match_text"> | null;
}

/**
 * 科目に合わせた税区分の既定 (明細の向き込み)。
 * 固定資産を買った (出金) 時は課税仕入 (土地は非課税)。資産の科目への入金 (補助金・敷金の返金など) は対象外。
 * それ以外は科目の既定 (経費は課税仕入 10%、売上高は課税売上 10%、資産・負債・資本は対象外 など)。
 */
export function taxCodeForBankChoice(accountCode: string, isIncome: boolean): string {
  if (isFixedAssetAccount(accountCode)) return isIncome ? "OUT" : purchaseTaxCodeForAssetAccount(accountCode);
  return defaultTaxCodeForAccountCode(accountCode);
}

/**
 * 補助金・助成金・給付金らしい入金の摘要か (文字だけの推定)。
 * 補助金は売上ではなく、消費税は不課税。売上高 (課税売上 10%) のまま仕訳すると、消費税を余計に納めることになる。
 * 「次世代自動車」は、電気自動車などの購入補助金 (CEV 補助金) を交付する団体の名前に入る語
 */
const SUBSIDY_WORDS = [
  "補助金",
  "ホジヨキン",
  "助成金",
  "ジヨセイキン",
  "給付金",
  "キユウフキン",
  "交付金",
  "コウフキン",
  "次世代自動車",
  "ジセダイジドウシヤ",
].map(normalizeStatementText);

export function looksLikeSubsidyText(description: string | null | undefined): boolean {
  const text = normalizeStatementText(description ?? "");
  return text !== "" && SUBSIDY_WORDS.some((w) => text.includes(w));
}

/**
 * ルールが無い時の科目 (純関数)。
 *   入金: 銀行口座は売上高 (摘要が補助金らしい時は雑収入・不課税) /
 *         カードの明細は返金なので雑費 (経費から差し引く。買った時の科目を選んでもらう)
 *   出金: 明細の分類 (CSV の「カテゴリ」など) から引ければその科目、無ければ雑費
 */
export function fallbackJournalChoice(
  tx: Pick<BankTransaction, "is_income" | "category"> & { description?: string | null },
  account: Pick<BankAccount, "account_type"> | undefined,
): JournalChoice {
  const isIncome = Boolean(tx.is_income);
  const pick = (code: string, source: JournalChoiceSource): JournalChoice => ({
    accountCode: code,
    accountName: getAccountByCode(code)?.name ?? code,
    taxCode: taxCodeForBankChoice(code, isIncome),
    source,
  });
  if (isIncome) {
    if (account?.account_type === "credit_card") return pick("699", "card_refund");
    // 車などを買うための補助金なら、画面で資産の科目を選び直してもらう (台帳の資産の補助金として記録する)
    if (looksLikeSubsidyText(tx.description)) return { ...pick("410", "subsidy"), taxCode: "NT" };
    return pick("400", "income");
  }
  const byCategory = tx.category ? findAccountCodeByName(tx.category) : null;
  return byCategory ? pick(byCategory, "category") : pick("699", "default");
}

/** 明細を仕訳にする時の科目の候補 (自動登録ルール → 明細の分類 → 既定) */
export async function suggestJournalChoice(
  tx: BankTransaction,
  account: Pick<BankAccount, "account_type"> | undefined,
): Promise<JournalChoice> {
  const matched = await findMatchingRule(tx);
  if (matched && matched.action_type !== "ignore" && matched.account_code) {
    const code = matched.account_code;
    return {
      accountCode: code,
      accountName: matched.account_name || getAccountByCode(code)?.name || code,
      taxCode: matched.tax_code || taxCodeForBankChoice(code, Boolean(tx.is_income)),
      source: "rule",
      rule: { id: matched.id, match_text: matched.match_text },
    };
  }
  return fallbackJournalChoice(tx, account);
}

/**
 * 自動登録ルールの文字の候補: 摘要から、振込・振替などの取引の種類の語と数字を外したもの (純関数)。
 * 銀行の摘要は「振込 ﾃｽﾄｼﾖｳｼﾞ (ｶ」「口座振替 ﾃﾞﾝｷﾘﾖｳｷﾝ 0612」のように、種類の語・日付・番号が付く。
 */
export function ruleTextFromDescription(description: string): string {
  const normalized = normalizeStatementText(description);
  const stripped = normalized
    .replace(/^(振込|フリコミ|振替|フリカエ|口座振替|コウザフリカエ|自動振替|ジドウフリカエ|入金|ニユウキン|ニュウキン|デビツト|デビット|IB|ネツト|ネット)+/u, "")
    .replace(/[0-9０-９/／.\-ー:：]+$/u, "")
    .replace(/^[0-9０-９/／.\-:：]+/u, "")
    .trim();
  return stripped.length >= 2 ? stripped : normalized;
}

/** 固定資産を買った明細: 台帳の資産と結び付ける / 新しく登録する */
export type FixedAssetAction =
  | { kind: "link"; assetId: string }
  | {
      kind: "create";
      input: Omit<FixedAssetInput, "acquisition_date" | "acquisition_cost" | "asset_account_code" | "purchase_journal_id">;
    };

export interface JournalizeOptions {
  asCardSettlement?: boolean;
  /**
   * 利用者が選んだ科目・税区分・摘要 (無ければ自動の候補で仕訳する)。
   * ruleId: 画面で最初に出した候補が自動登録ルールのものだった時、そのルール。ルールの科目のまま仕訳したら「採用」、
   * 選び直したら「却下」として記録する (ルールの正答率)
   */
  choice?: {
    accountCode: string;
    accountName: string;
    taxCode: string;
    description?: string;
    ruleId?: string | null;
  } | null;
  /** 固定資産の科目で出金を仕訳する時 */
  fixedAsset?: FixedAssetAction | null;
  /** 固定資産の科目で入金を仕訳する時: 台帳の資産の補助金として記録する */
  subsidy?: { assetId: string; name?: string | null; grantor?: string | null } | null;
  /**
   * 固定資産を買った時の、明細の金額のほかの支払い (資産の取得価額に足す):
   *   tradeIn — 下取りに出した資産の額 (手放した時に立てた未収入金 122 から払う)
   *   loan    — ローンで払った額 (長期借入金 241。頭金だけが口座から出た時)
   */
  assetPayments?: { tradeIn?: number; loan?: number } | null;
  /** 長期借入金 (ローン) の返済の出金: うち利息 (利子割引料 615。非課税) */
  loanInterest?: number | null;
}

/** 長期借入金 (ローン) */
export const LOAN_ACCOUNT = { code: "241", name: "長期借入金" } as const;
/** 下取りの代金 (手放した資産の未収入金) */
export const TRADE_IN_ACCOUNT = { code: "122", name: "未収入金" } as const;
const INTEREST_ACCOUNT = { code: "615", name: "利子割引料" } as const;

export class BankTxAlreadyHandledError extends Error {
  constructor() {
    super("この明細は既に仕訳済み（または処理中）です");
    this.name = "BankTxAlreadyHandledError";
  }
}

/**
 * 明細 1 件を仕訳にする。作った仕訳の id を返す。
 *
 * asCardSettlement: 銀行口座から出ていったカードの引き落としを「未払金の支払い」(借方 未払金 / 貸方 普通預金) にする
 * (card-settlement.ts)。カードの利用分は領収書・カードの明細で経費になっているので、経費の科目には入れない。
 */
export async function journalizeBankTransaction(
  tx: BankTransaction,
  account: Pick<BankAccount, "account_type"> | undefined,
  opts: JournalizeOptions = {},
): Promise<string> {
  if (opts.asCardSettlement) {
    if (Boolean(tx.is_income)) throw new Error("入金の明細は、カードの引き落としにできません");
    if (account?.account_type === "credit_card") {
      throw new Error("カードの明細は、カードの引き落としにできません (銀行口座の明細で選んでください)");
    }
  }
  if (inFlight.has(tx.id)) throw new BankTxAlreadyHandledError();
  inFlight.add(tx.id);
  try {
    // 画面の表示は古いかもしれないので、DB の現在の状態で判定する
    const { data: freshData, error: freshError } = await db
      .from("bank_transactions")
      .select("id, status, journal_id")
      .eq("id", tx.id)
      .single();
    if (freshError) throw freshError;
    const fresh = freshData as { status: string; journal_id: string | null } | null;
    if (!fresh) throw new Error("この明細は既に削除されています");
    if (fresh.status === "matched" || fresh.journal_id) throw new BankTxAlreadyHandledError();

    const amount = Math.abs(Math.round(tx.amount));
    if (amount === 0) throw new Error("金額が 0 円の明細は仕訳にできません");
    // カードの引き落としは、自動登録ルールの科目を使わない (ルールが経費の科目を指していても未払金にする)
    const matched = opts.asCardSettlement || opts.choice ? null : await findMatchingRule(tx);
    const isIncome = Boolean(tx.is_income);
    const counter = counterAccountOf(account);

    let code: string;
    let name: string;
    let taxCode: string;
    if (opts.asCardSettlement) {
      code = CARD_PAYABLE.code;
      name = getAccountByCode(code)?.name ?? CARD_PAYABLE.name;
      // カードの引き落としは買い物ではない (課税仕入はカードで使った時の仕訳の側) ので対象外
      taxCode = "OUT";
    } else if (opts.choice) {
      code = opts.choice.accountCode;
      name = opts.choice.accountName || getAccountByCode(code)?.name || code;
      taxCode = opts.choice.taxCode || taxCodeForBankChoice(code, isIncome);
    } else if (matched && matched.action_type !== "ignore" && matched.account_code) {
      code = matched.account_code;
      name = matched.account_name || getAccountByCode(code)?.name || code;
      // 税区分: ルールの指定 > 科目の既定 (租税公課は対象外、保険料は非課税 など)
      taxCode = matched.tax_code || taxCodeForBankChoice(code, isIncome);
    } else {
      const fb = fallbackJournalChoice(tx, account);
      code = fb.accountCode;
      name = fb.accountName;
      taxCode = fb.taxCode;
    }
    if (code === counter.code) throw new Error(`相手の科目 (${counter.name}) と同じ科目は選べません`);
    // 画面でルールの候補を出していた時: ルールの科目のままなら採用 (ルールの取引先も付ける)、選び直したら却下
    let suggestedRule: { id: string; accepted: boolean; partnerId: string | null } | null = null;
    if (opts.choice?.ruleId) {
      const { data: ruleRow } = await db.from("auto_rules").select("*").eq("id", opts.choice.ruleId).single();
      const r = ruleRow as AutoRule | null;
      if (r) {
        const accepted = r.account_code === code;
        suggestedRule = { id: r.id, accepted, partnerId: accepted ? (r.partner_id ?? null) : null };
      }
    }
    if (opts.fixedAsset && (isIncome || !isFixedAssetAccount(code))) {
      throw new Error("固定資産の台帳に結び付けられるのは、固定資産の科目で仕訳する出金だけです");
    }
    if (opts.subsidy && (!isIncome || !isFixedAssetAccount(code))) {
      throw new Error("補助金として記録できるのは、固定資産の科目で仕訳する入金だけです");
    }
    const tradeIn = Math.max(0, Math.round(Number(opts.assetPayments?.tradeIn) || 0));
    const loan = Math.max(0, Math.round(Number(opts.assetPayments?.loan) || 0));
    if ((tradeIn > 0 || loan > 0) && (isIncome || !isFixedAssetAccount(code))) {
      throw new Error("下取り・ローンの額を足せるのは、固定資産の科目で仕訳する出金だけです");
    }
    const interest = Math.max(0, Math.round(Number(opts.loanInterest) || 0));
    if (interest > 0 && (isIncome || code !== LOAN_ACCOUNT.code)) {
      throw new Error("利息を分けられるのは、長期借入金 (ローン) の返済の出金だけです");
    }
    if (interest >= amount && interest > 0) throw new Error("利息が、返済した額以上になっています");

    // 借方 (出金の時): 買った物の額 = 明細の金額 + 下取り + ローン。ローンの返済は 元本 + 利息 に分ける
    const mainAmount = code === LOAN_ACCOUNT.code && interest > 0 ? amount - interest : amount + tradeIn + loan;
    const taxAmount = extractTaxFromIncluded(mainAmount, taxCode);
    const line = (
      accountCode: string,
      accountName: string,
      debit: number,
      credit: number,
      tax: { code: string; amount: number } = { code: "OUT", amount: 0 },
    ) => ({
      account_code: accountCode,
      account_name: accountName,
      debit_amount: debit,
      credit_amount: credit,
      tax_code: tax.code,
      tax_amount: tax.amount,
      partner_id: null as string | null,
      memo: null,
    });

    const main = {
      ...line(code, name, isIncome ? 0 : mainAmount, isIncome ? mainAmount : 0, { code: taxCode, amount: taxAmount }),
      partner_id: matched?.partner_id ?? suggestedRule?.partnerId ?? null,
    };
    const other = line(counter.code, counter.name, isIncome ? amount : 0, isIncome ? 0 : amount);
    const extras = [
      ...(interest > 0
        ? [
            line(
              INTEREST_ACCOUNT.code,
              getAccountByCode(INTEREST_ACCOUNT.code)?.name ?? INTEREST_ACCOUNT.name,
              interest,
              0,
              { code: "EXM", amount: 0 },
            ),
          ]
        : []),
      ...(tradeIn > 0 ? [line(TRADE_IN_ACCOUNT.code, getAccountByCode(TRADE_IN_ACCOUNT.code)?.name ?? TRADE_IN_ACCOUNT.name, 0, tradeIn)] : []),
      ...(loan > 0 ? [line(LOAN_ACCOUNT.code, getAccountByCode(LOAN_ACCOUNT.code)?.name ?? LOAN_ACCOUNT.name, 0, loan)] : []),
    ];
    const journalId = await createJournal({
      date: tx.date,
      description: (opts.choice?.description ?? "").trim() || tx.description,
      lines: isIncome ? [other, main] : [main, ...extras.filter((l) => l.debit_amount > 0), other, ...extras.filter((l) => l.credit_amount > 0)],
    });

    const { error: linkError } = await db
      .from("bank_transactions")
      .update({ status: "matched", journal_id: journalId })
      .eq("id", tx.id);
    if (linkError) {
      // 明細と結び付けられなかった仕訳を残すと、もう一度押した時に二重になる
      await db.from("journals").delete().eq("id", journalId);
      throw linkError;
    }

    // 固定資産の台帳・補助金。失敗したら仕訳も明細の状態も戻す (台帳に無い固定資産の仕訳を残さない)
    try {
      if (opts.fixedAsset?.kind === "link") {
        await linkPurchaseJournal(opts.fixedAsset.assetId, journalId);
      } else if (opts.fixedAsset?.kind === "create") {
        await createFixedAsset({
          ...opts.fixedAsset.input,
          asset_account_code: code,
          acquisition_date: tx.date,
          // 取得価額は、明細の金額 (頭金など) に下取り・ローンの分を足した、買った物の額
          acquisition_cost: mainAmount,
          purchase_journal_id: journalId,
        });
      }
      if (opts.subsidy) await addSubsidyToAsset(opts.subsidy, amount, tx.date);
    } catch (e) {
      await db.from("bank_transactions").update({ status: "unmatched", journal_id: null }).eq("id", tx.id);
      await db.from("journals").delete().eq("id", journalId);
      throw e;
    }

    // ルール採用履歴 (失敗しても仕訳は出来ているので握る)
    const applied = matched ? { id: matched.id, accepted: true } : suggestedRule;
    if (applied) {
      try {
        await recordRuleApplication(applied.id, tx.id, applied.accepted);
      } catch {
        /* 統計だけの記録 */
      }
    }
    return journalId;
  } finally {
    inFlight.delete(tx.id);
  }
}
