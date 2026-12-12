/**
 * 科目のまとめ直し。
 *
 * 自動で付いた科目は当て推量なので、利用者があとから直す。1 件ずつ仕訳を開いて直すのは
 * 数百件あると現実的でないので、
 *   - 取引先ごと (同じ店の領収書はだいたい同じ科目)。取引先の付いていない明細は、
 *     元の領収書の店名でまとめる
 *   - 未分類 (科目表に無い科目。取込で付く 999 など) の「元の科目名」ごと
 *     (他社ソフトの CSV から取り込んだ名前)
 * にまとめて件数と金額を見せ、選んだ科目へ一括で付け替える。
 *
 * 付け替えで変えるもの:
 *   1. 仕訳明細の科目 (と、科目から決まっていた税区分・税額)
 *   2. 仕訳の摘要 (自動仕訳が付けた「店名 - 科目名」の科目名部分)
 *   3. 元の領収書の科目
 *   4. 取引先の既定科目 (「今後もこの科目にする」を選んだ時)。出所は 'user' にする
 *      = 次に同じ店の領収書を読んだ時、当て推量より優先して使われる
 *
 * localDb にトランザクションは無いので、変更前の値を先に保存してから書き換え、
 * 途中で失敗したら保存した値で戻す。同じ保存値で「取り消す」もできる
 * (直近の数回分を残し、新しい方から順に取り消す。undo-stack.ts)。
 */

import { db } from "@/lib/localDb";
import {
  DEFAULT_ACCOUNTS,
  DEFAULT_CATEGORY_MAP,
  PARTNER_DEFAULT_SOURCE_AUTO,
  PARTNER_DEFAULT_SOURCE_USER,
  classifyAccountCode,
  loadAccountCategoryMap,
  partnerNameKey,
  type AccountCategoryMap,
} from "@/lib/accounts";
import { extractTaxFromIncluded, getTaxClass, suggestTaxCodeForAccount } from "@/lib/tax-classes";
import { prepareJournalDelete, restoreDeletedJournals, type BulkDeleteSnapshot } from "@/lib/auto-journal";
import { findOrCreatePartner } from "@/lib/partner-cleanup";
import { UNDO_STACK_DEPTH, dropUndo, listUndo, peekUndo, pushUndo } from "@/lib/undo-stack";

/** 事業用でない支払い (家事費) を入れる科目 = 事業主貸 */
export const NON_BUSINESS_ACCOUNT_CODE = "190";

const UNDO_KEY = "account_reassign_undo";
const CHUNK = 400;
/** 帳簿の見直しで登録した取引先の備考 */
export const REVIEW_PARTNER_NOTE = "帳簿の見直しで、領収書の科目を決めた取引先";

interface LineRow {
  id: string;
  journal_id: string;
  account_code: string;
  account_name: string | null;
  debit_amount: number | null;
  credit_amount: number | null;
  tax_code: string | null;
  tax_amount: number | null;
  partner_id: string | null;
}

interface PartnerRow {
  id: string;
  name: string | null;
  default_account_code: string | null;
  default_account_source: string | null;
}

export interface ReassignGroup {
  key: string;
  /** partner: 取引先 / vendor: 取引先の付いていない領収書の店名 / unclassified: 未分類の元の科目名 */
  kind: "partner" | "vendor" | "unclassified";
  /** kind = partner の時の取引先。表記ゆれ (空白・全角/半角の差) で同じ名前の取引先は 1 つにまとめる */
  partnerIds: string[];
  /** kind = vendor の時の店名 (取引先として登録されていない) */
  vendorName: string | null;
  /** 取引先名・店名、または未分類の元の科目名 */
  label: string;
  /** いま付いている科目 */
  accountCode: string;
  accountName: string;
  lineIds: string[];
  journalCount: number;
  debit: number;
  credit: number;
  firstDate: string;
  lastDate: string;
  /** 利用者がこの取引先に決めた既定科目 (未設定なら null) */
  decided: { code: string; name: string } | null;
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

const LINE_COLUMNS =
  "id, journal_id, account_code, account_name, debit_amount, credit_amount, tax_code, tax_amount, partner_id";

function accountNameOf(code: string): string | null {
  return DEFAULT_ACCOUNTS.find((a) => a.code === code)?.name ?? null;
}

/**
 * 取引先ごとの一覧に出す科目か (経費・売上原価・事業主貸)。資産や売上の明細は出さない。
 *
 * 未分類 (科目表に無い科目) も出さない。「未分類」の一覧で元の科目名ごとに扱う
 * (他社ソフトの口座名が未分類になった貸方の行まで、店の経費として並んでしまうため)。
 */
function isReassignable(code: string, categories: AccountCategoryMap): boolean {
  if (code === NON_BUSINESS_ACCOUNT_CODE) return true;
  const kind = classifyAccountCode(code, categories);
  return kind === "expense" || kind === "cogs";
}

function buildGroups(
  lines: LineRow[],
  dateByJournal: Map<string, string>,
  keyOf: (l: LineRow) => {
    key: string;
    kind: ReassignGroup["kind"];
    label: string;
    partnerId?: string | null;
    vendorName?: string | null;
  } | null,
  decidedOf: (partnerIds: string[]) => ReassignGroup["decided"],
): ReassignGroup[] {
  const groups = new Map<string, ReassignGroup & { journals: Set<string> }>();
  for (const l of lines) {
    const date = dateByJournal.get(l.journal_id);
    if (!date) continue;
    const k = keyOf(l);
    if (!k) continue;
    let g = groups.get(k.key);
    if (!g) {
      g = {
        key: k.key,
        kind: k.kind,
        partnerIds: [],
        vendorName: k.vendorName ?? null,
        label: k.label,
        accountCode: l.account_code,
        accountName: l.account_name || accountNameOf(l.account_code) || l.account_code,
        lineIds: [],
        journalCount: 0,
        debit: 0,
        credit: 0,
        firstDate: date,
        lastDate: date,
        decided: null,
        journals: new Set<string>(),
      };
      groups.set(k.key, g);
    }
    if (k.partnerId && !g.partnerIds.includes(k.partnerId)) g.partnerIds.push(k.partnerId);
    g.lineIds.push(l.id);
    g.journals.add(l.journal_id);
    g.debit += Number(l.debit_amount) || 0;
    g.credit += Number(l.credit_amount) || 0;
    if (date < g.firstDate) g.firstDate = date;
    if (date > g.lastDate) g.lastDate = date;
  }
  return [...groups.values()]
    .map(({ journals, ...g }) => ({ ...g, journalCount: journals.size, decided: decidedOf(g.partnerIds) }))
    .sort(
      (a, b) =>
        Math.abs(b.debit - b.credit) - Math.abs(a.debit - a.credit) || a.label.localeCompare(b.label, "ja"),
    );
}

/** 取引先の既定科目のうち、利用者が決めたもの (当て推量で入った 'auto' は除く)。 */
function decidedDefault(p: PartnerRow | undefined): ReassignGroup["decided"] {
  if (!p?.default_account_code || p.default_account_source === PARTNER_DEFAULT_SOURCE_AUTO) return null;
  const name = accountNameOf(p.default_account_code);
  return name ? { code: p.default_account_code, name } : null;
}

/**
 * 店名として使えない仮の名前。他社ソフトの証憑を取り込んだ領収書は、店名の欄に証憑番号だけが
 * 入っていることがある (1 枚ごとに違うので、取引先ごとにまとめる意味がない)。
 */
const PLACEHOLDER_VENDOR_RE = /^\[freee_file_no:\d+\]$/;

/**
 * 期間内の経費の明細を「取引先 × いまの科目」でまとめる (金額の大きい順)。
 *
 * 取引先は 明細の partner_id → 元の領収書の partner_id → 領収書の店名と同じ名前の取引先 の順に探す。
 * どれも無いが領収書に店名がある明細は、店名でまとめる (kind = "vendor")。
 * 取引先も領収書の店名も無い明細は対象外 (手入力や CSV 取込の仕訳。仕訳帳で直す)。
 */
export async function listPartnerGroups(range: { from: string; to: string }): Promise<ReassignGroup[]> {
  const { data: journalData, error: journalError } = await db
    .from("journals")
    .select("id, date, receipt_id")
    .gte("date", range.from)
    .lte("date", range.to);
  if (journalError) throw journalError;
  const journalRows = (journalData as { id: string; date: string; receipt_id: string | null }[] | null) ?? [];
  if (journalRows.length === 0) return [];
  const journalById = new Map(journalRows.map((j) => [j.id, j]));
  const dateByJournal = new Map(journalRows.map((j) => [j.id, j.date]));

  const categories = await loadAccountCategoryMap();
  const lines = (await selectIn<LineRow>("journal_lines", LINE_COLUMNS, "journal_id", [...journalById.keys()])).filter(
    (l) => isReassignable(l.account_code, categories),
  );
  if (lines.length === 0) return [];

  const { data: partnerData, error } = await db
    .from("partners")
    .select("id, name, default_account_code, default_account_source");
  if (error) throw error;
  const partners = new Map(((partnerData as PartnerRow[] | null) ?? []).map((p) => [p.id, p]));
  const partnerByNameKey = new Map<string, PartnerRow>();
  for (const p of partners.values()) {
    const key = partnerNameKey(p.name ?? "");
    if (key.length >= 2 && !partnerByNameKey.has(key)) partnerByNameKey.set(key, p);
  }

  // 取引先の付いていない明細は、元の領収書から店を探す
  const receiptIds = new Set<string>();
  for (const l of lines) {
    if (l.partner_id && partners.has(l.partner_id)) continue;
    const receiptId = journalById.get(l.journal_id)?.receipt_id;
    if (receiptId) receiptIds.add(receiptId);
  }
  const receipts = receiptIds.size
    ? await selectIn<{ id: string; vendor_name: string | null; partner_id: string | null }>(
        "receipts",
        "id, vendor_name, partner_id",
        "id",
        [...receiptIds],
      )
    : [];
  const receiptById = new Map(receipts.map((r) => [r.id, r]));

  // 「架空水産千代田店」と「架空水産 千代田店」のような表記ゆれは、同じ行にまとめる
  const partnerKey = (p: PartnerRow, l: LineRow) => {
    const nameKey = partnerNameKey(p.name ?? "");
    return {
      key: `p:${nameKey.length >= 2 ? nameKey : p.id}|${l.account_code}`,
      kind: "partner" as const,
      partnerId: p.id,
      label: p.name || "（名前なし）",
    };
  };

  return buildGroups(
    lines,
    dateByJournal,
    (l) => {
      const own = l.partner_id ? partners.get(l.partner_id) : undefined;
      if (own) return partnerKey(own, l);
      const receiptId = journalById.get(l.journal_id)?.receipt_id;
      const receipt = receiptId ? receiptById.get(receiptId) : undefined;
      if (!receipt) return null;
      const viaReceipt = receipt.partner_id ? partners.get(receipt.partner_id) : undefined;
      if (viaReceipt) return partnerKey(viaReceipt, l);
      const vendorName = (receipt.vendor_name ?? "").trim();
      const nameKey = partnerNameKey(vendorName);
      if (nameKey.length < 2 || PLACEHOLDER_VENDOR_RE.test(vendorName)) return null;
      const sameName = partnerByNameKey.get(nameKey);
      if (sameName) return partnerKey(sameName, l);
      return {
        key: `v:${nameKey}|${l.account_code}`,
        kind: "vendor" as const,
        vendorName,
        label: vendorName,
      };
    },
    (partnerIds) => {
      for (const id of partnerIds) {
        const decided = decidedDefault(partners.get(id));
        if (decided) return decided;
      }
      return null;
    },
  );
}

/**
 * 明細で使われている科目コードのうち、科目表に無いもの (= 売上にも経費にも資産・負債にも集計されない)。
 *
 * 取込で付く 999 のほか、マスタ取込で区分の決まらなかった科目・科目表から消された科目が入る。
 * 確定申告の画面が「未分類」として警告するのと同じ基準 (classifyAccountCode が null) にそろえる
 * (基準が違うと、警告から来たのに一覧には何も無い、ということが起きる)。
 */
async function listUnclassifiedCodes(): Promise<string[]> {
  const categories = await loadAccountCategoryMap();
  // localDb は列の指定をそのまま SQL に入れるので、DISTINCT で「使われているコード」だけを引ける
  const { data, error } = await db.from("journal_lines").select("DISTINCT account_code");
  if (error) throw error;
  return ((data as { account_code: string | null }[] | null) ?? [])
    .map((r) => r.account_code)
    .filter((code): code is string => code !== null && classifyAccountCode(code, categories) === null);
}

/**
 * 未分類 (科目表に無い科目) の明細を「元の科目名」でまとめる。
 * 他社ソフトの CSV を取り込んだ時、科目表に無い名前だった明細 (999) がここに入る。
 */
export async function listUnclassifiedGroups(range?: { from: string; to: string }): Promise<ReassignGroup[]> {
  const codes = await listUnclassifiedCodes();
  if (codes.length === 0) return [];
  const lines = await selectIn<LineRow>("journal_lines", LINE_COLUMNS, "account_code", codes);
  if (lines.length === 0) return [];
  const journals = await selectIn<{ id: string; date: string }>(
    "journals",
    "id, date",
    "id",
    [...new Set(lines.map((l) => l.journal_id))],
  );
  const dateByJournal = new Map<string, string>();
  for (const j of journals) {
    if (range && (j.date < range.from || j.date > range.to)) continue;
    dateByJournal.set(j.id, j.date);
  }
  return buildGroups(
    lines,
    dateByJournal,
    (l) => {
      const name = (l.account_name ?? "").trim() || "（名前なし）";
      return { key: `u:${name}`, kind: "unclassified", label: name };
    },
    () => null,
  );
}

/** 未分類 (科目表に無い科目) の明細の行数。期間を渡すとその中だけ。数えられない時は 0。 */
export async function countUnclassifiedLines(range?: { from: string; to: string }): Promise<number> {
  try {
    if (range) {
      return (await listUnclassifiedGroups(range)).reduce((sum, g) => sum + g.lineIds.length, 0);
    }
    const codes = await listUnclassifiedCodes();
    let total = 0;
    for (let i = 0; i < codes.length; i += CHUNK) {
      const { count, error } = await db
        .from("journal_lines")
        .select("id", { count: "exact", head: true })
        .in("account_code", codes.slice(i, i + CHUNK));
      if (error) return 0;
      total += count ?? 0;
    }
    return total;
  } catch {
    return 0;
  }
}

/** まとまりの中の 1 明細 (画面で中身を確かめる用) */
export interface ReassignLineDetail {
  lineId: string;
  journalId: string;
  receiptId: string | null;
  date: string;
  description: string;
  /** 借方 − 貸方 */
  amount: number;
  memo: string | null;
}

/** まとまりの中身 (仕訳の日付・摘要・金額) を日付順で返す。 */
export async function listGroupLines(lineIds: string[]): Promise<ReassignLineDetail[]> {
  if (lineIds.length === 0) return [];
  const lines = await selectIn<{
    id: string;
    journal_id: string;
    debit_amount: number | null;
    credit_amount: number | null;
    memo: string | null;
  }>("journal_lines", "id, journal_id, debit_amount, credit_amount, memo", "id", lineIds);
  const journals = await selectIn<{ id: string; date: string; description: string | null; receipt_id: string | null }>(
    "journals",
    "id, date, description, receipt_id",
    "id",
    [...new Set(lines.map((l) => l.journal_id))],
  );
  const journalById = new Map(journals.map((j) => [j.id, j]));
  return lines
    .map((l) => {
      const j = journalById.get(l.journal_id);
      return {
        lineId: l.id,
        journalId: l.journal_id,
        receiptId: j?.receipt_id ?? null,
        date: j?.date ?? "",
        description: j?.description ?? "",
        amount: (Number(l.debit_amount) || 0) - (Number(l.credit_amount) || 0),
        memo: l.memo,
      };
    })
    .sort((x, z) => x.date.localeCompare(z.date) || x.lineId.localeCompare(z.lineId));
}

// ---------------------------------------------------------------------------
// 付け替え
// ---------------------------------------------------------------------------

/**
 * 自動仕訳が付けた摘要「店名 - 科目名」(古い形式は「店名 / 科目名」) の科目名を差し替える。
 * その形になっていない摘要 (利用者が書いたもの) は触らない → null。
 */
export function replaceAccountInDescription(
  description: string | null | undefined,
  oldName: string,
  newName: string,
): string | null {
  if (!description || !oldName || oldName === newName) return null;
  for (const sep of [" - ", " / "]) {
    for (const suffix of ["", " [Vision 仮]"]) {
      const tail = `${sep}${oldName}${suffix}`;
      if (description.endsWith(tail) && description.length > tail.length) {
        return `${description.slice(0, -tail.length)}${sep}${newName}${suffix}`;
      }
    }
  }
  return null;
}

/** 科目の既定の税区分 (マスタに追加した科目は区分から決める。科目表に無いコードは対象外)。 */
function defaultTaxCodeOf(code: string, categories: AccountCategoryMap): string {
  const category = categories.get(code);
  return category ? suggestTaxCodeForAccount(category, code) : "OUT";
}

/**
 * 資産の科目のうち、お金そのもの・貸し借り・家事費を表すもの (買ったものではない)。
 * ここへ付け替えた明細は課税の対象外にする。これ以外の資産 (固定資産・棚卸資産・前払い) は
 * 「買ったもの」なので、買った時の税区分を残す。
 */
const NON_PURCHASE_ASSET_CODES: ReadonlySet<string> = new Set([
  "100", // 現金
  "101", // 小口現金
  "110", // 普通預金
  "111", // 当座預金
  "112", // 定期預金
  "120", // 売掛金
  "121", // 受取手形
  "122", // 未収入金
  "151", // 仮払消費税
  NON_BUSINESS_ACCOUNT_CODE, // 事業主貸
]);

/**
 * 科目を変えた時に、税区分と税額をどうするか。null = そのまま。
 *
 *   - 付け替え先が負債・資本、または資産のうち現金・預金・売掛金・事業主貸など → 対象外・税額 0
 *   - 付け替え先がそれ以外の資産 (工具器具備品・車両運搬具などの固定資産・棚卸資産・前払い) → そのまま。
 *     買ったものの科目を変えるだけなので、課税仕入の税区分と税額は残す
 *     (対象外にすると、消費税の集計から仕入税額が消える)
 *   - 付け替え先の区分が分からない (科目表に無い) → そのまま
 *   - 未分類 (科目表に無い科目) からの付け替え → 取り込んだ時の税区分を残す (CSV にあった値なので)
 *   - 付け替え先が課税にならない経費 (租税公課・損害保険料など) → その科目の既定
 *   - 税区分が元の科目の既定のままで、付け替え先の既定と違う → 付け替え先の既定に合わせて税額を計算する
 *     (租税公課に入っていた買い物を消耗品費に直したら、課対仕入 10% になる)
 *   - 税区分が変わらない → 税額も触らない (領収書に書かれていた税額を、計算し直した値で上書きしない)
 *   - 利用者が税区分を変えていた (軽減 8% など) → 残す
 */
export function taxAfterReassign(
  line: Pick<LineRow, "account_code" | "debit_amount" | "credit_amount" | "tax_code" | "tax_amount">,
  toCode: string,
  categories: AccountCategoryMap = DEFAULT_CATEGORY_MAP,
): { tax_code: string; tax_amount: number } | null {
  const current = line.tax_code ?? "";
  const currentAmount = Number(line.tax_amount) || 0;

  const toKind = classifyAccountCode(toCode, categories);
  if (toKind === null) return null;
  if (toKind === "bs") {
    const purchased = categories.get(toCode) === "asset" && !NON_PURCHASE_ASSET_CODES.has(toCode);
    if (purchased) return null;
    return current === "OUT" && currentAmount === 0 ? null : { tax_code: "OUT", tax_amount: 0 };
  }
  if (classifyAccountCode(line.account_code, categories) === null) return null;

  const oldDefault = defaultTaxCodeOf(line.account_code, categories);
  const newDefault = defaultTaxCodeOf(toCode, categories);
  if (newDefault === current) return null;
  const followsDefault = current === "" || current === oldDefault;
  const neverTaxable = toKind !== "revenue" && (getTaxClass(newDefault)?.rate ?? 0) === 0;
  if (!followsDefault && !neverTaxable) return null;

  const amount = Number(line.debit_amount) || Number(line.credit_amount) || 0;
  return { tax_code: newDefault, tax_amount: extractTaxFromIncluded(amount, newDefault) };
}

interface ReassignSnapshot {
  ts: string;
  toCode: string;
  toName: string;
  lines: {
    id: string;
    /** その明細の仕訳 (摘要・領収書を戻すかどうかの判断に使う) */
    journal_id?: string;
    account_code: string;
    account_name: string | null;
    tax_code: string | null;
    tax_amount: number | null;
  }[];
  journals: { id: string; description: string | null; newDescription: string }[];
  receipts: { id: string; journal_id?: string; account_code: string | null; account_name: string | null }[];
  partners: {
    id: string;
    default_account_code: string | null;
    default_account_source: string | null;
    /** この操作で新しく登録した取引先 (取り消す時は、使われていなければ登録ごと取り消す) */
    created?: boolean;
  }[];
  /** この操作で、明細取込の行を仕訳に結び付けた (取り消す時は、結び付けも外す) */
  links?: StatementLink[];
}

/** 明細取込の行 (bank_transactions) と、その行を結び付ける仕訳 */
export interface StatementLink {
  txId: string;
  journalId: string;
  /**
   * この結び付けと一緒に削除した、明細から作った仕訳 (二重計上を 1 つにまとめた時)。
   * 取り消す時は、結び付けを外したうえで、この仕訳を戻して明細を結び直す。
   */
  replaced?: BulkDeleteSnapshot;
}

/** 結び付けの指定 (reassignLines の入力) */
export interface StatementLinkInput {
  txId: string;
  journalId: string;
  /** 一緒に削除する、明細から作った仕訳 (二重計上を 1 つにまとめる時)。明細はいまこの仕訳に結び付いていること */
  replaceJournalId?: string;
}

export interface ReassignResult {
  /** 科目を変えた明細の数 */
  lines: number;
  /** そのうち税区分・税額も変えた明細の数 */
  taxChanged: number;
  /** 明細を変えた仕訳の数 */
  journals: number;
  /** 既定科目を保存した取引先の数 */
  partners: number;
  /** 仕訳に結び付けた明細取込の行の数 */
  links: number;
  /** 結び付けと一緒に削除した、明細から作った仕訳の数 */
  replaced: number;
  toCode: string;
  toName: string;
}

async function resolveTarget(
  code: string,
): Promise<{ code: string; name: string; categories: AccountCategoryMap }> {
  const categories = await loadAccountCategoryMap();
  let name = accountNameOf(code);
  if (!name) {
    const { data } = await db.from("accounts").select("code, name").eq("code", code).single();
    name = (data as { name?: string } | null)?.name ?? null;
  }
  // 区分の決まらない科目 (未分類 999・マスタ取込で区分が「その他」になった科目) へは付け替えない
  if (!name || classifyAccountCode(code, categories) === null) {
    throw new Error("付け替え先の科目が科目表にありません");
  }
  return { code, name, categories };
}

export interface ReassignInput {
  lineIds: string[];
  toCode: string;
  /**
   * 「今後もこの科目にする」: この科目を既定科目として保存する取引先。
   * vendorNames は取引先として未登録の店名 (kind = "vendor" のまとまり)。取引先として登録してから保存する。
   */
  remember?: { partnerIds?: string[]; vendorNames?: string[] };
  /**
   * 明細取込の行を、この付け替えと一緒に仕訳へ結び付ける (statement-receipt-match.ts)。
   * 付け替える明細が無くても (支払元が既にその口座の科目でも) 結び付けだけは行い、
   * 「取り消す」で、付け替えと結び付けの両方を戻す。
   * replaceJournalId を付けると、明細から作った仕訳の削除もこの操作に含める (取り消すと、その仕訳も戻る)。
   */
  link?: StatementLinkInput;
}

let reassigning = false;

/** 選んだ明細を toCode の科目へ付け替える。 */
export async function reassignLines(input: ReassignInput): Promise<ReassignResult> {
  if (reassigning) throw new Error("付け替えを実行中です。完了までお待ちください");
  reassigning = true;
  try {
    return await reassignLocked(input);
  } finally {
    reassigning = false;
  }
}

async function reassignLocked(input: ReassignInput): Promise<ReassignResult> {
  const target = await resolveTarget(input.toCode);
  const ids = [...new Set(input.lineIds)];
  if (ids.length === 0) throw new Error("付け替える明細が選ばれていません");

  const selected = await selectIn<LineRow>("journal_lines", LINE_COLUMNS, "id", ids);
  const toChange = selected.filter((l) => l.account_code !== target.code);
  const journalIds = [...new Set(toChange.map((l) => l.journal_id))];

  // 摘要・領収書を直すかどうかは「その仕訳に、元の科目の明細がまだ残るか」で決めるので、
  // 対象の仕訳の明細を全部読む
  const allLines = journalIds.length
    ? await selectIn<LineRow>("journal_lines", LINE_COLUMNS, "journal_id", journalIds)
    : [];
  const changingIds = new Set(toChange.map((l) => l.id));
  const remainingByJournal = new Map<string, { names: Set<string>; codes: Set<string> }>();
  for (const l of allLines) {
    if (changingIds.has(l.id)) continue;
    let r = remainingByJournal.get(l.journal_id);
    if (!r) remainingByJournal.set(l.journal_id, (r = { names: new Set(), codes: new Set() }));
    if (l.account_name) r.names.add(l.account_name);
    r.codes.add(l.account_code);
  }
  const changedByJournal = new Map<string, { names: Set<string>; codes: Set<string> }>();
  for (const l of toChange) {
    let c = changedByJournal.get(l.journal_id);
    if (!c) changedByJournal.set(l.journal_id, (c = { names: new Set(), codes: new Set() }));
    if (l.account_name) c.names.add(l.account_name);
    c.codes.add(l.account_code);
  }

  const journals = journalIds.length
    ? await selectIn<{ id: string; description: string | null; receipt_id: string | null }>(
        "journals",
        "id, description, receipt_id",
        "id",
        journalIds,
      )
    : [];

  // 摘要: 「店名 - 元の科目名」で、その科目の明細がもう残らない仕訳だけ
  const journalPatches: ReassignSnapshot["journals"] = [];
  for (const j of journals) {
    const changed = changedByJournal.get(j.id);
    const remaining = remainingByJournal.get(j.id);
    for (const oldName of changed?.names ?? []) {
      if (remaining?.names.has(oldName)) continue;
      const next = replaceAccountInDescription(j.description, oldName, target.name);
      if (next) {
        journalPatches.push({ id: j.id, description: j.description, newDescription: next });
        break;
      }
    }
  }

  // 領収書: 科目が「付け替えた明細の元の科目」で、その科目の明細がもう残らないもの
  const receiptIdByJournal = new Map(
    journals.filter((j) => j.receipt_id).map((j) => [j.id, j.receipt_id as string]),
  );
  const receiptRows = receiptIdByJournal.size
    ? await selectIn<{ id: string; account_code: string | null; account_name: string | null }>(
        "receipts",
        "id, account_code, account_name",
        "id",
        [...new Set(receiptIdByJournal.values())],
      )
    : [];
  const receiptById = new Map(receiptRows.map((r) => [r.id, r]));
  const receiptPatches: ReassignSnapshot["receipts"] = [];
  const seenReceipts = new Set<string>();
  for (const [journalId, receiptId] of receiptIdByJournal) {
    const receipt = receiptById.get(receiptId);
    if (!receipt?.account_code || seenReceipts.has(receiptId)) continue;
    const changed = changedByJournal.get(journalId);
    if (!changed?.codes.has(receipt.account_code)) continue;
    if (remainingByJournal.get(journalId)?.codes.has(receipt.account_code)) continue;
    seenReceipts.add(receiptId);
    receiptPatches.push({
      id: receipt.id,
      journal_id: journalId,
      account_code: receipt.account_code,
      account_name: receipt.account_name,
    });
  }

  // 取引先の既定科目。未登録の店名は、先に取引先として登録する (既定科目なしで作られる)
  const partnerPatches: ReassignSnapshot["partners"] = [];
  const rememberIds = new Set(input.remember?.partnerIds ?? []);
  const createdPartnerIds = new Set<string>();
  const vendorNames = input.remember?.vendorNames ?? [];
  if (vendorNames.length > 0) {
    // どれを新しく登録したかを覚えておく (取り消す時に、登録ごと取り消すため)
    const { data: before, error } = await db.from("partners").select("id");
    if (error) throw error;
    const existing = new Set(((before as { id: string }[] | null) ?? []).map((p) => p.id));
    for (const name of vendorNames) {
      // 利用者が自分で科目を決めた店なので、「自動学習 (要レビュー)」の印は付けない
      const id = await findOrCreatePartner({ name, isVendor: true, note: REVIEW_PARTNER_NOTE });
      if (!id) continue;
      rememberIds.add(id);
      if (!existing.has(id)) createdPartnerIds.add(id);
    }
  }
  if (rememberIds.size > 0) {
    const partners = await selectIn<PartnerRow>(
      "partners",
      "id, name, default_account_code, default_account_source",
      "id",
      [...rememberIds],
    );
    for (const p of partners) {
      if (p.default_account_code === target.code && p.default_account_source === PARTNER_DEFAULT_SOURCE_USER) {
        continue;
      }
      partnerPatches.push({
        id: p.id,
        default_account_code: p.default_account_code,
        default_account_source: p.default_account_source,
        ...(createdPartnerIds.has(p.id) ? { created: true } : {}),
      });
    }
  }

  const taxPatchById = new Map<string, { tax_code: string; tax_amount: number }>();
  for (const l of toChange) {
    const tax = taxAfterReassign(l, target.code, target.categories);
    if (tax) taxPatchById.set(l.id, tax);
  }
  const links: StatementLink[] = [];
  /** 明細から作った仕訳の削除 (控えを取り消しの履歴に保存してから実行する) */
  let commitReplace: (() => Promise<number>) | null = null;
  if (input.link) {
    const link: StatementLink = { txId: input.link.txId, journalId: input.link.journalId };
    if (input.link.replaceJournalId) {
      if (input.link.replaceJournalId === input.link.journalId) {
        throw new Error("削除する仕訳と、結び付ける仕訳が同じです");
      }
      const prepared = await prepareJournalDelete([input.link.replaceJournalId]);
      if (!prepared) throw new Error("明細から作った仕訳が見つかりません（削除された可能性があります）");
      link.replaced = prepared.snapshot;
      commitReplace = prepared.commit;
    }
    links.push(link);
  }

  const snapshot: ReassignSnapshot = {
    ts: new Date().toISOString(),
    toCode: target.code,
    toName: target.name,
    lines: toChange.map((l) => ({
      id: l.id,
      journal_id: l.journal_id,
      account_code: l.account_code,
      account_name: l.account_name,
      tax_code: l.tax_code,
      tax_amount: l.tax_amount,
    })),
    journals: journalPatches,
    receipts: receiptPatches,
    partners: partnerPatches,
    ...(links.length > 0 ? { links } : {}),
  };
  const result: ReassignResult = {
    lines: toChange.length,
    taxChanged: taxPatchById.size,
    journals: journalIds.length,
    partners: partnerPatches.length,
    links: links.length,
    replaced: commitReplace ? 1 : 0,
    toCode: target.code,
    toName: target.name,
  };
  if (toChange.length === 0 && partnerPatches.length === 0 && links.length === 0) return result;

  // 変更前の値を先に保存する (途中で落ちても「取り消す」で戻せる)。
  // 履歴に積むので、これより前の操作も引き続き取り消せる
  const undoId = await pushUndo(UNDO_KEY, snapshot);

  try {
    // 明細: 税を変えないものはまとめて、変えるものは 1 件ずつ
    const plain = toChange.filter((l) => !taxPatchById.has(l.id)).map((l) => l.id);
    for (let i = 0; i < plain.length; i += CHUNK) {
      const { error } = await db
        .from("journal_lines")
        .update({ account_code: target.code, account_name: target.name })
        .in("id", plain.slice(i, i + CHUNK));
      if (error) throw error;
    }
    for (const [id, tax] of taxPatchById) {
      const { error } = await db
        .from("journal_lines")
        .update({ account_code: target.code, account_name: target.name, ...tax })
        .eq("id", id);
      if (error) throw error;
    }
    for (const j of journalPatches) {
      const { error } = await db.from("journals").update({ description: j.newDescription }).eq("id", j.id);
      if (error) throw error;
    }
    for (let i = 0; i < receiptPatches.length; i += CHUNK) {
      const { error } = await db
        .from("receipts")
        .update({ account_code: target.code, account_name: target.name })
        .in("id", receiptPatches.slice(i, i + CHUNK).map((r) => r.id));
      if (error) throw error;
    }
    for (let i = 0; i < partnerPatches.length; i += CHUNK) {
      const { error } = await db
        .from("partners")
        .update({ default_account_code: target.code, default_account_source: PARTNER_DEFAULT_SOURCE_USER })
        .in("id", partnerPatches.slice(i, i + CHUNK).map((p) => p.id));
      if (error) throw error;
    }
    // 明細から作った仕訳の削除と、明細取込の行の結び付けは最後 (ここで失敗したら、控えから仕訳を戻す)
    if (commitReplace) {
      const deleted = await commitReplace();
      if (deleted === 0) throw new Error("明細から作った仕訳を削除できませんでした");
    }
    for (const link of links) {
      const { error } = await db
        .from("bank_transactions")
        .update({ status: "matched", journal_id: link.journalId })
        .eq("id", link.txId);
      if (error) throw error;
    }
  } catch (e) {
    // 途中まで書き換えた分を戻す。戻せたら、この操作を履歴から外す (取り消しの対象が無いので)。
    // 戻せなかった時は履歴に残す = あとで「取り消す」からもう一度戻せる
    try {
      await restoreSnapshot(snapshot, { rollback: true });
      await dropUndo(UNDO_KEY, undoId);
    } catch (restoreError) {
      console.error("[account-reassign] 付け替えの巻き戻しに失敗:", restoreError);
    }
    throw e;
  }
  return result;
}

export interface UndoInfo {
  ts: string;
  toName: string;
  lines: number;
  partners: number;
  /** 仕訳に結び付けた明細取込の行の数 */
  links: number;
  /** 結び付けと一緒に削除した、明細から作った仕訳の数 (取り消すと戻る) */
  replaced: number;
  /** この操作を取り消した後に、さらに取り消せる回数 */
  older: number;
}

/** 履歴のいちばん新しい付け替え。読めない形のものは捨てて、その前を見る。 */
async function latestSnapshot(): Promise<{ snapshot: ReassignSnapshot; undoId: string | null; older: number } | null> {
  for (let i = 0; i <= UNDO_STACK_DEPTH; i++) {
    const top = await peekUndo<ReassignSnapshot>(UNDO_KEY);
    if (!top) return null;
    const s = top.entry;
    if (Array.isArray(s.lines) && typeof s.toCode === "string") {
      return {
        snapshot: {
          ...s,
          journals: s.journals ?? [],
          receipts: s.receipts ?? [],
          partners: s.partners ?? [],
          links: s.links ?? [],
        },
        undoId: top.undoId,
        older: top.older,
      };
    }
    await dropUndo(UNDO_KEY, top.undoId);
  }
  return null;
}

/** 取り消せる直前の付け替え (無ければ null)。 */
export async function getLastReassign(): Promise<UndoInfo | null> {
  const top = await latestSnapshot();
  if (!top) return null;
  const s = top.snapshot;
  return {
    ts: s.ts,
    toName: s.toName,
    lines: s.lines.length,
    partners: s.partners.length,
    links: s.links?.length ?? 0,
    replaced: (s.links ?? []).filter((l) => !!l.replaced).length,
    older: top.older,
  };
}

/** 取り消しの帯に出す、直前の操作の説明 (見直しのどのタブでも同じ文にする)。 */
export function describeUndo(
  u: Pick<UndoInfo, "toName" | "lines" | "partners" | "links"> & Partial<Pick<UndoInfo, "replaced">>,
): string {
  if (u.links > 0) {
    const what = u.replaced
      ? `二重になっていた支払い ${u.links} 件を、1 つにまとめました (明細から作った仕訳を削除)`
      : `明細 ${u.links} 件を、領収書の仕訳に結び付けました`;
    return `直前の操作: ${what}` + (u.lines > 0 ? ` (支払元を「${u.toName}」へ)` : "");
  }
  if (u.lines > 0) {
    return (
      `直前の付け替え: 「${u.toName}」へ ${u.lines} 行` +
      (u.partners > 0 ? `・取引先の既定科目 ${u.partners} 件` : "")
    );
  }
  return `直前の操作: 取引先 ${u.partners} 件を、今後も「${u.toName}」にすると決めました`;
}

/** 取り消した結果の説明。戻したものが無ければ null。 */
export function describeUndone(r: UndoResult): string | null {
  if (r.restoredJournals > 0) {
    return `1 つにまとめる前に戻しました (明細から作った仕訳 ${r.restoredJournals} 件を戻しました)`;
  }
  if (r.links > 0) return `明細の結び付けを取り消しました (${r.links} 件)`;
  if (r.lines > 0) return `直前の付け替えを取り消しました (${r.lines} 行)`;
  if (r.partners > 0) return `直前の操作を取り消しました (取引先の既定科目 ${r.partners} 件)`;
  return null;
}

/** 取り消しで元に戻した数 */
export interface UndoResult {
  lines: number;
  partners: number;
  /** 結び付けを外した明細取込の行の数 */
  links: number;
  /** 戻した仕訳の数 (1 つにまとめた時に削除した、明細から作った仕訳) */
  restoredJournals: number;
}

/** 取引先を参照している表 (取引先を消してよいかの確認に使う) */
const PARTNER_REFERENCING_TABLES = ["receipts", "journal_lines", "invoices", "auto_rules"] as const;

/**
 * 帳簿の見直しで登録した取引先が、登録した時のままか (備考がそのまま・どこからも参照されていない)。
 * 確かめられなかった時は「触られている」として扱う (= 消さずに、既定科目だけを戻す)。
 */
async function isUntouchedReviewPartner(partnerId: string): Promise<boolean> {
  const { data, error } = await db.from("partners").select("notes").eq("id", partnerId).single();
  if (error || (data as { notes?: string | null } | null)?.notes !== REVIEW_PARTNER_NOTE) return false;
  for (const table of PARTNER_REFERENCING_TABLES) {
    const { data: refs, error: refError } = await db.from(table).select("id").eq("partner_id", partnerId).limit(1);
    if (refError || ((refs as unknown[] | null) ?? []).length > 0) return false;
  }
  return true;
}

/**
 * 保存した値で元に戻す。
 *
 * 戻すのは「いまも付け替えた時の値のまま」の行だけ。
 *   - 付け替えの途中で失敗した時: まだ書き換えていない行には触らない (書き換えが要らないので)
 *   - 利用者が「取り消す」を押した時: 付け替えた後に利用者が別の値へ直したものは触らない
 * 付け替えた明細が、その後に利用者の手で変わっている仕訳 (科目を直した・仕訳を編集して明細が作り直された・
 * 明細を消した) は、摘要と領収書の科目も戻さない (明細は新しい科目のままなのに、摘要と領収書だけが
 * 元の科目に戻って食い違うため)。
 * この操作で登録した取引先は、登録した時のまま (備考がそのまま・どこからも参照されていない) なら、
 * 登録ごと取り消す。
 * この操作で結び付けた明細取込の行は、いまもその仕訳に結び付いているものだけ「未処理」に戻す。
 * 結び付けと一緒に削除した仕訳 (二重計上を 1 つにまとめた時の、明細から作った仕訳) は、控えから戻して
 * 明細を結び直す。明細がその後に別の仕訳へ結び付いている時は、二重になるので戻さない。
 * どの段も、ほかの段が失敗しても試す (明細は戻せなかったが摘要は戻った、の方が、全部そのままより良い)。
 * 失敗があれば最後に投げる。
 */
async function restoreSnapshot(
  s: ReassignSnapshot,
  opts: { /** 付け替えの途中で失敗した時の巻き戻し */ rollback?: boolean } = {},
): Promise<UndoResult> {
  let restoredLines = 0;
  let restoredPartners = 0;
  let restoredLinks = 0;
  let restoredJournals = 0;
  let firstError: unknown = null;
  /** 付け替えた明細が、その後に利用者の手で変わっている仕訳 */
  const editedJournals = new Set<string>();
  const stage = async (fn: () => Promise<void>) => {
    try {
      await fn();
    } catch (e) {
      firstError ??= e;
    }
  };

  await stage(async () => {
    const current = await selectIn<{ id: string; account_code: string }>(
      "journal_lines",
      "id, account_code",
      "id",
      s.lines.map((l) => l.id),
    );
    const currentCode = new Map(current.map((l) => [l.id, l.account_code]));
    // 同じ値に戻す明細はまとめて更新する (未分類の数百行を 1 行ずつ戻すと時間がかかる)
    const byValues = new Map<string, { values: Record<string, unknown>; ids: string[] }>();
    for (const l of s.lines) {
      const now = currentCode.get(l.id);
      if (now !== s.toCode) {
        // 元の科目のまま (まだ書き換えていない・もう戻してある) なら、そのままでよい。
        // それ以外 (消えた・別の科目になった) は、利用者がこの仕訳を触った印
        if (now !== l.account_code && l.journal_id) editedJournals.add(l.journal_id);
        continue;
      }
      const values = {
        account_code: l.account_code,
        account_name: l.account_name,
        tax_code: l.tax_code,
        tax_amount: l.tax_amount,
      };
      const key = JSON.stringify(values);
      let group = byValues.get(key);
      if (!group) byValues.set(key, (group = { values, ids: [] }));
      group.ids.push(l.id);
    }
    for (const { values, ids } of byValues.values()) {
      for (let i = 0; i < ids.length; i += CHUNK) {
        const chunk = ids.slice(i, i + CHUNK);
        const { error } = await db.from("journal_lines").update(values).in("id", chunk);
        if (error) throw error;
        restoredLines += chunk.length;
      }
    }
  });

  await stage(async () => {
    if (s.journals.length === 0) return;
    const current = await selectIn<{ id: string; description: string | null }>(
      "journals",
      "id, description",
      "id",
      s.journals.map((j) => j.id),
    );
    const currentById = new Map(current.map((j) => [j.id, j.description]));
    for (const j of s.journals) {
      if (editedJournals.has(j.id)) continue;
      if (currentById.get(j.id) !== j.newDescription) continue;
      const { error } = await db.from("journals").update({ description: j.description }).eq("id", j.id);
      if (error) throw error;
    }
  });

  await stage(async () => {
    if (s.receipts.length === 0) return;
    const current = await selectIn<{ id: string; account_code: string | null }>(
      "receipts",
      "id, account_code",
      "id",
      s.receipts.map((r) => r.id),
    );
    const ours = new Set(current.filter((r) => r.account_code === s.toCode).map((r) => r.id));
    for (const r of s.receipts) {
      if (r.journal_id && editedJournals.has(r.journal_id)) continue;
      if (!ours.has(r.id)) continue;
      const { error } = await db
        .from("receipts")
        .update({ account_code: r.account_code, account_name: r.account_name })
        .eq("id", r.id);
      if (error) throw error;
    }
  });

  await stage(async () => {
    if (s.partners.length === 0) return;
    const current = await selectIn<PartnerRow>(
      "partners",
      "id, name, default_account_code, default_account_source",
      "id",
      s.partners.map((p) => p.id),
    );
    const currentById = new Map(current.map((p) => [p.id, p]));
    for (const p of s.partners) {
      const now = currentById.get(p.id);
      if (!now) continue;
      const written =
        now.default_account_code === s.toCode && now.default_account_source === PARTNER_DEFAULT_SOURCE_USER;
      // 途中で失敗した時は、この操作が登録して、まだ既定科目を書いていない取引先も片付ける
      const createdOnly = !!opts.rollback && !!p.created && now.default_account_code == null;
      if (!written && !createdOnly) continue;
      // この操作で登録した取引先は、その後に使われても書き換えられてもいなければ、登録ごと取り消す
      // (残すと、科目を決めていないのに「帳簿の見直しで科目を決めた取引先」が一覧に残る)
      if (p.created && (await isUntouchedReviewPartner(p.id))) {
        const { error } = await db.from("partners").delete().eq("id", p.id);
        if (error) throw error;
        if (written) restoredPartners++;
        continue;
      }
      if (!written) continue;
      const { error } = await db
        .from("partners")
        .update({
          default_account_code: p.default_account_code,
          default_account_source: p.default_account_source,
        })
        .eq("id", p.id);
      if (error) throw error;
      restoredPartners++;
    }
  });

  await stage(async () => {
    for (const link of s.links ?? []) {
      const { data, error } = await db
        .from("bank_transactions")
        .select("id, journal_id")
        .eq("id", link.txId)
        .single();
      if (error) throw error;
      const tx = data as { journal_id?: string | null } | null;
      // 明細が消えている時は触らない (結び直す相手が無いので、削除した仕訳も戻さない)
      if (!tx) continue;
      const current = tx.journal_id ?? null;
      if (current === link.journalId) {
        const { error: updateError } = await db
          .from("bank_transactions")
          .update({ status: "unmatched", journal_id: null })
          .eq("id", link.txId);
        if (updateError) throw updateError;
        restoredLinks++;
      } else if (current !== null) {
        // その後に別の仕訳へ付け替えられている: 結び付けには触らない。
        // 削除した仕訳を戻すと、その仕訳と二重になるので、戻さない
        continue;
      }
      // 1 つにまとめた時に削除した、明細から作った仕訳を戻す (明細は、戻した仕訳に結び直される)
      if (link.replaced) {
        const r = await restoreDeletedJournals(link.replaced);
        restoredJournals += r.restored;
      }
    }
  });

  if (firstError) throw firstError;
  return { lines: restoredLines, partners: restoredPartners, links: restoredLinks, restoredJournals };
}

/**
 * 直前の付け替えを取り消す。取り消すものが無ければ null。
 * 取り消した操作は履歴から外れ、その前の操作が「直前」になる (続けて取り消せる)。
 */
export async function undoLastReassign(): Promise<UndoResult | null> {
  if (reassigning) throw new Error("付け替えを実行中です。完了までお待ちください");
  // 最初の await より前に印を立てる (履歴を読んでいる間に、別の付け替えが始まらないように)
  reassigning = true;
  try {
    const top = await latestSnapshot();
    if (!top) return null;
    const restored = await restoreSnapshot(top.snapshot);
    await dropUndo(UNDO_KEY, top.undoId);
    return restored;
  } finally {
    reassigning = false;
  }
}

/**
 * 明細取込の行の結び付けを、名指しで取り消す (明細取込の「外す」)。
 *
 * その結び付けをした操作が履歴に残っていれば、付け替えた支払元も一緒に戻して、履歴から外す。
 * 履歴に無い時 (古くて流れた・履歴を使い切った) は null を返す = 呼び出し側が結び付けだけを外す。
 * 新しい方から順ではなく途中の 1 回分を戻すことになるが、戻すのは「いまもその操作が書いた値のままの行」
 * だけなので、後の操作で書き換わった行には触らない。
 */
export async function undoStatementLink(link: StatementLink): Promise<UndoResult | null> {
  if (reassigning) throw new Error("付け替えを実行中です。完了までお待ちください");
  reassigning = true;
  try {
    const entries = await listUndo<ReassignSnapshot>(UNDO_KEY);
    const hit = entries.find(
      (e) =>
        e.undoId !== null &&
        Array.isArray(e.entry.lines) &&
        typeof e.entry.toCode === "string" &&
        Array.isArray(e.entry.links) &&
        e.entry.links.some((l) => l.txId === link.txId && l.journalId === link.journalId),
    );
    if (!hit) return null;
    const s = hit.entry;
    const restored = await restoreSnapshot({
      ...s,
      journals: s.journals ?? [],
      receipts: s.receipts ?? [],
      partners: s.partners ?? [],
      links: s.links ?? [],
    });
    await dropUndo(UNDO_KEY, hit.undoId);
    return restored;
  } finally {
    reassigning = false;
  }
}

// ---------------------------------------------------------------------------
// 取引先の既定科目 (取引先一覧から直接決める・外す)
// ---------------------------------------------------------------------------

/** 取引先の既定科目を利用者の決定として保存する。code = null で外す。 */
export async function setPartnerDefaultAccount(partnerId: string, code: string | null): Promise<void> {
  if (code !== null) await resolveTarget(code);
  const { error } = await db
    .from("partners")
    .update({
      default_account_code: code,
      default_account_source: code === null ? null : PARTNER_DEFAULT_SOURCE_USER,
    })
    .eq("id", partnerId);
  if (error) throw error;
}
