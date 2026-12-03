import { describe, it, expect } from "vitest";
import {
  RECEIPT_DATE_MAX_AGE_DAYS,
  captureDateOfTimestamp,
  checkReceiptDate,
  dateRangeProblem,
  describeDateSuspicion,
  extractDateCandidates,
  localDateOfTimestamp,
} from "@/lib/receipt-date";
import { toLocalDateString } from "@/lib/date-utils";

const dates = (text: string) => extractDateCandidates(text).map((c) => `${c.kind}:${c.date}`);

describe("extractDateCandidates — 本文から日付を拾う", () => {
  it("西暦 4 桁", () => {
    expect(dates("2026年4月14日 18:40")).toEqual(["western:2026-04-14"]);
    expect(dates("お買上日 2026/05/05")).toEqual(["western:2026-05-05"]);
    expect(dates("2026.11.2 / 2026-11-03")).toEqual(["western:2026-11-02", "western:2026-11-03"]);
    expect(dates("２０２６年　４月　５日")).toEqual(["western:2026-04-05"]); // 全角・空白入り
  });

  it("和暦は西暦に直す (令和N年 = 2018 + N)", () => {
    expect(dates("令和8年6月18日")).toEqual(["era:2026-06-18"]);
    expect(dates("R8.6.18")).toEqual(["era:2026-06-18"]);
    expect(dates("R 7. 1. 1 〜 R 7. 12. 31")).toEqual(["era:2025-01-01", "era:2025-12-31"]);
    expect(dates("令和元年5月1日")).toEqual(["era:2019-05-01"]);
    expect(dates("平成30年1月5日 / H30.1.5")).toEqual(["era:2018-01-05"]);
    expect(dates("㋿8年6月18日")).toEqual(["era:2026-06-18"]); // 合字の「令和」
  });

  it("年が 2 桁の時は西暦の下 2 桁として読む (平成とは読まない)", () => {
    expect(dates("26年04月14日")).toEqual(["two-digit:2026-04-14"]);
    expect(dates(" 26.5.12 ")).toEqual(["two-digit:2026-05-12"]);
    expect(dates("26/05/12 10:30")).toEqual(["two-digit:2026-05-12"]);
    expect(dates("26年 9月15日")).toEqual(["two-digit:2026-09-15"]);
  });

  it("西暦 4 桁や和暦の一部を、2 桁の年として二重に拾わない", () => {
    expect(dates("2026/05/05")).toEqual(["western:2026-05-05"]);
    expect(dates("令和08年06月18日")).toEqual(["era:2026-06-18"]);
    // 「R26」は和暦として読む (令和 26 年 = 2044 年)。2 桁の西暦 (2026 年) としては拾わない
    expect(dates("R26.5.12")).toEqual(["era:2044-05-12"]);
  });

  it("電話番号・番地・金額・あり得ない日付は拾わない", () => {
    expect(dates("TEL 03-12-10 / 0968-34-25 / 千代田1-1-1")).toEqual([]);
    expect(dates("3-12-10")).toEqual([]);
    expect(dates("26.13.40")).toEqual([]);
    expect(dates("26年2月30日")).toEqual([]);
    expect(dates("¥1,280 小計 1.610")).toEqual([]);
    expect(dates("26/5.12")).toEqual([]); // 区切りが揃っていない
    expect(dates("")).toEqual([]);
    expect(extractDateCandidates(null)).toEqual([]);
  });
});

describe("dateRangeProblem — 撮影日から見てあり得る日付か", () => {
  it("撮影日以前で、1 年少し前までなら問題なし", () => {
    expect(dateRangeProblem("2026-04-14", "2026-04-14")).toBeNull();
    expect(dateRangeProblem("2026-04-15", "2026-04-14")).toBeNull(); // 時計のずれ 1 日は許す
    expect(dateRangeProblem("2025-01-10", "2026-03-10")).toBeNull(); // 申告前にまとめて撮る
  });
  it("撮影日より後・何年も前は問題あり", () => {
    expect(dateRangeProblem("2026-04-16", "2026-04-14")).toBe("after_reference");
    expect(dateRangeProblem("2014-04-14", "2026-04-14")).toBe("too_old");
    expect(RECEIPT_DATE_MAX_AGE_DAYS).toBeGreaterThanOrEqual(440);
  });
});

describe("checkReceiptDate — 実際にあった読み違い", () => {
  it("「26年04月14日」を 2014 年と読んだ → 本文を根拠に 2026 年へ直す", () => {
    expect(
      checkReceiptDate({ aiDate: "2014-04-14", rawText: "テスト商店\n26年04月14日 12:01", referenceDate: "2026-04-14" }),
    ).toEqual({ status: "corrected", date: "2026-04-14", original: "2014-04-14", evidence: "26年04月14日" });
    expect(
      checkReceiptDate({ aiDate: "2014-05-12", rawText: "R 7. 1. 1 R 7. 12. 31  26.5.12", referenceDate: "2026-05-12" }),
    ).toMatchObject({ status: "corrected", date: "2026-05-12" });
  });

  it("「令和8年6月18日」を 2024 年に変換した → 2026 年へ直す", () => {
    expect(
      checkReceiptDate({ aiDate: "2024-06-18", rawText: "令和8年6月18日", referenceDate: "2026-06-18" }),
    ).toMatchObject({ status: "corrected", date: "2026-06-18", original: "2024-06-18" });
  });

  it("本文は 2026/05/05 なのに 2020 年と読んだ → 直す", () => {
    expect(
      checkReceiptDate({ aiDate: "2020-05-05", rawText: "お買上日 2026/05/05", referenceDate: "2026-05-05" }),
    ).toMatchObject({ status: "corrected", date: "2026-05-05" });
  });

  it("本文にも古い年が書いてある時は直さない (本当に古い書類かもしれない) → 要確認", () => {
    expect(
      checkReceiptDate({ aiDate: "2023-05-17", rawText: "R5年5月17日", referenceDate: "2026-05-07" }),
    ).toEqual({ status: "suspicious", date: "2023-05-17", reason: "too_old", suggestion: null, evidence: null });
    expect(
      checkReceiptDate({ aiDate: "2023-08-01", rawText: "2023年08月01日", referenceDate: "2026-08-03" }),
    ).toMatchObject({ status: "suspicious", date: "2023-08-01", suggestion: null });
  });

  it("本文に根拠が無い時は直さず、年だけ直した日付を候補として添える", () => {
    // 本文の年は「28」(2028 年 = 撮影日より後) で根拠にならない
    expect(
      checkReceiptDate({ aiDate: "2016-11-02", rawText: "28年11月2日", referenceDate: "2026-11-21" }),
    ).toEqual({ status: "suspicious", date: "2016-11-02", reason: "too_old", suggestion: "2026-11-02", evidence: null });
    // 本文なし
    expect(
      checkReceiptDate({ aiDate: "2014-09-15", rawText: null, referenceDate: "2026-09-20" }),
    ).toMatchObject({ status: "suspicious", suggestion: "2026-09-15" });
    // 年を直しても撮影日の直前にならない時は、候補を出さない
    expect(
      checkReceiptDate({ aiDate: "2023-07-26", rawText: "", referenceDate: "2026-05-15" }),
    ).toMatchObject({ status: "suspicious", reason: "too_old", suggestion: null });
  });

  it("撮影日より後の日付は要確認 (有効期限などを拾った可能性)", () => {
    expect(
      checkReceiptDate({ aiDate: "2027-02-01", rawText: "令和9年2月1日 まで有効", referenceDate: "2026-06-18" }),
    ).toMatchObject({ status: "suspicious", date: "2027-02-01", reason: "after_reference", suggestion: null });
    // 年またぎ: 1 月に撮った 12 月の領収書を「今年の 12 月」と読んだ → 去年の 12 月を候補に
    expect(
      checkReceiptDate({ aiDate: "2026-12-28", rawText: "", referenceDate: "2026-01-05" }),
    ).toMatchObject({ status: "suspicious", reason: "after_reference", suggestion: "2025-12-28" });
  });

  it("本文に候補が複数ある時は直さず、撮影日に近い方を候補にする", () => {
    const v = checkReceiptDate({
      aiDate: "2014-03-10",
      rawText: "2025/03/10 発行 … 2026/03/10 再発行",
      referenceDate: "2026-03-12",
    });
    expect(v).toMatchObject({ status: "suspicious", date: "2014-03-10", reason: "too_old", suggestion: "2026-03-10" });
  });
});

describe("checkReceiptDate — 正しい日付を壊さない", () => {
  it("あり得る日付はそのまま", () => {
    expect(checkReceiptDate({ aiDate: "2026-03-09", rawText: "2026年3月9日", referenceDate: "2026-03-10" })).toEqual({
      status: "ok",
      date: "2026-03-09",
    });
    expect(checkReceiptDate({ aiDate: "2026-03-09", rawText: null, referenceDate: "2026-03-10" })).toEqual({
      status: "ok",
      date: "2026-03-09",
    });
  });

  it("去年の領収書を今年撮っただけなら、直さない", () => {
    expect(
      checkReceiptDate({ aiDate: "2025-11-02", rawText: "2025年11月2日", referenceDate: "2026-11-21" }),
    ).toEqual({ status: "ok", date: "2025-11-02" });
    // 本文に年の記載が無くても、あり得る範囲なら AI の日付を信じる
    expect(
      checkReceiptDate({ aiDate: "2025-11-02", rawText: "11月2日", referenceDate: "2026-11-21" }),
    ).toEqual({ status: "ok", date: "2025-11-02" });
  });

  it("あり得る日付でも、本文が別の年を指していて裏付けが無ければ要確認 (勝手には直さない)", () => {
    expect(
      checkReceiptDate({ aiDate: "2025-11-02", rawText: "26年11月2日", referenceDate: "2026-11-21" }),
    ).toEqual({
      status: "suspicious",
      date: "2025-11-02",
      reason: "text_mismatch",
      suggestion: "2026-11-02",
      evidence: "26年11月2日",
    });
  });

  it("別の月日の日付が本文にあっても、根拠にしない", () => {
    expect(
      checkReceiptDate({ aiDate: "2014-04-14", rawText: "有効期限 2026/12/31", referenceDate: "2026-04-14" }),
    ).toMatchObject({ status: "suspicious", date: "2014-04-14", suggestion: "2026-04-14", evidence: null });
  });

  it("読めなかった日付・形式の違う基準日", () => {
    expect(checkReceiptDate({ aiDate: null, rawText: "2026/03/09", referenceDate: "2026-03-10" })).toEqual({
      status: "unreadable",
      date: null,
    });
    expect(checkReceiptDate({ aiDate: "2026-03-09", referenceDate: "" })).toEqual({ status: "ok", date: "2026-03-09" });
  });
});

describe("checkReceiptDate — 基準日が撮影日でない時 (取り込んだ日・今日)", () => {
  // 取り込んだ日は、書類の日付から何年も離れることがある。本文の「26年」が 2026 年の読み違いなのか、
  // 平成 26 年の古い書類なのかを決められないので、直さずに候補として見せる。
  const input = {
    aiDate: "2014-04-14",
    rawText: "テスト商店\n26年04月14日 12:01",
    referenceDate: "2026-12-03",
  };

  it("本文に候補が 1 つあっても直さず、候補と根拠を添えて要確認にする", () => {
    // 撮影日が基準なら直す (既定)
    expect(checkReceiptDate(input)).toMatchObject({ status: "corrected", date: "2026-04-14" });
    expect(checkReceiptDate({ ...input, referenceKind: "taken" })).toMatchObject({ status: "corrected" });
    // 取り込んだ日が基準の時は、日付をそのままにして要確認
    expect(checkReceiptDate({ ...input, referenceKind: "imported" })).toEqual({
      status: "suspicious",
      date: "2014-04-14",
      reason: "too_old",
      suggestion: "2026-04-14",
      evidence: "26年04月14日",
    });
  });

  it("基準日より後の日付も、本文に候補があれば候補つきの要確認 (直さない)", () => {
    expect(
      checkReceiptDate({
        aiDate: "2028-11-02",
        rawText: "2026/11/02 領収書",
        referenceDate: "2026-12-03",
        referenceKind: "imported",
      }),
    ).toEqual({
      status: "suspicious",
      date: "2028-11-02",
      reason: "after_reference",
      suggestion: "2026-11-02",
      evidence: "2026/11/02",
    });
  });

  it("あり得る日付・読めない日付の扱いは、撮影日が基準の時と同じ", () => {
    expect(
      checkReceiptDate({ aiDate: "2026-04-14", rawText: input.rawText, referenceDate: "2026-12-03", referenceKind: "imported" }),
    ).toEqual({ status: "ok", date: "2026-04-14" });
    expect(
      checkReceiptDate({ aiDate: null, rawText: input.rawText, referenceDate: "2026-12-03", referenceKind: "imported" }),
    ).toEqual({ status: "unreadable", date: null });
  });

  it("古い書類を取り込む時は、あり得る範囲を広げて使う (7 年分の保存書類)", () => {
    const sevenYears = 7 * 366;
    // 5 年前の日付。本文に手がかりが無ければ疑わない
    expect(
      checkReceiptDate({
        aiDate: "2021-04-14",
        rawText: "領収書 合計 1,100",
        referenceDate: "2026-12-03",
        maxAgeDays: sevenYears,
        referenceKind: "imported",
      }),
    ).toEqual({ status: "ok", date: "2021-04-14" });
    // 本文が別の年を指している時だけ、候補つきで見せる
    expect(
      checkReceiptDate({
        aiDate: "2021-04-14",
        rawText: input.rawText,
        referenceDate: "2026-12-03",
        maxAgeDays: sevenYears,
        referenceKind: "imported",
      }),
    ).toMatchObject({ status: "suspicious", date: "2021-04-14", reason: "text_mismatch", suggestion: "2026-04-14" });
    // 7 年より前は、範囲を広げても要確認
    expect(
      checkReceiptDate({
        aiDate: "2014-04-14",
        rawText: input.rawText,
        referenceDate: "2026-12-03",
        maxAgeDays: sevenYears,
        referenceKind: "imported",
      }),
    ).toMatchObject({ status: "suspicious", date: "2014-04-14", reason: "too_old", suggestion: "2026-04-14" });
  });
});

describe("補助", () => {
  it("localDateOfTimestamp は ISO と SQLite 形式の両方を受ける", () => {
    const iso = "2026-03-10T01:00:00Z";
    expect(localDateOfTimestamp(iso)).toBe(toLocalDateString(new Date(iso)));
    expect(localDateOfTimestamp("2026-03-10 01:00:00")).toBe(toLocalDateString(new Date(iso)));
    expect(localDateOfTimestamp("壊れた値")).toBeNull();
    expect(localDateOfTimestamp(null)).toBeNull();
  });
  it("captureDateOfTimestamp は、撮影日時の無い写真の既定値を撮影日として扱わない", () => {
    // 取り込む時に 0 秒 (1970-01-01) で記録されたもの
    expect(captureDateOfTimestamp("1970-01-01T00:00:00Z")).toBeNull();
    expect(captureDateOfTimestamp("1970-01-01 00:00:00")).toBeNull();
    // 写真アプリが日時を持たない時の既定値 (2001-01-01)。時差で前後の日になっても同じ
    expect(captureDateOfTimestamp("2001-01-01T00:00:00Z")).toBeNull();
    expect(captureDateOfTimestamp("2001-01-01 12:00:00")).toBeNull();
    expect(captureDateOfTimestamp(null)).toBeNull();
    expect(captureDateOfTimestamp("壊れた値")).toBeNull();
    // ふつうの撮影日時はそのままローカル日付に
    const iso = "2026-03-10T01:00:00Z";
    expect(captureDateOfTimestamp(iso)).toBe(toLocalDateString(new Date(iso)));
    expect(captureDateOfTimestamp("2026-03-10 01:00:00")).toBe(toLocalDateString(new Date(iso)));
  });
  it("要確認の理由は利用者向けの文にする", () => {
    expect(describeDateSuspicion("after_reference")).toContain("撮影日より後");
    expect(describeDateSuspicion("too_old", "取り込み日")).toContain("取り込み日");
    expect(describeDateSuspicion("text_mismatch")).toContain("別の年");
  });
  it("「古すぎる」の文は、判定に使った範囲の年数で言う", () => {
    // 撮影日が基準 (460 日) → 1 年以上前
    expect(describeDateSuspicion("too_old")).toBe("撮影日より 1 年以上前の日付です");
    // 取り込んだ日が基準 (7 年分) → 7 年以上前
    expect(describeDateSuspicion("too_old", "取り込み日", 7 * 366)).toBe("取り込み日より 7 年以上前の日付です");
    // ほかの理由の文には年数を入れない
    expect(describeDateSuspicion("after_reference", "取り込み日", 7 * 366)).toBe("取り込み日より後の日付です");
  });
});
