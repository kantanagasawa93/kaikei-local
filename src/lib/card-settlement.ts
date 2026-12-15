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
 * 見分け方は 2 つ (どちらも推定なので、決めつけない: 明細取込の画面で「カードの引き落としなら」と案内し、利用者が選ぶ):
 *   1. 摘要の文字 (カード会社の名前)。会社の名前が摘要に出ない引き落とし (「口座振替３ ＧＰマ－ケテイング」「自払」) は読めない
 *   2. 金額 (Round 41): 取り込んだカードの明細の請求額・利用の合計と同じ金額の出金 (findSettlementEvidence)。
 *      摘要から読めない引き落としも分かり、カードの明細の側では、その請求額の引き落としが銀行の明細にあるかを確かめられる
 * 既に経費で仕訳した引き落としは、帳簿の見直し → 支払元 で未払金の支払いに直せる。
 */

import { db } from "@/lib/localDb";
import { classifyAccountCode, loadAccountCategoryMap } from "@/lib/accounts";
import { addDaysToDateString } from "@/lib/date-utils";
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
 * (「ﾐﾂｲｽﾐﾄﾓｶ-ﾄﾞ」「ｸﾚｼﾞﾂﾄ」「ﾃﾞﾋﾞﾂﾄ」) ので、比べる時は両方を大きいカナにする。
 * 濁点・半濁点を 1 文字として書く銀行もある (楽天銀行の「ラクテンカ－ト゛サ－ヒ゛ス」)。NFKC はこれを「空白 + 濁点」に
 * するので、前の文字と 1 つにならない。先に、前の文字に付く濁点に替えておく
 */
export function normalizeStatementText(s: string): string {
  return (s ?? "")
    .replace(/\u309B/g, "\u3099")
    .replace(/\u309C/g, "\u309A")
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
  "ジエーシービー",
  "ゴールドポイントマーケテイング",
  "GPマーケテイング",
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

/** 摘要から、カードの引き落としではないと分かるもの (デビット・ATM・振込・ローンなど) */
export function cannotBeCardSettlementText(description: string): boolean {
  const text = normalizeStatementText(description);
  return NOT_SETTLEMENT_WORDS.some((w) => text.includes(normalizeStatementText(w)));
}

/**
 * 摘要がカードの引き落としらしいか (文字だけの推定)。
 * 通帳では ATM で引き出した行が「カード」とだけ書かれるので、「カード」は、ほかにカード会社の名前らしい
 * 文字が 2 文字以上ある時だけ数える (「ミツイスミトモカード」「ラクテンカードサービス」)。
 */
export function looksLikeCardSettlementText(description: string): boolean {
  // 「アメリカン・エキスプレス」の「・」は外して比べる
  const text = normalizeStatementText(description).replace(/・/g, "");
  if (!text) return false;
  if (cannotBeCardSettlementText(description)) return false;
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

// ---------------------------------------------------------------------------
// 金額で突き合わせる (カードの明細の請求額 ↔ 銀行口座からの引き落とし)
// ---------------------------------------------------------------------------

/** 取り込んだカードの明細 1 回分 (bank_statement_imports の 1 行) */
export interface CardStatementUnit {
  importId: string;
  cardAccountId: string;
  cardAccountName: string;
  /** 利用日の範囲 */
  dateFrom: string;
  dateTo: string;
  /** 明細の件数 */
  count: number;
  /** 利用 − 返金 */
  netTotal: number;
  /** 今回の請求額 (明細に書かれていた額・行ごとの支払額の合計。分からない明細は null) */
  statementTotal: number | null;
  /** 支払日 (明細に書かれていた時だけ) */
  paymentDate: string | null;
}

/** カードの明細 1 行 (締め日で区切って合計する時に使う) */
export interface CardUsageRow {
  cardAccountId: string;
  cardAccountName: string;
  date: string;
  amount: number;
  is_income: boolean | number;
}

/**
 * 何と同じ金額だったか:
 *   statement_total — 取り込んだカードの明細の、今回の請求額
 *   import          — 取り込んだカードの明細 1 回分の、利用の合計 (利用 − 返金)
 *   combined        — 同じ支払いの回の明細 2〜3 回分を足した額 (同じ会社のカード 2 枚・本会員と家族カードを、まとめて引き落とす時)
 *   period          — 締め日で区切った 1 か月の、利用の合計 (明細を月ごとに取り込んでいない時)
 */
export type SettlementBasis = "statement_total" | "import" | "combined" | "period";

/** まとめて引き落とされた明細の 1 回分 (basis = combined の時の内訳) */
export interface SettlementEvidencePart {
  cardAccountId: string;
  cardAccountName: string;
  importId: string;
  from: string;
  to: string;
  count: number;
  /** この明細の請求額 (分からない明細は、利用の合計) */
  total: number;
}

/** 銀行口座からの出金が、カードの請求額と同じ金額だという根拠 */
export interface SettlementEvidence {
  /** combined の時は、内訳の最初の明細のカード */
  cardAccountId: string;
  cardAccountName: string;
  basis: SettlementBasis;
  importId: string | null;
  /** 対象の利用の期間・件数・金額 (combined の時は、内訳を合わせたもの) */
  from: string;
  to: string;
  count: number;
  total: number;
  /** combined の時: 足した明細 (2〜3 回分) */
  parts?: SettlementEvidencePart[];
}

/**
 * 引き落としの日が、その明細の支払いとしてありうる日か。
 *   支払日が分かる明細: 支払日の 3 日前〜10 日後 (休日は翌営業日・連休でさらにずれる)
 *   分からない明細:     最後の利用日の翌日〜75 日後 (締めてから支払いまでは、短い会社で 3 週間・長い会社で 2 か月弱)
 */
function withinSettlementWindow(date: string, unit: Pick<CardStatementUnit, "dateTo" | "paymentDate">): boolean {
  if (unit.paymentDate) {
    return date >= addDaysToDateString(unit.paymentDate, -3) && date <= addDaysToDateString(unit.paymentDate, 10);
  }
  return date > unit.dateTo && date <= addDaysToDateString(unit.dateTo, 75);
}

/** 出金が、その明細の請求額 (か利用の合計) と同じ金額で、支払いとしてありうる日か (純関数) */
export function matchStatementUnit(
  withdrawal: { date: string; amount: number },
  unit: CardStatementUnit,
): Exclude<SettlementBasis, "period"> | null {
  if (!(withdrawal.amount > 0) || !withinSettlementWindow(withdrawal.date, unit)) return null;
  if (unit.statementTotal !== null && unit.statementTotal === withdrawal.amount) return "statement_total";
  if (unit.netTotal === withdrawal.amount) return "import";
  return null;
}

/** まとめて引き落とされる明細として足す額: 請求額が分かる明細は請求額、分からない明細は利用の合計 */
const unitAmount = (unit: CardStatementUnit): number => unit.statementTotal ?? unit.netTotal;

/**
 * 2 つの明細が、同じ支払いの回のものでありうるか。
 *   どちらも支払日が分かる: 支払日が 3 日以内
 *   それ以外:               2 つの利用の期間を合わせても 31 日に収まる (1 回の締めの期間に入りうる)。
 *                           同じカードの続きの月 (3 月分と 4 月分) は、合わせると 2 か月になるので足さない
 */
function sameSettlementCycle(a: CardStatementUnit, b: CardStatementUnit): boolean {
  if (a.paymentDate && b.paymentDate) return Math.abs(dayDiff(a.paymentDate, b.paymentDate)) <= 3;
  const from = a.dateFrom < b.dateFrom ? a.dateFrom : b.dateFrom;
  const to = a.dateTo > b.dateTo ? a.dateTo : b.dateTo;
  return dayDiff(to, from) <= 31;
}

/** まとめて引き落とす明細の数の上限 (これより多い組は探さない) */
const COMBINED_UNITS_MAX = 3;

/**
 * 出金が、同じ支払いの回の明細 2〜3 回分を足した額と同じか (純関数)。
 * 同じ会社のカードを 2 枚持っている・本会員と家族カードの明細が別、のように、明細は別々で引き落としが 1 回の時。
 * 少ない組から探し、同じ数の組が 2 つ以上あって決められない時は、根拠にしない
 */
export function findCombinedEvidence(
  withdrawal: { date: string; amount: number },
  units: readonly CardStatementUnit[],
): SettlementEvidence | null {
  if (!(withdrawal.amount > 0)) return null;
  const candidates = units.filter(
    (u) => unitAmount(u) > 0 && unitAmount(u) < withdrawal.amount && withinSettlementWindow(withdrawal.date, u),
  );
  if (candidates.length < 2) return null;
  for (let size = 2; size <= Math.min(COMBINED_UNITS_MAX, candidates.length); size++) {
    const found: CardStatementUnit[][] = [];
    const pick = (start: number, chosen: CardStatementUnit[], sum: number) => {
      if (found.length > 1) return;
      if (chosen.length === size) {
        if (sum === withdrawal.amount) found.push([...chosen]);
        return;
      }
      for (let i = start; i < candidates.length; i++) {
        const u = candidates[i];
        if (sum + unitAmount(u) > withdrawal.amount) continue;
        if (!chosen.every((c) => sameSettlementCycle(c, u))) continue;
        chosen.push(u);
        pick(i + 1, chosen, sum + unitAmount(u));
        chosen.pop();
      }
    };
    pick(0, [], 0);
    if (found.length > 1) return null;
    if (found.length === 1) {
      const parts = [...found[0]].sort((a, b) => a.dateFrom.localeCompare(b.dateFrom) || a.cardAccountName.localeCompare(b.cardAccountName));
      return {
        cardAccountId: parts[0].cardAccountId,
        cardAccountName: parts[0].cardAccountName,
        basis: "combined",
        importId: null,
        from: parts.reduce((m, u) => (u.dateFrom < m ? u.dateFrom : m), parts[0].dateFrom),
        to: parts.reduce((m, u) => (u.dateTo > m ? u.dateTo : m), parts[0].dateTo),
        count: parts.reduce((s, u) => s + u.count, 0),
        total: withdrawal.amount,
        parts: parts.map((u) => ({
          cardAccountId: u.cardAccountId,
          cardAccountName: u.cardAccountName,
          importId: u.importId,
          from: u.dateFrom,
          to: u.dateTo,
          count: u.count,
          total: unitAmount(u),
        })),
      };
    }
  }
  return null;
}

/** 1 枚のカードの明細を、日付の順に並べて累計したもの (期間の合計を速く求める) */
export interface CardUsageIndex {
  cardAccountId: string;
  cardAccountName: string;
  dates: string[];
  /** prefix[i] = 先頭から i 件の、利用 − 返金 */
  prefix: number[];
}

/** カードごとに、明細を日付の順に並べて累計する (純関数) */
export function indexCardUsage(rows: readonly CardUsageRow[]): Map<string, CardUsageIndex> {
  const byCard = new Map<string, CardUsageRow[]>();
  for (const r of rows) {
    const list = byCard.get(r.cardAccountId);
    if (list) list.push(r);
    else byCard.set(r.cardAccountId, [r]);
  }
  const out = new Map<string, CardUsageIndex>();
  for (const [id, list] of byCard) {
    list.sort((a, b) => a.date.localeCompare(b.date));
    const prefix = [0];
    for (const r of list) prefix.push(prefix[prefix.length - 1] + (r.is_income ? -Number(r.amount) : Number(r.amount)));
    out.set(id, { cardAccountId: id, cardAccountName: list[0].cardAccountName, dates: list.map((r) => r.date), prefix });
  }
  return out;
}

/** dates (昇順) のうち、date 以上の最初の位置 */
function lowerBound(dates: readonly string[], date: string): number {
  let lo = 0;
  let hi = dates.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (dates[mid] < date) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

const pad2 = (n: number) => String(n).padStart(2, "0");
const daysInMonth = (year: number, month: number) => new Date(Date.UTC(year, month, 0)).getUTCDate();
const dayDiff = (a: string, b: string) => Math.round((Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / 86_400_000);

/** 締め日から支払いまでの日数として、ありうる範囲 */
const CLOSING_TO_PAYMENT_DAYS = { min: 10, max: 65 } as const;

/**
 * 締め日で区切った 1 か月の利用の合計が、出金の額と同じ期間を探す (純関数)。
 * 締め日は会社ごとに違う (月末・5 日・10 日・15 日・27 日など) ので、1 日〜月末のどれで区切っても合う期間があれば根拠にする。
 * 1 件だけの期間は、たまたま同じ金額の別の支払いと区別できないので数えない
 */
function periodEvidence(withdrawal: { date: string; amount: number }, usage: CardUsageIndex): SettlementEvidence | null {
  const wy = Number(withdrawal.date.slice(0, 4));
  const wm = Number(withdrawal.date.slice(5, 7));
  for (let back = 0; back <= 3; back++) {
    const monthIndex = wy * 12 + (wm - 1) - back;
    const year = Math.floor(monthIndex / 12);
    const month = (monthIndex % 12) + 1;
    const prevYear = Math.floor((monthIndex - 1) / 12);
    const prevMonth = ((monthIndex - 1) % 12) + 1;
    const last = daysInMonth(year, month);
    for (let day = last; day >= 1; day--) {
      const closing = `${year}-${pad2(month)}-${pad2(day)}`;
      const gap = dayDiff(withdrawal.date, closing);
      if (gap < CLOSING_TO_PAYMENT_DAYS.min || gap > CLOSING_TO_PAYMENT_DAYS.max) continue;
      // 前の締め日の翌日から。月末締めは、その月の 1 日からも試す
      const prevClosing = `${prevYear}-${pad2(prevMonth)}-${pad2(Math.min(day, daysInMonth(prevYear, prevMonth)))}`;
      const starts = [addDaysToDateString(prevClosing, 1)];
      if (day === last) starts.push(`${year}-${pad2(month)}-01`);
      for (const start of new Set(starts)) {
        const lo = lowerBound(usage.dates, start);
        const hi = lowerBound(usage.dates, addDaysToDateString(closing, 1));
        if (hi - lo < 2) continue;
        if (usage.prefix[hi] - usage.prefix[lo] !== withdrawal.amount) continue;
        return {
          cardAccountId: usage.cardAccountId,
          cardAccountName: usage.cardAccountName,
          basis: "period",
          importId: null,
          from: usage.dates[lo],
          to: usage.dates[hi - 1],
          count: hi - lo,
          total: withdrawal.amount,
        };
      }
    }
  }
  return null;
}

/**
 * 銀行口座からの出金と同じ金額の、カードの請求を探す (純関数)。
 * 取り込んだ明細の請求額 → 取り込んだ明細 1 回分の利用の合計 → 同じ支払いの回の明細 2〜3 回分を足した額 →
 * 締め日で区切った 1 か月の利用の合計、の順に探す。同じ順位の明細が 2 つある時は、利用日が新しい方
 */
export function findSettlementEvidence(
  withdrawal: { date: string; amount: number },
  units: readonly CardStatementUnit[],
  usage: ReadonlyMap<string, CardUsageIndex>,
): SettlementEvidence | null {
  return (
    findSingleEvidence(withdrawal, units) ??
    findCombinedEvidence(withdrawal, units) ??
    findPeriodEvidence(withdrawal, usage)
  );
}

/** 締め日で区切った 1 か月の利用の合計が、出金の額と同じカードを探す (純関数) */
function findPeriodEvidence(
  withdrawal: { date: string; amount: number },
  usage: ReadonlyMap<string, CardUsageIndex>,
): SettlementEvidence | null {
  if (!(withdrawal.amount > 0)) return null;
  for (const index of usage.values()) {
    const found = periodEvidence(withdrawal, index);
    if (found) return found;
  }
  return null;
}

/** 取り込んだ明細 1 回分の請求額 (か利用の合計) と同じ金額の出金か (純関数) */
function findSingleEvidence(
  withdrawal: { date: string; amount: number },
  units: readonly CardStatementUnit[],
): SettlementEvidence | null {
  if (!(withdrawal.amount > 0)) return null;
  let best: { unit: CardStatementUnit; basis: Exclude<SettlementBasis, "period"> } | null = null;
  for (const unit of units) {
    const basis = matchStatementUnit(withdrawal, unit);
    if (!basis) continue;
    const better =
      best === null ||
      (basis === "statement_total" && best.basis !== "statement_total") ||
      (basis === best.basis && unit.dateTo > best.unit.dateTo);
    if (better) best = { unit, basis };
  }
  if (best) {
    const { unit, basis } = best;
    return {
      cardAccountId: unit.cardAccountId,
      cardAccountName: unit.cardAccountName,
      basis,
      importId: unit.importId,
      from: unit.dateFrom,
      to: unit.dateTo,
      count: unit.count,
      total: withdrawal.amount,
    };
  }
  return null;
}

const yenText = (v: number) => `${v.toLocaleString("ja-JP")} 円`;

/** 根拠を 1 文で (画面に出す) */
export function settlementEvidenceText(e: SettlementEvidence): string {
  const period = e.from === e.to ? e.from : `${e.from}〜${e.to}`;
  if (e.basis === "statement_total") {
    return `カード「${e.cardAccountName}」の明細 (${period} の利用 ${e.count} 件) の今回の請求額 ${yenText(e.total)}と同じ金額です。`;
  }
  if (e.basis === "import") {
    return `カード「${e.cardAccountName}」の明細 (${period} の利用 ${e.count} 件) の合計 ${yenText(e.total)}と同じ金額です。`;
  }
  if (e.basis === "combined") {
    const parts = (e.parts ?? []).map(
      (p) => `「${p.cardAccountName}」の明細 (${p.from === p.to ? p.from : `${p.from}〜${p.to}`} の利用 ${p.count} 件) ${yenText(p.total)}`,
    );
    return `カードの明細 ${parts.length} 回分 (${parts.join(" + ")}) を足した額 ${yenText(e.total)}と同じ金額です (まとめて引き落とされた分)。`;
  }
  return `カード「${e.cardAccountName}」の ${period} の利用 ${e.count} 件の合計 ${yenText(e.total)}と同じ金額です。`;
}

type ImportRecord = {
  id: string;
  bank_account_id: string;
  date_from: string | null;
  date_to: string | null;
  row_count: number;
  total_out: number;
  total_in: number;
  statement_total: number | null;
  payment_date: string | null;
};

function unitOf(m: ImportRecord, cardAccountName: string): CardStatementUnit | null {
  if (!m.date_from || !m.date_to) return null;
  return {
    importId: m.id,
    cardAccountId: m.bank_account_id,
    cardAccountName,
    dateFrom: m.date_from,
    dateTo: m.date_to,
    count: Number(m.row_count),
    netTotal: Number(m.total_out) - Number(m.total_in),
    statementTotal: m.statement_total === null || m.statement_total === undefined ? null : Number(m.statement_total),
    paymentDate: m.payment_date ?? null,
  };
}

/**
 * 銀行口座の出金のうち、取り込んだカードの明細の請求額 (か利用の合計) と同じ金額のもの (明細の id → 根拠)。
 * 摘要からカードの引き落としではないと分かるもの (デビット・ATM・振込・ローン) は除く。カードの口座が無ければ空
 */
export async function loadSettlementEvidence(
  withdrawals: readonly Pick<BankTransaction, "id" | "date" | "amount" | "is_income" | "description">[],
): Promise<Map<string, SettlementEvidence>> {
  const out = new Map<string, SettlementEvidence>();
  const targets = withdrawals.filter(
    (w) => !Boolean(w.is_income) && Number(w.amount) > 0 && !cannotBeCardSettlementText(w.description ?? ""),
  );
  if (targets.length === 0) return out;
  const { data: accountRows, error: accountsError } = await db.from("bank_accounts").select("id, name, account_type");
  if (accountsError) throw accountsError;
  const cards = ((accountRows as Pick<BankAccount, "id" | "name" | "account_type">[] | null) ?? []).filter(
    (a) => a.account_type === "credit_card",
  );
  if (cards.length === 0) return out;
  const cardName = new Map(cards.map((a) => [a.id, a.name]));
  const cardIds = cards.map((a) => a.id);

  const imports = await selectIn<ImportRecord>(
    "bank_statement_imports",
    "id, bank_account_id, date_from, date_to, row_count, total_out, total_in, statement_total, payment_date",
    "bank_account_id",
    cardIds,
  );
  const units = imports
    .map((m) => unitOf(m, cardName.get(m.bank_account_id) ?? ""))
    .filter((u): u is CardStatementUnit => u !== null);

  // 締め日で区切って合計するための、カードの明細 (除外した明細も、請求には入っている)
  const dates = targets.map((w) => w.date).sort();
  const from = addDaysToDateString(dates[0], -130);
  const { data: usageRows, error: usageError } = await db
    .from("bank_transactions")
    .select("bank_account_id, date, amount, is_income")
    .in("bank_account_id", cardIds)
    .gte("date", from)
    .lte("date", dates[dates.length - 1]);
  if (usageError) throw usageError;
  const usage = indexCardUsage(
    ((usageRows as Pick<BankTransaction, "bank_account_id" | "date" | "amount" | "is_income">[] | null) ?? []).map((r) => ({
      cardAccountId: r.bank_account_id,
      cardAccountName: cardName.get(r.bank_account_id) ?? "",
      date: r.date,
      amount: Number(r.amount),
      is_income: r.is_income,
    })),
  );

  // 1 回分の明細とそのまま合う出金を先に決める。まとめた引き落としは、まだどの出金にも当たっていない明細だけで探す
  // (それぞれ単独で引き落とされた 2 枚のカードの合計が、たまたま別の出金と同じ、を根拠にしない)
  const usedUnits = new Set<string>();
  const rest: typeof targets = [];
  for (const w of targets) {
    const single = findSingleEvidence({ date: w.date, amount: Number(w.amount) }, units);
    if (single) {
      out.set(w.id, single);
      if (single.importId) usedUnits.add(single.importId);
    } else {
      rest.push(w);
    }
  }
  const freeUnits = units.filter((u) => !usedUnits.has(u.importId));
  for (const w of rest) {
    const withdrawal = { date: w.date, amount: Number(w.amount) };
    const found = findCombinedEvidence(withdrawal, freeUnits) ?? findPeriodEvidence(withdrawal, usage);
    if (found) out.set(w.id, found);
  }
  return out;
}

/** カードの明細の取り込み 1 回分と、銀行口座からの引き落としの突き合わせ */
export interface ImportSettlement {
  /**
   * 請求額 (か利用の合計) と同じ金額の引き落とし。見つからなければ null。
   * basis = combined の時は、ほかの明細と足した額の引き落とし (others = 足した相手のカードの名前)
   */
  match: { tx: BankTransaction; accountName: string; basis: Exclude<SettlementBasis, "period">; others?: string[] } | null;
  /** 支払いがありうる期間に取り込んである、銀行口座からの出金の数 (0 なら、その期間の銀行の明細をまだ取り込んでいない) */
  withdrawalsInWindow: number;
}

/**
 * カードの明細の取り込みごとに、その請求額と同じ金額の引き落としを、銀行口座の明細から探す (取り込みの id → 結果)。
 * 銀行の口座が無ければ空
 */
export async function loadImportSettlements(
  imports: readonly ImportRecord[],
  cardAccountName: string,
): Promise<Map<string, ImportSettlement>> {
  const out = new Map<string, ImportSettlement>();
  const units = imports.map((m) => unitOf(m, cardAccountName)).filter((u): u is CardStatementUnit => u !== null);
  if (units.length === 0) return out;
  const { data: accountRows, error: accountsError } = await db.from("bank_accounts").select("id, name, account_type");
  if (accountsError) throw accountsError;
  const accounts = (accountRows as Pick<BankAccount, "id" | "name" | "account_type">[] | null) ?? [];
  const banks = accounts.filter((a) => a.account_type !== "credit_card");
  if (banks.length === 0) return out;
  const bankName = new Map(banks.map((a) => [a.id, a.name]));

  // 探す範囲: 一番早い「支払日の 3 日前 / 最後の利用日の翌日」から、一番遅い「支払日の 10 日後 / 75 日後」まで
  const starts = units.map((u) => (u.paymentDate ? addDaysToDateString(u.paymentDate, -3) : addDaysToDateString(u.dateTo, 1)));
  const ends = units.map((u) => (u.paymentDate ? addDaysToDateString(u.paymentDate, 10) : addDaysToDateString(u.dateTo, 75)));
  const { data: txRows, error: txError } = await db
    .from("bank_transactions")
    .select("*")
    .in(
      "bank_account_id",
      banks.map((a) => a.id),
    )
    .gte("date", starts.reduce((a, b) => (b < a ? b : a)))
    .lte("date", ends.reduce((a, b) => (b > a ? b : a)));
  if (txError) throw txError;
  const withdrawals = ((txRows as BankTransaction[] | null) ?? [])
    .filter((t) => !Boolean(t.is_income) && Number(t.amount) > 0)
    .sort((a, b) => a.date.localeCompare(b.date));

  for (const unit of units) {
    let match: ImportSettlement["match"] = null;
    let inWindow = 0;
    for (const t of withdrawals) {
      if (!withinSettlementWindow(t.date, unit)) continue;
      inWindow += 1;
      if (cannotBeCardSettlementText(t.description ?? "")) continue;
      const basis = matchStatementUnit({ date: t.date, amount: Number(t.amount) }, unit);
      if (!basis) continue;
      if (match === null || (basis === "statement_total" && match.basis !== "statement_total")) {
        match = { tx: t, accountName: bankName.get(t.bank_account_id) ?? "", basis };
      }
    }
    out.set(unit.importId, { match, withdrawalsInWindow: inWindow });
  }

  // 1 回分では合わない明細: ほかの明細 (ほかのカード・同じカードの別の CSV) と足した額の引き落としを探す
  const unmatched = units.filter((u) => out.get(u.importId)?.match === null && (out.get(u.importId)?.withdrawalsInWindow ?? 0) > 0);
  if (unmatched.length === 0) return out;
  const cardName = new Map(accounts.filter((a) => a.account_type === "credit_card").map((a) => [a.id, a.name]));
  const ownIds = new Set(units.map((u) => u.importId));
  const otherRecords = await selectIn<ImportRecord>(
    "bank_statement_imports",
    "id, bank_account_id, date_from, date_to, row_count, total_out, total_in, statement_total, payment_date",
    "bank_account_id",
    [...cardName.keys()],
  );
  const allUnits = [
    ...units,
    ...otherRecords
      .filter((m) => !ownIds.has(m.id))
      .map((m) => unitOf(m, cardName.get(m.bank_account_id) ?? ""))
      .filter((u): u is CardStatementUnit => u !== null),
  ];
  const candidates = withdrawals.filter((t) => !cannotBeCardSettlementText(t.description ?? ""));
  // そのまま 1 回分と合う出金・明細は、足す組には使わない
  const usedUnits = new Set<string>();
  const usedWithdrawals = new Set<string>();
  for (const t of candidates) {
    const single = findSingleEvidence({ date: t.date, amount: Number(t.amount) }, allUnits);
    if (single?.importId) {
      usedUnits.add(single.importId);
      usedWithdrawals.add(t.id);
    }
  }
  const freeUnits = allUnits.filter((u) => !usedUnits.has(u.importId));
  for (const t of candidates) {
    if (usedWithdrawals.has(t.id)) continue;
    const combined = findCombinedEvidence({ date: t.date, amount: Number(t.amount) }, freeUnits);
    if (!combined?.parts) continue;
    for (const part of combined.parts) {
      const current = out.get(part.importId);
      if (!current || current.match) continue;
      out.set(part.importId, {
        ...current,
        match: {
          tx: t,
          accountName: bankName.get(t.bank_account_id) ?? "",
          basis: "combined",
          others: combined.parts.filter((p) => p.importId !== part.importId).map((p) => p.cardAccountName),
        },
      });
    }
  }
  return out;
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
