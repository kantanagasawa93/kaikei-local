/**
 * 銀行・クレジットカードの明細 CSV を読む。
 *
 * ## 読み方 (Round 41 で作り直した)
 *   1. 見出しの行を探す。口座番号・支払日・請求額などの行が先にある CSV が多いので、先頭 40 行の中から探す
 *   2. 見出しの名前から、日付・摘要・金額・残高の列を決める (detectBankColumns / detectCardColumns)。
 *      「何列目が何」という決め打ちはしない
 *   3. 見出しの並びが、確かめた形式 (FORMATS) と同じなら、その銀行・カードの名前を付ける。
 *      名前が付かない CSV も、見出しから列が決まれば「列の名前から判別」として読む
 *   4. 見出しの無い形式 (三井住友カード・d カードの確定分) は、行の形から読む (readVpassStyle)
 *
 * ## 以前の読み方で起きていたこと (公開されている実際の形式の例と照らして分かった)
 *   - 三菱UFJ銀行: 入金の列 (預かり金額) を見つけられず、入金の行をすべて捨てていた。摘要は種類 (「口座振替３」) だけで、
 *     相手先 (摘要内容) を読んでいなかった
 *   - ゆうちょ銀行・PayPay銀行・みずほ銀行: 読めなかった (摘要の列の名前が「詳細１」/ 日付が年・月・日の 3 列 /
 *     見出しが 12 行目)
 *   - 三井住友カード・d カード: 読めなかった (見出しの行が無い)
 *   - PayPayカード・セゾンカード・au PAY カード: 楽天カードと取り違えて、金額ではない列を金額として読んでいた
 *   - アメリカン・エキスプレス: 「海外通貨利用金額」を金額の列にしていた。前回の引き落としの行を返金として読んでいた
 *   - イオンカード: 日付 (YYMMDD) を読めなかった。分割・ボーナス払いの明細を、利用明細の列の並びで読んでいた
 *   - ビューカード: 払い戻し (払戻額の列) を捨てていた
 *   - 別の銀行・カードの名前を付けていた (SBI新生銀行 → セブン銀行、三菱UFJカード → JCB など)
 *
 * ## 確かめ方
 * 見出しの並びを公式に載せている会社はほとんど無い。FORMATS の形式は、公開されている例 (実際の明細を伏せ字にしたもの・
 * 家計簿ソフトのテスト用データ) と各社の案内で確かめた。形式は予告なく変わるので、読み方が合っているかは、
 * 取り込む前に CSV そのものの数字で検算して画面に出す (statement-check.ts。銀行は残高の列・カードは請求額)。
 *
 * ## 文字コード
 * 銀行・カードの CSV は Shift_JIS が多い。`parseBankOrCardCsvBytes()` に生のバイト列を渡すと、UTF-8 として読めない時に
 * Shift_JIS で読み直す。
 */

import { suggestAccount } from "./accounts";
import { parseCSV, type ParsedTransaction } from "./csv-import";
import { addDaysToDateString, todayLocal } from "./date-utils";
import { checkBalances, reverseDirections, type BalanceCheck } from "./statement-check";

export type BankCategory = "bank" | "card";

/** 日付の無い、金額のある行 (カードの年会費の割引など。取り込まずに知らせる) */
export interface UndatedRow {
  description: string;
  amount: number;
}

/** 1 回の読み取りの間だけ使う道具 (読めなかった行などを数える) */
export interface ParseContext {
  /** 見出しの行 (NFKC + 小文字) */
  headers: string[];
  /** 今日 (年の無い日付の年を決めるのに使う) */
  today: string;
  /** 日付・金額・摘要が読めずに飛ばした行 */
  skipped: number;
  /** カード: 行ごとの「この明細で請求される額」の合計 (その列に数字があった時だけ。日付の無い調整の行も含む) */
  billedSum: number | null;
  /** カード: 明細の中の、合計の行の額 */
  totalLine: number | null;
  /** カード: 日付の無い、金額のある行 */
  undated: UndatedRow[];
  /** カード: カード会社への支払い (前回の引き落とし) の行 */
  paymentRows: number;
  /** カード: 行に書かれていた支払日 */
  paymentDates: string[];
  tx(
    date: string | undefined,
    description: string | undefined,
    amount: number | null,
    balance: number | null,
  ): ParsedTransaction | null;
}

// ──────────────────────────────────────────────────────────
// 金額・日付
// ──────────────────────────────────────────────────────────

/**
 * 金額の文字列を数にする。全角の数字・カンマ・円記号・「▲」「△」(マイナス)・括弧 (マイナス)・
 * 後ろに付いたマイナス・小数 (四捨五入)・先頭の 0 (「0000000649」) を読む。空なら null、数として読めなければ NaN
 */
export function parseStatementAmount(v: string | undefined | null): number | null {
  if (v === undefined || v === null) return null;
  let s = String(v).normalize("NFKC").trim();
  if (s === "") return null;
  let negative = false;
  if (/^\(.*\)$/.test(s)) {
    negative = true;
    s = s.slice(1, -1);
  }
  // Shift_JIS の CSV では円記号が「\」に化ける (TextDecoder は 0x5C をバックスラッシュにする)
  s = s.replace(/[,\s¥\\円+]|JPY/gi, "");
  if (/^[▲△\-−ー]/.test(s)) {
    negative = !negative;
    s = s.slice(1);
  } else if (/[\-−▲△]$/.test(s)) {
    negative = !negative;
    s = s.slice(0, -1);
  }
  if (!/^\d+(\.\d+)?$/.test(s)) return NaN;
  const n = Math.round(parseFloat(s));
  return negative ? -n : n;
}

/** 金額の欄: 空は 0、読めない時は null */
function amountCell(v: string | undefined): number | null {
  const n = parseStatementAmount(v);
  if (n === null) return 0;
  return Number.isNaN(n) ? null : n;
}

/** 数字の欄: 空・読めない時は null */
function numberCell(v: string | undefined): number | null {
  const n = parseStatementAmount(v);
  return n === null || Number.isNaN(n) ? null : n;
}

const ERA_BASE: Record<string, number> = { 令和: 2018, R: 2018, 平成: 1988, H: 1988, 昭和: 1925, S: 1925 };

/**
 * 明細の日付を YYYY-MM-DD にする。読めなければ null。
 *   - 2026/4/15・2026-04-15・2026.4.15・2026年4月15日・2026年 4月 15日・20260415・2026/04/15 10:23・2026/04/15(水)
 *   - 和暦: 令和8年4月15日・R8.4.15・R08/04/15・H31.4.30 (元年も)
 *   - 2 桁の年: 26/04/15・260415 (2000 年代)。令和として読んだ日付が「10 年前〜明日」に入る時は令和
 *     (「081105」= 令和 8 年 11 月 5 日。法人向けの明細は、和暦の YYMMDD で書く)
 *   - 月/日/4 桁の年: 04/15/2026 (海外のカード会社)
 *   - 年の無い 4/15: 今年。今日より先 (明日より後) になる時は去年
 */
export function parseStatementDate(raw: string | undefined | null, today: string = todayLocal()): string | null {
  if (!raw) return null;
  let s = String(raw).normalize("NFKC").trim();
  s = s.replace(/^["']|["']$/g, "");
  s = s.replace(/[T\s]+\d{1,2}:\d{2}(:\d{2})?.*$/, "").trim();
  s = s.replace(/\s*\([^)]*\)$/, "").trim();
  const ty = Number(today.slice(0, 4));
  const make = (y: number, m: number, d: number): string | null => {
    if (!Number.isInteger(y) || y < 1990 || y > ty + 1) return null;
    if (!(m >= 1 && m <= 12)) return null;
    const days = new Date(Date.UTC(y, m, 0)).getUTCDate();
    if (!(d >= 1 && d <= days)) return null;
    return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
  };
  let m = s.match(/^(令和|平成|昭和|[RHS])\s*(元|\d{1,2})\s*[年.\/-]\s*(\d{1,2})\s*[月.\/-]\s*(\d{1,2})\s*日?$/i);
  if (m) {
    const base = ERA_BASE[m[1].length === 1 ? m[1].toUpperCase() : m[1]];
    return make(base + (m[2] === "元" ? 1 : Number(m[2])), Number(m[3]), Number(m[4]));
  }
  m = s.match(/^(\d{4})\s*[年.\/-]\s*(\d{1,2})\s*[月.\/-]\s*(\d{1,2})\s*日?$/);
  if (m) return make(Number(m[1]), Number(m[2]), Number(m[3]));
  m = s.match(/^(\d{4})(\d{2})(\d{2})$/);
  if (m) return make(Number(m[1]), Number(m[2]), Number(m[3]));
  /** 2 桁の年: 令和として読んだ日付が「10 年前〜明日」に入ればそれを、入らなければ西暦 2000 年代 */
  const shortYear = (yy: number, mo: number, d: number): string | null => {
    const reiwa = make(2018 + yy, mo, d);
    if (reiwa && reiwa >= addDaysToDateString(today, -3653) && reiwa <= addDaysToDateString(today, 1)) return reiwa;
    return make(2000 + yy, mo, d);
  };
  m = s.match(/^(\d{2})(\d{2})(\d{2})$/);
  if (m) return shortYear(Number(m[1]), Number(m[2]), Number(m[3]));
  m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (m) return make(Number(m[3]), Number(m[1]), Number(m[2]));
  m = s.match(/^(\d{2})[.\/-](\d{1,2})[.\/-](\d{1,2})$/);
  if (m) return shortYear(Number(m[1]), Number(m[2]), Number(m[3]));
  m = s.match(/^(\d{1,2})\s*[月.\/-]\s*(\d{1,2})\s*日?$/);
  if (m) {
    const thisYear = make(ty, Number(m[1]), Number(m[2]));
    if (thisYear && thisYear <= addDaysToDateString(today, 1)) return thisYear;
    return make(ty - 1, Number(m[1]), Number(m[2]));
  }
  return null;
}

/**
 * 年・月・日が別の列の日付を YYYY-MM-DD にする。年が 2 桁の時は、令和として読んだ日付が
 * 「10 年前〜明日」に入ればそれを、入らなければ西暦 2000 年代として読む (「08」= 令和 8 年・「26」= 2026 年)
 */
function composeSplitDate(y: string | undefined, mo: string | undefined, d: string | undefined, today: string): string | null {
  const year = (y ?? "").normalize("NFKC").trim();
  const rest = `${(mo ?? "").normalize("NFKC").trim()}/${(d ?? "").normalize("NFKC").trim()}`;
  if (/^\d{1,2}$/.test(year)) {
    const reiwa = parseStatementDate(`${2018 + Number(year)}/${rest}`, today);
    if (reiwa && reiwa >= addDaysToDateString(today, -3653) && reiwa <= addDaysToDateString(today, 1)) return reiwa;
    return parseStatementDate(`${2000 + Number(year)}/${rest}`, today);
  }
  return parseStatementDate(`${year}/${rest}`, today);
}

function includesAll(headers: string[], keywords: string[]): boolean {
  return keywords.every((k) => headers.some((h) => h.includes(k.toLowerCase())));
}

function makeContext(headers: string[], today: string): ParseContext {
  const ctx: ParseContext = {
    headers,
    today,
    skipped: 0,
    billedSum: null,
    totalLine: null,
    undated: [],
    paymentRows: 0,
    paymentDates: [],
    tx(date, description, amount, balance) {
      const desc = (description ?? "").trim();
      const rawDate = (date ?? "").trim();
      if (amount === 0) return null;
      if (!rawDate && !desc) return null;
      const iso = parseStatementDate(rawDate, today);
      if (!iso || amount === null || !desc) {
        // 合計の行・見出しの繰り返しなど、日付の欄に数字の無い行は数えない
        if (/\d/.test(rawDate.normalize("NFKC"))) ctx.skipped++;
        return null;
      }
      const suggestion = suggestAccount(desc);
      return {
        date: iso,
        description: desc,
        amount: Math.abs(amount),
        is_income: amount > 0,
        balance_after: balance,
        suggested_account_code: suggestion?.code ?? null,
        suggested_account_name: suggestion?.name ?? null,
      };
    },
  };
  return ctx;
}

// ──────────────────────────────────────────────────────────
// 列の見つけ方
// ──────────────────────────────────────────────────────────

/** 銀行の明細の列。入金・出金が別の列 (deposit / withdrawal) か、符号付きの 1 列 (signed) */
export interface BankColumns {
  date: number;
  /** 日付が年・月・日の 3 列に分かれている時 (PayPay銀行の「操作日(年)」「操作日(月)」「操作日(日)」)。date は年の列 */
  dateParts?: [number, number, number];
  desc: number;
  /** 摘要の続きの列 (三菱UFJ銀行の「摘要内容」・ゆうちょ銀行の「詳細２」)。摘要の後ろに、空白を挟んで足す */
  desc2?: number;
  withdrawal?: number;
  deposit?: number;
  signed?: number;
  /** 入出金の区分の列 (「受入」「払出」・「入金」「支払」・1 / 2)。signed の金額の符号はこの列で決める */
  kubun?: number;
  balance?: number;
  /** 摘要が空の行で、代わりに摘要にする列 (「振込依頼人名」・「取引区分」。左から順に、数字だけでない最初の値) */
  descFallback?: number[];
  /** 取消の印の列 (法人向けの明細の「明細区分」)。「取消」の行は、摘要に「(取消)」を足す */
  flag?: number;
}

/** カードの明細の列 */
export interface CardColumns {
  date: number;
  desc: number;
  /** 利用金額 (経費にする額)。-1 なら、3 列目から最初の 0 でない数を金額にする (見出しの無い CSV) */
  amount: number;
  /** 払い戻しの額が別の列にある時 (ビューカードの「払戻額」) */
  refund?: number;
  /**
   * この明細で請求される額の列 (楽天カードの「N月支払金額」・JCB の「お支払い金額」)。
   * 分割・リボ払いでは利用金額と違う。引き落としの額と比べるのは、こちらの合計
   */
  billed?: number;
  /** 支払日の列 (PayPayカードの「当月お支払日」) */
  paymentDate?: number;
  /** 利用の種類の列 (ライフカードの「契約」・「種別」)。「キャッシング」の行は、摘要に「(キャッシング)」を足す */
  kind?: number;
}

function findHeader(headers: string[], keywords: string[], exclude: Set<number>, reject?: (h: string) => boolean): number {
  for (const k of keywords) {
    const i = headers.findIndex((h, idx) => !exclude.has(idx) && h.includes(k) && !(reject && reject(h)));
    if (i >= 0) return i;
  }
  return -1;
}

const DATE_KEYS = ["日付", "年月日", "取引日", "取り引き日", "取扱日", "勘定日", "利用日", "date"];
const BANK_DESC_KEYS = ["摘要", "内容", "description", "取引先", "相手先", "お取り扱い", "取扱", "詳細"];
const isDateLike = (h: string) => h.includes("内容") || h.includes("摘要");

/** 摘要の続きの列の名前 (摘要の列の名前 → 続きの列の名前) */
const DESC_CONTINUATIONS: [string, string][] = [
  ["摘要", "摘要内容"],
  ["詳細1", "詳細2"],
  ["摘要", "参考情報"],
];

/**
 * 年・月・日に分かれた日付の列を探す (「操作日(年)」「操作日(月)」「操作日(日)」/「取扱日付 年」「取扱日付 月」「取扱日付 日」)。
 * 名前のある組 (「取扱日付」) を、名前の無い「年」「月」「日」(CSV を作った日時のことがある) より先に選ぶ
 */
function findSplitDate(headers: string[]): { parts: [number, number, number]; named: boolean } | null {
  const stems = new Map<string, Partial<Record<"年" | "月" | "日", number>>>();
  headers.forEach((h, i) => {
    const m = h.match(/^(.*?)\s*\(?([年月日])\)?$/);
    if (!m) return;
    const stem = m[1].trim();
    const entry = stems.get(stem) ?? {};
    const part = m[2] as "年" | "月" | "日";
    if (entry[part] === undefined) entry[part] = i;
    stems.set(stem, entry);
  });
  let best: { parts: [number, number, number]; named: boolean } | null = null;
  for (const [stem, e] of stems) {
    if (e.年 === undefined || e.月 === undefined || e.日 === undefined) continue;
    if (best === null || (!best.named && stem !== "")) best = { parts: [e.年, e.月, e.日], named: stem !== "" };
  }
  return best;
}

/** 見出しから銀行の明細の列を探す。見つからなければ null */
export function detectBankColumns(headers: string[]): BankColumns | null {
  const used = new Set<number>();
  const split = findSplitDate(headers);
  const single = findHeader(headers, DATE_KEYS, new Set(split?.parts ?? []), isDateLike);
  let date: number;
  let dateParts: [number, number, number] | undefined;
  if (split && (split.named || single < 0)) {
    dateParts = split.parts;
    date = split.parts[0];
    for (const i of split.parts) used.add(i);
  } else {
    if (single < 0) return null;
    date = single;
    used.add(date);
  }
  const desc = findHeader(headers, BANK_DESC_KEYS, used);
  if (desc < 0) return null;
  used.add(desc);
  let desc2 = -1;
  for (const [first, second] of DESC_CONTINUATIONS) {
    if (headers[desc] !== first) continue;
    desc2 = headers.findIndex((h, i) => !used.has(i) && h === second);
    if (desc2 >= 0) break;
  }
  if (desc2 >= 0) used.add(desc2);
  const balance = findHeader(headers, ["残高", "現在高", "現在(貸付)高", "balance"], used);
  if (balance >= 0) used.add(balance);
  const notBoth = (h: string) => h.includes("入出金") || h.includes("区分");
  const withdrawal = findHeader(headers, ["出金", "支払", "引出", "引き出", "払出", "払い出", "お払", "withdrawal", "debit"], used, notBoth);
  if (withdrawal >= 0) used.add(withdrawal);
  const deposit = findHeader(
    headers,
    ["入金", "預入", "預り", "預かり", "預け入", "受入", "deposit", "credit"],
    used,
    notBoth,
  );
  if (deposit >= 0) used.add(deposit);
  const cols: BankColumns = { date, desc };
  if (dateParts) cols.dateParts = dateParts;
  if (desc2 >= 0) cols.desc2 = desc2;
  if (balance >= 0) cols.balance = balance;
  if (withdrawal >= 0 || deposit >= 0) {
    if (withdrawal >= 0) cols.withdrawal = withdrawal;
    if (deposit >= 0) cols.deposit = deposit;
    addBankExtras(headers, cols, used);
    return cols;
  }
  const signed = findHeader(headers, ["入出金", "金額", "amount"], used, (h) => h.includes("区分"));
  if (signed < 0) return null;
  cols.signed = signed;
  used.add(signed);
  const kubun = findHeader(headers, ["受払区分", "入出金区分", "入払区分", "取引区分", "取引名"], used);
  if (kubun >= 0) {
    cols.kubun = kubun;
    used.add(kubun);
  }
  addBankExtras(headers, cols, used);
  return cols;
}

/** 摘要が空の時の代わりの列・取消の印の列を足す */
function addBankExtras(headers: string[], cols: BankColumns, used: Set<number>): void {
  const fallback = ["依頼人名", "取引区分", "取引名"]
    .map((k) => headers.findIndex((h, i) => !used.has(i) && h.includes(k)))
    .filter((i) => i >= 0);
  if (fallback.length > 0) cols.descFallback = [...new Set(fallback)];
  const flag = headers.findIndex((h, i) => !used.has(i) && h === "明細区分");
  if (flag >= 0) cols.flag = flag;
}

/** 利用金額ではない列の名前 (外貨の額・手数料・この明細で払う額・繰り越す額など) */
const notUsageAmount = (h: string) => /手数料|残高|回数|海外|通貨|現地|支払|請求|総額|繰越|払戻/.test(h);

/** 見出しからカードの明細の列を探す。見つからなければ null */
export function detectCardColumns(headers: string[]): CardColumns | null {
  const used = new Set<number>();
  const date = findHeader(
    headers,
    ["利用日", "ご利用年月日", "利用年月日", ...DATE_KEYS],
    used,
    (h) => isDateLike(h) || h.includes("支払"),
  );
  if (date < 0) return null;
  used.add(date);
  const desc = findHeader(
    headers,
    ["利用店名", "ご利用先", "利用先", "ご利用場所", "ご利用箇所", "ご利用店舗", "店名", "ご利用内容", "摘要", "内容", "description"],
    used,
  );
  if (desc < 0) return null;
  used.add(desc);
  // 利用金額 (経費にする額)。無ければ、請求・支払の額の列を金額にする
  let amount = findHeader(headers, ["利用金額", "ご利用額", "利用額", "金額", "amount"], used, notUsageAmount);
  if (amount < 0) {
    amount = findHeader(headers, ["請求金額", "支払金額", "ご請求額", "請求額"], used, (h) => /手数料|残高|回数|総額|繰越/.test(h));
  }
  if (amount < 0) return null;
  used.add(amount);
  const cols: CardColumns = { date, desc, amount };
  const refund = findHeader(headers, ["払戻額", "返金額"], used);
  if (refund >= 0) {
    cols.refund = refund;
    used.add(refund);
  }
  // この明細で請求される額: 「当月請求額」(楽天カードの新しい形式) を、月の名前の付いた「N月支払金額」より先に
  const billed = findHeader(
    headers,
    ["当月請求額", "当月ご請求額", "当月支払金額", "今回ご請求額", "今回請求", "お支払い金額", "お支払金額", "支払金額"],
    used,
    (h) => /手数料|残高|回数|総額|繰越|以降/.test(h) && !h.includes("今回ご請求額"),
  );
  if (billed >= 0) {
    cols.billed = billed;
    used.add(billed);
  }
  const paymentDate = findHeader(headers, ["お支払日", "お支払い日", "支払日"], used);
  if (paymentDate >= 0) {
    cols.paymentDate = paymentDate;
    used.add(paymentDate);
  }
  const kind = headers.findIndex((h, i) => !used.has(i) && (h === "契約" || h.startsWith("種別")));
  if (kind >= 0) cols.kind = kind;
  return cols;
}

/** 銀行の明細を列の位置で読む。入金・出金の列は、マイナスで書かれていても向きは列で決める */
export function parseBankColumns(rows: string[][], ctx: ParseContext, cols: BankColumns): ParsedTransaction[] {
  const out: ParsedTransaction[] = [];
  const cell = (row: string[], i: number | undefined) => (i === undefined || i < 0 ? undefined : row[i]);
  for (const row of rows) {
    if (row.every((c) => !(c ?? "").trim())) continue;
    let amount: number | null;
    if (cols.signed !== undefined) {
      amount = amountCell(cell(row, cols.signed));
      const kubun = (cell(row, cols.kubun) ?? "").normalize("NFKC").trim();
      if (amount !== null && kubun) {
        const income = kubun === "1" || kubun.includes("受") || kubun.includes("入");
        const expense = kubun === "2" || kubun.includes("払") || kubun.includes("出");
        if (income !== expense) amount = income ? Math.abs(amount) : -Math.abs(amount);
      }
    } else {
      const dep = amountCell(cell(row, cols.deposit));
      const wdr = amountCell(cell(row, cols.withdrawal));
      amount = dep === null || wdr === null ? null : Math.abs(dep) - Math.abs(wdr);
    }
    let rawDate = cell(row, cols.date);
    if (cols.dateParts) {
      const [y, m, d] = cols.dateParts;
      const any = [y, m, d].some((i) => (row[i] ?? "").trim());
      // 年・月・日を 1 つの日付にしてから渡す (読めない時は、元の文字のまま渡して「読めなかった行」に数える)
      rawDate = any ? (composeSplitDate(row[y], row[m], row[d], ctx.today) ?? `${row[y] ?? ""}/${row[m] ?? ""}/${row[d] ?? ""}`) : "";
    }
    let description = [cell(row, cols.desc), cell(row, cols.desc2)]
      .map((s) => (s ?? "").trim())
      .filter(Boolean)
      .join(" ");
    if (!description && cols.descFallback) {
      // 摘要が空の行 (法人向けの明細の振込は、振込依頼人名にしか相手が書かれない)。コード (数字だけ) は摘要にしない
      description =
        cols.descFallback
          .map((i) => (row[i] ?? "").trim())
          .find((s) => s !== "" && !/^[\d\s]+$/.test(s.normalize("NFKC"))) ?? "";
    }
    if (description && cols.flag !== undefined && (row[cols.flag] ?? "").includes("取消")) description += " (取消)";
    const t = ctx.tx(rawDate, description, amount, numberCell(cell(row, cols.balance)));
    if (t) out.push(t);
  }
  return out;
}

/**
 * カード会社への支払い (前回の引き落とし) の行か。アメリカン・エキスプレスの明細には、前回の引き落としが
 * 「前回分口座振替金額」としてマイナスの額で載る。返金として取り込むと、銀行の明細の引き落としと二重になる
 */
function isCardPaymentText(description: string): boolean {
  const s = description.normalize("NFKC").replace(/\s/g, "").toUpperCase();
  return /口座振替|ご入金|お支払い?ありがとう|PAYMENTRECEIVED|PAYMENT-THANKYOU|PAYMENTTHANKYOU/.test(s);
}

/**
 * カードの明細を列の位置で読む。利用はマイナス (出金)、返品・取消 (マイナスの金額・払戻額) はプラス (入金)。
 * 日付の無い行は取り込まない: 合計の行は ctx.totalLine に、金額のある調整の行 (年会費の割引など) は ctx.undated に残す
 */
export function parseCardColumns(rows: string[][], ctx: ParseContext, cols: CardColumns): ParsedTransaction[] {
  const out: ParsedTransaction[] = [];
  for (const row of rows) {
    if (row.every((c) => !(c ?? "").trim())) continue;
    const rawDate = (row[cols.date] ?? "").trim();
    let desc = (row[cols.desc] ?? "").trim();
    // キャッシング (借入れ) の行は、買い物と見分けられるように摘要に書く
    if (desc && cols.kind !== undefined && (row[cols.kind] ?? "").includes("キャッシング") && !desc.includes("キャッシング")) {
      desc += " (キャッシング)";
    }
    /** 利用は +・返品は − */
    let amt: number | null;
    if (cols.amount >= 0) {
      amt = amountCell(row[cols.amount]);
      if (cols.refund !== undefined) {
        const refund = amountCell(row[cols.refund]);
        amt = amt === null || refund === null ? null : amt - Math.abs(refund);
      }
    } else {
      amt = 0;
      for (let i = 2; i < row.length; i++) {
        const v = parseStatementAmount(row[i]);
        if (v !== null && !Number.isNaN(v) && v !== 0) {
          amt = v;
          break;
        }
      }
    }
    const billed = cols.billed !== undefined ? numberCell(row[cols.billed]) : null;

    if (!rawDate) {
      // 日付の無い行: 合計・小計・調整 (年会費の割引など)・前の行の続き (金額なし)
      const value = billed ?? (amt !== null && amt !== 0 ? amt : null);
      if (value === null || value === 0) continue;
      if (/小計/.test(desc)) continue;
      if (!desc || /合計/.test(desc)) {
        ctx.totalLine = value;
        continue;
      }
      ctx.undated.push({ description: desc, amount: value });
      if (billed !== null) ctx.billedSum = (ctx.billedSum ?? 0) + billed;
      continue;
    }
    if (amt !== null && amt < 0 && isCardPaymentText(desc)) {
      ctx.paymentRows += 1;
      continue;
    }
    const t = ctx.tx(rawDate, desc, amt === null ? null : -amt, null);
    if (!t) continue;
    out.push(t);
    if (billed !== null) ctx.billedSum = (ctx.billedSum ?? 0) + billed;
    if (cols.paymentDate !== undefined) {
      const paid = parseStatementDate(row[cols.paymentDate], ctx.today);
      if (paid) ctx.paymentDates.push(paid);
    }
  }
  return out;
}

type BalanceRow = Pick<ParsedTransaction, "amount" | "is_income" | "balance_after">;

/**
 * 残高が空欄の行が、直前の (残高のある) 行の内訳になっている時は、内訳の行を外す (純関数)。
 * ゆうちょ銀行の利子は、「受取利子 604 (残高あり)」の後に「利子 756」「税金 152」が残高なしで続く (756 − 152 = 604)。
 * 内訳も取り込むと、同じ利子が 2 回入る。合計が直前の行と合わない時は、内訳と決められないので外さない。
 * 残高の無い行のほうが多い CSV (残高をほとんど書かない形式) では、何もしない
 */
export function dropBreakdownRows<T extends BalanceRow>(rows: T[]): { rows: T[]; dropped: number } {
  const blank = rows.filter((r) => r.balance_after === null).length;
  if (blank === 0 || blank * 2 > rows.length) return { rows, dropped: 0 };
  const signed = (r: BalanceRow) => (r.is_income ? r.amount : -r.amount);
  const drop = new Set<number>();
  for (let i = 0; i < rows.length; i++) {
    if (rows[i].balance_after === null) continue;
    let j = i + 1;
    let sum = 0;
    while (j < rows.length && rows[j].balance_after === null) {
      sum += signed(rows[j]);
      j++;
    }
    if (j > i + 1 && sum === signed(rows[i])) for (let k = i + 1; k < j; k++) drop.add(k);
    i = j - 1;
  }
  if (drop.size === 0) return { rows, dropped: 0 };
  return { rows: rows.filter((_, i) => !drop.has(i)), dropped: drop.size };
}

// ──────────────────────────────────────────────────────────
// 確かめた形式 (見出しの並びで見分けて、名前を付ける)
//   列の位置は持たない (見出しの名前から決める)。並び順: 条件が狭いものを先に
// ──────────────────────────────────────────────────────────

interface StatementFormat {
  id: string;
  name: string;
  category: BankCategory;
  /** 見出しの行 (NFKC + 小文字) を見て見分ける */
  match: (headers: string[]) => boolean;
  /** 明細の後に、列の並びが違う別の表が続く形式: その始まりの行 (1 列目の文字で見分ける)。そこで読むのをやめる */
  endsAt?: (firstCell: string) => boolean;
}

const has = (h: string[], k: string) => h.some((x) => x.includes(k));
const hasExact = (h: string[], k: string) => h.includes(k);

const FORMATS: StatementFormat[] = [
  // ── 銀行 ──
  {
    id: "mufg-bank",
    name: "三菱UFJ銀行",
    category: "bank",
    // "日付","摘要","摘要内容","支払い金額","預かり金額","差引残高","メモ","未資金化区分","入払区分"
    match: (h) => includesAll(h, ["日付", "摘要内容"]) && (has(h, "支払い金額") || has(h, "預かり金額")),
  },
  {
    id: "jp-post-bank",
    name: "ゆうちょ銀行",
    category: "bank",
    // 取引日,入出金明細ＩＤ,受入金額（円）,払出金額（円）,詳細１,詳細２,現在（貸付）高, (お客さま口座情報などの 6 行の後)
    match: (h) => includesAll(h, ["取引日", "受入金額", "払出金額"]),
  },
  {
    id: "smbc-bank",
    name: "三井住友銀行",
    category: "bank",
    // 年月日,お引出し,お預入れ,お取り扱い内容,残高,メモ,ラベル (以前は「年月日（和暦）」で R01.12.04 の形)
    match: (h) => includesAll(h, ["年月日", "お引出し", "お預入れ", "お取り扱い内容"]),
  },
  {
    id: "mizuho-bank",
    name: "みずほ銀行",
    category: "bank",
    // 明細通番,日付,お引出金額,お預入金額,残高,お取引内容 (支店名・口座番号などの 11 行の後)
    match: (h) => includesAll(h, ["日付", "お引出金額", "お預入金額", "お取引内容"]),
  },
  {
    id: "rakuten-bank",
    name: "楽天銀行",
    category: "bank",
    // 取引日,入出金(円),取引後残高(円),入出金内容 (以前は 残高(円)・入出金先内容)
    match: (h) => includesAll(h, ["取引日", "入出金(円)"]) && (has(h, "入出金内容") || has(h, "入出金先内容")),
  },
  {
    id: "sumishin-sbi",
    name: "住信SBIネット銀行",
    category: "bank",
    // "日付","内容","出金金額(円)","入金金額(円)","残高(円)","メモ"
    match: (h) => hasExact(h, "日付") && hasExact(h, "内容") && includesAll(h, ["出金金額", "入金金額", "残高"]),
  },
  {
    id: "paypay-bank",
    name: "PayPay銀行",
    category: "bank",
    // "操作日(年)","操作日(月)","操作日(日)","操作時刻(時)",…,"取引順番号","摘要","お支払金額","お預り金額","残高","メモ"
    match: (h) => includesAll(h, ["操作日(年)", "操作日(月)", "操作日(日)", "お支払金額", "お預り金額"]),
  },
  {
    id: "sbi-shinsei-bank",
    name: "SBI新生銀行",
    category: "bank",
    // "取引日","摘要","出金金額","入金金額","残高","メモ"
    match: (h) => hasExact(h, "取引日") && hasExact(h, "摘要") && hasExact(h, "出金金額") && hasExact(h, "入金金額"),
  },
  {
    id: "gmo-aozora-bank",
    name: "GMOあおぞらネット銀行",
    category: "bank",
    // "日付","摘要","入金金額","出金金額","残高","メモ"
    match: (h) => hasExact(h, "日付") && hasExact(h, "摘要") && hasExact(h, "入金金額") && hasExact(h, "出金金額"),
  },
  {
    id: "sony-bank",
    name: "ソニー銀行",
    category: "bank",
    // "お取り引き日","摘要","参考情報","お預け入れ額","お引き出し額","差し引き残高"
    match: (h) => includesAll(h, ["お取り引き日", "お預け入れ額", "お引き出し額"]),
  },
  {
    id: "resona-bank",
    name: "りそな銀行",
    category: "bank",
    // レコード区分,年,月,日,…,取引名,取扱日付 年,取扱日付 月,取扱日付 日,金額,取引後残高,摘要,コメント
    match: (h) => includesAll(h, ["レコード区分", "取引名", "取引後残高", "摘要"]),
  },
  {
    id: "anser-ib",
    name: "法人向けネットバンキング (入出金明細照会)",
    category: "bank",
    // "照会口座","番号","勘定日","(起算日)","出金金額(円)","入金金額(円)","小切手区分","残高(円)","取引区分","明細区分","金融機関名","支店名","摘要"
    // (多くの銀行の法人向けサービスで共通の形。「出金(円)」「入金(円)」と書く銀行・「メモ」の列が付く銀行・残高を書かない銀行がある)
    match: (h) => includesAll(h, ["照会口座", "勘定日", "取引区分", "摘要"]) && has(h, "出金") && has(h, "入金"),
  },
  {
    id: "mufg-bizstation",
    name: "三菱UFJ銀行 BizSTATION (入出金明細)",
    category: "bank",
    // "金融機関コード","金融機関名","支店コード","支店名","科目","口座番号","口座名","取引日","入払区分","取引区分","取引金額",…,"振込依頼人名",…,"摘要","EDI情報"
    // 取引日は和暦の YYMMDD・入払区分は 1 = 入金 / 2 = 出金・取引金額は 12 桁。残高の列は無い
    match: (h) => includesAll(h, ["金融機関コード", "入払区分", "取引金額", "振込依頼人名", "摘要"]),
  },

  // ── クレジットカード ──
  {
    id: "paypay-card",
    name: "PayPayカード",
    category: "card",
    // "利用日/キャンセル日","利用店名・商品名","利用者","決済方法","支払区分","利用金額","手数料","支払総額","当月支払金額",…,"当月お支払日"
    match: (h) => has(h, "利用日/キャンセル日") && has(h, "利用金額"),
  },
  {
    id: "rakuten-card",
    name: "楽天カード",
    category: "card",
    // "利用日","利用店名・商品名","利用者","支払方法","利用金額","支払手数料","支払総額","N月支払金額","N月繰越残高","新規サイン"
    match: (h) => hasExact(h, "利用日") && includesAll(h, ["利用店名・商品名", "利用者", "支払方法", "利用金額"]),
  },
  {
    id: "saison-card",
    name: "セゾンカード",
    category: "card",
    // 利用日,ご利用店名及び商品名,本人・家族区分,支払区分名称,締前入金区分,利用金額,備考 (カード名称・お支払日・今回ご請求額の後)
    match: (h) => hasExact(h, "利用日") && includesAll(h, ["ご利用店名及び商品名", "利用金額"]),
  },
  {
    id: "orico-card",
    name: "オリコカード",
    category: "card",
    // ご利用日,ご利用先など,新旧,ご利用者,支払開始年月,支払区分,お支払回数,何回目,ご利用金額,手数料・利息,年利%,その他,当月ご請求額,翌月繰越残高
    // (お支払日・ご請求総額などの行と「<利用明細>」の後。明細の後に「<消費税課税対象の内訳>」の表が続く)
    match: (h) => includesAll(h, ["ご利用日", "ご利用先など", "ご利用金額", "当月ご請求額"]),
    endsAt: (c) => /^<.*>$/.test(c) || c.startsWith("※"),
  },
  {
    id: "life-card",
    name: "ライフカード",
    category: "card",
    // 明細No.,契約,回数,利用日,利用先,利用金額,ATM利用料,手数料,支払総額,支払回数/何回目,当月支払金額,支払残高
    // (支払日・当月ご請求金額などの行の後。明細の後に「…内訳表」が続く)
    match: (h) => includesAll(h, ["明細no", "契約", "利用日", "利用先", "利用金額", "当月支払金額"]),
    endsAt: (c) => /内訳表$/.test(c),
  },
  {
    id: "jcb-card",
    name: "JCB カード",
    category: "card",
    // "ご利用者","カテゴリ","ご利用日","ご利用先など","ご利用金額(￥)","支払区分","今回回数","訂正サイン","お支払い金額(￥)",…
    match: (h) => includesAll(h, ["ご利用日", "ご利用先など", "ご利用金額"]),
  },
  {
    id: "amex-jp",
    name: "アメリカン・エキスプレス",
    category: "card",
    // ご利用日,データ処理日,ご利用内容,カード会員様名,会員番号 #,金額,海外通貨利用金額,換算レート
    match: (h) => includesAll(h, ["ご利用日", "データ処理日", "ご利用内容"]) && hasExact(h, "金額"),
  },
  {
    id: "view-card",
    name: "ビューカード",
    category: "card",
    // ご利用年月日,ご利用箇所,ご利用額,払戻額,ご請求額（うち手数料・利息）,支払区分（回数）,今回回数,今回ご請求額・弁済金（…）,…
    match: (h) => includesAll(h, ["ご利用年月日", "ご利用箇所", "ご利用額"]),
  },
  {
    id: "aeon-card",
    name: "イオンカード",
    category: "card",
    // ご利用日,利用者区分,ご利用先,支払方法,,,ご利用金額,備考, (ご利用カード・今回ご請求金額・お支払い日などの後)
    match: (h) => includesAll(h, ["ご利用日", "利用者区分", "ご利用先", "ご利用金額"]),
  },
  {
    id: "mufg-card",
    name: "三菱UFJカード",
    category: "card",
    // "確定情報","お支払日","ご利用店名（海外ご利用店名／海外都市名）","ご利用日","支払回数","何回目","ご利用金額（円）",…
    match: (h) => includesAll(h, ["確定情報", "お支払日", "ご利用店名", "ご利用日", "ご利用金額"]),
  },
  {
    id: "aupay-card",
    name: "au PAY カード",
    category: "card",
    // "ご利用者","支払区分","利用日","利用店名","利用金額","摘要"
    match: (h) => hasExact(h, "ご利用者") && hasExact(h, "利用日") && hasExact(h, "利用店名") && hasExact(h, "利用金額"),
  },
];

/** 見出しの無い形式 (行の形で見分ける) */
const VPASS_FORMATS = {
  smcc: { id: "smcc-card", name: "三井住友カード" },
  dcard: { id: "dcard", name: "dカード" },
} as const;

/** 見出しの無い、銀行の形式 (1 列目がレコードの種類) */
const BIZSTATION_RECORDS = { id: "mufg-bizstation-all", name: "三菱UFJ銀行 BizSTATION (明細照会)" } as const;

// ──────────────────────────────────────────────────────────
// 読み取りの結果
// ──────────────────────────────────────────────────────────

export interface CsvDetectionResult {
  bankId: string;
  bankName: string;
  /** 銀行・カードのどちらとして読んだか (読めなかった時は null) */
  category: BankCategory | null;
  transactions: ParsedTransaction[];
  /** 確かめた形式に当たらず、列の名前 (や行の形) から読んだ */
  fallback: boolean;
  encoding: "utf-8" | "shift_jis" | "unknown";
  /** 日付・金額・摘要が読めずに取り込まなかった行の数 */
  skippedRows: number;
  /** 銀行: 残高の列での検算 (入金と出金を入れ替える前の結果) */
  balance: BalanceCheck | null;
  /** 銀行: 入金と出金が全部の行で逆だったので、入れ替えた */
  directionFixed: boolean;
  /** 銀行: 直前の行の内訳として外した行 (ゆうちょ銀行の利子・税金) */
  breakdownRows: number;
  /** カード: この明細で請求される額 (分からない時は null) */
  statementTotal: number | null;
  /** statementTotal の出所: 明細に書かれていた額 (stated)・行ごとの支払額の列の合計 (derived) */
  totalSource: "stated" | "derived" | null;
  /** カード: 行ごとの「この明細で請求される額」の合計 (その列がある明細だけ) */
  billedSum: number | null;
  /** カード: 支払日 (明細に書かれていた時だけ) */
  paymentDate: string | null;
  /** カード: カード会社への支払い (前回の引き落とし) の行として、取り込まなかった行 */
  paymentRows: number;
  /** カード: 日付の無い、金額のある行 (年会費の割引など。取り込まない) */
  undatedRows: UndatedRow[];
  /** 別の見出しの後にあって、取り込まなかった行 (イオンカードの「分割・ボーナス払い明細」) */
  otherSectionRows: number;
  /** 口座の種類と違う明細に見える時: どちらの明細に見えるか (bankName は、確かめた形式に当たった時だけ) */
  mismatch: { category: BankCategory; bankName: string | null } | null;
}

const emptyResult = (): CsvDetectionResult => ({
  bankId: "unknown",
  bankName: "不明",
  category: null,
  transactions: [],
  fallback: true,
  encoding: "utf-8",
  skippedRows: 0,
  balance: null,
  directionFixed: false,
  breakdownRows: 0,
  statementTotal: null,
  totalSource: null,
  billedSum: null,
  paymentDate: null,
  paymentRows: 0,
  undatedRows: [],
  otherSectionRows: 0,
  mismatch: null,
});

/** 見出しの行を探す範囲 (みずほ銀行は、支店名・口座番号などの 11 行の後に見出しがある) */
const HEADER_SEARCH_ROWS = 40;

const normalizeHeaders = (row: string[]) => row.map((h) => (h ?? "").normalize("NFKC").trim().toLowerCase());

/**
 * 見出しより前の行から、カードの支払日と請求額を読む。
 *   セゾン: お支払日,2026/02/04 / 今回ご請求額,0000000649
 *   ビュー: お支払日,2020年05月07日 / 今回お支払金額,"3,524"
 *   イオン: お支払い日,2026年 7月 2日 / 今回ご請求金額,6150
 *   JCB:   "","","今回のお支払日","2026/06/10" / "","","今回のお支払金額合計(￥)","…"
 *   オリコ: お支払日,2026年12月28日 / ご請求総額,"\1,234"
 *   ライフ: 支払日,2026年12月28日 / 当月ご請求金額 合計（弁済金・分割支払金）,1234
 */
function readPreamble(rows: string[][], today: string): { paymentDate: string | null; total: number | null } {
  let paymentDate: string | null = null;
  let total: number | null = null;
  for (const row of rows) {
    for (let i = 0; i < row.length; i++) {
      const label = (row[i] ?? "").normalize("NFKC").replace(/\s/g, "");
      if (!label) continue;
      const value = row.slice(i + 1).find((c) => (c ?? "").trim() !== "");
      if (value === undefined) continue;
      if (paymentDate === null && /^(今回の?)?お?支払い?日$/.test(label)) {
        paymentDate = parseStatementDate(value, today);
      } else if (total === null && /^(今回の?|当月)?(ご請求|お支払い?)(金)?(総)?額(合計)?(\(.*\))?$/.test(label)) {
        total = numberCell(value);
      }
    }
  }
  return { paymentDate, total };
}

/** 楽天カード: 見出しの「N月支払金額」と利用日から、支払日 (その月の 27 日) を決める */
function rakutenPaymentDate(headers: string[], transactions: ParsedTransaction[]): string | null {
  const month = headers.map((h) => h.match(/^(\d{1,2})月支払金額$/)).find((m) => m !== null);
  if (!month || transactions.length === 0) return null;
  const n = Number(month[1]);
  if (!(n >= 1 && n <= 12)) return null;
  const last = transactions.reduce((a, t) => (t.date > a ? t.date : a), transactions[0].date);
  const mm = String(n).padStart(2, "0");
  const year = Number(last.slice(0, 4));
  const sameYear = `${year}-${mm}-27`;
  return sameYear >= last ? sameYear : `${year + 1}-${mm}-27`;
}

/** 一番多く出てきた文字列 */
function mostCommon(values: string[]): string | null {
  const counts = new Map<string, number>();
  let best: string | null = null;
  for (const v of values) {
    const c = (counts.get(v) ?? 0) + 1;
    counts.set(v, c);
    if (best === null || c > (counts.get(best) ?? 0)) best = v;
  }
  return best;
}

/** カードの読み取りの結果をまとめる (請求額の出所を決める) */
function cardResult(
  base: Pick<CsvDetectionResult, "bankId" | "bankName" | "fallback">,
  transactions: ParsedTransaction[],
  ctx: ParseContext,
  preamble: { paymentDate: string | null; total: number | null },
  otherSectionRows: number,
): CsvDetectionResult {
  const stated = preamble.total ?? ctx.totalLine;
  const statementTotal = stated ?? ctx.billedSum;
  return {
    ...emptyResult(),
    ...base,
    category: "card",
    transactions,
    skippedRows: ctx.skipped,
    statementTotal,
    totalSource: stated !== null ? "stated" : statementTotal !== null ? "derived" : null,
    billedSum: ctx.billedSum,
    paymentDate: preamble.paymentDate ?? mostCommon(ctx.paymentDates) ?? rakutenPaymentDate(ctx.headers, transactions),
    paymentRows: ctx.paymentRows,
    undatedRows: ctx.undated,
    otherSectionRows,
  };
}

/** 銀行の読み取りの結果をまとめる (内訳の行を外す → 残高で検算する → 全部逆なら入れ替える) */
function bankResult(
  base: Pick<CsvDetectionResult, "bankId" | "bankName" | "fallback">,
  parsed: ParsedTransaction[],
  ctx: ParseContext,
  otherSectionRows: number,
): CsvDetectionResult {
  const { rows, dropped } = dropBreakdownRows(parsed);
  const balance = checkBalances(rows);
  const reversed = balance?.reversed === true;
  return {
    ...emptyResult(),
    ...base,
    category: "bank",
    transactions: reversed ? reverseDirections(rows) : rows,
    skippedRows: ctx.skipped,
    balance,
    directionFixed: reversed,
    breakdownRows: dropped,
    otherSectionRows,
  };
}

/**
 * 見出しの後の行から、読む範囲を決める。途中に別の見出しの行があれば、そこで止める
 * (イオンカードの「分割・ボーナス払い明細」は列の並びが違う。同じ見出しの繰り返しは飛ばして続ける)
 */
function bodyRows(
  allRows: string[][],
  headerIndex: number,
  kind: BankCategory,
  endsAt?: (firstCell: string) => boolean,
): { body: string[][]; otherSectionRows: number } {
  const header = normalizeHeaders(allRows[headerIndex]).join("\u0000");
  const body: string[][] = [];
  for (let i = headerIndex + 1; i < allRows.length; i++) {
    // 形式ごとに決まっている、別の表の始まり (その後の行は数えない: 明細ではなく、内訳の表)
    if (endsAt && endsAt((allRows[i][0] ?? "").normalize("NFKC").trim())) return { body, otherSectionRows: 0 };
    const normalized = normalizeHeaders(allRows[i]);
    const headerLike = (kind === "bank" ? detectBankColumns(normalized) : detectCardColumns(normalized)) !== null;
    if (!headerLike) {
      body.push(allRows[i]);
      continue;
    }
    if (normalized.join("\u0000") === header) continue;
    const rest = allRows.slice(i + 1).filter((r) => /\d/.test((r[0] ?? "").normalize("NFKC"))).length;
    return { body, otherSectionRows: rest };
  }
  return { body, otherSectionRows: 0 };
}

/** カード番号を伏せた文字 (4980-00**-****-****・1234-5678-9012-3***) */
const isMaskedCardNumber = (s: string) => {
  const t = s.normalize("NFKC").trim();
  return /^[\d*xX-]{12,}$/.test(t) && t.includes("-") && /\d/.test(t);
};

/** 三井住友カード・d カードの確定分の、カードごとの最初の行 (氏名 様, カード番号, カードの名前) */
const isVpassHeadLine = (row: string[]) =>
  row.filter((c) => (c ?? "").trim() !== "").length === 3 &&
  /様$/.test((row[0] ?? "").trim()) &&
  isMaskedCardNumber(row[1] ?? "");

/**
 * 見出しの無い形式 (三井住友カード・d カードの確定分) を読む。
 *   1 行目: 氏名 様, カード番号, カードの名前 (家族カードなどは、その分の前にもう 1 行ある)
 *   明細:   利用日, 利用店名, 利用金額, 支払区分, 今回回数, お支払い金額, 備考
 *   最後:   ,,,,,合計,
 * 日付の無い行 (「ＷＥＢ明細書年会費割引」など) は、お支払い金額だけがある調整の行
 */
function readVpassStyle(allRows: string[][], today: string): CsvDetectionResult | null {
  const first = allRows.slice(0, 3).findIndex(isVpassHeadLine);
  if (first < 0) return null;
  const cardName = (allRows[first][2] ?? "").normalize("NFKC").toLowerCase();
  const format = cardName.includes("dカード") ? VPASS_FORMATS.dcard : VPASS_FORMATS.smcc;
  const ctx = makeContext([], today);
  const body = allRows.slice(first + 1).filter((r) => !isVpassHeadLine(r));
  const transactions = parseCardColumns(body, ctx, { date: 0, desc: 1, amount: 2, billed: 5 });
  if (transactions.length === 0 && ctx.skipped === 0) return null;
  return cardResult({ bankId: format.id, bankName: format.name, fallback: false }, transactions, ctx, { paymentDate: null, total: null }, 0);
}

/**
 * 見出しの行が見つからないカードの明細を、行の形で読む (三井住友カードの未確定分など):
 * 1 列目が日付・2 列目が利用先の行が 8 割以上なら、3 列目からの最初の数字を金額にする
 */
function readHeaderlessCard(allRows: string[][], today: string): CsvDetectionResult | null {
  const rows = allRows.filter((r) => r.some((c) => (c ?? "").trim() !== ""));
  if (rows.length === 0) return null;
  const dated = rows.filter((r) => parseStatementDate(r[0], today) !== null && (r[1] ?? "").trim() !== "").length;
  if (dated === 0 || dated * 5 < rows.length * 4) return null;
  const ctx = makeContext([], today);
  const transactions = parseCardColumns(rows, ctx, { date: 0, desc: 1, amount: -1 });
  if (transactions.length === 0) return null;
  return cardResult(
    { bankId: "unknown", bankName: "見出しの無い CSV (1 列目を日付・2 列目を利用先として読みました)", fallback: true },
    transactions,
    ctx,
    { paymentDate: null, total: null },
    0,
  );
}

/**
 * 三菱UFJ銀行 BizSTATION の「明細照会 (全明細)」を読む。見出しの行が無く、1 列目がレコードの種類:
 *   "1", 支店番号, 支店名, 科目コード, …, "全明細", 操作日, …      (口座と照会期間)
 *   "2", 指定日 (2026.11.5), 取引区分, 摘要, 支払金額, 入金金額, 残高   (明細。使わない側の金額は 0)
 *   "8"                                                                (明細の終わり)
 *   "9", 件数, 件数, , 支払の合計, 入金の合計, 取引前残高, 取引後残高
 * 摘要は「取引区分 + 摘要」(同じ銀行の個人向けの「摘要 + 摘要内容」と同じ並び)
 */
function readBizStationRecords(allRows: string[][], today: string): CsvDetectionResult | null {
  const rows = allRows.filter((r) => r.some((c) => (c ?? "").trim() !== ""));
  const kindOf = (r: string[]) => (r[0] ?? "").normalize("NFKC").trim();
  if (rows.length < 2 || kindOf(rows[0]) !== "1") return null;
  if (!rows.every((r) => ["1", "2", "8", "9"].includes(kindOf(r)))) return null;
  const details = rows.filter((r) => kindOf(r) === "2");
  if (details.length === 0 || !details.every((r) => r.length >= 7)) return null;
  if (!details.some((r) => parseStatementDate(r[1], today) !== null)) return null;
  const ctx = makeContext([], today);
  const parsed: ParsedTransaction[] = [];
  for (const r of details) {
    const paid = amountCell(r[4]);
    const received = amountCell(r[5]);
    const amount = paid === null || received === null ? null : Math.abs(received) - Math.abs(paid);
    const description = [r[2], r[3]]
      .map((s) => (s ?? "").trim())
      .filter(Boolean)
      .join(" ");
    const t = ctx.tx(r[1], description, amount, numberCell(r[6]));
    if (t) parsed.push(t);
  }
  if (parsed.length === 0 && ctx.skipped === 0) return null;
  return bankResult({ bankId: BIZSTATION_RECORDS.id, bankName: BIZSTATION_RECORDS.name, fallback: false }, parsed, ctx, 0);
}

/** 銀行・カードのどちらかとして読む。その種類の明細として読めなければ null */
function readAs(allRows: string[][], kind: BankCategory, today: string): CsvDetectionResult | null {
  if (kind === "card") {
    const vpass = readVpassStyle(allRows, today);
    if (vpass) return vpass;
  } else {
    const records = readBizStationRecords(allRows, today);
    if (records) return records;
  }
  const limit = Math.min(HEADER_SEARCH_ROWS, allRows.length - 1);
  /** 見出しらしい行はあったが、明細が 1 件も読めなかった時の結果 (ほかの行に本当の見出しが無ければ、これを返す) */
  let empty: CsvDetectionResult | null = null;
  for (let h = 0; h < limit; h++) {
    const headers = normalizeHeaders(allRows[h]);
    const format = FORMATS.find((f) => f.category === kind && f.match(headers)) ?? null;
    if (!format) {
      // もう片方の種類の、確かめた形式の見出し: この種類としては読まない (カードの利用を、口座への入金として読まないため)
      const other = FORMATS.find((f) => f.category !== kind && f.match(headers));
      if (other) return { ...emptyResult(), mismatch: { category: other.category, bankName: other.name } };
      if (kind === "card") {
        // 入金と出金の列が両方ある見出しは、銀行の明細 (カードの明細として読むと、入金の列を利用金額にしてしまう)
        const bankCols = detectBankColumns(headers);
        if (bankCols && bankCols.withdrawal !== undefined && bankCols.deposit !== undefined) {
          return { ...emptyResult(), mismatch: { category: "bank", bankName: null } };
        }
      }
    }
    const base = format
      ? { bankId: format.id, bankName: format.name, fallback: false }
      : { bankId: "unknown", bankName: "汎用 (列の名前から判別)", fallback: true };
    const ctx = makeContext(headers, today);
    let result: CsvDetectionResult;
    if (kind === "bank") {
      const cols = detectBankColumns(headers);
      if (!cols) continue;
      const { body, otherSectionRows } = bodyRows(allRows, h, kind, format?.endsAt);
      result = bankResult(base, parseBankColumns(body, ctx, cols), ctx, otherSectionRows);
    } else {
      const cols = detectCardColumns(headers);
      if (!cols) continue;
      const { body, otherSectionRows } = bodyRows(allRows, h, kind, format?.endsAt);
      result = cardResult(base, parseCardColumns(body, ctx, cols), ctx, readPreamble(allRows.slice(0, h), today), otherSectionRows);
    }
    if (result.transactions.length > 0 || format) return result;
    if (!empty || result.skippedRows > empty.skippedRows) empty = result;
  }
  if (empty) return empty;
  return kind === "card" ? readHeaderlessCard(allRows, today) : null;
}

/**
 * CSV 文字列を、銀行かカードの明細として読む。
 * assumeKind: 口座の種類 (明細取込では、選んだ口座の種類を渡す)。"auto" は、銀行 → カードの順に試す
 */
export function parseBankOrCardCsv(
  csvText: string,
  assumeKind: BankCategory | "auto" = "auto",
  today: string = todayLocal(),
): CsvDetectionResult {
  const allRows = parseCSV(csvText);
  if (allRows.length < 2) return emptyResult();
  const kinds: BankCategory[] = assumeKind === "auto" ? ["bank", "card"] : [assumeKind];
  let mismatch: CsvDetectionResult | null = null;
  for (const kind of kinds) {
    const r = readAs(allRows, kind, today);
    if (!r) continue;
    if (r.mismatch) {
      mismatch = mismatch ?? r;
      continue;
    }
    return r;
  }
  if (assumeKind !== "auto") {
    // 口座の種類と違う明細に見えるかを確かめる (見出しの名前から読めただけでも知らせる)
    if (mismatch) return mismatch;
    const otherKind: BankCategory = assumeKind === "bank" ? "card" : "bank";
    const other = readAs(allRows, otherKind, today);
    if (other && !other.mismatch && other.transactions.length > 0) {
      return { ...emptyResult(), mismatch: { category: otherKind, bankName: other.fallback ? null : other.bankName } };
    }
  }
  return emptyResult();
}

/**
 * ArrayBuffer から CSV をパース。UTF-8 で読めなければ Shift_JIS を試す。
 * File オブジェクト (日本の銀行・カードの CSV は Shift_JIS が多い) に対応するため。
 */
export function parseBankOrCardCsvBytes(
  bytes: ArrayBuffer,
  assumeKind: BankCategory | "auto" = "auto",
  today: string = todayLocal(),
): CsvDetectionResult {
  const utf8 = decodeBytes(bytes, "utf-8");
  // UTF-8 で読み取って文字化け (U+FFFD) があれば SJIS 試行
  if (!utf8 || utf8.includes("�")) {
    const sjis = decodeBytes(bytes, "shift_jis");
    if (sjis) {
      const r = parseBankOrCardCsv(sjis, assumeKind, today);
      return { ...r, encoding: "shift_jis" };
    }
  }
  return parseBankOrCardCsv(utf8, assumeKind, today);
}

function decodeBytes(bytes: ArrayBuffer, encoding: "utf-8" | "shift_jis"): string {
  try {
    return new TextDecoder(encoding, { fatal: false }).decode(bytes);
  } catch {
    return "";
  }
}

/** 見出しの並びを確かめた銀行・カードの一覧 (ほかの CSV も、見出しから列が決まれば読める) */
export function supportedBanks(): {
  id: string;
  name: string;
  category: BankCategory;
}[] {
  return [
    ...FORMATS.map((f) => ({ id: f.id, name: f.name, category: f.category })),
    { ...BIZSTATION_RECORDS, category: "bank" as const },
    ...Object.values(VPASS_FORMATS).map((f) => ({ id: f.id, name: f.name, category: "card" as const })),
  ];
}
