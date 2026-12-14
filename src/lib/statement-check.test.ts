import { describe, it, expect } from "vitest";
import {
  checkBalances,
  reverseDirections,
  statementCheckNotes,
  summarizeStatement,
  type StatementReading,
} from "@/lib/statement-check";

/** [日付, 入出金 (入金は +)・残高] から明細の行を作る */
function rows(list: [string, number, number | null][]) {
  return list.map(([date, signed, balance], i) => ({
    date,
    description: `架空の取引 ${i + 1}`,
    amount: Math.abs(signed),
    is_income: signed > 0,
    balance_after: balance,
  }));
}

describe("残高の列で、入出金の読み方を検算する", () => {
  it("古い順の明細: 前の行の残高 ± 入出金 = その行の残高", () => {
    const r = checkBalances(
      rows([
        ["2025-04-01", -1_000, 99_000],
        ["2025-04-02", 50_000, 149_000],
        ["2025-04-03", -30_000, 119_000],
      ]),
    );
    expect(r).toEqual({ compared: 2, order: "asc", mismatches: 0, firstMismatch: null, reversed: false });
  });

  it("新しい順の明細 (ネット銀行に多い) も合う", () => {
    const r = checkBalances(
      rows([
        ["2025-04-03", -30_000, 119_000],
        ["2025-04-02", 50_000, 149_000],
        ["2025-04-01", -1_000, 99_000],
      ]),
    );
    expect(r).toMatchObject({ compared: 2, order: "desc", mismatches: 0, reversed: false });
  });

  it("入金と出金を取り違えて読んだ時は、全部の行で逆になる (reversed)", () => {
    // 本当は 出金 1,000 → 入金 50,000 → 出金 30,000。向きを逆に読んだ
    const wrong = rows([
      ["2025-04-01", 1_000, 99_000],
      ["2025-04-02", -50_000, 149_000],
      ["2025-04-03", 30_000, 119_000],
    ]);
    expect(checkBalances(wrong)).toMatchObject({ compared: 2, order: "asc", mismatches: 0, reversed: true });
    // 入れ替えると合う
    expect(checkBalances(reverseDirections(wrong))).toMatchObject({ order: "asc", mismatches: 0, reversed: false });
    // 新しい順でも
    const wrongDesc = [...wrong].reverse();
    expect(checkBalances(wrongDesc)).toMatchObject({ order: "desc", reversed: true });
  });

  it("比べる所が 1 つだけの時は、逆と決めない (合わないと知らせるだけ)", () => {
    const r = checkBalances(
      rows([
        ["2025-04-01", 1_000, 99_000],
        ["2025-04-02", -50_000, 149_000],
      ]),
    );
    expect(r).toMatchObject({ compared: 1, reversed: false, mismatches: 1 });
  });

  it("途中の行が抜けていると、そこだけ合わない (最初に合わなかった行を返す)", () => {
    const r = checkBalances(
      rows([
        ["2025-04-01", -1_000, 99_000],
        ["2025-04-02", 50_000, 149_000],
        // 4/3 の 出金 30,000 (残高 119,000) の行が抜けた
        ["2025-04-04", -9_000, 110_000],
        ["2025-04-05", -10_000, 100_000],
      ]),
    );
    expect(r).toMatchObject({ compared: 3, order: "asc", mismatches: 1, reversed: false });
    expect(r?.firstMismatch).toMatchObject({ date: "2025-04-04", amount: 9_000, is_income: false });
  });

  it("入金の列を読み落とした (入金の行が無い) 時も、合わない所として分かる", () => {
    // 4/2 の入金 50,000 を読めず、出金の行だけが残った
    const r = checkBalances(
      rows([
        ["2025-04-01", -1_000, 99_000],
        ["2025-04-03", -30_000, 119_000],
        ["2025-04-04", -9_000, 110_000],
      ]),
    );
    expect(r).toMatchObject({ mismatches: 1 });
    expect(r?.firstMismatch?.date).toBe("2025-04-03");
  });

  it("残高が空欄の行は、次に残高のある行までをまとめて比べる", () => {
    const r = checkBalances(
      rows([
        ["2025-04-01", -1_000, 99_000],
        ["2025-04-02", 50_000, null],
        ["2025-04-02", -30_000, null],
        ["2025-04-03", -9_000, 110_000],
      ]),
    );
    expect(r).toEqual({ compared: 1, order: "asc", mismatches: 0, firstMismatch: null, reversed: false });
  });

  it("残高のある行が 2 行に満たない時は、検算しない", () => {
    expect(checkBalances(rows([["2025-04-01", -1_000, 99_000]]))).toBeNull();
    expect(
      checkBalances(
        rows([
          ["2025-04-01", -1_000, null],
          ["2025-04-02", -2_000, null],
        ]),
      ),
    ).toBeNull();
    expect(checkBalances([])).toBeNull();
  });

  it("同じ額が続く明細は、並びを決められなくても「合っている」(逆にはしない)", () => {
    // 毎日 1,000 円の出金。古い順としても合う
    const r = checkBalances(
      rows([
        ["2025-04-01", -1_000, 9_000],
        ["2025-04-02", -1_000, 8_000],
        ["2025-04-03", -1_000, 7_000],
      ]),
    );
    expect(r).toMatchObject({ order: "asc", mismatches: 0, reversed: false });
  });
});

describe("読み取った明細のまとめ", () => {
  it("件数・合計・期間・今日より先の日付", () => {
    const s = summarizeStatement(
      rows([
        ["2025-04-03", -30_000, null],
        ["2025-04-01", 50_000, null],
        ["2025-04-10", -1_500, null],
        ["2025-12-31", -100, null],
      ]),
      "2025-04-10",
    );
    expect(s).toEqual({
      count: 4,
      outCount: 3,
      totalOut: 31_600,
      inCount: 1,
      totalIn: 50_000,
      dateFrom: "2025-04-01",
      dateTo: "2025-12-31",
      futureCount: 1,
    });
  });
});

describe("取り込む前に見せる検算の結果", () => {
  const base: StatementReading = {
    category: "bank",
    skippedRows: 0,
    balance: null,
    directionFixed: false,
    breakdownRows: 0,
    statementTotal: null,
    totalSource: null,
    billedSum: null,
    paymentRows: 0,
    undatedRows: [],
    otherSectionRows: 0,
    fallback: false,
  };
  const good = rows([
    ["2025-04-01", -1_000, 99_000],
    ["2025-04-02", 50_000, 149_000],
    ["2025-04-03", -30_000, 119_000],
  ]);
  const notesOf = (reading: Partial<StatementReading>, list = good) =>
    statementCheckNotes({ ...base, ...reading }, summarizeStatement(list, "2025-04-30"));

  it("銀行: 残高と合えば ok・合わなければ warn・残高が無ければ info", () => {
    expect(notesOf({ balance: checkBalances(good) })).toEqual([
      {
        level: "ok",
        text: "残高の列で検算しました: 入金・出金と残高の動きが、全部の行で合っています (古い順の明細)。",
      },
    ]);
    const broken = rows([
      ["2025-04-01", -1_000, 99_000],
      ["2025-04-04", -9_000, 110_000],
      ["2025-04-05", -10_000, 100_000],
    ]);
    const warn = notesOf({ balance: checkBalances(broken) }, broken);
    expect(warn).toHaveLength(1);
    expect(warn[0].level).toBe("warn");
    expect(warn[0].text).toContain("合わない所が 1 か所");
    expect(warn[0].text).toContain("2025-04-04「架空の取引 2」");
    expect(notesOf({ balance: null }).map((n) => n.level)).toEqual(["info"]);
  });

  it("銀行: 入金と出金を入れ替えた時・内訳の行を外した時は、そのことを知らせる", () => {
    const n = notesOf({
      balance: { compared: 2, order: "asc", mismatches: 0, firstMismatch: null, reversed: true },
      directionFixed: true,
      breakdownRows: 2,
    });
    expect(n).toEqual([
      {
        level: "warn",
        text: "入金と出金が逆に読めたので、残高の動きに合わせて入れ替えました。下の一覧の向きを、通帳と見比べてください。",
      },
      { level: "info", text: "直前の行の内訳 (利子と税金など) の 2 行は取り込みません (直前の行の額に含まれています)。" },
    ]);
  });

  const card = rows([
    ["2025-04-01", -12_000, null],
    ["2025-04-02", -3_000, null],
    ["2025-04-05", 2_000, null],
  ]);

  it("カード: 明細に書かれた請求額と、行ごとの支払額の合計を比べる", () => {
    expect(notesOf({ category: "card", statementTotal: 13_000, totalSource: "stated", billedSum: 13_000 }, card)).toEqual([
      { level: "ok", text: "明細に書かれた今回の請求額 (13,000 円) と、行ごとの支払額の合計が合っています。" },
    ]);
    const diff = notesOf({ category: "card", statementTotal: 15_000, totalSource: "stated", billedSum: 13_000 }, card);
    expect(diff).toHaveLength(1);
    expect(diff[0].level).toBe("warn");
    expect(diff[0].text).toContain("今回の請求額は 15,000 円、行ごとの支払額の合計は 13,000 円です (差 2,000 円)");
  });

  it("カード: 分割払いなどで請求額と利用の合計が違う時は、検算の結果とは別に知らせる (警告にしない)", () => {
    // 利用 13,000 円のうち、今回の請求は 7,000 円 (行ごとの支払額の合計も 7,000 円)
    const n = notesOf({ category: "card", statementTotal: 7_000, totalSource: "stated", billedSum: 7_000 }, card);
    expect(n.map((x) => x.level)).toEqual(["ok", "info"]);
    expect(n[1].text).toContain("今回の請求額は 7,000 円、取り込む利用の合計は 13,000 円です");
    // 支払額の列が無い明細: 利用の合計と同じなら ok・違えば info
    expect(notesOf({ category: "card", statementTotal: 13_000, totalSource: "stated" }, card)).toEqual([
      { level: "ok", text: "明細に書かれた今回の請求額 (13,000 円) と、読み取った利用の合計が合っています。" },
    ]);
    expect(notesOf({ category: "card", statementTotal: 20_000, totalSource: "stated" }, card).map((x) => x.level)).toEqual(["info"]);
    // 請求額が、支払額の列を足しただけの額の時は、検算にはならない (同じなら何も出さない)
    expect(notesOf({ category: "card", statementTotal: 13_000, totalSource: "derived", billedSum: 13_000 }, card)).toEqual([]);
    // 請求額が分からない明細は、何も出さない
    expect(notesOf({ category: "card" }, card)).toEqual([]);
  });

  it("カード: 日付の無い行は、取り込まないことと中身を知らせる (請求額との検算には含める)", () => {
    const n = notesOf(
      {
        category: "card",
        statementTotal: 11_900,
        totalSource: "stated",
        undatedRows: [{ description: "ＷＥＢ明細書年会費割引", amount: -1_100 }],
      },
      card,
    );
    expect(n.map((x) => x.level)).toEqual(["ok", "info", "info"]);
    expect(n[2].text).toBe(
      "日付の無い行 1 件 (計 -1,100 円) は取り込みません: 「ＷＥＢ明細書年会費割引」。経費の増減になるものは、仕訳帳で入れてください。",
    );
  });

  it("読めなかった行・カード会社への支払いの行・別の見出しの後の行・今日より先の日付・種類を決められなかった時", () => {
    const future = rows([
      ["2025-04-01", -12_000, null],
      ["2025-06-01", -3_000, null],
    ]);
    const n = notesOf({ category: "card", skippedRows: 2, paymentRows: 1, otherSectionRows: 3, fallback: true }, future);
    expect(n.map((x) => x.level)).toEqual(["warn", "info", "info", "warn", "info"]);
    expect(n[0].text).toContain("読めなかった行が 2 行");
    expect(n[1].text).toContain("カード会社への支払い (前回の引き落とし) の行 1 件");
    expect(n[2].text).toContain("別の見出しの後にある 3 行");
    expect(n[3].text).toContain("今日より先の日付の明細が 1 件");
    expect(n[4].text).toContain("列の名前から読みました");
  });

  it("明細が 0 件の時は、何も出さない", () => {
    expect(statementCheckNotes({ ...base, skippedRows: 3 }, summarizeStatement([], "2025-04-30"))).toEqual([]);
  });
});
