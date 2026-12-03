/**
 * 領収書の日付の確かめ直し。
 *
 * AI 読み取りが返す日付は、年を読み違えることがある (実際にあった例):
 *   - 「26年04月14日」「26.5.12」(西暦の下 2 桁) → 平成 26 年と解釈して 2014 年
 *   - 「令和8年6月18日」→ 2024 年 (正しくは 2026 年)
 *   - 本文は「2026/05/05」なのに 2020 年
 * 年がずれた仕訳は、その年の集計から黙って消える (誰も 2014 年の帳簿は開かない)。
 *
 * 守りは 2 つ:
 *   1. 「領収書の日付は、写真を撮った日より後にはならない」「何年も前にもならない」という
 *      あり得る範囲で確かめる (基準日 = 撮影日。無ければ取り込んだ日)
 *   2. 範囲から外れていて、本文に「同じ月日で、範囲に入る年」の日付が書かれていれば、
 *      その日付に直す。本文に根拠が無い時は直さず、要確認にする
 *      (本当に古い書類を、勝手に今年の日付へ書き換えないため)
 */

import { addDaysToDateString, toLocalDateString } from "@/lib/date-utils";

/** 基準日 (撮影日) よりどれだけ古い日付まで「あり得る」とするか。
 *  申告前にまとめて撮る人は、前年 1 月の領収書を 3 月に撮る (約 440 日) ので、それより少し長く。 */
export const RECEIPT_DATE_MAX_AGE_DAYS = 460;
/** 基準日より後でも許す日数 (端末の時計やタイムゾーンのずれの分) */
export const RECEIPT_DATE_FUTURE_TOLERANCE_DAYS = 1;
/** 本文に根拠が無い時に「年だけ直した日付」を提案してよい範囲 (基準日の何日前までか) */
const SUGGEST_WITHIN_DAYS = 120;

export interface DateCandidate {
  /** YYYY-MM-DD */
  date: string;
  /** western = 西暦 4 桁 / era = 和暦 (令和・平成・昭和) / two-digit = 年が 2 桁 */
  kind: "western" | "era" | "two-digit";
  /** 本文に書かれていた文字列 */
  raw: string;
}

function toDateString(y: number, m: number, d: number): string | null {
  if (!Number.isInteger(y) || y < 1950 || y > 2100) return null;
  if (m < 1 || m > 12 || d < 1 || d > 31) return null;
  const dt = new Date(y, m - 1, d);
  if (dt.getFullYear() !== y || dt.getMonth() !== m - 1 || dt.getDate() !== d) return null;
  return toLocalDateString(dt);
}

const ERA_BASE: Record<string, number> = {
  令和: 2018,
  r: 2018,
  平成: 1988,
  h: 1988,
  昭和: 1925,
  s: 1925,
};

/**
 * 本文から日付らしい文字列を拾って、西暦の日付に直す。
 *
 * 後読み (?<!…) は古い WKWebView (macOS 11〜12) で構文エラーになるので、
 * 「直前が数字・英字でない」は先頭のキャプチャ ((^|[^…])) で確かめる。
 */
export function extractDateCandidates(rawText: string | null | undefined): DateCandidate[] {
  if (!rawText) return [];
  const text = rawText.normalize("NFKC");
  const out: DateCandidate[] = [];
  const seen = new Set<string>();
  const push = (date: string | null, kind: DateCandidate["kind"], raw: string) => {
    if (!date) return;
    const key = `${kind}:${date}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ date, kind, raw: raw.trim() });
  };

  // 西暦 4 桁: 2026年4月14日 / 2026/04/14 / 2026.4.14 / 2026-04-14
  const western =
    /(^|[^\d])((?:19|20)\d{2})\s*[年/.\-]\s*(\d{1,2})\s*[月/.\-]\s*(\d{1,2})(?!\d)(?:\s*日)?/g;
  for (let m = western.exec(text); m; m = western.exec(text)) {
    push(toDateString(Number(m[2]), Number(m[3]), Number(m[4])), "western", m[0].slice(m[1].length));
  }

  // 和暦: 令和8年6月18日 / R8.6.18 / R 8. 6.18 / 平成30年1月5日 / H30.1.5 (元年にも対応)
  const era =
    /(^|[^a-z])(令和|平成|昭和|r|h|s)\s*\.?\s*(\d{1,2}|元)\s*[年/.\-]\s*(\d{1,2})\s*[月/.\-]\s*(\d{1,2})(?!\d)(?:\s*日)?/gi;
  for (let m = era.exec(text); m; m = era.exec(text)) {
    const base = ERA_BASE[m[2].toLowerCase()];
    const n = m[3] === "元" ? 1 : Number(m[3]);
    if (base === undefined || n < 1) continue;
    push(toDateString(base + n, Number(m[4]), Number(m[5])), "era", m[0].slice(m[1].length));
  }

  // 年が 2 桁: 26年04月14日 / 26.5.12 / 26/05/12 → 20YY 年。
  // 区切りが「-」のものは電話番号・番地と区別できないので拾わない。
  // 直前が数字 (西暦 4 桁の後半)・英字 (R26 など)・元号の時は別のパターンの一部なので除く。
  const twoDigit =
    /(^|[^\da-z.\/\-])(\d{2})\s*(年|[/.])\s*(\d{1,2})\s*(月|[/.])\s*(\d{1,2})(?![\d.\/\-])(?:\s*日)?/gi;
  for (let m = twoDigit.exec(text); m; m = twoDigit.exec(text)) {
    const before = text.slice(Math.max(0, m.index - 2), m.index + m[1].length);
    if (/(令和|平成|昭和)\s*$/.test(before)) continue;
    // 「年…月」か「/…/」「.….」のように、区切りの種類が揃っているものだけ
    const sep1 = m[3];
    const sep2 = m[5];
    const kanji = sep1 === "年" && sep2 === "月";
    const same = sep1 === sep2 && (sep1 === "/" || sep1 === ".");
    if (!kanji && !same) continue;
    push(toDateString(2000 + Number(m[2]), Number(m[4]), Number(m[6])), "two-digit", m[0].slice(m[1].length));
  }

  return out;
}

export type DateSuspicion =
  /** 基準日 (撮影日) より後の日付 */
  | "after_reference"
  /** 基準日より何年も前の日付 */
  | "too_old"
  /** 日付はあり得る範囲だが、本文には別の年の同じ月日が書かれている */
  | "text_mismatch";

export type DateVerdict =
  | { status: "ok"; date: string }
  /** 本文に根拠があるので直した (直した後の日付が date) */
  | { status: "corrected"; date: string; original: string; evidence: string }
  /** 怪しいが、直す根拠が足りない。date は元のまま。suggestion は直すならこの日付、という候補 */
  | {
      status: "suspicious";
      date: string;
      reason: DateSuspicion;
      suggestion: string | null;
      evidence: string | null;
    }
  | { status: "unreadable"; date: null };

function daysBetween(from: string, to: string): number {
  const a = /^(\d{4})-(\d{2})-(\d{2})$/.exec(from);
  const b = /^(\d{4})-(\d{2})-(\d{2})$/.exec(to);
  if (!a || !b) return NaN;
  const ua = Date.UTC(Number(a[1]), Number(a[2]) - 1, Number(a[3]));
  const ub = Date.UTC(Number(b[1]), Number(b[2]) - 1, Number(b[3]));
  return Math.round((ub - ua) / 86_400_000);
}

/** date が基準日から見てあり得る範囲か。外れていれば理由を返す。 */
export function dateRangeProblem(
  date: string,
  referenceDate: string,
  maxAgeDays: number = RECEIPT_DATE_MAX_AGE_DAYS,
): "after_reference" | "too_old" | null {
  const age = daysBetween(date, referenceDate); // 正 = 基準日より前
  if (Number.isNaN(age)) return null;
  if (age < -RECEIPT_DATE_FUTURE_TOLERANCE_DAYS) return "after_reference";
  if (age > maxAgeDays) return "too_old";
  return null;
}

/** 月日はそのままに、年だけを基準日に合わせた日付 (基準日以前でいちばん近いもの)。 */
function sameMonthDayNear(date: string, referenceDate: string): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  const r = /^(\d{4})-/.exec(referenceDate);
  if (!m || !r) return null;
  const limit = addDaysToDateString(referenceDate, RECEIPT_DATE_FUTURE_TOLERANCE_DAYS);
  for (const year of [Number(r[1]), Number(r[1]) - 1]) {
    const candidate = toDateString(year, Number(m[2]), Number(m[3]));
    if (candidate && candidate <= limit) return candidate;
  }
  return null;
}

/**
 * AI が読んだ日付を、基準日 (撮影日) と本文に照らして確かめる。
 *
 * @param input.aiDate 正規化済みの日付 (YYYY-MM-DD)。読めなかった時は null
 * @param input.rawText 領収書の本文 (AI の書き起こし・端末内 OCR のテキスト)
 * @param input.referenceDate 撮影日 (無ければ取り込んだ日)。領収書の日付はこの日以前のはず
 * @param input.maxAgeDays 基準日より何日前までを「あり得る」とするか (既定 460 日)。
 *   基準日が撮影日でない時 (ファイルで取り込んだ古い書類など) は、長くして使う
 * @param input.referenceKind 基準日が撮影日 ("taken"、既定) か、取り込んだ日 ("imported") か。
 *   取り込んだ日の時は、本文に候補があっても直さず (corrected を返さず)、候補つきの要確認にする。
 *   取り込んだ日は書類の日付から何年も離れることがあるので、「26年4月14日」が平成 26 年の
 *   古い書類なのか、2026 年の読み違いなのかを決められない
 */
export function checkReceiptDate(input: {
  aiDate: string | null;
  rawText?: string | null;
  referenceDate: string;
  maxAgeDays?: number;
  referenceKind?: "taken" | "imported";
}): DateVerdict {
  const { aiDate, referenceDate } = input;
  const maxAge = input.maxAgeDays ?? RECEIPT_DATE_MAX_AGE_DAYS;
  const canCorrect = (input.referenceKind ?? "taken") === "taken";
  if (!aiDate || !/^\d{4}-\d{2}-\d{2}$/.test(aiDate)) return { status: "unreadable", date: null };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(referenceDate)) return { status: "ok", date: aiDate };

  const monthDay = aiDate.slice(5);
  const sameDay = extractDateCandidates(input.rawText).filter((c) => c.date.slice(5) === monthDay);
  const problem = dateRangeProblem(aiDate, referenceDate, maxAge);
  // 本文に、AI の日付そのものが書かれている (= 年の読み違いではない)
  const confirmedByText = sameDay.some((c) => c.date === aiDate);
  // 本文にある「同じ月日で、あり得る範囲に入る別の年」の日付
  const alternatives = new Map<string, DateCandidate>();
  for (const c of sameDay) {
    if (c.date !== aiDate && !dateRangeProblem(c.date, referenceDate, maxAge) && !alternatives.has(c.date)) {
      alternatives.set(c.date, c);
    }
  }

  if (!problem) {
    // あり得る日付。本文が別の年を指していて、AI の年を裏付ける記載も無い時だけ要確認にする
    if (!confirmedByText && alternatives.size > 0) {
      const alt = nearestTo(referenceDate, [...alternatives.values()]);
      return {
        status: "suspicious",
        date: aiDate,
        reason: "text_mismatch",
        suggestion: alt.date,
        evidence: alt.raw,
      };
    }
    return { status: "ok", date: aiDate };
  }

  // あり得ない日付。本文に候補が 1 つだけあれば、それに直す (基準日が撮影日の時だけ)
  if (!confirmedByText && alternatives.size === 1 && canCorrect) {
    const alt = [...alternatives.values()][0];
    return { status: "corrected", date: alt.date, original: aiDate, evidence: alt.raw };
  }
  if (!confirmedByText && alternatives.size >= 1) {
    const alt = nearestTo(referenceDate, [...alternatives.values()]);
    return { status: "suspicious", date: aiDate, reason: problem, suggestion: alt.date, evidence: alt.raw };
  }

  // 本文に根拠が無い (または本文にもその古い日付が書いてある)。直さずに要確認。
  // 年だけ直すと基準日の直前になる時は、候補として添える (採用するかは利用者が決める)
  const shifted = confirmedByText ? null : sameMonthDayNear(aiDate, referenceDate);
  const suggestion =
    shifted && shifted !== aiDate && daysBetween(shifted, referenceDate) <= SUGGEST_WITHIN_DAYS
      ? shifted
      : null;
  return { status: "suspicious", date: aiDate, reason: problem, suggestion, evidence: null };
}

function nearestTo(referenceDate: string, candidates: DateCandidate[]): DateCandidate {
  let best = candidates[0];
  for (const c of candidates) {
    if (Math.abs(daysBetween(c.date, referenceDate)) < Math.abs(daysBetween(best.date, referenceDate))) {
      best = c;
    }
  }
  return best;
}

/** タイムスタンプ (ISO / SQLite 形式どちらも) → ローカル日付。読めなければ null。 */
export function localDateOfTimestamp(timestamp: string | null | undefined): string | null {
  if (!timestamp) return null;
  const iso = timestamp.includes("T")
    ? timestamp
    : timestamp.replace(" ", "T") + (timestamp.endsWith("Z") ? "" : "Z");
  const d = new Date(iso);
  return isNaN(d.getTime()) ? null : toLocalDateString(d);
}

/**
 * 写真の撮影日時 → ローカル日付。撮影日として使えない時は null。
 *
 * 撮影日時の無い写真は、取り込む時に 1970-01-01 (0 秒) で記録される。写真アプリが日時を持たない時の
 * 既定値 2001-01-01 も含め、それらを基準日にすると全部の日付が「撮影日より後」になるので、
 * 撮影日が分からないものとして扱う。
 */
export function captureDateOfTimestamp(timestamp: string | null | undefined): string | null {
  const date = localDateOfTimestamp(timestamp);
  return date && date >= "2001-01-03" ? date : null;
}

/**
 * 要確認の理由を、利用者向けの短い文にする。
 * @param maxAgeDays 「古すぎる」とした基準の日数 (既定は撮影日からの 460 日)
 */
export function describeDateSuspicion(
  reason: DateSuspicion,
  referenceLabel = "撮影日",
  maxAgeDays: number = RECEIPT_DATE_MAX_AGE_DAYS,
): string {
  switch (reason) {
    case "after_reference":
      return `${referenceLabel}より後の日付です`;
    case "too_old":
      return `${referenceLabel}より ${Math.floor(maxAgeDays / 365)} 年以上前の日付です`;
    case "text_mismatch":
      return "本文には別の年の日付が書かれています";
  }
}
