import { describe, it, expect } from "vitest";
import {
  detectBankColumns,
  detectCardColumns,
  parseBankOrCardCsv,
  parseStatementAmount,
  parseStatementDate,
} from "@/lib/bank-csv";

// 架空の明細だけを使う (実在の口座・取引は書かない)
const TODAY = "2026-12-13";
const csv = (...lines: string[]) => lines.join("\n");
const brief = (r: ReturnType<typeof parseBankOrCardCsv>) =>
  r.transactions.map((t) => [t.date, t.description, t.is_income ? t.amount : -t.amount, t.balance_after]);

describe("金額の読み方", () => {
  it.each([
    ["1,000", 1000],
    ["¥1,000", 1000],
    ["￥１，０００", 1000],
    ["1,000円", 1000],
    ["\\1,000", 1000],
    ["-1,000", -1000],
    ["－１０００", -1000],
    ["▲1,000", -1000],
    ["△500", -500],
    ["(2,000)", -2000],
    ["1,000-", -1000],
    ["+300", 300],
    ["1000.00", 1000],
    ["1,234.5", 1235],
    [" 0 ", 0],
  ])("%s → %d", (input, expected) => {
    expect(parseStatementAmount(input)).toBe(expected);
  });
  it("空は null、数でないものは NaN", () => {
    expect(parseStatementAmount("")).toBeNull();
    expect(parseStatementAmount(undefined)).toBeNull();
    expect(parseStatementAmount("合計")).toBeNaN();
    expect(parseStatementAmount("1,000円 (税込)")).toBeNaN();
  });
});

describe("日付の読み方", () => {
  it.each([
    ["2026/4/15", "2026-04-15"],
    ["2026-04-15", "2026-04-15"],
    ["2026.4.5", "2026-04-05"],
    ["2026年4月15日", "2026-04-15"],
    ["２０２６／０４／１５", "2026-04-15"],
    ["20260415", "2026-04-15"],
    ["2026/04/15 10:23", "2026-04-15"],
    ["2026/04/15 0:00:00", "2026-04-15"],
    ["2026/04/15(水)", "2026-04-15"],
    ["2026/04/15（水）", "2026-04-15"],
    ["令和8年4月15日", "2026-04-15"],
    ["R8.4.15", "2026-04-15"],
    ["r08/04/15", "2026-04-15"],
    ["H31.4.30", "2019-04-30"],
    ["令和元年5月1日", "2019-05-01"],
    ["26/04/15", "2026-04-15"],
    ["04/15/2026", "2026-04-15"],
  ])("%s → %s", (input, expected) => {
    expect(parseStatementDate(input, TODAY)).toBe(expected);
  });
  it("年の無い日付: 今年。今日より先になる時は去年", () => {
    expect(parseStatementDate("12/13", TODAY)).toBe("2026-12-13");
    expect(parseStatementDate("12/14", TODAY)).toBe("2026-12-14"); // 明日まではその年
    expect(parseStatementDate("12/20", TODAY)).toBe("2025-12-20");
    expect(parseStatementDate("1/5", "2027-01-10")).toBe("2027-01-05");
    expect(parseStatementDate("12/28", "2027-01-10")).toBe("2026-12-28");
    expect(parseStatementDate("4月15日", TODAY)).toBe("2026-04-15");
  });
  it("ありえない日付・読めないものは null", () => {
    for (const bad of ["2026/02/30", "2026/13/01", "2026/04/31", "R8.2.29", "合計", "", "1900/01/01", "2030/01/01", "2026年4月"]) {
      expect(parseStatementDate(bad, TODAY)).toBeNull();
    }
    expect(parseStatementDate("2028/02/29", "2027-06-01")).toBe("2028-02-29"); // 来年まで
  });
});

describe("見出しから列を探す", () => {
  const h = (s: string) => s.split(",").map((x) => x.toLowerCase());
  it("入金・出金が別の列", () => {
    expect(detectBankColumns(h("お取引日,お取引内容,お支払金額,お預入金額,差引残高"))).toEqual({
      date: 0,
      desc: 1,
      withdrawal: 2,
      deposit: 3,
      balance: 4,
    });
    // 内容と日付の見出しの取り違え (お取扱日 / お取扱内容)
    expect(detectBankColumns(h("お取扱内容,お取扱日,お引出し,お預入れ,残高"))).toMatchObject({ date: 1, desc: 0 });
  });
  it("符号付きの 1 列 (「入出金」は出金の列ではない)", () => {
    expect(detectBankColumns(h("取引日,入出金(円),取引後残高(円),入出金内容"))).toEqual({
      date: 0,
      desc: 3,
      signed: 1,
      balance: 2,
    });
    expect(detectBankColumns(h("日付,摘要,金額,残高"))).toEqual({ date: 0, desc: 1, signed: 2, balance: 3 });
  });
  it("区分の列で入出金を決める", () => {
    expect(detectBankColumns(h("年月日,受払区分,金額,取扱内容,残高"))).toEqual({
      date: 0,
      desc: 3,
      signed: 2,
      kubun: 1,
      balance: 4,
    });
  });
  it("日付・摘要・金額のどれかが無ければ null", () => {
    expect(detectBankColumns(h("日付,金額"))).toBeNull();
    expect(detectBankColumns(h("摘要,金額"))).toBeNull();
    expect(detectBankColumns(h("日付,摘要,残高"))).toBeNull();
  });
  it("カード: 利用金額を、支払金額・手数料より先に", () => {
    expect(
      detectCardColumns(h("利用日,利用店名・商品名,利用者,支払方法,利用金額,支払手数料,支払総額,1月支払金額")),
    ).toEqual({ date: 0, desc: 1, amount: 4 });
    expect(detectCardColumns(h("ご利用者,カテゴリ,ご利用日,ご利用先など,ご利用金額(¥),支払区分,今回回数,お支払金額(¥)"))).toEqual({
      date: 2,
      desc: 3,
      amount: 4,
    });
  });
});

describe("parseBankOrCardCsv — 架空の CSV", () => {
  it("確かめ済みの銀行 (住信SBI) は今の列のまま", () => {
    const r = parseBankOrCardCsv(
      csv(
        "日付,内容,出金金額(円),入金金額(円),残高(円),メモ",
        "2026/04/01,振込 ヤマダタロウ,,50000,150000,",
        "2026/04/02,デビット コンビニ,1200,,148800,",
      ),
      "bank",
      TODAY,
    );
    expect(r.bankId).toBe("sumishin-sbi");
    expect(brief(r)).toEqual([
      ["2026-04-01", "振込 ヤマダタロウ", 50_000, 150_000],
      ["2026-04-02", "デビット コンビニ", -1_200, 148_800],
    ]);
  });

  it("出金の列にマイナスで書く銀行でも、出金として読む (以前は入金になった)", () => {
    const r = parseBankOrCardCsv(
      csv("お取引日,お取引内容,お支払金額,お預入金額,差引残高", "2026/05/10,ﾃﾞﾝｷﾘﾖｳｷﾝ,-8800,,91200"),
      "bank",
      TODAY,
    );
    expect(r.bankId).toBe("chiba-bank");
    expect(brief(r)).toEqual([["2026-05-10", "ﾃﾞﾝｷﾘﾖｳｷﾝ", -8_800, 91_200]]);
  });

  it("見出しが 1 行目に無い CSV (口座番号・期間の行が先にある)", () => {
    const r = parseBankOrCardCsv(
      csv(
        "口座番号,1234567",
        "期間,2026/04/01～2026/04/30",
        "取引日,摘要,お支払金額,お預り金額,残高",
        "R8.4.3,ｶ)ﾃｽﾄｼﾖｳｼﾞ,,110000,210000",
      ),
      "bank",
      TODAY,
    );
    expect(r.bankId).toBe("aeon-bank");
    expect(brief(r)).toEqual([["2026-04-03", "ｶ)ﾃｽﾄｼﾖｳｼﾞ", 110_000, 210_000]]);
  });

  it("知らない形式は、見出しから列を探して読む (符号付きの金額・▲)", () => {
    const r = parseBankOrCardCsv(
      csv("日付,摘要,金額,残高", "2026/06/01,売上入金,\"33,000\",133000", "2026/06/02,手数料,▲440,132560"),
      "bank",
      TODAY,
    );
    expect(r.fallback).toBe(true);
    expect(r.bankId).toBe("unknown");
    expect(brief(r)).toEqual([
      ["2026-06-01", "売上入金", 33_000, 133_000],
      ["2026-06-02", "手数料", -440, 132_560],
    ]);
  });

  it("日付・金額が読めない行は取り込まずに数える (合計の行は数えない)", () => {
    const r = parseBankOrCardCsv(
      csv(
        "日付,摘要,出金,入金,残高",
        "2026/02/30,存在しない日,1000,,99000",
        "2026/03/01,読めない金額,千円,,98000",
        "2026/03/02,ふつうの行,500,,97500",
        "合計,,1500,,",
        ",,,,",
      ),
      "bank",
      TODAY,
    );
    expect(brief(r)).toEqual([["2026-03-02", "ふつうの行", -500, 97_500]]);
    expect(r.skippedRows).toBe(2);
  });

  it("カード: 返品 (マイナスの金額) は入金として読む", () => {
    const r = parseBankOrCardCsv(
      csv(
        "利用日,利用店名・商品名,利用者,支払方法,利用金額,支払手数料,支払総額",
        "2026/07/01,架空の文具店,本人,1回払い,3300,0,3300",
        "2026/07/05,架空の文具店 (返品),本人,1回払い,-1100,0,-1100",
      ),
      "card",
      TODAY,
    );
    expect(r.bankId).toBe("rakuten-card");
    expect(brief(r)).toEqual([
      ["2026-07-01", "架空の文具店", -3_300, null],
      ["2026-07-05", "架空の文具店 (返品)", 1_100, null],
    ]);
  });

  it("Amex: 返金 (マイナス) を利用として読まない (以前は符号を捨てていた)", () => {
    const r = parseBankOrCardCsv(
      csv("日付,ご利用場所,金額", "04/10/2026,EXAMPLE AIRLINE,52000", "04/20/2026,EXAMPLE AIRLINE REFUND,-52000"),
      "card",
      TODAY,
    );
    expect(r.bankId).toBe("amex-jp");
    expect(brief(r)).toEqual([
      ["2026-04-10", "EXAMPLE AIRLINE", -52_000, null],
      ["2026-04-20", "EXAMPLE AIRLINE REFUND", 52_000, null],
    ]);
  });

  it("見出しで列を探すので、列の並びが想定と違うカードでも金額を取り違えない", () => {
    // ご利用者・カテゴリが先にある形式 (以前は 0〜2 列目を 日付・店名・金額 として読み、ご利用日を金額にしていた)
    const r = parseBankOrCardCsv(
      csv(
        "ご利用者,カテゴリ,ご利用日,ご利用先など,ご利用金額(￥),支払区分,今回回数,お支払金額(￥)",
        "本人,ショッピング,2026/08/03,架空のガソリンスタンド,\"6,050\",1回,,\"6,050\"",
      ),
      "card",
      TODAY,
    );
    expect(brief(r)).toEqual([["2026-08-03", "架空のガソリンスタンド", -6_050, null]]);
  });

  it("「日付・摘要・金額・残高」だけの CSV を SBI新生銀行と名乗らない", () => {
    const r = parseBankOrCardCsv(csv("日付,摘要,金額,残高", "2026/06/01,売上入金,1000,1000"), "bank", TODAY);
    expect(r.bankName).not.toContain("SBI新生");
  });

  it("中身の無い CSV", () => {
    expect(parseBankOrCardCsv("", "bank", TODAY)).toMatchObject({ transactions: [], skippedRows: 0 });
    expect(parseBankOrCardCsv("日付,摘要,金額", "bank", TODAY).transactions).toEqual([]);
  });
});
