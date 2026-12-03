/**
 * 日付の見直し (取り込み済みの領収書の仕訳)。
 *
 * AI 読み取りは年を読み違えることがある (receipt-date.ts)。年がずれた仕訳は、その年の集計から
 * 黙って消える。v0.3.7 からは取り込む時に確かめているが、それより前に作った仕訳は確かめていないので、
 * ここで全部を撮影日・本文と突き合わせ、怪しいものを一覧にする。
 *
 * 直すかどうかは利用者が決める:
 *   - 写真の撮影日が分かっていて、本文に正しい年の根拠があるもの (confident) は、まとめて直せる
 *   - 根拠が無いもの・写真の無いもの (取り込んだ日しか分からない) は候補を見せるだけ。
 *     「このままでよい」と言われたものは次から出さない
 */

import { db } from "@/lib/localDb";
import { deleteSetting, getSettingStrict, setSetting } from "@/lib/app-settings";
import { addDaysToDateString, todayLocal } from "@/lib/date-utils";
import {
  RECEIPT_DATE_FUTURE_TOLERANCE_DAYS,
  captureDateOfTimestamp,
  checkReceiptDate,
  dateRangeProblem,
  localDateOfTimestamp,
  type DateSuspicion,
} from "@/lib/receipt-date";
import { UNDO_STACK_DEPTH, dropUndo, peekUndo, pushUndo } from "@/lib/undo-stack";

const DISMISSED_KEY = "date_review_dismissed";
const UNDO_KEY = "date_review_undo";
const CHUNK = 400;

/**
 * 写真の無い領収書 (ファイルで取り込んだもの) の「古すぎる」の基準。
 * 撮影日と違って、取り込んだ日は領収書の日付から何年も離れることがある (過去の書類をまとめて取り込む)。
 * 帳簿書類の保存期間 (7 年) より古い日付だけを怪しいとする。
 */
export const IMPORTED_RECEIPT_MAX_AGE_DAYS = 7 * 366;

export interface DateReviewRow {
  journalId: string;
  receiptId: string;
  description: string;
  vendorName: string | null;
  /** 借方の合計 */
  amount: number;
  /** いまの仕訳の日付 */
  date: string;
  /** 突き合わせた日 (撮影日。写真が無ければ取り込んだ日) */
  referenceDate: string;
  referenceKind: "taken" | "imported";
  reason: DateSuspicion;
  /** 直すならこの日付 (候補が無い時は null) */
  suggestion: string | null;
  /**
   * 候補の出どころ。
   *   text: 本文に書かれている日付 / year: 年だけを撮影日に合わせた日付 (本文に根拠なし) /
   *   taken: 撮影日そのもの (撮影日より後の日付で、ほかに手がかりが無い時)
   */
  suggestionSource: "text" | "year" | "taken" | null;
  /** 候補の根拠になった本文の記載 (「26年04月14日」など) */
  evidence: string | null;
  /** 撮影日が分かっていて、本文に根拠があり、候補が 1 つに決まる = まとめて直す対象 */
  confident: boolean;
}

interface JournalRow {
  id: string;
  date: string;
  description: string | null;
  receipt_id: string | null;
  created_at: string | null;
}

interface ReceiptRow {
  id: string;
  vendor_name: string | null;
  date: string | null;
  ocr_text: string | null;
  created_at: string | null;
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

const isDate = (s: unknown): s is string => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s);

/** 直す先として受け付ける、いちばん古い日付 (日付欄に年を 2 桁で打つと 0026 年になるのを通さない) */
const EARLIEST_FIX_DATE = "2000-01-01";

/** 直す先の日付として使えるか。使えない時は、利用者向けの理由を返す。 */
export function dateFixProblem(date: unknown, today: string = todayLocal()): string | null {
  if (!isDate(date)) return `日付の形式が正しくありません: ${String(date)}`;
  // 年の確認が先 (new Date は 0〜99 年を 1900 年代として扱うので、実在の確認より前に弾く)
  if (date < EARLIEST_FIX_DATE) return `年を確かめてください (${date})`;
  const [y, m, d] = date.split("-").map(Number);
  const parsed = new Date(y, m - 1, d);
  if (parsed.getFullYear() !== y || parsed.getMonth() !== m - 1 || parsed.getDate() !== d) {
    return `存在しない日付です: ${date}`;
  }
  if (date > addDaysToDateString(today, RECEIPT_DATE_FUTURE_TOLERANCE_DAYS)) {
    return `今日より後の日付には直せません (${date})`;
  }
  return null;
}

/**
 * 「このままでよい」と言われた仕訳 (id → その時の日付)。日付が変わったら、もう一度確かめる。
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

/**
 * 領収書から作った仕訳のうち、日付が怪しいものを返す。
 * 並びは「あり得ない日付 (撮影日より後・1 年以上前)」→「本文と年が違う」、その中は日付順。
 */
export async function listDateReviewRows(): Promise<DateReviewRow[]> {
  const { data: journalData, error: journalError } = await db
    .from("journals")
    .select("id, date, description, receipt_id, created_at")
    .neq("receipt_id", null);
  if (journalError) throw journalError;
  const journals = ((journalData as JournalRow[] | null) ?? []).filter((j) => j.receipt_id && isDate(j.date));
  if (journals.length === 0) return [];

  const receiptIds = [...new Set(journals.map((j) => j.receipt_id as string))];
  const receipts = await selectIn<ReceiptRow>(
    "receipts",
    "id, vendor_name, date, ocr_text, created_at",
    "id",
    receiptIds,
  );
  const receiptById = new Map(receipts.map((r) => [r.id, r]));

  const { data: inboxData, error: inboxError } = await db
    .from("photo_inbox")
    .select("imported_receipt_id, taken_at, ocr_text")
    .neq("imported_receipt_id", null);
  if (inboxError) throw inboxError;
  const photoByReceipt = new Map<string, { taken_at: string | null; ocr_text: string | null }>();
  for (const p of (inboxData as
    | { imported_receipt_id: string; taken_at: string | null; ocr_text: string | null }[]
    | null) ?? []) {
    if (!photoByReceipt.has(p.imported_receipt_id)) photoByReceipt.set(p.imported_receipt_id, p);
  }

  const dismissed = await loadDismissed();
  const flagged: { row: DateReviewRow; rank: number }[] = [];
  for (const j of journals) {
    if (dismissed[j.id] === j.date) continue;
    const receipt = receiptById.get(j.receipt_id as string);
    if (!receipt) continue;
    const photo = photoByReceipt.get(receipt.id);
    const takenDate = captureDateOfTimestamp(photo?.taken_at);
    const referenceDate = takenDate ?? localDateOfTimestamp(receipt.created_at ?? j.created_at);
    if (!referenceDate) continue;
    const maxAgeDays = takenDate ? undefined : IMPORTED_RECEIPT_MAX_AGE_DAYS;

    const verdict = checkReceiptDate({
      aiDate: j.date,
      rawText: [receipt.ocr_text, photo?.ocr_text].filter(Boolean).join("\n"),
      referenceDate,
      maxAgeDays,
      // 写真が無い時は取り込んだ日が基準。古い書類かもしれないので「まとめて直す」には入れない
      referenceKind: takenDate ? "taken" : "imported",
    });
    if (verdict.status !== "corrected" && verdict.status !== "suspicious") continue;

    const base = {
      journalId: j.id,
      receiptId: receipt.id,
      description: j.description ?? "",
      vendorName: receipt.vendor_name,
      amount: 0,
      date: j.date,
      referenceDate,
      referenceKind: takenDate ? ("taken" as const) : ("imported" as const),
    };
    if (verdict.status === "corrected") {
      flagged.push({
        rank: 0,
        row: {
          ...base,
          // corrected は「撮影日から見てあり得ない日付で、本文に候補が 1 つだけある」時にしか返らない
          reason: dateRangeProblem(j.date, referenceDate, maxAgeDays) ?? "too_old",
          suggestion: verdict.date,
          suggestionSource: "text",
          evidence: verdict.evidence,
          confident: true,
        },
      });
    } else {
      // 撮影日より後の日付で手がかりが無い時は、撮影日を候補にする
      // (領収書は撮影日より後にはならない。日の読み違い・月日の入れ替わり・
      //  日付が読めずに処理した日が入ったもの、のどれでも撮影日がいちばん近い)
      const useTaken = !verdict.suggestion && verdict.reason === "after_reference" && !!takenDate;
      flagged.push({
        rank: verdict.reason === "text_mismatch" ? 2 : 1,
        row: {
          ...base,
          reason: verdict.reason,
          suggestion: useTaken ? takenDate : verdict.suggestion,
          suggestionSource: useTaken ? "taken" : verdict.suggestion ? (verdict.evidence ? "text" : "year") : null,
          evidence: verdict.evidence,
          confident: false,
        },
      });
    }
  }
  if (flagged.length === 0) return [];

  // 金額 (借方の合計) は、出すものだけ引く
  const lines = await selectIn<{ journal_id: string; debit_amount: number | null }>(
    "journal_lines",
    "journal_id, debit_amount",
    "journal_id",
    flagged.map((f) => f.row.journalId),
  );
  const amountByJournal = new Map<string, number>();
  for (const l of lines) {
    amountByJournal.set(l.journal_id, (amountByJournal.get(l.journal_id) ?? 0) + (Number(l.debit_amount) || 0));
  }

  return flagged
    .sort(
      (a, b) =>
        a.rank - b.rank || a.row.date.localeCompare(b.row.date) || a.row.journalId.localeCompare(b.row.journalId),
    )
    .map(({ row }) => ({ ...row, amount: amountByJournal.get(row.journalId) ?? 0 }));
}

/** 怪しい日付の仕訳の数 (ダッシュボード・申告準備の表示用)。数えられない時は 0。 */
export async function countDateReviewRows(): Promise<number> {
  try {
    return (await listDateReviewRows()).length;
  } catch {
    return 0;
  }
}

interface DateFixSnapshot {
  ts: string;
  fixes: {
    journalId: string;
    oldDate: string;
    newDate: string;
    /** 領収書の日付も直した時だけ入る */
    receiptId: string | null;
    receiptOldDate: string | null;
  }[];
}

let fixing = false;

/**
 * 仕訳の日付を直す。元の領収書の日付も、仕訳と同じ日付だった (または空だった) 時は一緒に直す。
 * 直す前の値を保存しておき、途中で失敗したら戻す。保存値は「取り消す」にも使う。
 */
export async function applyDateFixes(
  fixes: { journalId: string; newDate: string }[],
): Promise<{ journals: number }> {
  if (fixing) throw new Error("日付の修正を実行中です。完了までお待ちください");
  fixing = true;
  try {
    return await applyLocked(fixes);
  } finally {
    fixing = false;
  }
}

async function applyLocked(fixes: { journalId: string; newDate: string }[]): Promise<{ journals: number }> {
  const wanted = new Map<string, string>();
  const today = todayLocal();
  for (const f of fixes) {
    const problem = dateFixProblem(f.newDate, today);
    if (problem) throw new Error(problem);
    wanted.set(f.journalId, f.newDate);
  }
  if (wanted.size === 0) throw new Error("直す仕訳が選ばれていません");

  const journals = await selectIn<{ id: string; date: string; receipt_id: string | null }>(
    "journals",
    "id, date, receipt_id",
    "id",
    [...wanted.keys()],
  );
  const receiptIds = [...new Set(journals.map((j) => j.receipt_id).filter((r): r is string => !!r))];
  const receipts = receiptIds.length
    ? await selectIn<{ id: string; date: string | null }>("receipts", "id, date", "id", receiptIds)
    : [];
  const receiptDate = new Map(receipts.map((r) => [r.id, r.date]));

  const snapshot: DateFixSnapshot = { ts: new Date().toISOString(), fixes: [] };
  for (const j of journals) {
    const newDate = wanted.get(j.id) as string;
    if (j.date === newDate) continue;
    const current = j.receipt_id ? receiptDate.get(j.receipt_id) : undefined;
    // 領収書の日付は、仕訳と同じだった (= 同じ読み違い) か空の時だけ直す。
    // 利用者が領収書だけ別の日付にしている時は触らない
    const fixReceipt = j.receipt_id && current !== undefined && (current === j.date || !current);
    snapshot.fixes.push({
      journalId: j.id,
      oldDate: j.date,
      newDate,
      receiptId: fixReceipt ? j.receipt_id : null,
      receiptOldDate: fixReceipt ? (current ?? null) : null,
    });
  }
  if (snapshot.fixes.length === 0) return { journals: 0 };

  // 直す前の値を履歴に積む (これより前の修正も、引き続き取り消せる)
  const undoId = await pushUndo(UNDO_KEY, snapshot);
  try {
    for (const f of snapshot.fixes) {
      const { error } = await db.from("journals").update({ date: f.newDate }).eq("id", f.journalId);
      if (error) throw error;
      if (f.receiptId) {
        const { error: receiptError } = await db.from("receipts").update({ date: f.newDate }).eq("id", f.receiptId);
        if (receiptError) throw receiptError;
      }
    }
  } catch (e) {
    try {
      await restore(snapshot);
      await dropUndo(UNDO_KEY, undoId);
    } catch (restoreError) {
      console.error("[date-review] 日付の修正の巻き戻しに失敗:", restoreError);
    }
    throw e;
  }
  return { journals: snapshot.fixes.length };
}

/**
 * 保存した値で戻す。いまも直した時の日付のままのものだけ (その後に利用者が変えたものは触らない)。
 * 仕訳の日付を利用者が変えていた (または仕訳が消えていた) 時は、領収書の日付も戻さない
 * (仕訳は新しい日付のままなのに、領収書だけが読み違えた日付に戻るため)。
 */
async function restore(s: DateFixSnapshot): Promise<number> {
  const journals = await selectIn<{ id: string; date: string }>(
    "journals",
    "id, date",
    "id",
    s.fixes.map((f) => f.journalId),
  );
  const journalDate = new Map(journals.map((j) => [j.id, j.date]));
  const receiptIds = s.fixes.map((f) => f.receiptId).filter((r): r is string => !!r);
  const receipts = receiptIds.length
    ? await selectIn<{ id: string; date: string | null }>("receipts", "id, date", "id", receiptIds)
    : [];
  const receiptDate = new Map(receipts.map((r) => [r.id, r.date]));

  let restored = 0;
  let firstError: unknown = null;
  for (const f of s.fixes) {
    try {
      const now = journalDate.get(f.journalId);
      if (now === f.newDate) {
        const { error } = await db.from("journals").update({ date: f.oldDate }).eq("id", f.journalId);
        if (error) throw error;
        restored++;
      } else if (now !== f.oldDate) {
        continue;
      }
      if (f.receiptId && receiptDate.get(f.receiptId) === f.newDate) {
        const { error } = await db.from("receipts").update({ date: f.receiptOldDate }).eq("id", f.receiptId);
        if (error) throw error;
      }
    } catch (e) {
      firstError ??= e;
    }
  }
  if (firstError) throw firstError;
  return restored;
}

/** 履歴のいちばん新しい修正。読めない形・中身の無いものは捨てて、その前を見る。 */
async function latestFix(): Promise<{ snapshot: DateFixSnapshot; undoId: string | null; older: number } | null> {
  for (let i = 0; i <= UNDO_STACK_DEPTH; i++) {
    const top = await peekUndo<DateFixSnapshot>(UNDO_KEY);
    if (!top) return null;
    if (Array.isArray(top.entry.fixes) && top.entry.fixes.length > 0) {
      return { snapshot: top.entry, undoId: top.undoId, older: top.older };
    }
    await dropUndo(UNDO_KEY, top.undoId);
  }
  return null;
}

export interface DateFixUndoInfo {
  ts: string;
  journals: number;
  /** この修正を取り消した後に、さらに取り消せる回数 */
  older: number;
}

/** 取り消せる直前の日付の修正 (無ければ null)。 */
export async function getLastDateFix(): Promise<DateFixUndoInfo | null> {
  const top = await latestFix();
  if (!top) return null;
  return { ts: top.snapshot.ts, journals: top.snapshot.fixes.length, older: top.older };
}

/**
 * 直前の日付の修正を取り消す。取り消すものが無ければ null。
 * 取り消した修正は履歴から外れ、その前の修正が「直前」になる (続けて取り消せる)。
 */
export async function undoLastDateFix(): Promise<{ journals: number } | null> {
  if (fixing) throw new Error("日付の修正を実行中です。完了までお待ちください");
  // 最初の await より前に印を立てる (履歴を読んでいる間に、別の修正が始まらないように)
  fixing = true;
  try {
    const top = await latestFix();
    if (!top) return null;
    const journals = await restore(top.snapshot);
    await dropUndo(UNDO_KEY, top.undoId);
    return { journals };
  } finally {
    fixing = false;
  }
}

/** 「このままでよい」: いまの日付のまま、一覧に出さないようにする。 */
export async function dismissDateReview(rows: { journalId: string; date: string }[]): Promise<void> {
  if (rows.length === 0) return;
  const dismissed = await loadDismissed();
  for (const r of rows) dismissed[r.journalId] = r.date;
  await setSetting(DISMISSED_KEY, JSON.stringify(dismissed));
}

/** 「このままでよい」を取り消して、もう一度すべて確かめる。 */
export async function resetDismissedDateReview(): Promise<void> {
  await deleteSetting(DISMISSED_KEY);
}

/** 「このままでよい」にした件数。 */
export async function countDismissedDateReview(): Promise<number> {
  return Object.keys(await loadDismissed()).length;
}
