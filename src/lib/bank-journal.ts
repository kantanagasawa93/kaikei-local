/**
 * 銀行・カード明細の取り込みと仕訳化 (明細取込ページの処理を切り出したもの)。
 *
 * 直した点:
 *   - 同じ期間の CSV をもう一度取り込むと、同じ明細が丸ごと二重に入っていた
 *     (銀行の CSV は期間が重なるのが普通) → 既に入っている明細は飛ばす
 *   - 「仕訳作成」を素早く 2 回押すと仕訳が 2 本できた → 処理中・仕訳済みは拒否
 *   - DB エラーを見ておらず、明細の無い仕訳が残ったまま「仕訳済み」になり得た
 *   - 消費税額を税区分に関係なく 10/110 で計算していた (対象外・軽減 8% でも 10%)
 *
 * 取り込みの記録 (Round 41): 取り込んだ CSV ごとに bank_statement_imports に 1 行を残し、入れた明細に import_id を付ける。
 * 読み方が違っていた・口座を選びまちがえた時に、その取り込みで入った明細だけを取り消せる (undoStatementImport)。
 * 取り消すのは、まだ何もしていない明細だけ (仕訳にした・領収書に結び付けた明細は残す)。
 *
 * 明細を消す (Round 42): 1 件ずつ (deleteStatementRows)・取り込みの記録が無い明細をまとめて (deleteUnrecordedStatementRows)。
 * どちらも、消す前の値を取り消しの履歴 (undo-stack) に積み、「削除を取り消す」(undoStatementDelete) で戻せる。
 * 取り込みの取り消し (undoStatementImport) も同じ処理を通る。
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
import { dropUndo, peekUndo, pushUndo } from "@/lib/undo-stack";
import type { ParsedTransaction } from "@/lib/csv-import";
import type { AutoRule, BankAccount, BankTransaction, FixedAsset } from "@/types";

// ---------------------------------------------------------------------------
// 取り込み
// ---------------------------------------------------------------------------

type StatementRowKey = {
  date: string;
  description: string;
  amount: number;
  is_income: boolean | number;
  balance_after: number | null;
};

const hasBalance = (t: Pick<StatementRowKey, "balance_after">) => t.balance_after !== null && t.balance_after !== undefined;
/** 残高のある行: 同じ日・金額・向きで、取引後の残高まで同じなら同じ明細 (摘要は見ない) */
const balanceKey = (t: StatementRowKey) => [t.date, t.amount, t.is_income ? 1 : 0, t.balance_after].join("\u0000");
/** 残高の無い行: 同じ日・摘要・金額・向き */
const textKey = (t: StatementRowKey) => [t.date, t.description, t.amount, t.is_income ? 1 : 0].join("\u0000");

/** 取込済みの明細 (id があれば、摘要を直す対象にできる) */
type ExistingStatementRow = Pick<BankTransaction, "date" | "description" | "amount" | "is_income" | "balance_after"> & {
  id?: string;
};

export interface StatementMatch<T> {
  /** まだ DB に無い明細 */
  fresh: T[];
  /**
   * 取込済みの明細のうち、CSV の摘要が「いまの摘要 + 続き」になっているもの。
   * 摘要の続きの列 (三菱UFJ銀行の「摘要内容」など) を読んでいなかった時に取り込んだ明細の摘要を、新しい方に直す
   */
  refresh: { id: string; description: string }[];
}

/**
 * 取り込む明細を、取込済みの明細と突き合わせる (純関数)。
 *   1. 残高のある行どうしは、日付・金額・向き・残高で比べる (摘要は見ない)。同じ日に同じ金額が 2 回あっても、残高が違う。
 *      摘要の書き方が変わっても (読む列が増えた・銀行が書き方を変えた) 二重に取り込まない
 *   2. 残った行は、日付・摘要・金額・向きで比べる。どちらかに残高が無い時だけ (両方に残高があって違うなら、別の明細)
 * 同じ日・同じ摘要・同じ金額の明細が本当に 2 件あることもあるので、件数で比べる:
 * CSV に 3 件・DB に 1 件なら 2 件を新規として扱う。
 */
export function matchStatementRows<T extends ParsedTransaction>(parsed: T[], existing: ExistingStatementRow[]): StatementMatch<T> {
  const used = new Array<boolean>(existing.length).fill(false);
  const byBalance = new Map<string, number[]>();
  const byText = new Map<string, number[]>();
  const push = (map: Map<string, number[]>, key: string, i: number) => {
    const list = map.get(key);
    if (list) list.push(i);
    else map.set(key, [i]);
  };
  existing.forEach((e, i) => {
    if (hasBalance(e)) push(byBalance, balanceKey(e), i);
    push(byText, textKey(e), i);
  });
  const take = (list: number[] | undefined, ok: (i: number) => boolean): number => {
    if (!list) return -1;
    const found = list.find((i) => !used[i] && ok(i));
    if (found === undefined) return -1;
    used[found] = true;
    return found;
  };

  const refresh: StatementMatch<T>["refresh"] = [];
  const rest: T[] = [];
  for (const p of parsed) {
    const i = hasBalance(p) ? take(byBalance.get(balanceKey(p)), () => true) : -1;
    if (i < 0) {
      rest.push(p);
      continue;
    }
    const e = existing[i];
    if (e.id && e.description && p.description !== e.description && p.description.startsWith(`${e.description} `)) {
      refresh.push({ id: e.id, description: p.description });
    }
  }
  const fresh: T[] = [];
  for (const p of rest) {
    const withBalance = hasBalance(p);
    if (take(byText.get(textKey(p)), (i) => !withBalance || !hasBalance(existing[i])) >= 0) continue;
    fresh.push(p);
  }
  return { fresh, refresh };
}

/** 取り込む明細のうち、まだ DB に無い分だけを返す (純関数。matchStatementRows の fresh) */
export function selectNewTransactions<T extends ParsedTransaction>(parsed: T[], existing: ExistingStatementRow[]): T[] {
  return matchStatementRows(parsed, existing).fresh;
}

/** CSV から読んだ明細を口座に取り込む。既に入っている明細は飛ばす。 */
/** 取り込んだ CSV ごとの記録 (bank_statement_imports) */
export interface StatementImport {
  id: string;
  bank_account_id: string;
  file_name: string | null;
  format_name: string | null;
  /** CSV から読めた明細の件数 */
  row_count: number;
  /** そのうち、新しく入れた件数 (取込済みと重なった分を除く) */
  added_count: number;
  date_from: string | null;
  date_to: string | null;
  /** 出金 (カードは利用)・入金 (カードは返金) の合計 (CSV 全体) */
  total_out: number;
  total_in: number;
  /** カードの明細に書かれていた合計・支払日 (書かれていた時だけ) */
  statement_total: number | null;
  payment_date: string | null;
  created_at: string;
}

/** 取り込みの記録に残す、CSV のこと */
export interface StatementImportMeta {
  fileName?: string | null;
  formatName?: string | null;
  statementTotal?: number | null;
  paymentDate?: string | null;
}

/** 取り込みの記録と、いま残っている明細の数 */
export interface StatementImportRow extends StatementImport {
  /** この取り込みで入った明細のうち、いま残っている数 */
  remaining: number;
  /** そのうち、仕訳にした・領収書に結び付けた明細 (取り消しても残る) */
  handled: number;
}

/**
 * 明細を取り込む。既に入っている明細は飛ばす (matchStatementRows)。
 * 新しく入れた明細があれば、取り込みの記録を 1 行残す (importId)。
 * updated: 取込済みの明細のうち、摘要に続きの列を足した件数 (取り込みの取り消しでは戻さない)
 */
export async function importBankTransactions(
  bankAccountId: string,
  parsed: ParsedTransaction[],
  meta: StatementImportMeta = {},
): Promise<{ added: number; skipped: number; importId: string | null; updated: number }> {
  if (parsed.length === 0) return { added: 0, skipped: 0, importId: null, updated: 0 };
  const dates = parsed.map((p) => p.date).sort();
  const { data, error } = await db
    .from("bank_transactions")
    .select("id, date, description, amount, is_income, balance_after")
    .eq("bank_account_id", bankAccountId)
    .gte("date", dates[0])
    .lte("date", dates[dates.length - 1]);
  if (error) throw error;
  const { fresh, refresh } = matchStatementRows(parsed, (data as BankTransaction[] | null) ?? []);
  let updated = 0;
  for (const r of refresh) {
    const { error: refreshError } = await db.from("bank_transactions").update({ description: r.description }).eq("id", r.id);
    if (refreshError) throw refreshError;
    updated += 1;
  }
  if (fresh.length === 0) return { added: 0, skipped: parsed.length, importId: null, updated };

  // 取り込みの記録を先に作る (明細に import_id を付けるため)。件数は、入れ終わってから書く
  const importId = crypto.randomUUID();
  const sumOf = (income: boolean) => parsed.reduce((s, t) => s + (t.is_income === income ? t.amount : 0), 0);
  const { error: importError } = await db.from("bank_statement_imports").insert({
    id: importId,
    bank_account_id: bankAccountId,
    file_name: meta.fileName ?? null,
    format_name: meta.formatName ?? null,
    row_count: parsed.length,
    added_count: 0,
    date_from: dates[0],
    date_to: dates[dates.length - 1],
    total_out: sumOf(false),
    total_in: sumOf(true),
    statement_total: meta.statementTotal ?? null,
    payment_date: meta.paymentDate ?? null,
  });
  if (importError) throw importError;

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
      import_id: importId,
    }));
    const { error: insertError } = await db.from("bank_transactions").insert(batch);
    if (insertError) {
      // 入った分は、取り込みの記録に残す (その分だけを取り消せる)。1 件も入っていなければ、記録ごと消す
      if (added > 0) await db.from("bank_statement_imports").update({ added_count: added }).eq("id", importId);
      else await db.from("bank_statement_imports").delete().eq("id", importId);
      throw new Error(
        `${added} 件まで取り込んだところで失敗しました（もう一度取り込むと、残りだけが追加されます）: ${
          (insertError as Error).message ?? insertError
        }`,
      );
    }
    added += batch.length;
  }
  const { error: countError } = await db.from("bank_statement_imports").update({ added_count: added }).eq("id", importId);
  if (countError) throw countError;
  return { added, skipped: parsed.length - fresh.length, importId, updated };
}

type ImportedTxState = { id: string; import_id: string | null; status: string; journal_id: string | null };

/** 仕訳にした・領収書に結び付けた明細 (取り込みを取り消しても残す) */
const isHandledTx = (t: Pick<ImportedTxState, "status" | "journal_id">) => t.status === "matched" || !!t.journal_id;

/** 口座の取り込みの記録 (新しい順)。明細が 1 件も残っていない記録は出さない */
export async function loadStatementImports(bankAccountId: string): Promise<StatementImportRow[]> {
  const { data, error } = await db
    .from("bank_statement_imports")
    .select("*")
    .eq("bank_account_id", bankAccountId)
    .order("created_at", { ascending: false });
  if (error) throw error;
  const imports = (data as StatementImport[] | null) ?? [];
  if (imports.length === 0) return [];

  const counts = new Map<string, { remaining: number; handled: number }>();
  for (let i = 0; i < imports.length; i += 200) {
    const { data: txData, error: txError } = await db
      .from("bank_transactions")
      .select("id, import_id, status, journal_id")
      .in(
        "import_id",
        imports.slice(i, i + 200).map((m) => m.id),
      );
    if (txError) throw txError;
    for (const t of (txData as ImportedTxState[] | null) ?? []) {
      if (!t.import_id) continue;
      const c = counts.get(t.import_id) ?? { remaining: 0, handled: 0 };
      c.remaining += 1;
      if (isHandledTx(t)) c.handled += 1;
      counts.set(t.import_id, c);
    }
  }
  return imports
    .map((m) => ({ ...m, ...(counts.get(m.id) ?? { remaining: 0, handled: 0 }) }))
    .filter((m) => m.remaining > 0);
}

/**
 * 取り込みを取り消す: その取り込みで入った明細のうち、まだ何もしていないもの (未処理・除外) を消す。
 * 仕訳にした・領収書に結び付けた明細は残す (kept)。全部を消せた時は、取り込みの記録も消す。
 * 同じ CSV をもう一度取り込めば、消した明細は戻る (「削除を取り消す」でも戻せる)。
 */
export async function undoStatementImport(importId: string): Promise<{ removed: number; kept: number }> {
  const { data, error } = await db.from("bank_transactions").select("*").eq("import_id", importId);
  if (error) throw error;
  return removeStatementRows((data as StoredStatementRow[] | null) ?? []);
}

// ---------------------------------------------------------------------------
// 明細を消す・消したのを取り消す
// ---------------------------------------------------------------------------

/** DB の明細 1 行 */
type StoredStatementRow = BankTransaction;

/** 消した明細を戻すための控え (消す前の値) */
interface DeletedStatementRow {
  id: string;
  bank_account_id: string;
  date: string;
  description: string;
  amount: number;
  balance_after: number | null;
  category: string | null;
  is_income: boolean | number;
  status: "unmatched" | "ignored";
  import_id: string | null;
  created_at: string | null;
}

/** 取り消しの履歴の 1 回分 */
export interface StatementDeleteUndo {
  /** 消した時刻 (UTC・SQLite の datetime('now') と同じ書き方)。これより後に入った同じ明細は、取り込み直したものとして数える */
  deletedAt: string;
  rows: DeletedStatementRow[];
  /** 明細が 1 件も残らなくなるので、一緒に消した取り込みの記録 */
  imports: StatementImport[];
}

/** 取り消しの履歴を持つ app_settings のキー */
export const STATEMENT_DELETE_UNDO_KEY = "statement_delete_undo";

const sqliteNow = () => new Date().toISOString().slice(0, 19).replace("T", " ");

/**
 * 明細を消す: まだ何もしていない明細 (未処理・除外) だけ。仕訳にした・領収書に結び付けた明細は消さない (kept)。
 * 消す前の値を取り消しの履歴に積む (undoStatementDelete で戻せる)。
 * 取り込みで入った明細が 1 件も残らなくなる時は、その取り込みの記録も消す
 * (明細の無い記録が、カードの請求額と引き落としの突き合わせに使われ続けないように)。
 */
async function removeStatementRows(rows: readonly StoredStatementRow[]): Promise<{ removed: number; kept: number }> {
  const removable = rows.filter((t) => !isHandledTx(t));
  const kept = rows.length - removable.length;
  if (removable.length === 0) return { removed: 0, kept };

  // 取り込みの記録のうち、この削除で明細が残らなくなるもの
  const removingByImport = new Map<string, number>();
  for (const r of removable) {
    if (r.import_id) removingByImport.set(r.import_id, (removingByImport.get(r.import_id) ?? 0) + 1);
  }
  const emptied: StatementImport[] = [];
  const importIds = [...removingByImport.keys()];
  for (let i = 0; i < importIds.length; i += 200) {
    const chunk = importIds.slice(i, i + 200);
    const { data: siblings, error: siblingsError } = await db.from("bank_transactions").select("id, import_id").in("import_id", chunk);
    if (siblingsError) throw siblingsError;
    const totals = new Map<string, number>();
    for (const s of (siblings as { import_id: string | null }[] | null) ?? []) {
      if (s.import_id) totals.set(s.import_id, (totals.get(s.import_id) ?? 0) + 1);
    }
    const emptyIds = chunk.filter((id) => (totals.get(id) ?? 0) <= (removingByImport.get(id) ?? 0));
    if (emptyIds.length === 0) continue;
    const { data: records, error: recordsError } = await db.from("bank_statement_imports").select("*").in("id", emptyIds);
    if (recordsError) throw recordsError;
    emptied.push(...((records as StatementImport[] | null) ?? []));
  }

  const entry: StatementDeleteUndo = {
    deletedAt: sqliteNow(),
    rows: removable.map((r) => ({
      id: r.id,
      bank_account_id: r.bank_account_id,
      date: r.date,
      description: r.description,
      amount: Number(r.amount),
      balance_after: r.balance_after === null || r.balance_after === undefined ? null : Number(r.balance_after),
      category: r.category ?? null,
      is_income: Boolean(r.is_income),
      status: r.status === "ignored" ? "ignored" : "unmatched",
      import_id: r.import_id ?? null,
      created_at: r.created_at ?? null,
    })),
    imports: emptied,
  };
  const undoId = await pushUndo(STATEMENT_DELETE_UNDO_KEY, entry);
  try {
    for (let i = 0; i < removable.length; i += 200) {
      const ids = removable.slice(i, i + 200).map((r) => r.id);
      // 選んだ後に仕訳にされた明細は消さない (status を条件に付ける)
      const { error: deleteError } = await db.from("bank_transactions").delete().in("id", ids).neq("status", "matched");
      if (deleteError) throw deleteError;
    }
    for (let i = 0; i < emptied.length; i += 200) {
      const { error: recordError } = await db
        .from("bank_statement_imports")
        .delete()
        .in(
          "id",
          emptied.slice(i, i + 200).map((m) => m.id),
        );
      if (recordError) throw recordError;
    }
  } catch (e) {
    // 途中まで消えた分を、控えから戻す。戻せた時だけ履歴から外す (戻せなかった時は「削除を取り消す」で戻せるように残す)
    try {
      await restoreDeletedStatements(entry);
      await dropUndo(STATEMENT_DELETE_UNDO_KEY, undoId);
    } catch (restoreError) {
      console.warn("[bank-journal] 消しかけた明細を戻せませんでした (取り消しの履歴に残しています):", restoreError);
    }
    throw new Error(`明細を消せませんでした: ${(e as Error)?.message ?? e}`);
  }
  return { removed: removable.length, kept };
}

/** 明細を選んで消す (1 件ずつ消す時もこれ)。仕訳にした・領収書に結び付けた明細は消さない */
export async function deleteStatementRows(ids: readonly string[]): Promise<{ removed: number; kept: number }> {
  const unique = [...new Set(ids)];
  const rows: StoredStatementRow[] = [];
  for (let i = 0; i < unique.length; i += 200) {
    const { data, error } = await db
      .from("bank_transactions")
      .select("*")
      .in("id", unique.slice(i, i + 200));
    if (error) throw error;
    rows.push(...((data as StoredStatementRow[] | null) ?? []));
  }
  return removeStatementRows(rows);
}

/**
 * 取り込みの記録が無い明細 (記録を残すようになる前の版で取り込んだもの) の数。
 * removable: そのうち、まだ何もしていない (消せる) 明細
 */
export async function countUnrecordedStatementRows(bankAccountId: string): Promise<{ total: number; removable: number }> {
  const { data, error } = await db
    .from("bank_transactions")
    .select("id, import_id, status, journal_id")
    .eq("bank_account_id", bankAccountId)
    .eq("import_id", null);
  if (error) throw error;
  const rows = (data as ImportedTxState[] | null) ?? [];
  return { total: rows.length, removable: rows.filter((t) => !isHandledTx(t)).length };
}

/**
 * 取り込みの記録が無い明細のうち、まだ何もしていないものを、まとめて消す
 * (前の版で読み違えた CSV を、取り込み直す時に使う)。仕訳にした・領収書に結び付けた明細は残す
 */
export async function deleteUnrecordedStatementRows(bankAccountId: string): Promise<{ removed: number; kept: number }> {
  const { data, error } = await db
    .from("bank_transactions")
    .select("*")
    .eq("bank_account_id", bankAccountId)
    .eq("import_id", null);
  if (error) throw error;
  return removeStatementRows((data as StoredStatementRow[] | null) ?? []);
}

/**
 * 控えから明細を戻す。
 *   - 消した時の id のまま入れる (まだ残っている id は入れない)
 *   - 消した後に入った同じ明細 (同じ CSV を取り込み直した) がある時は、その分を戻さない (二重にしない)
 *   - 一緒に消した取り込みの記録も戻す。記録がもう無い明細は、記録なしで戻す
 *   - 口座ごと削除されている明細は戻さない (skipped に数える)
 */
async function restoreDeletedStatements(entry: StatementDeleteUndo): Promise<{ restored: number; skipped: number }> {
  if (entry.rows.length === 0) return { restored: 0, skipped: 0 };
  const accountIds = [...new Set(entry.rows.map((r) => r.bank_account_id))];
  const { data: accounts, error: accountsError } = await db.from("bank_accounts").select("id").in("id", accountIds);
  if (accountsError) throw accountsError;
  const liveAccounts = new Set(((accounts as { id: string }[] | null) ?? []).map((a) => a.id));
  const targets = entry.rows.filter((r) => liveAccounts.has(r.bank_account_id));
  if (targets.length === 0) return { restored: 0, skipped: entry.rows.length };

  // 取り込みの記録を先に戻す (明細の import_id が指す)
  const wantedImports = [...new Set(targets.map((r) => r.import_id).filter((id): id is string => !!id))];
  const liveImports = new Set<string>();
  for (let i = 0; i < wantedImports.length; i += 200) {
    const { data, error } = await db
      .from("bank_statement_imports")
      .select("id")
      .in("id", wantedImports.slice(i, i + 200));
    if (error) throw error;
    for (const m of (data as { id: string }[] | null) ?? []) liveImports.add(m.id);
  }
  for (const m of entry.imports) {
    if (liveImports.has(m.id) || !liveAccounts.has(m.bank_account_id) || !wantedImports.includes(m.id)) continue;
    const { error } = await db.from("bank_statement_imports").insert({ ...m });
    if (error) throw error;
    liveImports.add(m.id);
  }

  let restored = 0;
  for (const accountId of accountIds) {
    const mine = targets.filter((r) => r.bank_account_id === accountId);
    if (mine.length === 0) continue;
    const dates = mine.map((r) => r.date).sort();
    const { data, error } = await db
      .from("bank_transactions")
      .select("id, date, description, amount, is_income, balance_after, created_at")
      .eq("bank_account_id", accountId)
      .gte("date", dates[0])
      .lte("date", dates[dates.length - 1]);
    if (error) throw error;
    const current = (data as (ExistingStatementRow & { id: string; created_at: string | null })[] | null) ?? [];
    const currentIds = new Set(current.map((c) => c.id));
    const candidates = mine
      .filter((r) => !currentIds.has(r.id))
      .map((r) => ({
        ...r,
        is_income: Boolean(r.is_income),
        suggested_account_code: null,
        suggested_account_name: r.category,
      }));
    // 消した後に入った明細とだけ比べる (前からある同じ日・同じ金額の明細は、別の明細)
    const addedLater = current.filter((c) => !!c.created_at && c.created_at > entry.deletedAt);
    const fresh = matchStatementRows(candidates, addedLater).fresh;
    for (let i = 0; i < fresh.length; i += 200) {
      const batch = fresh.slice(i, i + 200).map((r) => ({
        id: r.id,
        bank_account_id: r.bank_account_id,
        date: r.date,
        description: r.description,
        amount: r.amount,
        balance_after: r.balance_after,
        is_income: r.is_income,
        category: r.category,
        status: r.status,
        import_id: r.import_id && liveImports.has(r.import_id) ? r.import_id : null,
        ...(r.created_at ? { created_at: r.created_at } : {}),
      }));
      const { error: insertError } = await db.from("bank_transactions").insert(batch);
      if (insertError) throw insertError;
      restored += batch.length;
    }
  }
  return { restored, skipped: entry.rows.length - restored };
}

/** 直前の削除 (「削除を取り消す」で戻るもの)。無ければ null */
export async function peekStatementDelete(): Promise<{ count: number; bankAccountIds: string[]; older: number } | null> {
  const top = await peekUndo<StatementDeleteUndo>(STATEMENT_DELETE_UNDO_KEY);
  if (!top || !Array.isArray(top.entry.rows)) return null;
  return {
    count: top.entry.rows.length,
    bankAccountIds: [...new Set(top.entry.rows.map((r) => r.bank_account_id))],
    older: top.older,
  };
}

/**
 * 直前の削除を取り消す (新しい方から 1 回ずつ)。
 * skipped: 戻さなかった明細 (消した後で同じ CSV を取り込み直してあった・すでに戻っていた)
 */
export async function undoStatementDelete(): Promise<{ restored: number; skipped: number } | null> {
  const top = await peekUndo<StatementDeleteUndo>(STATEMENT_DELETE_UNDO_KEY);
  if (!top) return null;
  if (!Array.isArray(top.entry.rows) || !Array.isArray(top.entry.imports)) {
    await dropUndo(STATEMENT_DELETE_UNDO_KEY, top.undoId);
    return { restored: 0, skipped: 0 };
  }
  const result = await restoreDeletedStatements(top.entry);
  await dropUndo(STATEMENT_DELETE_UNDO_KEY, top.undoId);
  return result;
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
