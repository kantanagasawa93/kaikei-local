/**
 * 明細 (銀行・カードの CSV) を取り込む前の検算 (Round 41)。
 *
 * CSV の読み方は、銀行・カードごとに列の名前も並びも違う (bank-csv.ts)。読み方が合っているかを、CSV そのものの数字で
 * 確かめて、取り込む前の画面に出す:
 *   - 銀行: 残高の列がある時は、「前の行の残高 ± その行の入出金 = その行の残高」が全部の行で成り立つかを見る。
 *     入金と出金を取り違えて読んだ・途中の行を読めなかった、のどちらも、これで分かる
 *   - カード: 明細に合計の行がある時は、読み取った合計と比べる
 *
 * ここは純関数だけ (DB も画面も触らない)。
 */

import type { ParsedTransaction } from "@/lib/csv-import";

type Row = Pick<ParsedTransaction, "date" | "description" | "amount" | "is_income" | "balance_after">;

export interface BalanceCheck {
  /** 残高のある行どうしを比べた回数 (残高のある行が 2 行に満たない時は、検算そのものが無い = null) */
  compared: number;
  /** 行の並び: 古い順 (asc)・新しい順 (desc)。1 つも合わなかった時は null */
  order: "asc" | "desc" | null;
  /** 残高の動きと入出金が合わなかった所の数 (0 なら、全部の行で合った) */
  mismatches: number;
  /** 最初に合わなかった行 */
  firstMismatch: Pick<Row, "date" | "description" | "amount" | "is_income"> | null;
  /**
   * 残高の動きが、全部の行で入出金と逆 (入金と出金を取り違えて読んでいる)。
   * 比べた所が 2 つ以上あって、どの並びでも「そのままでは合わず、逆にすると全部合う」時だけ true
   */
  reversed: boolean;
}

/**
 * 残高の列で、入出金の読み方を検算する (純関数)。
 * 残高の無い行 (空欄) は、次に残高のある行までの入出金をまとめて比べる。
 */
export function checkBalances(rows: readonly Row[]): BalanceCheck | null {
  const withBalance: number[] = [];
  rows.forEach((r, i) => {
    if (r.balance_after !== null && r.balance_after !== undefined) withBalance.push(i);
  });
  if (withBalance.length < 2) return null;

  /** prefix[i] = 0〜i-1 行目の入出金 (入金は +・出金は −) の合計 */
  const prefix: number[] = [0];
  for (const r of rows) prefix.push(prefix[prefix.length - 1] + (r.is_income ? r.amount : -r.amount));
  /** from〜to 行目 (両端を含む) の合計 */
  const sum = (from: number, to: number) => prefix[to + 1] - prefix[from];

  const modes = {
    asc: { ok: 0, firstBad: -1 },
    desc: { ok: 0, firstBad: -1 },
    ascReversed: { ok: 0, firstBad: -1 },
    descReversed: { ok: 0, firstBad: -1 },
  };
  const mark = (mode: { ok: number; firstBad: number }, good: boolean, row: number) => {
    if (good) mode.ok += 1;
    else if (mode.firstBad < 0) mode.firstBad = row;
  };
  for (let n = 1; n < withBalance.length; n++) {
    const a = withBalance[n - 1];
    const b = withBalance[n];
    const diff = (rows[b].balance_after as number) - (rows[a].balance_after as number);
    // 古い順: a の残高に、a の次〜b の入出金を足すと b の残高
    const later = sum(a + 1, b);
    // 新しい順: b の残高に、a〜b の手前の入出金を足すと a の残高
    const earlier = sum(a, b - 1);
    mark(modes.asc, diff === later, b);
    mark(modes.desc, -diff === earlier, a);
    mark(modes.ascReversed, diff === -later, b);
    mark(modes.descReversed, -diff === -earlier, a);
  }

  const compared = withBalance.length - 1;
  const pick = (r: Row) => ({ date: r.date, description: r.description, amount: r.amount, is_income: r.is_income });
  if (modes.asc.ok === compared) return { compared, order: "asc", mismatches: 0, firstMismatch: null, reversed: false };
  if (modes.desc.ok === compared) return { compared, order: "desc", mismatches: 0, firstMismatch: null, reversed: false };
  if (compared >= 2 && modes.ascReversed.ok === compared) {
    return { compared, order: "asc", mismatches: 0, firstMismatch: null, reversed: true };
  }
  if (compared >= 2 && modes.descReversed.ok === compared) {
    return { compared, order: "desc", mismatches: 0, firstMismatch: null, reversed: true };
  }
  const best = modes.asc.ok >= modes.desc.ok ? ("asc" as const) : ("desc" as const);
  const mode = modes[best];
  return {
    compared,
    order: mode.ok > 0 ? best : null,
    mismatches: compared - mode.ok,
    firstMismatch: mode.firstBad >= 0 ? pick(rows[mode.firstBad]) : null,
    reversed: false,
  };
}

/** 入金と出金を入れ替える (残高の検算で、全部の行が逆だと分かった時) */
export function reverseDirections<T extends Pick<ParsedTransaction, "is_income">>(rows: readonly T[]): T[] {
  return rows.map((r) => ({ ...r, is_income: !r.is_income }));
}

export interface StatementSummary {
  count: number;
  /** 出金 (カードは利用) の件数と合計 */
  outCount: number;
  totalOut: number;
  /** 入金 (カードは返金) の件数と合計 */
  inCount: number;
  totalIn: number;
  /** 明細の日付の範囲 */
  dateFrom: string | null;
  dateTo: string | null;
  /** 今日より先の日付の明細の数 (年の読み違い・日付の列の取り違えを疑う) */
  futureCount: number;
}

/** 読み取った明細の件数・合計・期間 (純関数)。today は YYYY-MM-DD */
export function summarizeStatement(rows: readonly Row[], today: string): StatementSummary {
  const s: StatementSummary = {
    count: rows.length,
    outCount: 0,
    totalOut: 0,
    inCount: 0,
    totalIn: 0,
    dateFrom: null,
    dateTo: null,
    futureCount: 0,
  };
  for (const r of rows) {
    if (r.is_income) {
      s.inCount += 1;
      s.totalIn += r.amount;
    } else {
      s.outCount += 1;
      s.totalOut += r.amount;
    }
    if (s.dateFrom === null || r.date < s.dateFrom) s.dateFrom = r.date;
    if (s.dateTo === null || r.date > s.dateTo) s.dateTo = r.date;
    if (r.date > today) s.futureCount += 1;
  }
  return s;
}

export type CheckLevel = "ok" | "info" | "warn";
export interface CheckNote {
  level: CheckLevel;
  text: string;
}

const yen = (n: number) => `${n.toLocaleString("ja-JP")} 円`;

/** 検算に使う、読み取りの結果 (bank-csv.ts の CsvDetectionResult から要る所だけ) */
export interface StatementReading {
  category: "bank" | "card" | null;
  /** 日付・金額・摘要を読めずに取り込まなかった行 */
  skippedRows: number;
  /** 銀行: 残高の検算 (取り違えを直す前の結果) */
  balance: BalanceCheck | null;
  /** 銀行: 入金と出金を、残高の動きに合わせて入れ替えた */
  directionFixed: boolean;
  /** 銀行: 直前の行の内訳として外した行 */
  breakdownRows: number;
  /** カード: この明細で請求される額 (分からない時は null) と、その出所 */
  statementTotal: number | null;
  totalSource: "stated" | "derived" | null;
  /** カード: 行ごとの「この明細で請求される額」の合計 (その列がある明細だけ) */
  billedSum: number | null;
  /** カード: カード会社への支払い (引き落とし) の行として、明細から外した行の数 */
  paymentRows: number;
  /** カード: 日付の無い、金額のある行 (取り込まない) */
  undatedRows: readonly { description: string; amount: number }[];
  /** 別の見出しの後にあって、取り込まなかった行 */
  otherSectionRows: number;
  /** 列の名前から判別して読んだ (銀行・カードを決められなかった) */
  fallback: boolean;
}

/**
 * 取り込む前に見せる検算の結果 (純関数)。
 *   ok   — 数字で確かめられた
 *   info — 確かめる手段が無い・読み方を知らせる
 *   warn — 合わない所がある (取り込む前に、通帳・明細と見比べてもらう)
 */
export function statementCheckNotes(reading: StatementReading, summary: StatementSummary): CheckNote[] {
  const notes: CheckNote[] = [];
  if (summary.count === 0) return notes;
  const isCard = reading.category === "card";

  if (reading.skippedRows > 0) {
    notes.push({
      level: "warn",
      text: `日付か金額を読めなかった行が ${reading.skippedRows} 行あります (取り込みません)。CSV のその行を確かめてください。`,
    });
  }

  if (!isCard) {
    const b = reading.balance;
    if (!b) {
      notes.push({
        level: "info",
        text: "この CSV には残高の列が無い (か読めない) ので、入金・出金の向きを検算できません。下の一覧の向きと金額を、通帳と見比べてください。",
      });
    } else if (reading.directionFixed) {
      notes.push({
        level: "warn",
        text: "入金と出金が逆に読めたので、残高の動きに合わせて入れ替えました。下の一覧の向きを、通帳と見比べてください。",
      });
    } else if (b.mismatches === 0) {
      notes.push({
        level: "ok",
        text: `残高の列で検算しました: 入金・出金と残高の動きが、全部の行で合っています (${b.order === "desc" ? "新しい順" : "古い順"}の明細)。`,
      });
    } else {
      const first = b.firstMismatch;
      notes.push({
        level: "warn",
        text:
          `残高の動きと入金・出金が合わない所が ${b.mismatches} か所あります` +
          (first ? ` (最初は ${first.date}「${first.description}」の前後)` : "") +
          "。途中の行が抜けているか、入金・出金や金額の列を取り違えています。通帳と見比べてから取り込んでください。",
      });
    }
    if (reading.breakdownRows > 0) {
      notes.push({
        level: "info",
        text: `直前の行の内訳 (利子と税金など) の ${reading.breakdownRows} 行は取り込みません (直前の行の額に含まれています)。`,
      });
    }
  } else {
    const undatedTotal = reading.undatedRows.reduce((a, r) => a + r.amount, 0);
    /** 取り込む利用の合計 (利用 − 返金) */
    const usage = summary.totalOut - summary.totalIn;
    const total = reading.statementTotal;
    if (total !== null && reading.totalSource === "stated") {
      if (reading.billedSum !== null) {
        if (reading.billedSum === total) {
          notes.push({
            level: "ok",
            text: `明細に書かれた今回の請求額 (${yen(total)}) と、行ごとの支払額の合計が合っています。`,
          });
        } else {
          notes.push({
            level: "warn",
            text: `明細に書かれた今回の請求額は ${yen(total)}、行ごとの支払額の合計は ${yen(reading.billedSum)}です (差 ${yen(
              Math.abs(reading.billedSum - total),
            )})。読めなかった行が無いかを、明細と見比べてください。`,
          });
        }
      } else if (usage + undatedTotal === total) {
        notes.push({ level: "ok", text: `明細に書かれた今回の請求額 (${yen(total)}) と、読み取った利用の合計が合っています。` });
      }
    }
    if (total !== null && usage !== total && !(reading.totalSource === "stated" && reading.billedSum !== null && reading.billedSum !== total)) {
      notes.push({
        level: "info",
        text: `今回の請求額は ${yen(total)}、取り込む利用の合計は ${yen(usage)}です。分割・リボ払い、前の月からの繰り越し、日付の無い調整の行があると違ってきます (経費にするのは、利用した額です)。`,
      });
    }
    if (reading.undatedRows.length > 0) {
      const names = reading.undatedRows.slice(0, 3).map((r) => `「${r.description}」`).join("");
      notes.push({
        level: "info",
        text: `日付の無い行 ${reading.undatedRows.length} 件 (計 ${yen(undatedTotal)}) は取り込みません: ${names}${
          reading.undatedRows.length > 3 ? " ほか" : ""
        }。経費の増減になるものは、仕訳帳で入れてください。`,
      });
    }
    if (reading.paymentRows > 0) {
      notes.push({
        level: "info",
        text: `カード会社への支払い (前回の引き落とし) の行 ${reading.paymentRows} 件は、返金ではないので取り込みません (引き落としは、銀行の明細の側で仕訳します)。`,
      });
    }
  }

  if (reading.otherSectionRows > 0) {
    notes.push({
      level: "info",
      text: `別の見出しの後にある ${reading.otherSectionRows} 行 (分割・ボーナス払いの明細など) は、列の並びが違うので取り込みません。`,
    });
  }

  if (summary.futureCount > 0) {
    notes.push({
      level: "warn",
      text: `今日より先の日付の明細が ${summary.futureCount} 件あります。年・月日の読み方が合っているかを確かめてください。`,
    });
  }

  if (reading.fallback) {
    notes.push({
      level: "info",
      text: "銀行・カードの種類は決められなかったので、列の名前から読みました。",
    });
  }
  return notes;
}
