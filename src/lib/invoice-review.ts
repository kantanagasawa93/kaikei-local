/**
 * インボイスの見直し (帳簿の見直し → インボイス)。
 *
 * 2023-10-01 からは、インボイス (適格請求書) の無い仕入は、本則課税では経過措置の割合
 * (80%。2026-10-01 からは 70% …) しか控除できない (consumption-tax.ts noInvoiceCreditPercent)。
 * 領収書から作った仕訳は、これまでどれも「インボイスあり」の税区分 (課対仕入10% など) で作っていたので、
 * 登録番号 (T + 13 桁) の見当たらない領収書の仕訳を並べ、「インボイスなし」にするか、そのままにするかを利用者が決める。
 *
 * 一覧に出さないもの:
 *   - 2023-09-30 以前の仕入 (インボイス制度の前)
 *   - 税込 1 万円未満の仕入 (少額特例。2029-09-30 まで。基準期間の課税売上高が 1 億円以下などの事業者)
 *   - 本文に登録番号が書かれている領収書 / 取引先マスタに登録番号がある取引先の領収書
 *   - 「このままでよい」にしたもの (電車・バスの運賃 (3 万円未満)・自動販売機・郵便ポストに入れた郵便などは、
 *     インボイスが無くても全額を控除できる)
 *
 * 付け替えは税区分だけ (P10 → P10N、P08R・P08 → P08RN)。金額・税額は変えない (控除できる額は消費税の計算で決まる)。
 * 変更前の値を履歴に積んでから書き、失敗した時も「取り消す」も、その値から戻す (account-reassign.ts と同じ形)。
 */

import { db } from "@/lib/localDb";
import { deleteSetting, getSettingStrict, setSetting } from "@/lib/app-settings";
import { noInvoiceCreditPercent } from "@/lib/consumption-tax";
import { todayLocal } from "@/lib/date-utils";
import { NO_INVOICE_TAX_CODE, getTaxClass } from "@/lib/tax-classes";
import { UNDO_STACK_DEPTH, dropUndo, peekUndo, pushUndo } from "@/lib/undo-stack";

/** インボイス制度が始まった日 */
export const INVOICE_START = "2023-10-01";
/** 少額特例: 1 回の取引の課税仕入が税込でこの額未満なら、インボイスが無くても全額を控除できる */
export const SMALL_PURCHASE_LIMIT = 10_000;
/** 少額特例が使える最後の日 */
export const SMALL_PURCHASE_UNTIL = "2029-09-30";

const DISMISSED_KEY = "invoice_review_dismissed";
const UNDO_KEY = "invoice_review_undo";
const CHUNK = 400;

/** 少額特例で、インボイスが無くても全額を控除できる仕入か (amount は、その取引の課税仕入の税込合計) */
export function isSmallPurchaseExempt(date: string, amount: number): boolean {
  return date <= SMALL_PURCHASE_UNTIL && amount < SMALL_PURCHASE_LIMIT;
}

/**
 * 本文に書かれた登録番号 (T + 13 桁) を返す。無ければ null。
 * 読み取りで入る空白・ハイフン (「T1-2345-6789-0123」「T 1234 5678 9012 3」)・全角を許す。
 * 英字の続きの T (「SHIRT」+ JAN コードの 13 桁) は登録番号としない。
 */
export function findInvoiceNumber(text: string | null | undefined): string | null {
  if (!text) return null;
  const compact = text.normalize("NFKC").replace(/[\s\-‐‑‒–—―ー－−]/g, "");
  // 後読み ((?<=…)) は古い WebKit で構文エラーになるので、前の文字は捕捉グループで見る
  const m = /(^|[^A-Za-z])[Tt](\d{13})(?!\d)/.exec(compact);
  return m ? `T${m[2]}` : null;
}

/** 取引先マスタの登録番号として正しい形か */
export function isValidInvoiceNumber(value: string | null | undefined): boolean {
  if (!value) return false;
  return /^T\d{13}$/.test(value.normalize("NFKC").replace(/[\s\-‐‑‒–—―ー－−]/g, "").toUpperCase());
}

export interface InvoiceReviewRow {
  journalId: string;
  receiptId: string;
  date: string;
  description: string;
  vendorName: string | null;
  /** インボイスありの税区分で数えている仕入 (税込。返品などを引いた後) */
  amount: number;
  /** amount の税率ごとの内訳 (10% / 8%) */
  standard: number;
  reduced: number;
  /** インボイスなしにした時に控除できる割合 (仕入をした日で決まる) */
  creditPercent: number;
  /** インボイスありの税区分の名前 (課対仕入10% など) */
  taxNames: string[];
}

interface JournalRow {
  id: string;
  date: string;
  description: string | null;
  receipt_id: string | null;
}

interface LineRow {
  id: string;
  journal_id: string;
  debit_amount: number | null;
  credit_amount: number | null;
  tax_code: string | null;
}

async function selectIn<T>(table: string, columns: string, column: string, ids: string[]): Promise<T[]> {
  const out: T[] = [];
  for (let i = 0; i < ids.length; i += CHUNK) {
    const { data, error } = await db.from(table).select(columns).in(column, ids.slice(i, i + CHUNK));
    if (error) throw error;
    out.push(...((data as T[] | null) ?? []));
  }
  return out;
}

/**
 * 「このままでよい」と言われた仕訳 (id → その時の金額)。金額が変わったら、もう一度確かめる。
 * 読めなかった時は投げる (空として扱うと、足して書き戻す時にそれまでの分を消してしまう)。
 */
async function loadDismissed(): Promise<Record<string, string>> {
  const raw = await getSettingStrict(DISMISSED_KEY);
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, string>) : {};
  } catch {
    return {};
  }
}

/** 見直しの年の既定。確定申告の時期 (1〜3 月) は前の年、それ以外は今年。制度の前の年は選ばない */
export function defaultInvoiceReviewYear(today: string = todayLocal()): number {
  const year = Number(today.slice(0, 4));
  const month = Number(today.slice(5, 7));
  return Math.max(Number(INVOICE_START.slice(0, 4)), month <= 3 ? year - 1 : year);
}

/** 見直しで選べる年 (制度が始まった年から今年まで。新しい年が先) */
export function invoiceReviewYears(today: string = todayLocal()): number[] {
  const first = Number(INVOICE_START.slice(0, 4));
  const last = Math.max(first, Number(today.slice(0, 4)));
  const years: number[] = [];
  for (let y = last; y >= first; y--) years.push(y);
  return years;
}

/**
 * その年の、領収書から作った仕訳のうち、インボイスが確かめられないものを返す (日付順)。
 * 金額は、仕訳の中のインボイスありの課税仕入の合計 (借方 − 貸方)。少額特例の判定は、インボイスなしの分も含めた
 * 課税仕入の合計で行う (1 回の取引ごとに判定し、品目ごとには分けない)。
 */
export async function listInvoiceReviewRows(year: number): Promise<InvoiceReviewRow[]> {
  const from = `${year}-01-01` < INVOICE_START ? INVOICE_START : `${year}-01-01`;
  const to = `${year}-12-31`;
  if (to < INVOICE_START) return [];
  const { data: journalData, error: journalError } = await db
    .from("journals")
    .select("id, date, description, receipt_id")
    .gte("date", from)
    .lte("date", to)
    .neq("receipt_id", null);
  if (journalError) throw journalError;
  const journals = ((journalData as JournalRow[] | null) ?? []).filter((j) => j.receipt_id);
  if (journals.length === 0) return [];

  const lines = await selectIn<LineRow>(
    "journal_lines",
    "id, journal_id, debit_amount, credit_amount, tax_code",
    "journal_id",
    journals.map((j) => j.id),
  );
  const byJournal = new Map<
    string,
    { invoice: number; standard: number; reduced: number; purchases: number; codes: Set<string> }
  >();
  for (const l of lines) {
    const tc = getTaxClass(l.tax_code);
    if (!tc || tc.kind !== "taxable_purchase") continue;
    const net = (Number(l.debit_amount) || 0) - (Number(l.credit_amount) || 0);
    const entry = byJournal.get(l.journal_id) ?? {
      invoice: 0,
      standard: 0,
      reduced: 0,
      purchases: 0,
      codes: new Set<string>(),
    };
    entry.purchases += net;
    if (l.tax_code && NO_INVOICE_TAX_CODE[l.tax_code]) {
      entry.invoice += net;
      if (tc.rate === 10) entry.standard += net;
      else entry.reduced += net;
      entry.codes.add(l.tax_code);
    }
    byJournal.set(l.journal_id, entry);
  }

  const candidates = journals.filter((j) => {
    const entry = byJournal.get(j.id);
    return entry && entry.invoice > 0 && !isSmallPurchaseExempt(j.date, entry.purchases);
  });
  if (candidates.length === 0) return [];

  const receipts = await selectIn<{ id: string; ocr_text: string | null; vendor_name: string | null; partner_id: string | null }>(
    "receipts",
    "id, ocr_text, vendor_name, partner_id",
    "id",
    [...new Set(candidates.map((j) => j.receipt_id as string))],
  );
  const receiptById = new Map(receipts.map((r) => [r.id, r]));
  const partnerIds = [...new Set(receipts.map((r) => r.partner_id).filter((p): p is string => !!p))];
  const partners = partnerIds.length
    ? await selectIn<{ id: string; registered_number: string | null }>("partners", "id, registered_number", "id", partnerIds)
    : [];
  const registeredPartners = new Set(partners.filter((p) => isValidInvoiceNumber(p.registered_number)).map((p) => p.id));
  const dismissed = await loadDismissed();

  const rows: InvoiceReviewRow[] = [];
  for (const j of candidates) {
    const entry = byJournal.get(j.id)!;
    const receipt = receiptById.get(j.receipt_id as string);
    if (!receipt) continue;
    if (findInvoiceNumber(receipt.ocr_text)) continue;
    if (receipt.partner_id && registeredPartners.has(receipt.partner_id)) continue;
    if (dismissed[j.id] === String(entry.invoice)) continue;
    rows.push({
      journalId: j.id,
      receiptId: receipt.id,
      date: j.date,
      description: j.description ?? "",
      vendorName: receipt.vendor_name,
      amount: entry.invoice,
      standard: entry.standard,
      reduced: entry.reduced,
      creditPercent: noInvoiceCreditPercent(j.date),
      taxNames: [...entry.codes].map((c) => getTaxClass(c)?.name ?? c),
    });
  }
  return rows.sort((a, b) => a.date.localeCompare(b.date) || a.journalId.localeCompare(b.journalId));
}

/**
 * 一覧の行をインボイスなしにした時に、控除できなくなる消費税の目安 (本則課税の時)。
 * 税込の額から税額を割り戻し、控除できない割合を掛ける。申告書の計算 (税率ごとにまとめて端数を切る) とは
 * 1 円単位では合わないので、画面の目安にだけ使う。
 */
export function estimateLostCredit(rows: Pick<InvoiceReviewRow, "standard" | "reduced" | "creditPercent">[]): number {
  let lost = 0;
  for (const r of rows) {
    const tax = (r.standard * 10) / 110 + (r.reduced * 8) / 108;
    lost += (tax * (100 - r.creditPercent)) / 100;
  }
  return Math.max(0, Math.floor(lost));
}

interface InvoiceChangeSnapshot {
  ts: string;
  changes: { lineId: string; journalId: string; from: string; to: string }[];
}

let busy = false;

/**
 * 仕訳の課税仕入の税区分を、インボイスなしにする (P10 → P10N、P08R・P08 → P08RN)。
 * 変更前の値を履歴に積んでから書く。途中で失敗したら戻す。
 */
export async function markNoInvoice(journalIds: string[]): Promise<{ journals: number; lines: number }> {
  if (busy) throw new Error("税区分の変更を実行中です。完了までお待ちください");
  busy = true;
  try {
    return await markLocked(journalIds);
  } finally {
    busy = false;
  }
}

async function markLocked(journalIds: string[]): Promise<{ journals: number; lines: number }> {
  const ids = [...new Set(journalIds)];
  if (ids.length === 0) throw new Error("インボイスなしにする仕訳が選ばれていません");
  const lines = await selectIn<{ id: string; journal_id: string; tax_code: string | null }>(
    "journal_lines",
    "id, journal_id, tax_code",
    "journal_id",
    ids,
  );
  const snapshot: InvoiceChangeSnapshot = { ts: new Date().toISOString(), changes: [] };
  for (const l of lines) {
    const to = l.tax_code ? NO_INVOICE_TAX_CODE[l.tax_code] : undefined;
    if (!to || !l.tax_code) continue;
    snapshot.changes.push({ lineId: l.id, journalId: l.journal_id, from: l.tax_code, to });
  }
  if (snapshot.changes.length === 0) return { journals: 0, lines: 0 };

  const undoId = await pushUndo(UNDO_KEY, snapshot);
  try {
    for (const c of snapshot.changes) {
      const { error } = await db.from("journal_lines").update({ tax_code: c.to }).eq("id", c.lineId);
      if (error) throw error;
    }
  } catch (e) {
    try {
      await restore(snapshot);
      await dropUndo(UNDO_KEY, undoId);
    } catch (restoreError) {
      console.error("[invoice-review] 税区分の変更の巻き戻しに失敗:", restoreError);
    }
    throw e;
  }
  return { journals: new Set(snapshot.changes.map((c) => c.journalId)).size, lines: snapshot.changes.length };
}

/** 保存した値で戻す。いまも変えた時の税区分のままの行だけ (その後に利用者が変えた行は触らない) */
async function restore(s: InvoiceChangeSnapshot): Promise<number> {
  const lines = await selectIn<{ id: string; tax_code: string | null }>(
    "journal_lines",
    "id, tax_code",
    "id",
    s.changes.map((c) => c.lineId),
  );
  const current = new Map(lines.map((l) => [l.id, l.tax_code]));
  let restored = 0;
  let firstError: unknown = null;
  for (const c of s.changes) {
    if (current.get(c.lineId) !== c.to) continue;
    try {
      const { error } = await db.from("journal_lines").update({ tax_code: c.from }).eq("id", c.lineId);
      if (error) throw error;
      restored++;
    } catch (e) {
      firstError ??= e;
    }
  }
  if (firstError) throw firstError;
  return restored;
}

/** 履歴のいちばん新しい変更。読めない形・中身の無いものは捨てて、その前を見る */
async function latestChange(): Promise<{ snapshot: InvoiceChangeSnapshot; undoId: string | null; older: number } | null> {
  for (let i = 0; i <= UNDO_STACK_DEPTH; i++) {
    const top = await peekUndo<InvoiceChangeSnapshot>(UNDO_KEY);
    if (!top) return null;
    if (Array.isArray(top.entry.changes) && top.entry.changes.length > 0) {
      return { snapshot: top.entry, undoId: top.undoId, older: top.older };
    }
    await dropUndo(UNDO_KEY, top.undoId);
  }
  return null;
}

export interface InvoiceChangeUndoInfo {
  ts: string;
  journals: number;
  /** この変更を取り消した後に、さらに取り消せる回数 */
  older: number;
}

/** 取り消せる直前の変更 (無ければ null) */
export async function getLastInvoiceChange(): Promise<InvoiceChangeUndoInfo | null> {
  const top = await latestChange();
  if (!top) return null;
  return {
    ts: top.snapshot.ts,
    journals: new Set(top.snapshot.changes.map((c) => c.journalId)).size,
    older: top.older,
  };
}

/** 直前の変更を取り消す。取り消すものが無ければ null。続けて呼ぶと、その前の変更を取り消す */
export async function undoLastInvoiceChange(): Promise<{ lines: number } | null> {
  if (busy) throw new Error("税区分の変更を実行中です。完了までお待ちください");
  busy = true;
  try {
    const top = await latestChange();
    if (!top) return null;
    const lines = await restore(top.snapshot);
    await dropUndo(UNDO_KEY, top.undoId);
    return { lines };
  } finally {
    busy = false;
  }
}

/** 「このままでよい」: インボイスありのまま、一覧に出さないようにする (金額が変わったら、もう一度出す) */
export async function dismissInvoiceReview(rows: Pick<InvoiceReviewRow, "journalId" | "amount">[]): Promise<void> {
  if (rows.length === 0) return;
  const dismissed = await loadDismissed();
  for (const r of rows) dismissed[r.journalId] = String(r.amount);
  await setSetting(DISMISSED_KEY, JSON.stringify(dismissed));
}

/** 「このままでよい」を取り消して、もう一度すべて確かめる */
export async function resetDismissedInvoiceReview(): Promise<void> {
  await deleteSetting(DISMISSED_KEY);
}

/** 「このままでよい」にした件数 */
export async function countDismissedInvoiceReview(): Promise<number> {
  return Object.keys(await loadDismissed()).length;
}
