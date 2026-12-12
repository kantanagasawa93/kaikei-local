/**
 * 明細取込 (銀行・カード) と領収書の、同じ支払いの突き合わせ。
 *
 * 領収書を登録して、同じ支払いが載った明細も「仕訳」にすると、経費が 2 回計上される
 * (領収書の仕訳: 経費 / 現金、明細の仕訳: 経費 / 未払金)。ここでは:
 *
 *   - まだ仕訳にしていない明細に、同じ金額・近い日付の領収書の仕訳があれば候補として返す
 *     (findReceiptCandidates)。明細取込の画面は「仕訳」のほかに「領収書に結び付ける」を出す
 *   - 結び付けると、明細は「仕訳済」になり (新しい仕訳は作らない)、領収書の仕訳の支払元が
 *     その口座の科目 (銀行 = 普通預金 / カード = 未払金) になる (linkTransactionToReceiptJournal)。
 *     「帳簿の見直し」の「取り消す」で、支払元と結び付けの両方が戻る
 *   - すでに両方を仕訳にしてしまったものを探す (findDoubleCountedPayments)。直す時は、明細側の仕訳を
 *     消して領収書の仕訳に結び付ける (mergeDoubleCounted)
 *
 * 同じ金額・近い日付というだけの推定なので、自動では結び付けない。どれも利用者が 1 件ずつ押す。
 * 領収書の印字から「現金で払った」と読めるものは、候補にしない (口座・カードの明細には載らない)。
 */

import { classifyAccountCode, loadAccountCategoryMap } from "@/lib/accounts";
import { reassignLines, undoStatementLink } from "@/lib/account-reassign";
import { counterAccountOf } from "@/lib/bank-journal";
import { db } from "@/lib/localDb";
import { detectPaymentsForReceipts, type DetectedPayment } from "@/lib/payment-source";
import type { BankAccount, BankTransaction } from "@/types";

/** 明細の日付が、領収書の日付より何日前までなら同じ支払いとみなすか (日付の境目のずれ) */
export const MATCH_DAYS_BEFORE = 1;
/** 明細の日付が、領収書の日付より何日後までなら同じ支払いとみなすか (カード・デビットの計上の遅れ) */
export const MATCH_DAYS_AFTER = 7;

const CHUNK = 400;

/** 領収書から作った仕訳 (突き合わせの相手) */
export interface ReceiptJournalRef {
  journalId: string;
  receiptId: string;
  date: string;
  description: string;
  /** 貸方 (支払元) の合計 */
  amount: number;
  /** 貸方 (支払元) の行 */
  creditLineIds: string[];
  creditAccountCode: string;
  creditAccountName: string;
  /** 借方 (経費など) の科目名。2 つ以上ある時は「ほか」を付ける */
  debitAccountName: string;
  /** 領収書の印字から読めた支払方法 */
  method: DetectedPayment;
  /** その根拠にした行 */
  evidence: string | null;
}

type TxLike = Pick<BankTransaction, "id" | "date" | "amount"> & { is_income: boolean | number };

/** b が a の何日後か (YYYY-MM-DD)。読めない日付は NaN。 */
export function daysBetween(a: string, b: string): number {
  const parse = (s: string) => {
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
    return m ? Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : NaN;
  };
  return Math.round((parse(b) - parse(a)) / 86_400_000);
}

/**
 * 明細と領収書の仕訳を、同じ金額・近い日付で 1 対 1 に組にする (純関数)。
 *
 * 日付の近い組から順に決める。同じ金額の領収書が何枚もある時も、1 枚の領収書を 2 件の明細に
 * 結び付けない (2 件目は、次に近い領収書と組むか、相手なしになる)。入金の明細は対象外。
 */
export function matchTransactionsToReceipts<T extends TxLike>(
  txs: T[],
  receipts: ReceiptJournalRef[],
): Map<string, ReceiptJournalRef> {
  const byAmount = new Map<number, ReceiptJournalRef[]>();
  for (const r of receipts) {
    if (r.amount <= 0) continue;
    const list = byAmount.get(r.amount);
    if (list) list.push(r);
    else byAmount.set(r.amount, [r]);
  }

  const pairs: { tx: T; receipt: ReceiptJournalRef; distance: number }[] = [];
  for (const tx of txs) {
    if (Boolean(tx.is_income)) continue;
    const amount = Math.abs(Math.round(Number(tx.amount) || 0));
    for (const receipt of byAmount.get(amount) ?? []) {
      const diff = daysBetween(receipt.date, tx.date);
      if (!Number.isFinite(diff) || diff < -MATCH_DAYS_BEFORE || diff > MATCH_DAYS_AFTER) continue;
      pairs.push({ tx, receipt, distance: Math.abs(diff) });
    }
  }
  pairs.sort(
    (a, b) =>
      a.distance - b.distance ||
      a.tx.date.localeCompare(b.tx.date) ||
      a.tx.id.localeCompare(b.tx.id) ||
      a.receipt.journalId.localeCompare(b.receipt.journalId),
  );

  const out = new Map<string, ReceiptJournalRef>();
  const usedReceipts = new Set<string>();
  for (const p of pairs) {
    if (out.has(p.tx.id) || usedReceipts.has(p.receipt.journalId)) continue;
    out.set(p.tx.id, p.receipt);
    usedReceipts.add(p.receipt.journalId);
  }
  return out;
}

async function selectIn<T>(table: string, columns: string, column: string, ids: string[]): Promise<T[]> {
  const out: T[] = [];
  for (let i = 0; i < ids.length; i += CHUNK) {
    const { data, error } = await db.from(table).select(columns).in(column, ids.slice(i, i + CHUNK));
    if (error) throw error;
    out.push(...(((data as T[] | null) ?? []) as T[]));
  }
  return out;
}

function shiftDate(date: string, days: number): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(date);
  if (!m) return date;
  return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + days)).toISOString().slice(0, 10);
}

interface LineRow {
  id: string;
  journal_id: string;
  account_code: string;
  account_name: string | null;
  debit_amount: number | null;
  credit_amount: number | null;
}

/** 借方の科目名 (金額の大きい順に 1 つ。ほかにもあれば「ほか」を付ける) */
function debitAccountLabel(lines: LineRow[]): string {
  const debits = lines
    .filter((l) => (Number(l.debit_amount) || 0) > 0)
    .sort((a, b) => (Number(b.debit_amount) || 0) - (Number(a.debit_amount) || 0));
  if (debits.length === 0) return "";
  const first = debits[0].account_name || debits[0].account_code;
  const others = new Set(debits.map((l) => l.account_code)).size - 1;
  return others > 0 ? `${first} ほか` : first;
}

/**
 * 期間内の「領収書から作った仕訳」のうち、口座・カードの明細と突き合わせる相手になるもの。
 *
 *   - まだどの明細にも結び付いていない
 *   - 領収書の印字が「現金で払った」ではない
 * 金額は、貸方が資産・負債・資本の行 (お金の出どころ) の合計。
 */
export async function loadReceiptJournalRefs(range: { from: string; to: string }): Promise<ReceiptJournalRef[]> {
  const { data, error } = await db
    .from("journals")
    .select("id, date, description, receipt_id")
    .gte("date", range.from)
    .lte("date", range.to);
  if (error) throw error;
  const journals = (
    (data as { id: string; date: string; description: string | null; receipt_id: string | null }[] | null) ?? []
  ).filter((j) => !!j.receipt_id);
  if (journals.length === 0) return [];

  const ids = journals.map((j) => j.id);
  const linked = new Set(
    (await selectIn<{ journal_id: string | null }>("bank_transactions", "journal_id", "journal_id", ids))
      .map((t) => t.journal_id)
      .filter((id): id is string => !!id),
  );
  const payments = await detectPaymentsForReceipts(journals.map((j) => j.receipt_id as string));
  const categories = await loadAccountCategoryMap();
  const lines = await selectIn<LineRow>(
    "journal_lines",
    "id, journal_id, account_code, account_name, debit_amount, credit_amount",
    "journal_id",
    ids,
  );
  const linesByJournal = new Map<string, LineRow[]>();
  for (const l of lines) {
    const list = linesByJournal.get(l.journal_id);
    if (list) list.push(l);
    else linesByJournal.set(l.journal_id, [l]);
  }

  const out: ReceiptJournalRef[] = [];
  for (const j of journals) {
    if (linked.has(j.id)) continue;
    const detection = payments.get(j.receipt_id as string)?.detection;
    if (detection?.method === "cash") continue;
    const all = linesByJournal.get(j.id) ?? [];
    const credits = all.filter(
      (l) => (Number(l.credit_amount) || 0) > 0 && classifyAccountCode(l.account_code, categories) === "bs",
    );
    if (credits.length === 0) continue;
    out.push({
      journalId: j.id,
      receiptId: j.receipt_id as string,
      date: j.date,
      description: j.description ?? "",
      amount: credits.reduce((s, l) => s + (Number(l.credit_amount) || 0), 0),
      creditLineIds: credits.map((l) => l.id),
      creditAccountCode: credits[0].account_code,
      creditAccountName: credits[0].account_name ?? credits[0].account_code,
      debitAccountName: debitAccountLabel(all),
      method: detection?.method ?? "unknown",
      evidence: detection?.evidence ?? null,
    });
  }
  return out;
}

function rangeAround(txs: { date: string }[]): { from: string; to: string } {
  const dates = txs.map((t) => t.date).sort();
  return {
    from: shiftDate(dates[0], -MATCH_DAYS_AFTER),
    to: shiftDate(dates[dates.length - 1], MATCH_DAYS_BEFORE),
  };
}

/** まだ仕訳にしていない出金の明細に、同じ支払いと思われる領収書の仕訳があれば返す (明細 id → 領収書の仕訳)。 */
export async function findReceiptCandidates(txs: BankTransaction[]): Promise<Map<string, ReceiptJournalRef>> {
  const open = txs.filter((t) => t.status === "unmatched" && !t.journal_id && !Boolean(t.is_income));
  if (open.length === 0) return new Map();
  return matchTransactionsToReceipts(open, await loadReceiptJournalRefs(rangeAround(open)));
}

/** 領収書の仕訳に結び付けてある明細 (明細 id → その仕訳)。明細から作った仕訳は含めない。 */
export async function loadLinkedReceiptJournals(
  txs: BankTransaction[],
): Promise<Map<string, { journalId: string; date: string; description: string }>> {
  const linked = txs.filter((t) => t.status === "matched" && !!t.journal_id);
  if (linked.length === 0) return new Map();
  const journals = await selectIn<{ id: string; date: string; description: string | null; receipt_id: string | null }>(
    "journals",
    "id, date, description, receipt_id",
    "id",
    [...new Set(linked.map((t) => t.journal_id as string))],
  );
  const byId = new Map(journals.filter((j) => !!j.receipt_id).map((j) => [j.id, j]));
  const out = new Map<string, { journalId: string; date: string; description: string }>();
  for (const t of linked) {
    const j = byId.get(t.journal_id as string);
    if (j) out.set(t.id, { journalId: j.id, date: j.date, description: j.description ?? "" });
  }
  return out;
}

const linking = new Set<string>();

/** 画面に出ていた状態と、いまの DB が食い違っている (別の操作で変わった) */
export class LinkTargetChangedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LinkTargetChangedError";
  }
}

/**
 * 明細を、領収書の仕訳に結び付ける (新しい仕訳は作らない)。
 *
 * 明細は「仕訳済」になり、領収書の仕訳の支払元 (貸方) が、その口座の科目になる
 * (銀行 = 普通預金 / カード = 未払金)。変更前の値は「帳簿の見直し」の取り消しの履歴に入り、
 * 「取り消す」で支払元と結び付けの両方が戻る。
 *
 * replaceJournalId: いま明細が結び付いている「明細から作った仕訳」を削除して、結び付け直す
 * (二重計上を 1 つにまとめる時)。削除した仕訳も同じ操作として履歴に入り、「取り消す」で戻る。
 */
export async function linkTransactionToReceiptJournal(
  tx: Pick<BankTransaction, "id">,
  account: Pick<BankAccount, "account_type"> | undefined,
  receipt: Pick<ReceiptJournalRef, "journalId">,
  options: { replaceJournalId?: string } = {},
): Promise<{ toName: string; changedLines: number }> {
  if (linking.has(tx.id)) throw new LinkTargetChangedError("この明細は処理中です");
  linking.add(tx.id);
  try {
    // 画面の表示は古いかもしれないので、DB の現在の状態で判定する
    const { data: txData, error: txError } = await db
      .from("bank_transactions")
      .select("id, status, journal_id")
      .eq("id", tx.id)
      .single();
    if (txError) throw txError;
    const fresh = txData as { status: string; journal_id: string | null } | null;
    if (!fresh) throw new LinkTargetChangedError("この明細は既に削除されています");
    if (options.replaceJournalId) {
      // 消す前に、いまも「明細がこの仕訳に結び付いている」「その仕訳は明細から作ったもの」を確かめる
      if (fresh.journal_id !== options.replaceJournalId) {
        throw new LinkTargetChangedError("この明細の仕訳は、既に変更されています。一覧を読み直してください");
      }
      const { data: oldData, error: oldError } = await db
        .from("journals")
        .select("id, receipt_id")
        .eq("id", options.replaceJournalId)
        .single();
      if (oldError) throw oldError;
      const old = oldData as { receipt_id?: string | null } | null;
      if (!old) throw new LinkTargetChangedError("明細から作った仕訳が見つかりません（削除された可能性があります）");
      if (old.receipt_id) {
        throw new LinkTargetChangedError("この明細の仕訳には領収書が付いています。一覧を読み直してください");
      }
    } else if (fresh.status !== "unmatched" || fresh.journal_id) {
      throw new LinkTargetChangedError("この明細は既に仕訳済み（または除外済み）です");
    }

    const { data: journalData, error: journalError } = await db
      .from("journals")
      .select("id, date")
      .eq("id", receipt.journalId)
      .single();
    if (journalError) throw journalError;
    const journal = journalData as { id: string; date: string } | null;
    if (!journal) throw new LinkTargetChangedError("領収書の仕訳が見つかりません（削除された可能性があります）");
    const { data: others, error: othersError } = await db
      .from("bank_transactions")
      .select("id")
      .eq("journal_id", receipt.journalId)
      .limit(1);
    if (othersError) throw othersError;
    if (((others as unknown[] | null) ?? []).length > 0) {
      throw new LinkTargetChangedError("この領収書の仕訳は、既に別の明細に結び付いています");
    }

    // 貸方の行は、いまの仕訳から取り直す (候補を出した後に、仕訳が編集されているかもしれない)
    const categories = await loadAccountCategoryMap();
    const { data: lineData, error: lineError } = await db
      .from("journal_lines")
      .select("id, account_code, credit_amount")
      .eq("journal_id", receipt.journalId);
    if (lineError) throw lineError;
    const creditLineIds = ((lineData as { id: string; account_code: string; credit_amount: number | null }[] | null) ?? [])
      .filter((l) => (Number(l.credit_amount) || 0) > 0 && classifyAccountCode(l.account_code, categories) === "bs")
      .map((l) => l.id);
    if (creditLineIds.length === 0) {
      throw new LinkTargetChangedError("領収書の仕訳に、支払元 (貸方) の行がありません");
    }

    // 支払元の付け替えと結び付けを、ひとつの操作として保存する (失敗したら両方戻り、「取り消す」でも両方戻る)
    const counter = counterAccountOf(account);
    const result = await reassignLines({
      lineIds: creditLineIds,
      toCode: counter.code,
      link: {
        txId: tx.id,
        journalId: receipt.journalId,
        ...(options.replaceJournalId ? { replaceJournalId: options.replaceJournalId } : {}),
      },
    });
    return { toName: counter.name, changedLines: result.lines };
  } finally {
    linking.delete(tx.id);
  }
}

/** 結び付けを外した結果 */
export interface UnlinkResult {
  /** 領収書の仕訳の支払元を、結び付ける前の科目に戻せた */
  creditRestored: boolean;
  /**
   * 1 つにまとめた時に削除した「明細から作った仕訳」を戻した (明細は、その仕訳に結び付いた「仕訳済」に戻る)。
   * false なら、明細は「未処理」。
   */
  statementJournalRestored: boolean;
  /** 外した後の、領収書の仕訳の支払元 (貸方) の科目名 */
  creditAccountName: string;
}

/**
 * 領収書の仕訳への結び付けを外す (明細を「未処理」に戻す)。
 *
 * 結び付けた時の操作が取り消しの履歴に残っていれば、領収書の仕訳の支払元も、結び付ける前の科目に戻す。
 * 二重計上を 1 つにまとめた結び付けなら、その時に削除した「明細から作った仕訳」も戻す (= まとめる前の状態)。
 * 履歴に無い時は、支払元は変えない (結び付ける前の値が分からないので)。違っていれば、利用者が
 * 「帳簿の見直し → 支払元」で直す (結び付けを外した仕訳は、そこにまた出てくる)。
 * 明細から作った仕訳 (領収書が付いていない) は対象外: そちらは仕訳を削除すると「未処理」に戻る。
 */
export async function unlinkTransactionFromReceipt(txId: string): Promise<UnlinkResult> {
  const { data, error } = await db.from("bank_transactions").select("id, journal_id").eq("id", txId).single();
  if (error) throw error;
  const journalId = (data as { journal_id?: string | null } | null)?.journal_id;
  if (!journalId) throw new LinkTargetChangedError("この明細は、既に結び付けが外れています");
  const { data: journalData, error: journalError } = await db
    .from("journals")
    .select("id, receipt_id")
    .eq("id", journalId)
    .single();
  if (journalError) throw journalError;
  const journal = journalData as { receipt_id?: string | null } | null;
  if (journal && !journal.receipt_id) {
    throw new LinkTargetChangedError("この明細の仕訳は、明細から作ったものです。外すには、仕訳帳で仕訳を削除してください");
  }

  const undone = await undoStatementLink({ txId, journalId });
  if (!undone || undone.links === 0) {
    // 履歴に無い (または履歴からは外せなかった) 時は、結び付けだけを外す
    const { error: updateError } = await db
      .from("bank_transactions")
      .update({ status: "unmatched", journal_id: null })
      .eq("id", txId);
    if (updateError) throw updateError;
  }

  const categories = await loadAccountCategoryMap();
  const { data: lineData } = await db
    .from("journal_lines")
    .select("account_code, account_name, credit_amount")
    .eq("journal_id", journalId);
  const credit = (
    (lineData as { account_code: string; account_name: string | null; credit_amount: number | null }[] | null) ?? []
  ).find((l) => (Number(l.credit_amount) || 0) > 0 && classifyAccountCode(l.account_code, categories) === "bs");
  return {
    creditRestored: !!undone && undone.lines > 0,
    statementJournalRestored: !!undone && undone.restoredJournals > 0,
    creditAccountName: credit?.account_name ?? credit?.account_code ?? "",
  };
}

/** 明細と領収書の両方から仕訳が作られている支払い */
export interface DoubleCounted {
  tx: Pick<BankTransaction, "id" | "date" | "description" | "amount" | "bank_account_id">;
  account: Pick<BankAccount, "id" | "name" | "account_type"> | null;
  /** 明細から作った仕訳 (消す側) */
  statementJournalId: string;
  /** その借方の科目名 */
  statementAccountName: string;
  /** 領収書から作った仕訳 (残す側) */
  receipt: ReceiptJournalRef;
}

/**
 * 明細から作った仕訳と、領収書から作った仕訳の両方がある支払いを探す。
 * 明細側は「仕訳済」で、その仕訳に領収書が付いていないもの (= 明細取込の「仕訳」で作ったもの)。
 */
export async function findDoubleCountedPayments(range?: { from: string; to: string }): Promise<DoubleCounted[]> {
  let query = db
    .from("bank_transactions")
    .select("id, bank_account_id, date, description, amount, is_income, journal_id, status")
    .eq("status", "matched");
  if (range) query = query.gte("date", range.from).lte("date", range.to);
  const { data, error } = await query;
  if (error) throw error;
  const txs = ((data as (BankTransaction & { is_income: boolean | number })[] | null) ?? []).filter(
    (t) => !!t.journal_id && !Boolean(t.is_income),
  );
  if (txs.length === 0) return [];

  // 明細側の仕訳に領収書が付いているもの (= 既に結び付けたもの) は除く
  const statementJournalIds = [...new Set(txs.map((t) => t.journal_id as string))];
  const statementJournals = await selectIn<{ id: string; receipt_id: string | null }>(
    "journals",
    "id, receipt_id",
    "id",
    statementJournalIds,
  );
  const plain = new Set(statementJournals.filter((j) => !j.receipt_id).map((j) => j.id));
  const targets = txs.filter((t) => plain.has(t.journal_id as string));
  if (targets.length === 0) return [];

  const matches = matchTransactionsToReceipts(targets, await loadReceiptJournalRefs(rangeAround(targets)));
  if (matches.size === 0) return [];
  const matched = targets.filter((t) => matches.has(t.id));

  const statementLines = await selectIn<LineRow>(
    "journal_lines",
    "id, journal_id, account_code, account_name, debit_amount, credit_amount",
    "journal_id",
    [...new Set(matched.map((t) => t.journal_id as string))],
  );
  const statementLinesByJournal = new Map<string, LineRow[]>();
  for (const l of statementLines) {
    const list = statementLinesByJournal.get(l.journal_id);
    if (list) list.push(l);
    else statementLinesByJournal.set(l.journal_id, [l]);
  }

  const { data: accountData, error: accountError } = await db
    .from("bank_accounts")
    .select("id, name, account_type");
  if (accountError) throw accountError;
  const accounts = new Map(
    ((accountData as Pick<BankAccount, "id" | "name" | "account_type">[] | null) ?? []).map((a) => [a.id, a]),
  );

  return matched
    .map((t) => ({
      tx: { id: t.id, date: t.date, description: t.description, amount: t.amount, bank_account_id: t.bank_account_id },
      account: accounts.get(t.bank_account_id) ?? null,
      statementJournalId: t.journal_id as string,
      statementAccountName: debitAccountLabel(statementLinesByJournal.get(t.journal_id as string) ?? []),
      receipt: matches.get(t.id) as ReceiptJournalRef,
    }))
    .sort((a, b) => a.tx.date.localeCompare(b.tx.date) || a.tx.id.localeCompare(b.tx.id));
}

/**
 * 二重になっている支払いを 1 つにする: 明細から作った仕訳を消し、明細を領収書の仕訳に結び付ける。
 *
 * 削除と結び付けは 1 つの操作として「帳簿の見直し」の取り消しの履歴に入る。「取り消す」(または
 * 明細取込の「外す」) で、削除した仕訳・結び付け・支払元がまとめて元に戻る。
 * 仕訳帳の「直近の一括削除を取り消す」の履歴には積まない (そちらは 3 回分しか無く、続けてまとめると
 * 最初の仕訳が戻せなくなる。片方だけを戻して、気づけない二重計上が出来ることもある)。
 */
export async function mergeDoubleCounted(
  d: Pick<DoubleCounted, "tx" | "account" | "statementJournalId" | "receipt">,
): Promise<{ toName: string }> {
  const linked = await linkTransactionToReceiptJournal(d.tx, d.account ?? undefined, d.receipt, {
    replaceJournalId: d.statementJournalId,
  });
  return { toName: linked.toName };
}
