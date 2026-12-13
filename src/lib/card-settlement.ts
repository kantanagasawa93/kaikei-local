/**
 * カードの引き落とし (銀行口座の明細に出る、クレジットカードの利用代金の支払い) の見分け。
 *
 * カードで払った分は、使った時に経費になっている:
 *   - 領収書から作った仕訳 (支払元 = 未払金。payment-source.ts)
 *   - カードの明細から作った仕訳 (相手科目 = 未払金。bank-journal.ts counterAccountOf)
 * 銀行の明細に出る引き落としを、そのまま「仕訳」にすると、ルールが無い時は雑費 (経費) で作られ、
 * 同じ支払いが経費に 2 回入る。引き落としは「未払金を払った」(借方 未払金 / 貸方 普通預金) として仕訳する
 * (bank-journal.ts journalizeBankTransaction の asCardSettlement)。
 *
 * 見分けは摘要の文字だけで行う推定なので、決めつけない: 明細取込の画面で「カードの引き落としなら」と案内し、
 * 利用者が選ぶ。既に経費で仕訳した引き落としは、帳簿の見直し → 支払元 で未払金の支払いに直せる。
 */

import { db } from "@/lib/localDb";
import { classifyAccountCode, loadAccountCategoryMap } from "@/lib/accounts";
import type { BankAccount, BankTransaction } from "@/types";

/** 未払金 (カードの利用分の残り) */
export const CARD_PAYABLE = { code: "210", name: "未払金" } as const;

const SMALL_KANA: Record<string, string> = {
  ァ: "ア",
  ィ: "イ",
  ゥ: "ウ",
  ェ: "エ",
  ォ: "オ",
  ッ: "ツ",
  ャ: "ヤ",
  ュ: "ユ",
  ョ: "ヨ",
  ヮ: "ワ",
};

/**
 * 全角・半角カナ・長音・空白・小さいカナのゆれを揃える。銀行の明細は半角カナで、小さいカナを大きく書く
 * (「ﾐﾂｲｽﾐﾄﾓｶ-ﾄﾞ」「ｸﾚｼﾞﾂﾄ」「ﾃﾞﾋﾞﾂﾄ」) ので、比べる時は両方を大きいカナにする
 */
export function normalizeStatementText(s: string): string {
  return (s ?? "")
    .normalize("NFKC")
    .toUpperCase()
    .replace(/[\s　]/g, "")
    .replace(/[-‐‑‒–—―−ｰー]/g, "ー")
    .replace(/[ァィゥェォッャュョヮ]/g, (c) => SMALL_KANA[c] ?? c);
}

/** カード会社の名前 (これがあればカードの引き落としと見る) */
const CARD_COMPANY_WORDS = [
  "クレジット",
  "JCB",
  "VISA",
  "AMEX",
  "アメックス",
  "アメリカンエキスプレス",
  "ダイナース",
  "DINERS",
  "セゾン",
  "SAISON",
  "オリコ",
  "ORICO",
  "ニコス",
  "NICOS",
  "セディナ",
  "CEDYNA",
  "ジャックス",
  "JACCS",
  "アプラス",
  "APLUS",
  "エポス",
  "EPOS",
];

/**
 * カードの引き落としではないもの:
 *   デビット (口座から直接払った買い物) / カードローン・キャッシュカード / ATM・窓口での入出金・振込
 */
const NOT_SETTLEMENT_WORDS = [
  "デビット",
  "ローン",
  "キャッシュカード",
  "ATM",
  "ギンコウ",
  "銀行",
  "シンキン",
  "信金",
  "ユウチヨ",
  "ゆうちょ",
  "引出",
  "ヒキダシ",
  "出金",
  "シュッキン",
  "振込",
  "フリコミ",
];

/**
 * 摘要がカードの引き落としらしいか (文字だけの推定)。
 * 通帳では ATM で引き出した行が「カード」とだけ書かれるので、「カード」は、ほかにカード会社の名前らしい
 * 文字が 2 文字以上ある時だけ数える (「ミツイスミトモカード」「ラクテンカードサービス」)。
 */
export function looksLikeCardSettlementText(description: string): boolean {
  const text = normalizeStatementText(description);
  if (!text) return false;
  if (NOT_SETTLEMENT_WORDS.some((w) => text.includes(normalizeStatementText(w)))) return false;
  if (CARD_COMPANY_WORDS.some((w) => text.includes(normalizeStatementText(w)))) return true;
  if (!text.includes("カード")) return false;
  const rest = text.replace(/カード/g, "").replace(/[\d.,()（）・/／*＊#＃:：]/g, "");
  return rest.length >= 2;
}

/** 銀行口座から出ていった明細で、摘要がカードの引き落としらしいもの */
export function looksLikeCardSettlement(
  tx: Pick<BankTransaction, "description" | "is_income">,
  account: Pick<BankAccount, "account_type"> | undefined | null,
): boolean {
  if (account?.account_type === "credit_card") return false;
  if (Boolean(tx.is_income)) return false;
  return looksLikeCardSettlementText(tx.description);
}

/** 経費で仕訳してしまった、カードの引き落とし */
export interface SettlementBookedAsExpense {
  /** 明細取込から作った仕訳なら、その明細。仕訳帳で手で入れた仕訳は null */
  tx: BankTransaction | null;
  /** 明細の口座 (手で入れた仕訳は null) */
  account: BankAccount | null;
  /** 仕訳の日付・摘要 */
  date: string;
  description: string;
  journalId: string;
  /** 経費 (売上原価を含む) の借方の行。未払金に付け替える */
  lineIds: string[];
  /** その行の科目名 (いまの科目) */
  accountNames: string[];
  amount: number;
}

const CHUNK = 400;

async function selectIn<T>(table: string, columns: string, column: string, ids: string[]): Promise<T[]> {
  const out: T[] = [];
  for (let i = 0; i < ids.length; i += CHUNK) {
    const { data, error } = await db.from(table).select(columns).in(column, ids.slice(i, i + CHUNK));
    if (error) throw error;
    out.push(...(((data as T[] | null) ?? []) as T[]));
  }
  return out;
}

/** 預金・現金の科目 (手で入れた仕訳で、ここから払っていればカードの引き落としの候補) */
const PAID_FROM_ACCOUNTS: ReadonlySet<string> = new Set(["100", "101", "110", "111"]);

/**
 * カードの引き落としのうち、借方が経費の科目になっている仕訳。
 * (カードで払った分が領収書・カードの明細で経費になっていれば、二重に計上されている)
 *   - 明細取込で仕訳にした、銀行口座の明細
 *   - 仕訳帳で手で入れた仕訳: 摘要がカードの引き落としらしく、貸方が預金・現金 (明細と結び付いていないもの)
 */
export async function findSettlementsBookedAsExpense(range?: {
  from: string;
  to: string;
}): Promise<SettlementBookedAsExpense[]> {
  const [{ data: accountRows, error: accountsError }, categories] = await Promise.all([
    db.from("bank_accounts").select("*"),
    loadAccountCategoryMap(),
  ]);
  if (accountsError) throw accountsError;
  const accounts = new Map(((accountRows as BankAccount[] | null) ?? []).map((a) => [a.id, a]));

  let query = db.from("bank_transactions").select("*").eq("status", "matched");
  if (range) query = query.gte("date", range.from).lte("date", range.to);
  const { data: txRows, error: txError } = await query;
  if (txError) throw txError;
  const txs = ((txRows as BankTransaction[] | null) ?? []).filter(
    (tx) => tx.journal_id && looksLikeCardSettlement(tx, accounts.get(tx.bank_account_id)),
  );

  const lines = await selectIn<{
    id: string;
    journal_id: string;
    account_code: string;
    account_name: string | null;
    debit_amount: number;
  }>(
    "journal_lines",
    "id, journal_id, account_code, account_name, debit_amount",
    "journal_id",
    [...new Set(txs.map((tx) => tx.journal_id as string))],
  );
  const byJournal = new Map<string, typeof lines>();
  for (const l of lines) {
    const list = byJournal.get(l.journal_id) ?? [];
    list.push(l);
    byJournal.set(l.journal_id, list);
  }

  const out: SettlementBookedAsExpense[] = [];
  for (const tx of txs) {
    const expenseLines = (byJournal.get(tx.journal_id as string) ?? []).filter((l) => {
      const kind = classifyAccountCode(l.account_code, categories);
      return (kind === "expense" || kind === "cogs") && Number(l.debit_amount) > 0;
    });
    if (expenseLines.length === 0) continue;
    out.push({
      tx,
      account: accounts.get(tx.bank_account_id) ?? null,
      date: tx.date,
      description: tx.description,
      journalId: tx.journal_id as string,
      lineIds: expenseLines.map((l) => l.id),
      accountNames: [...new Set(expenseLines.map((l) => l.account_name || l.account_code))],
      amount: expenseLines.reduce((a, l) => a + Number(l.debit_amount), 0),
    });
  }
  out.push(...(await findManualSettlements(range, new Set(txs.map((tx) => tx.journal_id as string)), categories)));
  return out.sort((a, b) => b.date.localeCompare(a.date));
}

/** 仕訳帳で手で入れた、カードの引き落としらしい仕訳 (明細と結び付いた仕訳は除く) */
async function findManualSettlements(
  range: { from: string; to: string } | undefined,
  seen: ReadonlySet<string>,
  categories: Awaited<ReturnType<typeof loadAccountCategoryMap>>,
): Promise<SettlementBookedAsExpense[]> {
  let jq = db.from("journals").select("id, date, description");
  if (range) jq = jq.gte("date", range.from).lte("date", range.to);
  const { data: journalRows, error } = await jq;
  if (error) throw error;
  const candidates = ((journalRows as { id: string; date: string; description: string | null }[] | null) ?? []).filter(
    (j) => !seen.has(j.id) && looksLikeCardSettlementText(j.description ?? ""),
  );
  if (candidates.length === 0) return [];
  // 明細と結び付いている仕訳 (別の口座の明細・カードの明細から作ったものなど) は、上で見ているか、引き落としではない
  const linked = new Set(
    (
      await selectIn<{ journal_id: string | null }>(
        "bank_transactions",
        "journal_id",
        "journal_id",
        candidates.map((j) => j.id),
      )
    ).map((r) => r.journal_id),
  );
  const manual = candidates.filter((j) => !linked.has(j.id));
  if (manual.length === 0) return [];
  const lines = await selectIn<{
    id: string;
    journal_id: string;
    account_code: string;
    account_name: string | null;
    debit_amount: number;
    credit_amount: number;
  }>(
    "journal_lines",
    "id, journal_id, account_code, account_name, debit_amount, credit_amount",
    "journal_id",
    manual.map((j) => j.id),
  );
  const out: SettlementBookedAsExpense[] = [];
  for (const j of manual) {
    const ls = lines.filter((l) => l.journal_id === j.id);
    if (!ls.some((l) => PAID_FROM_ACCOUNTS.has(l.account_code) && Number(l.credit_amount) > 0)) continue;
    const expenseLines = ls.filter((l) => {
      const kind = classifyAccountCode(l.account_code, categories);
      return (kind === "expense" || kind === "cogs") && Number(l.debit_amount) > 0;
    });
    if (expenseLines.length === 0) continue;
    out.push({
      tx: null,
      account: null,
      date: j.date,
      description: j.description ?? "",
      journalId: j.id,
      lineIds: expenseLines.map((l) => l.id),
      accountNames: [...new Set(expenseLines.map((l) => l.account_name || l.account_code))],
      amount: expenseLines.reduce((a, l) => a + Number(l.debit_amount), 0),
    });
  }
  return out;
}
