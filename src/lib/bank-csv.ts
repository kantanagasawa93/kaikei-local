/**
 * 銀行・クレジットカード別の CSV アダプタ。
 *
 * `csv-import.ts` の parseBankCSV / parseCreditCardCSV は汎用ヘッダ fuzzy マッチだが、
 * 銀行ごとに独自のヘッダ名・列順・符号扱いがあるため、銀行別パーサで
 * ヒットしたものを優先する。判別不能なら汎用パーサにフォールバックする。
 *
 * ## 対応銀行 (2026-04 時点)
 * 実 CSV サンプルで動作検証済み: 住信SBI / 楽天銀行 / 楽天カード / SMBC / SMCC
 * 仕様書・公開情報ベースのベストエフォート対応:
 *   - メガバンク: みずほ / 三菱UFJ / りそな / ゆうちょ
 *   - ネット銀行: PayPay / ソニー / au じぶん / SBI新生 / セブン / イオン
 *   - 地銀: 横浜 / 千葉 / 福岡 / 西日本シティ / 常陽 / 静岡 / 京都 / 広島 /
 *     スルガ / 北洋 / 北海道 / 東邦
 *   - カード: JCB / NICOS / MUFG / VIEW / dカード / Amex / セゾン /
 *     エポス / PayPayカード / au PAY カード / イオンカード
 *
 * ## エンコーディング
 * 日本の銀行 CSV は約半数が Shift_JIS。呼び出し側で raw ArrayBuffer を
 * `parseBankOrCardCsvBytes()` に渡せば UTF-8/SJIS を自動判定してくれる。
 * UTF-8 で読める文字列が手元にある場合は従来通り `parseBankOrCardCsv()`。
 */

import { suggestAccount } from "./accounts";
import { parseCSV, type ParsedTransaction } from "./csv-import";
import { addDaysToDateString, todayLocal } from "./date-utils";

export type BankCategory = "bank" | "card";

/** 1 回の読み取りの間だけ使う道具 (読めなかった行を数える) */
export interface ParseContext {
  /** 見出しの行 (NFKC + 小文字) */
  headers: string[];
  /** 今日 (年の無い日付の年を決めるのに使う) */
  today: string;
  /** 日付・金額・摘要が読めずに飛ばした行 */
  skipped: number;
  tx(
    date: string | undefined,
    description: string | undefined,
    amount: number | null,
    balance: number | null,
  ): ParsedTransaction | null;
}

export interface BankAdapter {
  id: string;
  /** 表示名 */
  name: string;
  /** 種別 */
  category: BankCategory;
  /** ヘッダ行（NFKC + 小文字化済み）を見て判別する */
  match: (headers: string[]) => boolean;
  /** 本体パース。ヘッダ抜きの body 部を受け取る */
  parse: (rows: string[][], ctx: ParseContext) => ParsedTransaction[];
}

// ──────────────────────────────────────────────────────────
// 金額・日付
// ──────────────────────────────────────────────────────────

/**
 * 金額の文字列を数にする。全角の数字・カンマ・円記号・「▲」「△」(マイナス)・括弧 (マイナス)・
 * 後ろに付いたマイナス・小数 (四捨五入) を読む。空なら null、数として読めなければ NaN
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

/** 残高の欄: 空・読めない時は null */
function balanceCell(v: string | undefined): number | null {
  const n = parseStatementAmount(v);
  return n === null || Number.isNaN(n) ? null : n;
}

const ERA_BASE: Record<string, number> = { 令和: 2018, R: 2018, 平成: 1988, H: 1988, 昭和: 1925, S: 1925 };

/**
 * 明細の日付を YYYY-MM-DD にする。読めなければ null。
 *   - 2026/4/15・2026-04-15・2026.4.15・2026年4月15日・20260415・2026/04/15 10:23・2026/04/15(水)
 *   - 和暦: 令和8年4月15日・R8.4.15・R08/04/15・H31.4.30 (元年も)
 *   - 2 桁の年: 26/04/15 (2000 年代)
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
  m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (m) return make(Number(m[3]), Number(m[1]), Number(m[2]));
  m = s.match(/^(\d{2})[.\/-](\d{1,2})[.\/-](\d{1,2})$/);
  if (m) return make(2000 + Number(m[1]), Number(m[2]), Number(m[3]));
  m = s.match(/^(\d{1,2})\s*[月.\/-]\s*(\d{1,2})\s*日?$/);
  if (m) {
    const thisYear = make(ty, Number(m[1]), Number(m[2]));
    if (thisYear && thisYear <= addDaysToDateString(today, 1)) return thisYear;
    return make(ty - 1, Number(m[1]), Number(m[2]));
  }
  return null;
}

function includesAll(headers: string[], keywords: string[]): boolean {
  return keywords.every((k) => headers.some((h) => h.includes(k.toLowerCase())));
}

function makeContext(headers: string[], today: string): ParseContext {
  const ctx: ParseContext = {
    headers,
    today,
    skipped: 0,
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
  desc: number;
  withdrawal?: number;
  deposit?: number;
  signed?: number;
  /** 入出金の区分の列 (「受入」「払出」・1 / 2)。signed の金額の符号はこの列で決める */
  kubun?: number;
  balance?: number;
}

/** カードの明細の列。amount が -1 なら、3 列目から最初の 0 でない数を金額にする */
export interface CardColumns {
  date: number;
  desc: number;
  amount: number;
}

function findHeader(headers: string[], keywords: string[], exclude: Set<number>, reject?: (h: string) => boolean): number {
  for (const k of keywords) {
    const i = headers.findIndex((h, idx) => !exclude.has(idx) && h.includes(k) && !(reject && reject(h)));
    if (i >= 0) return i;
  }
  return -1;
}

const DATE_KEYS = ["日付", "年月日", "取引日", "取扱日", "利用日", "date"];
const BANK_DESC_KEYS = ["摘要", "内容", "description", "取引先", "相手先", "お取り扱い", "取扱"];
const isDateLike = (h: string) => h.includes("内容") || h.includes("摘要");

/** 見出しから銀行の明細の列を探す。見つからなければ null */
export function detectBankColumns(headers: string[]): BankColumns | null {
  const used = new Set<number>();
  const date = findHeader(headers, DATE_KEYS, used, isDateLike);
  if (date < 0) return null;
  used.add(date);
  const desc = findHeader(headers, BANK_DESC_KEYS, used);
  if (desc < 0) return null;
  used.add(desc);
  const balance = findHeader(headers, ["残高", "balance"], used);
  if (balance >= 0) used.add(balance);
  const notBoth = (h: string) => h.includes("入出金") || h.includes("区分");
  const withdrawal = findHeader(headers, ["出金", "支払", "引出", "引き出", "払出", "払い出", "お払", "withdrawal", "debit"], used, notBoth);
  if (withdrawal >= 0) used.add(withdrawal);
  const deposit = findHeader(headers, ["入金", "預入", "預り", "預け入", "お預かり", "受入", "deposit", "credit"], used, notBoth);
  if (deposit >= 0) used.add(deposit);
  const cols: BankColumns = { date, desc };
  if (balance >= 0) cols.balance = balance;
  if (withdrawal >= 0 || deposit >= 0) {
    if (withdrawal >= 0) cols.withdrawal = withdrawal;
    if (deposit >= 0) cols.deposit = deposit;
    return cols;
  }
  const signed = findHeader(headers, ["入出金", "金額", "amount"], used, (h) => h.includes("区分"));
  if (signed < 0) return null;
  cols.signed = signed;
  used.add(signed);
  const kubun = findHeader(headers, ["受払区分", "入出金区分", "入払区分", "取引区分"], used);
  if (kubun >= 0) cols.kubun = kubun;
  return cols;
}

/** 見出しからカードの明細の列を探す。見つからなければ null */
export function detectCardColumns(headers: string[]): CardColumns | null {
  const used = new Set<number>();
  const date = findHeader(headers, ["利用日", "ご利用年月日", "利用年月日", ...DATE_KEYS], used, isDateLike);
  if (date < 0) return null;
  used.add(date);
  const desc = findHeader(
    headers,
    ["利用店名", "ご利用先", "利用先", "ご利用場所", "ご利用箇所", "ご利用店舗", "店名", "ご利用内容", "摘要", "内容", "description"],
    used,
  );
  if (desc < 0) return null;
  used.add(desc);
  const amount = findHeader(
    headers,
    ["利用金額", "ご利用額", "利用額", "請求金額", "支払金額", "金額", "amount"],
    used,
    (h) => h.includes("手数料") || h.includes("残高") || h.includes("回数"),
  );
  if (amount < 0) return null;
  return { date, desc, amount };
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
    const t = ctx.tx(cell(row, cols.date), cell(row, cols.desc), amount, balanceCell(cell(row, cols.balance)));
    if (t) out.push(t);
  }
  return out;
}

/** カードの明細を列の位置で読む。利用はマイナス (出金)、返品・取消 (マイナスの金額) はプラス (入金) */
export function parseCardColumns(rows: string[][], ctx: ParseContext, cols: CardColumns): ParsedTransaction[] {
  const out: ParsedTransaction[] = [];
  for (const row of rows) {
    if (row.every((c) => !(c ?? "").trim())) continue;
    let amt: number | null;
    if (cols.amount >= 0) {
      amt = amountCell(row[cols.amount]);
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
    const t = ctx.tx(row[cols.date], row[cols.desc], amt === null ? null : -amt, null);
    if (t) out.push(t);
  }
  return out;
}

/** 銀行のアダプタ。fixed でなければ、見出しから列を探し、見つからない時だけ決めた位置で読む */
function bank(
  id: string,
  name: string,
  match: (h: string[]) => boolean,
  columns: BankColumns,
  opts: { fixed?: boolean } = {},
): BankAdapter {
  return {
    id,
    name,
    category: "bank",
    match,
    parse: (rows, ctx) =>
      parseBankColumns(rows, ctx, opts.fixed ? columns : detectBankColumns(ctx.headers) ?? columns),
  };
}

function card(
  id: string,
  name: string,
  match: (h: string[]) => boolean,
  columns: CardColumns,
  opts: { fixed?: boolean } = {},
): BankAdapter {
  return {
    id,
    name,
    category: "card",
    match,
    parse: (rows, ctx) =>
      parseCardColumns(rows, ctx, opts.fixed ? columns : detectCardColumns(ctx.headers) ?? columns),
  };
}

const has = (h: string[], k: string) => h.some((x) => x.includes(k));
/** 入金・出金が 0 列目から 日付・摘要・出金・入金・残高 の順 (地銀に多い) */
const STD: BankColumns = { date: 0, desc: 1, withdrawal: 2, deposit: 3, balance: 4 };

// ──────────────────────────────────────────────────────────
// 銀行別アダプタ
//   fixed: 実際の CSV で確かめた列の位置 (住信SBI / 楽天銀行 / 楽天カード / SMBC / SMCC)。見出しから探さない
//   それ以外: 見出しから列を探す。見つからない時だけ、公開情報から決めた位置で読む
//   並び順: 判別の条件が狭いものを先に (広い条件のもの (セブン銀行など) は後ろ)
// ──────────────────────────────────────────────────────────

const ADAPTERS: BankAdapter[] = [
  // ── メガバンク ──
  bank(
    "mizuho-bank",
    "みずほ銀行",
    (h) => includesAll(h, ["お取扱日"]) && (has(h, "お支払金額") || has(h, "お預り金額")),
    { date: 0, desc: 2, withdrawal: 3, deposit: 4, balance: 5 },
  ),
  bank(
    "mufg-bank",
    "三菱UFJ銀行",
    (h) => includesAll(h, ["日付", "摘要内容"]) && has(h, "預入金額"),
    { date: 0, desc: 2, withdrawal: 3, deposit: 4, balance: 5 },
  ),
  bank(
    "smbc-bank",
    "三井住友銀行",
    (h) => includesAll(h, ["年月日", "お引出し", "お預入れ", "お取り扱い内容"]),
    { date: 0, withdrawal: 1, deposit: 2, desc: 3, balance: 4 },
    { fixed: true },
  ),
  bank(
    "resona-bank",
    "りそな銀行",
    (h) => includesAll(h, ["日付", "お引出し", "お預入れ"]) || includesAll(h, ["お取扱日", "お引出し", "お預入れ"]),
    { date: 0, withdrawal: 2, deposit: 3, desc: 4, balance: 5 },
  ),
  bank(
    "jp-post-bank",
    "ゆうちょ銀行",
    (h) => includesAll(h, ["年月日", "受払区分"]) || includesAll(h, ["年月日", "取扱内容", "残高"]),
    // 受払区分: 1 = 受け取り (入金) / 2 = 払い出し (出金)
    { date: 0, kubun: 1, signed: 2, desc: 3, balance: 6 },
  ),

  // ── ネット銀行 ──
  bank(
    "sumishin-sbi",
    "住信SBIネット銀行",
    (h) => includesAll(h, ["日付", "内容", "出金金額", "入金金額", "残高"]),
    { date: 0, desc: 1, withdrawal: 2, deposit: 3, balance: 4 },
    { fixed: true },
  ),
  bank(
    "rakuten-bank",
    "楽天銀行",
    (h) => includesAll(h, ["取引日", "入出金", "取引後残高", "取引内容"]),
    { date: 0, signed: 1, balance: 2, desc: 3 },
    { fixed: true },
  ),
  bank(
    "paypay-bank",
    "PayPay銀行",
    (h) => includesAll(h, ["取引日", "取引区分", "入金額", "出金額"]),
    { date: 0, desc: 2, deposit: 3, withdrawal: 4, balance: 5 },
  ),
  bank(
    "sony-bank",
    "ソニー銀行",
    (h) => includesAll(h, ["日付"]) && has(h, "お取り扱い内容") && (has(h, "お支払い金額") || has(h, "お預り金額")),
    STD,
  ),
  bank(
    "jibun-bank",
    "auじぶん銀行",
    (h) => includesAll(h, ["取扱日"]) && has(h, "摘要") && (has(h, "お支払金額") || has(h, "お預入金額")),
    STD,
  ),
  bank(
    "shinsei-bank",
    "SBI新生銀行",
    // 以前は「日付・摘要・金額・残高」だけでも当てていて、ほかの銀行の CSV まで SBI新生銀行として読んでいた
    (h) => includesAll(h, ["日付", "摘要"]) && has(h, "引出し") && has(h, "預入れ"),
    STD,
  ),
  bank(
    "aeon-bank",
    "イオン銀行",
    (h) => includesAll(h, ["取引日"]) && has(h, "摘要") && (has(h, "お支払金額") || has(h, "お預り金額")),
    STD,
  ),

  // ── 地銀 (主要) ──
  bank(
    "yokohama-bank",
    "横浜銀行",
    (h) => includesAll(h, ["日付"]) && has(h, "お支払金額") && has(h, "お預入金額"),
    { date: 0, withdrawal: 1, deposit: 2, desc: 3, balance: 4 },
  ),
  bank(
    "chiba-bank",
    "千葉銀行",
    (h) => includesAll(h, ["お取引日"]) && has(h, "お支払金額") && has(h, "お預入金額"),
    STD,
  ),
  bank(
    "fukuoka-bank",
    "福岡銀行",
    (h) => includesAll(h, ["日付"]) && has(h, "お引き出し") && has(h, "お預け入れ"),
    STD,
  ),
  bank(
    "joyo-bank",
    "常陽銀行",
    (h) => includesAll(h, ["お取扱日"]) && has(h, "お取扱内容") && has(h, "残高"),
    STD,
  ),
  bank(
    "shizuoka-bank",
    "静岡銀行",
    (h) => includesAll(h, ["取扱日"]) && has(h, "お引出し") && has(h, "お預入れ"),
    { date: 0, withdrawal: 1, deposit: 2, desc: 3, balance: 4 },
  ),
  bank(
    "kyoto-bank",
    "京都銀行",
    (h) => includesAll(h, ["日付"]) && has(h, "お引出") && has(h, "お預入"),
    STD,
  ),
  bank(
    "suruga-bank",
    "スルガ銀行",
    (h) => includesAll(h, ["年月日", "摘要"]) && (has(h, "お払い出し") || has(h, "お払出し")),
    { date: 0, desc: 2, withdrawal: 4, deposit: 5, balance: 7 },
  ),
  bank(
    "toho-bank",
    "東邦銀行",
    (h) => includesAll(h, ["お取扱日", "お取扱内容"]) && (has(h, "お支払金額") || has(h, "お預り金額")),
    STD,
  ),
  bank(
    "hiroshima-bank",
    "広島銀行",
    (h) => includesAll(h, ["取扱日"]) && has(h, "お取扱内容"),
    STD,
  ),
  bank(
    "nishi-nippon-city-bank",
    "西日本シティ銀行",
    (h) => includesAll(h, ["取引日"]) && has(h, "摘要") && h.some((x) => x.includes("支払") || x.includes("預入")),
    STD,
  ),
  bank(
    "hokuyo-bank",
    "北洋銀行",
    (h) => includesAll(h, ["お取引日"]) && h.some((x) => x.includes("お取引内容") || x.includes("摘要")),
    STD,
  ),
  bank(
    "hokkaido-bank",
    "北海道銀行",
    (h) => includesAll(h, ["取扱日", "お取引内容"]) || includesAll(h, ["取引日", "お取引内容"]),
    STD,
  ),
  bank(
    "seven-bank",
    "セブン銀行",
    (h) => includesAll(h, ["取引日"]) && (has(h, "摘要") || has(h, "内容")) && has(h, "残高"),
    STD,
  ),

  // ── クレジットカード ──
  card(
    "rakuten-card",
    "楽天カード",
    (h) => includesAll(h, ["利用日", "利用店名"]) && has(h, "利用金額"),
    { date: 0, desc: 1, amount: 4 },
    { fixed: true },
  ),
  card(
    "smcc-card",
    "三井住友カード",
    (h) => includesAll(h, ["ご利用日", "ご利用店名"]) && has(h, "ご利用金額"),
    { date: 0, desc: 1, amount: 4 },
    { fixed: true },
  ),
  card(
    "jcb-card",
    "JCB カード",
    (h) => includesAll(h, ["ご利用日", "ご利用店名"]) && (has(h, "ご利用金額") || has(h, "支払合計")),
    { date: 0, desc: 1, amount: -1 },
  ),
  card(
    "nicos-card",
    "三菱UFJニコス",
    (h) => includesAll(h, ["ご利用日", "ご利用先"]) && has(h, "ご利用金額"),
    { date: 0, desc: 1, amount: 2 },
  ),
  card(
    "view-card",
    "VIEW カード (JR東)",
    (h) =>
      includesAll(h, ["ご利用年月日"]) &&
      (has(h, "ご利用箇所") || has(h, "ご利用店舗")) &&
      (has(h, "ご利用額") || has(h, "ご請求額")),
    { date: 0, desc: 1, amount: 2 },
  ),
  card(
    "dcard",
    "dカード",
    (h) => includesAll(h, ["ご利用年月日", "ご利用店名"]) && has(h, "ご利用金額"),
    { date: 0, desc: 1, amount: 3 },
  ),
  card(
    "amex-jp",
    "American Express (JP)",
    (h) => includesAll(h, ["日付"]) && (has(h, "ご利用場所") || has(h, "description")) && (has(h, "金額") || has(h, "amount")),
    // 以前は金額の符号を捨てて、返金 (マイナス) も利用として読んでいた
    { date: 0, desc: 1, amount: 2 },
  ),
  card(
    "saison-card",
    "セゾンカード",
    (h) => includesAll(h, ["ご利用日"]) && (has(h, "ご利用店") || has(h, "ご利用先")),
    { date: 0, desc: 1, amount: 2 },
  ),
  card(
    "epos-card",
    "エポスカード",
    (h) => includesAll(h, ["ご利用年月"]) && (has(h, "利用店名") || has(h, "ご利用先")),
    { date: 0, desc: 1, amount: 2 },
  ),
  card(
    "paypay-card",
    "PayPayカード",
    (h) => includesAll(h, ["ご利用日", "ご利用店名"]) && (has(h, "ご請求金額") || has(h, "ご利用金額")),
    { date: 0, desc: 1, amount: 2 },
  ),
  card(
    "aupay-card",
    "au PAY カード",
    (h) => includesAll(h, ["ご利用日"]) && (has(h, "ご利用内容") || has(h, "ご利用店名")),
    { date: 0, desc: 1, amount: 2 },
  ),
  card(
    "aeon-card",
    "イオンカード",
    (h) => includesAll(h, ["ご利用日"]) && (has(h, "利用店名") || has(h, "ご利用場所")),
    { date: 0, desc: 1, amount: 2 },
  ),
];

// ──────────────────────────────────────────────────────────
// 判別・パース入口
// ──────────────────────────────────────────────────────────

export interface CsvDetectionResult {
  bankId: string;
  bankName: string;
  transactions: ParsedTransaction[];
  fallback: boolean;
  encoding: "utf-8" | "shift_jis" | "unknown";
  /** 日付・金額・摘要が読めずに取り込まなかった行の数 */
  skippedRows: number;
}

/** 見出しの行を探す範囲 (口座番号・期間などの行が先にある CSV がある) */
const HEADER_SEARCH_ROWS = 10;

const normalizeHeaders = (row: string[]) => row.map((h) => (h ?? "").normalize("NFKC").trim().toLowerCase());

/**
 * CSV 文字列 (UTF-8 前提) を銀行別アダプタで試し、ダメなら見出しから列を探して読む。
 * 見出しは先頭の行とは限らない (先頭 10 行の中から探す)。
 */
export function parseBankOrCardCsv(
  csvText: string,
  assumeKind: BankCategory | "auto" = "auto",
  today: string = todayLocal(),
): CsvDetectionResult {
  const allRows = parseCSV(csvText);
  const none: CsvDetectionResult = {
    bankId: "unknown",
    bankName: "不明",
    transactions: [],
    fallback: true,
    encoding: "utf-8",
    skippedRows: 0,
  };
  if (allRows.length < 2) return none;
  const lastHeaderRow = Math.min(HEADER_SEARCH_ROWS, allRows.length - 1);

  // 銀行別アダプタ (assumeKind が bank / card の時は、その種類だけ)
  const candidates = ADAPTERS.filter((a) => (assumeKind === "auto" ? true : a.category === assumeKind));
  for (let h = 0; h < lastHeaderRow; h++) {
    const headers = normalizeHeaders(allRows[h]);
    for (const a of candidates) {
      if (!a.match(headers)) continue;
      const ctx = makeContext(headers, today);
      const txs = a.parse(allRows.slice(h + 1), ctx);
      if (txs.length > 0) {
        return {
          bankId: a.id,
          bankName: a.name,
          transactions: txs,
          fallback: false,
          encoding: "utf-8",
          skippedRows: ctx.skipped,
        };
      }
    }
  }

  // 見出しから列を探す (日付・摘要・金額の列が見つかった最初の行を見出しにする)
  const kinds: BankCategory[] = assumeKind === "auto" ? ["bank", "card"] : [assumeKind];
  for (const kind of kinds) {
    for (let h = 0; h < lastHeaderRow; h++) {
      const headers = normalizeHeaders(allRows[h]);
      const ctx = makeContext(headers, today);
      let txs: ParsedTransaction[] | null = null;
      if (kind === "bank") {
        const cols = detectBankColumns(headers);
        if (cols) txs = parseBankColumns(allRows.slice(h + 1), ctx, cols);
      } else {
        const cols = detectCardColumns(headers);
        if (cols) txs = parseCardColumns(allRows.slice(h + 1), ctx, cols);
      }
      if (txs === null) continue;
      return {
        bankId: "unknown",
        bankName: "汎用 (列の名前から判別)",
        transactions: txs,
        fallback: true,
        encoding: "utf-8",
        skippedRows: ctx.skipped,
      };
    }
  }
  return none;
}

/**
 * ArrayBuffer から CSV をパース。UTF-8 で読めなければ Shift_JIS を試す。
 * File オブジェクト (japanese bank CSV は SJIS 多数) に対応するため。
 */
export function parseBankOrCardCsvBytes(
  bytes: ArrayBuffer,
  assumeKind: BankCategory | "auto" = "auto"
): CsvDetectionResult {
  const utf8 = decodeBytes(bytes, "utf-8");
  // UTF-8 で読み取って文字化け (U+FFFD) があれば SJIS 試行
  if (!utf8 || utf8.includes("\uFFFD")) {
    const sjis = decodeBytes(bytes, "shift_jis");
    if (sjis) {
      const r = parseBankOrCardCsv(sjis, assumeKind);
      return { ...r, encoding: "shift_jis" };
    }
  }
  return parseBankOrCardCsv(utf8, assumeKind);
}

function decodeBytes(
  bytes: ArrayBuffer,
  encoding: "utf-8" | "shift_jis"
): string {
  try {
    return new TextDecoder(encoding, { fatal: false }).decode(bytes);
  } catch {
    return "";
  }
}

/**
 * 対応銀行・カードのリストを公開 (UI で「対応銀行一覧」を出す用)
 */
export function supportedBanks(): {
  id: string;
  name: string;
  category: BankCategory;
}[] {
  return ADAPTERS.map((a) => ({
    id: a.id,
    name: a.name,
    category: a.category,
  }));
}
