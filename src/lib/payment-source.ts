/**
 * 領収書の支払元 (領収書から作る仕訳の貸方)。
 *
 * これまで、領収書から作る仕訳の貸方は必ず「現金」だった。カードで払ったもの・個人の財布から
 * 立て替えたものまで事業の現金で払ったことになり、現金の残高が合わない。銀行・カードの明細を
 * 取り込むと、同じ支払いが二重にもなる。
 *
 * ここでは:
 *   1. 領収書の印字 (「クレジット」「お預り」「交通系 IC」など) から支払方法を読み取る
 *      (detectPaymentMethod。純関数)
 *   2. 支払方法ごとの貸方の科目を、設定で選べるようにする (loadPaymentSource / savePaymentSource)
 *   3. 登録済みの領収書の仕訳を「読み取れた支払方法 × いまの貸方」でまとめる (listPaymentGroups)。
 *      付け替えは account-reassign.ts の reassignLines をそのまま使う (取り消しの履歴も共通)
 *
 * 設定を選ぶまでは、すべて「現金」のまま (= これまでと同じ)。どの口座・どの財布から払ったかは
 * 利用者にしか分からないので、アプリが勝手に決めない。
 */

import { classifyAccountCode, getAccountByCode, loadAccountCategoryMap } from "@/lib/accounts";
import { getSetting, setSetting } from "@/lib/app-settings";
import { db } from "@/lib/localDb";

// ---------------------------------------------------------------------------
// 支払方法と科目
// ---------------------------------------------------------------------------

/** 領収書から読み取る支払方法 */
export type PaymentMethod = "cash" | "card" | "emoney";
export type DetectedPayment = PaymentMethod | "unknown";

export const PAYMENT_METHODS: readonly DetectedPayment[] = ["cash", "card", "emoney", "unknown"];

export const PAYMENT_METHOD_LABEL: Record<DetectedPayment, string> = {
  cash: "現金",
  card: "クレジットカード",
  emoney: "電子マネー・QR 決済",
  unknown: "読み取れない",
};

/** 支払元に選べる科目 (貸方) */
export const PAYMENT_SOURCE_CHOICES: readonly { code: string; name: string; hint: string }[] = [
  { code: "100", name: "現金", hint: "事業用の現金から払った" },
  { code: "290", name: "事業主借", hint: "個人の財布・個人のカードで立て替えた" },
  { code: "210", name: "未払金", hint: "事業用のクレジットカードで払った" },
  { code: "110", name: "普通預金", hint: "事業用の口座から直接払った (デビットカード・振込)" },
];

/** 設定が無い時の支払元 = 現金 (これまでの動き) */
export const DEFAULT_PAYMENT_ACCOUNT_CODE = "100";

/** 支払方法ごとの貸方の科目コード */
export type PaymentSourceSettings = Record<DetectedPayment, string>;

export const DEFAULT_PAYMENT_SOURCE: PaymentSourceSettings = {
  cash: DEFAULT_PAYMENT_ACCOUNT_CODE,
  card: DEFAULT_PAYMENT_ACCOUNT_CODE,
  emoney: DEFAULT_PAYMENT_ACCOUNT_CODE,
  unknown: DEFAULT_PAYMENT_ACCOUNT_CODE,
};

export interface LoadedPaymentSource {
  settings: PaymentSourceSettings;
  /** 利用者が支払元を選んだことがあるか (false = 既定のまま = すべて現金) */
  configured: boolean;
}

const SETTING_ID = "payment_source";

function isChoice(code: unknown): code is string {
  return typeof code === "string" && PAYMENT_SOURCE_CHOICES.some((c) => c.code === code);
}

/** 保存されていた値を、選べる科目だけに直す (知らないコードは現金に戻す)。 */
export function normalizePaymentSource(raw: unknown): PaymentSourceSettings {
  const src = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const out = { ...DEFAULT_PAYMENT_SOURCE };
  for (const m of PAYMENT_METHODS) {
    if (isChoice(src[m])) out[m] = src[m] as string;
  }
  return out;
}

export async function loadPaymentSource(): Promise<LoadedPaymentSource> {
  const raw = await getSetting(SETTING_ID);
  if (!raw) return { settings: { ...DEFAULT_PAYMENT_SOURCE }, configured: false };
  try {
    return { settings: normalizePaymentSource(JSON.parse(raw)), configured: true };
  } catch {
    return { settings: { ...DEFAULT_PAYMENT_SOURCE }, configured: false };
  }
}

export async function savePaymentSource(settings: PaymentSourceSettings): Promise<void> {
  await setSetting(SETTING_ID, JSON.stringify(normalizePaymentSource(settings)));
}

/** 設定の選び方 (画面の 3 択)。 */
export type PaymentSourcePreset = "cash" | "owner" | "custom";

export const OWNER_PAYMENT_ACCOUNT_CODE = "290";

export function presetOf(settings: PaymentSourceSettings): PaymentSourcePreset {
  const codes = new Set(PAYMENT_METHODS.map((m) => settings[m]));
  if (codes.size === 1) {
    if (codes.has(DEFAULT_PAYMENT_ACCOUNT_CODE)) return "cash";
    if (codes.has(OWNER_PAYMENT_ACCOUNT_CODE)) return "owner";
  }
  return "custom";
}

export function uniformPaymentSource(code: string): PaymentSourceSettings {
  return { cash: code, card: code, emoney: code, unknown: code };
}

export function paymentAccountName(code: string): string {
  return PAYMENT_SOURCE_CHOICES.find((c) => c.code === code)?.name ?? getAccountByCode(code)?.name ?? code;
}

/** その支払方法の時に貸方に置く科目。 */
export function paymentAccountFor(
  settings: PaymentSourceSettings,
  method: DetectedPayment,
): { code: string; name: string } {
  const code = isChoice(settings[method]) ? settings[method] : DEFAULT_PAYMENT_ACCOUNT_CODE;
  return { code, name: paymentAccountName(code) };
}

// ---------------------------------------------------------------------------
// 領収書の印字から支払方法を読む
// ---------------------------------------------------------------------------

export interface PaymentDetection {
  method: DetectedPayment;
  /** 判断の根拠にした行 (画面に出す)。読み取れない時は null */
  evidence: string | null;
}

/** カード払いの時に、金額の行に印字される語 */
const CARD_WORDS = ["クレジット", "CREDIT", "カード売上", "カード支払", "カード払", "タッチ決済"];
/** カードの売上票にだけ出る項目名 (金額が無くても根拠にする) */
const CARD_SLIP_WORDS = ["承認番号", "カード会社", "取扱区分", "支払区分", "売上票"];
/** カードの銘柄。伏せ字の番号 (****1234) と同じ行にある時だけ根拠にする */
const CARD_BRANDS = ["VISA", "MASTER", "JCB", "AMEX", "AMERICANEXPRESS", "DINERS", "UNIONPAY", "銀聯"];
const MASKED_NUMBER_RE = /[*X×]{3,}-?\d{3,4}/;

const EMONEY_WORDS = [
  "交通系",
  "SUICA",
  "PASMO",
  "ICOCA",
  "MANACA",
  "TOICA",
  "KITACA",
  "SUGOCA",
  "NIMOCA",
  "はやかけん",
  "NANACO",
  "WAON",
  "EDY",
  "QUICPAY",
  "クイックペイ",
  "電子マネー",
  "PAYPAY",
  "ペイペイ",
  "D払い",
  "楽天ペイ",
  "AUPAY",
  "メルペイ",
  "LINEPAY",
  "AEONPAY",
  "イオンペイ",
  "ゆうちょPAY",
  "ALIPAY",
  "WECHATPAY",
  "QR決済",
  "コード決済",
];
/** 「iD」は大文字にすると店舗 ID・取引 ID と区別できないので、元の大文字小文字のまま見る */
const ID_PAYMENT_RE = /(?:^|[^A-Za-z])iD(?:支払|払|決済|残高|[¥\\]|\d)/;

const CASH_WEAK_WORDS = ["お預り", "お預かり", "おあずかり", "預り金", "預かり金"];
const CHANGE_WORDS = ["お釣り", "おつり", "お釣", "釣銭", "釣り銭", "つり銭"];

/**
 * 支払いの行ではなく、案内・宣伝の行に出る語。
 * 「各種クレジットカードがご利用いただけます」「バーコード決済はじめました」「現金のみ」のような定型文を、
 * 支払方法の根拠にしない (科目の当て推量で、本文の定型文に反応して誤った時と同じ失敗をしないため)。
 * チャージは、電子マネーで払ったのではなく電子マネーを買った行なので除く。
 */
const NOTICE_WORDS = [
  "ポイント",
  "POINT",
  "いただけ",
  "頂け",
  "使え",
  "利用可",
  "できます",
  "キャンペーン",
  "還元",
  "お得",
  "登録",
  "アプリ",
  "ダウンロード",
  "はじめ",
  "始め",
  "入会",
  "チャージ",
  "のみ",
  "以外",
  "不可",
  "お願い",
  "ください",
  "下さい",
  "HTTP",
  "WWW",
];

/** 金額の付かない行を「項目名だけの行」とみなす長さ (これより長い行は文章) */
const LABEL_MAX_CHARS = 14;

const AMOUNT_RE = /[¥\\]\d|\d{1,3}(?:,\d{3})+|\d+円|\d{3,}/;
const AMOUNT_VALUE_RE = /[¥\\]\s*(\d{1,3}(?:,\d{3})+|\d+)|(\d{1,3}(?:,\d{3})+|\d+)\s*円|(\d{1,3}(?:,\d{3})+)/g;

function includesAny(s: string, words: readonly string[]): boolean {
  return words.some((w) => s.includes(w));
}

/** 行に書かれた金額 (¥1,234 / 1,234円 / 1,234)。 */
function amountsIn(compact: string): number[] {
  const out: number[] = [];
  for (const m of compact.matchAll(AMOUNT_VALUE_RE)) {
    const digits = (m[1] ?? m[2] ?? m[3] ?? "").replace(/,/g, "");
    if (digits) out.push(Number(digits));
  }
  return out;
}

/** 金額だけの行か (項目名と金額が別の行に分かれて読まれた時の、金額の側) */
function isAmountOnly(compact: string): boolean {
  return /^[¥\\]?\d{1,3}(?:,\d{3})*円?$/.test(compact) || /^[¥\\]?\d+円?$/.test(compact);
}

/**
 * 領収書の本文から支払方法を読む。
 *
 * 見るのは「支払いの行」だけ: 支払方法の語と金額が同じ行にある・項目名だけの短い行・カード売上票の項目。
 * 本文のどこかに語があるだけ (取り扱いの案内・宣伝) では決めない。
 *
 *   - お釣りが出ている → 現金
 *   - クレジット・売上票の項目 → カード / 交通系 IC・PayPay など → 電子マネー・QR 決済
 *   - 現金とカードの両方に金額がある・カードと電子マネーの両方がある → 読み取れない (利用者が決める)
 *   - 「お預り」だけ → 現金 (カードの語が同じ領収書にあれば、そちらを採る)
 */
export function detectPaymentMethod(text: string | null | undefined): PaymentDetection {
  if (!text) return { method: "unknown", evidence: null };
  const lines = text
    .normalize("NFKC")
    .split(/\r?\n/)
    .map((raw) => ({ raw: raw.trim(), compact: raw.replace(/\s+/g, "") }))
    .filter((l) => l.compact.length > 0);

  const found: Record<"change" | "cashLabel" | "cashWeak" | "card" | "emoney", string | null> = {
    change: null,
    cashLabel: null,
    cashWeak: null,
    card: null,
    emoney: null,
  };
  const note = (key: keyof typeof found, line: string) => {
    found[key] ??= line.length > 40 ? `${line.slice(0, 40)}…` : line;
  };

  for (let i = 0; i < lines.length; i++) {
    const { raw, compact } = lines[i];
    const upper = compact.toUpperCase();
    if (includesAny(upper, NOTICE_WORDS)) continue;

    const amounts = amountsIn(compact);
    const hasAmount = AMOUNT_RE.test(compact);

    // お釣り: 同じ行か、次の行 (金額だけの行) の金額を見る。0 円は何も言っていない
    if (includesAny(compact, CHANGE_WORDS)) {
      let change = amounts;
      if (change.length === 0 && i + 1 < lines.length && isAmountOnly(lines[i + 1].compact)) {
        change = amountsIn(lines[i + 1].compact);
      }
      if (change.some((a) => a > 0)) note("change", raw);
      continue;
    }

    // 金額が 0 円の行は、その方法では払っていない (「現金 ¥0」)
    if (amounts.length > 0 && amounts.every((a) => a === 0)) continue;

    const slip = includesAny(compact, CARD_SLIP_WORDS);
    const brand = includesAny(upper, CARD_BRANDS) && MASKED_NUMBER_RE.test(upper);
    // 会員番号・カード番号の行 (「nanaco番号 ****1234」) は、支払いの行ではない。
    // その数字を金額と読まないよう、売上票の項目・銘柄 + 伏せ字の番号のほかは飛ばす
    if (!slip && !brand && (compact.includes("番号") || MASKED_NUMBER_RE.test(upper))) continue;
    const card = slip || brand || includesAny(upper, CARD_WORDS);
    const emoney = includesAny(upper, EMONEY_WORDS) || ID_PAYMENT_RE.test(compact);
    const cashLabel = compact.includes("現金");
    const cashWeak = includesAny(compact, CASH_WEAK_WORDS);
    if (!card && !emoney && !cashLabel && !cashWeak) continue;

    // 1 行に複数の支払方法 = 選択肢の一覧 (「現金・クレジット・その他」) か、取り扱いの案内
    if ((card && emoney) || (cashLabel && (card || emoney))) continue;
    // 文章 (長くて金額の無い行) は根拠にしない。売上票の項目・伏せ字の番号は、それだけで根拠になる
    if (!slip && !brand && !hasAmount && compact.length > LABEL_MAX_CHARS) continue;

    if (card) note("card", raw);
    else if (emoney) note("emoney", raw);
    else if (cashLabel) note("cashLabel", raw);
    else note("cashWeak", raw);
  }

  if (found.change) {
    // お釣りが出ているのにカード・電子マネーの行もある (一部を現金で払った) → 利用者が決める
    return found.card || found.emoney
      ? { method: "unknown", evidence: null }
      : { method: "cash", evidence: found.change };
  }
  if (found.card && found.emoney) return { method: "unknown", evidence: null };
  if (found.card) {
    return found.cashLabel ? { method: "unknown", evidence: null } : { method: "card", evidence: found.card };
  }
  if (found.emoney) {
    return found.cashLabel ? { method: "unknown", evidence: null } : { method: "emoney", evidence: found.emoney };
  }
  if (found.cashLabel) return { method: "cash", evidence: found.cashLabel };
  if (found.cashWeak) return { method: "cash", evidence: found.cashWeak };
  return { method: "unknown", evidence: null };
}

export interface ResolvedPayment extends PaymentDetection {
  account: { code: string; name: string };
  /** 利用者が支払元を選んである (false の時は、読み取れた支払方法に関係なく「現金」になる) */
  configured: boolean;
}

/** 領収書の本文と設定から、貸方の科目を決める (仕訳を作る時に使う)。 */
export async function resolvePaymentForText(text: string | null | undefined): Promise<ResolvedPayment> {
  const detection = detectPaymentMethod(text);
  const { settings, configured } = await loadPaymentSource();
  return { ...detection, account: paymentAccountFor(settings, detection.method), configured };
}

// ---------------------------------------------------------------------------
// 登録済みの領収書の仕訳を、支払方法ごとにまとめる (帳簿の見直し → 支払元)
// ---------------------------------------------------------------------------

/** まとまりの中の 1 明細 (貸方の行) */
export interface PaymentLine {
  lineId: string;
  journalId: string;
  receiptId: string;
  date: string;
  description: string;
  /** 貸方の金額 */
  amount: number;
  /** 支払方法を読み取った行 */
  evidence: string | null;
}

export interface PaymentGroup {
  key: string;
  method: DetectedPayment;
  /** いまの貸方の科目 */
  accountCode: string;
  accountName: string;
  /** 設定どおりなら貸方になる科目 */
  expected: { code: string; name: string };
  lines: PaymentLine[];
  journalCount: number;
  amount: number;
  firstDate: string;
  lastDate: string;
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

/**
 * 他社ソフトの証憑を取り込んだ領収書か。その仕訳は他社ソフトで付けた貸方 (カード名の未払金など) を
 * 持っているので、ここでは扱わない (支払方法も本文から読めない)。
 */
function isImportedEvidence(ocrText: string | null): boolean {
  return !!ocrText && (ocrText.includes("(ZIP取込:") || ocrText.includes("[freee_file_no:"));
}

/** 領収書 1 枚の、支払方法の読み取り */
export interface ReceiptPayment {
  detection: PaymentDetection;
  /** 他社ソフトの証憑から取り込んだ領収書 (本文が無いので、読み取りはできない) */
  imported: boolean;
}

/**
 * 領収書ごとに、支払方法を読み取る (領収書 id → 読み取り)。
 * 写真から取り込んだ領収書は、端末内 OCR の全文も見る (AI の書き起こしは主要な行だけのことがある)。
 */
export async function detectPaymentsForReceipts(receiptIds: string[]): Promise<Map<string, ReceiptPayment>> {
  const ids = [...new Set(receiptIds)];
  const out = new Map<string, ReceiptPayment>();
  if (ids.length === 0) return out;
  const receipts = await selectIn<{ id: string; ocr_text: string | null }>("receipts", "id, ocr_text", "id", ids);
  const photos = await selectIn<{ imported_receipt_id: string | null; ocr_text: string | null }>(
    "photo_inbox",
    "imported_receipt_id, ocr_text",
    "imported_receipt_id",
    ids,
  );
  const photoText = new Map<string, string>();
  for (const p of photos) {
    if (p.imported_receipt_id && p.ocr_text) photoText.set(p.imported_receipt_id, p.ocr_text);
  }
  for (const r of receipts) {
    const text = [r.ocr_text, photoText.get(r.id)].filter(Boolean).join("\n");
    out.set(r.id, { detection: detectPaymentMethod(text), imported: isImportedEvidence(r.ocr_text) });
  }
  return out;
}

export interface PaymentGroupsResult {
  groups: PaymentGroup[];
  source: LoadedPaymentSource;
  /** 明細取込の行に結び付けてあるので、一覧に出していない仕訳の数 */
  linkedJournals: number;
}

/**
 * 期間内の「領収書から作った仕訳」の貸方を、読み取れた支払方法 × いまの貸方の科目でまとめる。
 * 対象は、貸方が資産・負債・資本の行 (お金の出どころ)。売上など、それ以外の貸方は出さない。
 */
export async function listPaymentGroups(range: { from: string; to: string }): Promise<PaymentGroupsResult> {
  const source = await loadPaymentSource();
  const { data: journalData, error: journalError } = await db
    .from("journals")
    .select("id, date, description, receipt_id")
    .gte("date", range.from)
    .lte("date", range.to);
  if (journalError) throw journalError;
  const journals = (
    (journalData as { id: string; date: string; description: string | null; receipt_id: string | null }[] | null) ?? []
  ).filter((j) => !!j.receipt_id);
  if (journals.length === 0) return { groups: [], source, linkedJournals: 0 };

  // 明細取込の行に結び付けた仕訳は、明細の口座が支払元 (利用者が 1 件ずつ確かめたもの) なので、ここには出さない
  const linked = new Set(
    (
      await selectIn<{ journal_id: string | null }>(
        "bank_transactions",
        "journal_id",
        "journal_id",
        journals.map((j) => j.id),
      )
    )
      .map((t) => t.journal_id)
      .filter((id): id is string => !!id),
  );

  const payments = await detectPaymentsForReceipts(journals.map((j) => j.receipt_id as string));
  const targets = journals.filter((j) => {
    const payment = payments.get(j.receipt_id as string);
    return !!payment && !payment.imported && !linked.has(j.id);
  });
  if (targets.length === 0) return { groups: [], source, linkedJournals: linked.size };
  const journalById = new Map(targets.map((j) => [j.id, j]));

  const categories = await loadAccountCategoryMap();
  const lines = (
    await selectIn<{
      id: string;
      journal_id: string;
      account_code: string;
      account_name: string | null;
      credit_amount: number | null;
    }>("journal_lines", "id, journal_id, account_code, account_name, credit_amount", "journal_id", [
      ...journalById.keys(),
    ])
  ).filter((l) => (Number(l.credit_amount) || 0) > 0 && classifyAccountCode(l.account_code, categories) === "bs");

  const groups = new Map<string, PaymentGroup & { journals: Set<string> }>();
  for (const l of lines) {
    const j = journalById.get(l.journal_id);
    if (!j) continue;
    const receiptId = j.receipt_id as string;
    const detection = payments.get(receiptId)?.detection;
    if (!detection) continue;
    const key = `${detection.method}|${l.account_code}`;
    let g = groups.get(key);
    if (!g) {
      g = {
        key,
        method: detection.method,
        accountCode: l.account_code,
        accountName: l.account_name || paymentAccountName(l.account_code),
        expected: paymentAccountFor(source.settings, detection.method),
        lines: [],
        journalCount: 0,
        amount: 0,
        firstDate: j.date,
        lastDate: j.date,
        journals: new Set<string>(),
      };
      groups.set(key, g);
    }
    const amount = Number(l.credit_amount) || 0;
    g.lines.push({
      lineId: l.id,
      journalId: j.id,
      receiptId,
      date: j.date,
      description: j.description ?? "",
      amount,
      evidence: detection.evidence,
    });
    g.journals.add(j.id);
    g.amount += amount;
    if (j.date < g.firstDate) g.firstDate = j.date;
    if (j.date > g.lastDate) g.lastDate = j.date;
  }

  const order = (m: DetectedPayment) => PAYMENT_METHODS.indexOf(m);
  return {
    groups: [...groups.values()]
      .map(({ journals: set, ...g }) => ({
        ...g,
        journalCount: set.size,
        lines: g.lines.sort((a, b) => a.date.localeCompare(b.date) || a.lineId.localeCompare(b.lineId)),
      }))
      .sort((a, b) => order(a.method) - order(b.method) || b.amount - a.amount),
    source,
    linkedJournals: linked.size,
  };
}

/**
 * 支払元をまだ選んでいなくて、領収書から作った仕訳がある時の件数 (ダッシュボードの案内用)。
 * 選んである・数えられない時は 0。
 */
export async function countReceiptJournalsWithoutPaymentChoice(): Promise<number> {
  try {
    const { configured } = await loadPaymentSource();
    if (configured) return 0;
    // localDb の neq(col, null) は IS NOT NULL になる
    const { count, error } = await db
      .from("journals")
      .select("id", { count: "exact", head: true })
      .neq("receipt_id", null);
    if (error) return 0;
    return count ?? 0;
  } catch {
    return 0;
  }
}
