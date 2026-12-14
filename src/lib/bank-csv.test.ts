import { describe, it, expect } from "vitest";
import {
  detectBankColumns,
  detectCardColumns,
  dropBreakdownRows,
  parseBankOrCardCsv,
  parseBankOrCardCsvBytes,
  parseStatementAmount,
  parseStatementDate,
  supportedBanks,
} from "@/lib/bank-csv";
import { parseCSV } from "@/lib/csv-import";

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
    ["0000000649", 649],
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
    ["260415", "2026-04-15"],
    ["2026年 4月 5日", "2026-04-05"],
    [" 2026/04/15", "2026-04-15"],
    ["R01.12.04", "2019-12-04"],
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

describe("CSV を行・列に分ける", () => {
  it("引用符の中のカンマ・改行・引用符", () => {
    expect(parseCSV('日付,摘要,金額\n2026/04/01,"GITHUB, INC.","1,479"\n2026/04/02,"上の行\n下の行",500\n2026/04/03,"彼は ""OK"" と言った",1')).toEqual([
      ["日付", "摘要", "金額"],
      ["2026/04/01", "GITHUB, INC.", "1,479"],
      ["2026/04/02", "上の行 下の行", "500"],
      ["2026/04/03", '彼は "OK" と言った', "1"],
    ]);
  });
  it("CRLF・空の行・先頭の BOM・行末のカンマ", () => {
    expect(parseCSV("﻿日付,摘要,金額,\r\n\r\n2026/04/01,架空の店,100,\r\n,,,\r\n")).toEqual([
      ["日付", "摘要", "金額", ""],
      ["2026/04/01", "架空の店", "100", ""],
    ]);
  });
  it("摘要の途中の引用符は、ただの文字。閉じていない引用符で、残りの行を飲み込まない", () => {
    expect(parseCSV('2026/04/01,5" フロッピー,100\n2026/04/02,次の行,200')).toEqual([
      ["2026/04/01", '5" フロッピー', "100"],
      ["2026/04/02", "次の行", "200"],
    ]);
    expect(parseCSV('2026/04/01,"閉じていない,100\n2026/04/02,次の行,200')).toEqual([
      ["2026/04/01", "閉じていない,100"],
      ["2026/04/02", "次の行", "200"],
    ]);
  });
});

describe("見出しから列を探す", () => {
  const h = (s: string) => s.split(",").map((x) => x.normalize("NFKC").toLowerCase());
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
  it("摘要の続きの列 (三菱UFJ の摘要内容・ゆうちょの詳細２)。入金の列「預かり金額」", () => {
    expect(detectBankColumns(h("日付,摘要,摘要内容,支払い金額,預かり金額,差引残高,メモ,未資金化区分,入払区分"))).toEqual({
      date: 0,
      desc: 1,
      desc2: 2,
      withdrawal: 3,
      deposit: 4,
      balance: 5,
    });
    expect(detectBankColumns(h("取引日,入出金明細ＩＤ,受入金額（円）,払出金額（円）,詳細１,詳細２,現在（貸付）高,"))).toEqual({
      date: 0,
      desc: 4,
      desc2: 5,
      deposit: 2,
      withdrawal: 3,
      balance: 6,
    });
  });
  it("年・月・日に分かれた日付 (名前のある組を、名前の無い「年・月・日」より先に)", () => {
    expect(
      detectBankColumns(
        h("操作日(年),操作日(月),操作日(日),操作時刻(時),操作時刻(分),操作時刻(秒),取引順番号,摘要,お支払金額,お預り金額,残高,メモ"),
      ),
    ).toEqual({ date: 0, dateParts: [0, 1, 2], desc: 7, withdrawal: 8, deposit: 9, balance: 10 });
    expect(
      detectBankColumns(h("レコード区分,年,月,日,時,分,取引名,取扱日付　年,取扱日付　月,取扱日付　日,金額,取引後残高,摘要,コメント")),
    ).toEqual({ date: 7, dateParts: [7, 8, 9], desc: 12, signed: 10, kubun: 6, balance: 11 });
  });
  it("日付・摘要・金額のどれかが無ければ null", () => {
    expect(detectBankColumns(h("日付,金額"))).toBeNull();
    expect(detectBankColumns(h("摘要,金額"))).toBeNull();
    expect(detectBankColumns(h("日付,摘要,残高"))).toBeNull();
  });
  it("カード: 利用金額を金額に、この明細で請求される額は別に持つ", () => {
    expect(
      detectCardColumns(h("利用日,利用店名・商品名,利用者,支払方法,利用金額,支払手数料,支払総額,1月支払金額,2月繰越残高,新規サイン")),
    ).toEqual({ date: 0, desc: 1, amount: 4, billed: 7 });
    // 2026 年の形式: 当月請求額を、月の名前の付いた支払金額より先に
    expect(
      detectCardColumns(
        h("利用日,利用店名・商品名,利用者,支払方法,利用金額,手数料/利息,支払総額,支払月,7月支払金額,当月請求額,8月繰越残高,8月以降請求額"),
      ),
    ).toEqual({ date: 0, desc: 1, amount: 4, billed: 9 });
    expect(
      detectCardColumns(h("ご利用者,カテゴリ,ご利用日,ご利用先など,ご利用金額(￥),支払区分,今回回数,訂正サイン,お支払い金額(￥),国内／海外,摘要,備考")),
    ).toEqual({ date: 2, desc: 3, amount: 4, billed: 8 });
  });
  it("カード: 外貨の額・支払額・手数料の列を、利用金額と取り違えない", () => {
    expect(detectCardColumns(h("ご利用日,データ処理日,ご利用内容,カード会員様名,会員番号 #,金額,海外通貨利用金額,換算レート"))).toEqual({
      date: 0,
      desc: 2,
      amount: 5,
    });
    expect(
      detectCardColumns(
        h("利用日/キャンセル日,利用店名・商品名,利用者,決済方法,支払区分,利用金額,手数料,支払総額,当月支払金額,翌月以降繰越金額,調整額,当月お支払日"),
      ),
    ).toEqual({ date: 0, desc: 1, amount: 5, billed: 8, paymentDate: 11 });
    expect(
      detectCardColumns(
        h("ご利用年月日,ご利用箇所,ご利用額,払戻額,ご請求額（うち手数料・利息）,支払区分（回数）,今回回数,今回ご請求額・弁済金（うち手数料・利息）,現地通貨額,通貨略称,換算レート"),
      ),
    ).toEqual({ date: 0, desc: 1, amount: 2, refund: 3, billed: 7 });
    expect(
      detectCardColumns(h("確定情報,お支払日,ご利用店名（海外ご利用店名／海外都市名）,ご利用日,支払回数,何回目,ご利用金額（円）,現地通貨額・通貨名称・換算レート")),
    ).toEqual({ date: 3, desc: 2, amount: 6, paymentDate: 1 });
  });
});

describe("銀行の明細 — 実際の形式 (値は架空)", () => {
  it("三菱UFJ銀行: 入金 (預かり金額) を読む。摘要は「摘要 + 摘要内容」(以前は入金の行が全部落ちていた)", () => {
    const r = parseBankOrCardCsv(
      csv(
        '"日付","摘要","摘要内容","支払い金額","預かり金額","差引残高","メモ","未資金化区分","入払区分"',
        '"2026/4/1","カ－ド","","30,000","","270,000","","","支払い"',
        '"2026/4/10","振込９","カ）カクウシヨウジ","","110,000","380,000","","","入金"',
        '"2026/4/27","口座振替３","カクウカ－ドサ－ビス","59,260","","320,740","","","振替支払い"',
        '"2026/4/30","利息","","","3","320,743","","","振替入金"',
      ),
      "bank",
      TODAY,
    );
    expect(r).toMatchObject({ bankId: "mufg-bank", bankName: "三菱UFJ銀行", category: "bank", fallback: false, skippedRows: 0 });
    expect(brief(r)).toEqual([
      ["2026-04-01", "カ－ド", -30_000, 270_000],
      ["2026-04-10", "振込９ カ）カクウシヨウジ", 110_000, 380_000],
      ["2026-04-27", "口座振替３ カクウカ－ドサ－ビス", -59_260, 320_740],
      ["2026-04-30", "利息", 3, 320_743],
    ]);
    expect(r.balance).toMatchObject({ compared: 3, order: "asc", mismatches: 0, reversed: false });
  });

  it("ゆうちょ銀行: 口座情報の 6 行の後の見出し・yyyymmdd・詳細１ + 詳細２ (以前は読めなかった)", () => {
    const r = parseBankOrCardCsv(
      csv(
        "お客さま口座情報",
        '現在高：,"208,324",円,',
        "出力日時：令和 08 年 05 月 01 日 01 時 23 分",
        "お客さま口座番号：12345-12345678",
        "照会対象：全期間",
        "明細件数：6",
        "取引日,入出金明細ＩＤ,受入金額（円）,払出金額（円）,詳細１,詳細２,現在（貸付）高,",
        "20260401,202604010000001,,8800,自払,カクウカ－ド,191200,",
        "20260403,202604030000001,,3000,カード,,188200,",
        "20260410,202604100000001,20000,,振込,ｶ)ｶｸｳｼﾖｳｼﾞ,208200,",
        "20260420,202604200000001,124,,受取利子,,208324,",
        "20260420,202604200000002,156,,利子,,,",
        "20260420,202604200000003,,32,税金,,,",
      ),
      "bank",
      TODAY,
    );
    expect(r).toMatchObject({ bankId: "jp-post-bank", fallback: false, skippedRows: 0, breakdownRows: 2 });
    // 受取利子 124 円の内訳 (利子 156 − 税金 32) は取り込まない
    expect(brief(r)).toEqual([
      ["2026-04-01", "自払 カクウカ－ド", -8_800, 191_200],
      ["2026-04-03", "カード", -3_000, 188_200],
      ["2026-04-10", "振込 ｶ)ｶｸｳｼﾖｳｼﾞ", 20_000, 208_200],
      ["2026-04-20", "受取利子", 124, 208_324],
    ]);
    expect(r.balance).toMatchObject({ order: "asc", mismatches: 0 });
  });

  it("三井住友銀行: 新しい順・お引出しがマイナスで書かれていても出金・以前の和暦の形式", () => {
    const r = parseBankOrCardCsv(
      csv(
        "年月日,お引出し,お預入れ,お取り扱い内容,残高,メモ,ラベル",
        '2026/4/27,12200,,"ミツイスミトモカ-ド (カ",187800,,',
        "2026/4/10,,100000,振込 ｶ)ｶｸｳｼﾖｳｼﾞ,200000,,",
        "2026/4/5,-5000,,カード,100000,,",
      ),
      "bank",
      TODAY,
    );
    expect(r.bankId).toBe("smbc-bank");
    expect(brief(r)).toEqual([
      ["2026-04-27", "ミツイスミトモカ-ド (カ", -12_200, 187_800],
      ["2026-04-10", "振込 ｶ)ｶｸｳｼﾖｳｼﾞ", 100_000, 200_000],
      ["2026-04-05", "カード", -5_000, 100_000],
    ]);
    expect(r.balance).toMatchObject({ order: "desc", mismatches: 0 });

    const old = parseBankOrCardCsv(
      csv(
        '"年月日（和暦）","お引出し","お預入れ","お取り扱い内容","残高"',
        'R01.12.04,12345,,"カード　(123)",87655',
        'R01.12.05,,30000,"振込　ｶ)ｶｸｳ",117655',
      ),
      "bank",
      TODAY,
    );
    expect(old.bankId).toBe("smbc-bank");
    expect(brief(old)).toEqual([
      ["2019-12-04", "カード　(123)", -12_345, 87_655],
      ["2019-12-05", "振込　ｶ)ｶｸｳ", 30_000, 117_655],
    ]);
  });

  it("みずほ銀行: 見出しは 12 行目 (支店名・口座番号などの後)。日付は YYYY.MM.DD (以前は見出しを探せなかった)", () => {
    const r = parseBankOrCardCsv(
      csv(
        "支店名,架空支店",
        "支店番号,123",
        "取引種類,普通",
        "口座番号,1234567",
        "現在残高,150000",
        "引出可能残高,150000",
        "照会期間開始日付,2026.11.01",
        "照会期間終了日付,2026.11.30",
        "入払区分,全て",
        "明細件数,3",
        "ダウンロード日時,2026.12.10 10:00:00",
        "",
        "明細通番,日付,お引出金額,お預入金額,残高,お取引内容",
        "00001,2026.11.05,30000,,120000,カード",
        "00002,2026.11.10,,50000,170000,振込　カ）カクウシヨウジ",
        "00003,2026.11.27,20000,,150000,カクウクレジツト",
        "",
        "※この明細は架空のものです",
      ),
      "bank",
      TODAY,
    );
    expect(r).toMatchObject({ bankId: "mizuho-bank", fallback: false, skippedRows: 0 });
    expect(brief(r)).toEqual([
      ["2026-11-05", "カード", -30_000, 120_000],
      ["2026-11-10", "振込　カ）カクウシヨウジ", 50_000, 170_000],
      ["2026-11-27", "カクウクレジツト", -20_000, 150_000],
    ]);
    expect(r.balance?.mismatches).toBe(0);
  });

  it("楽天銀行: 符号付きの 1 列・yyyymmdd (いまの見出し・以前の見出し)", () => {
    for (const header of ["取引日,入出金(円),取引後残高(円),入出金内容", "取引日,入出金(円),残高(円),入出金先内容"]) {
      const r = parseBankOrCardCsv(
        csv(header, "20260427,-3086,96914,ラクテンカ－ト゛サ－ヒ゛ス", "20260430,50000,146914,カ）カクウシヨウジ"),
        "bank",
        TODAY,
      );
      expect(r.bankId).toBe("rakuten-bank");
      expect(brief(r)).toEqual([
        ["2026-04-27", "ラクテンカ－ト゛サ－ヒ゛ス", -3_086, 96_914],
        ["2026-04-30", "カ）カクウシヨウジ", 50_000, 146_914],
      ]);
    }
  });

  it("住信SBIネット銀行: 新しい順・カンマ付きの金額・使わない側は空", () => {
    const r = parseBankOrCardCsv(
      csv(
        '"日付","内容","出金金額(円)","入金金額(円)","残高(円)","メモ"',
        '"2026/01/16","利息",,"1","190,001","-"',
        '"2026/01/05","振替　架空証券","10,000",,"190,000","-"',
        '"2025/12/30","普通　代表口座",,"200,000","200,000","-"',
      ),
      "bank",
      TODAY,
    );
    expect(r.bankId).toBe("sumishin-sbi");
    expect(brief(r)).toEqual([
      ["2026-01-16", "利息", 1, 190_001],
      ["2026-01-05", "振替　架空証券", -10_000, 190_000],
      ["2025-12-30", "普通　代表口座", 200_000, 200_000],
    ]);
    expect(r.balance).toMatchObject({ order: "desc", mismatches: 0 });
  });

  it("PayPay銀行: 日付が年・月・日の 3 列 (以前は読めなかった)", () => {
    const r = parseBankOrCardCsv(
      csv(
        '"操作日(年)","操作日(月)","操作日(日)","操作時刻(時)","操作時刻(分)","操作時刻(秒)","取引順番号","摘要","お支払金額","お預り金額","残高","メモ"',
        '"2026","4","1","9","05","10","1","Vデビット　カクウストア","1200","","98800",""',
        '"2026","4","27","0","00","00","2","振込　カ）カクウシヨウジ","","33000","131800",""',
      ),
      "bank",
      TODAY,
    );
    expect(r).toMatchObject({ bankId: "paypay-bank", skippedRows: 0 });
    expect(brief(r)).toEqual([
      ["2026-04-01", "Vデビット　カクウストア", -1_200, 98_800],
      ["2026-04-27", "振込　カ）カクウシヨウジ", 33_000, 131_800],
    ]);
  });

  it("GMOあおぞらネット銀行・SBI新生銀行・ソニー銀行: 別の銀行の名前を付けない", () => {
    const gmo = parseBankOrCardCsv(
      csv('"日付","摘要","入金金額","出金金額","残高","メモ"', '"20260401","振込 カ）カクウ","110000","","210000",""', '"20260402","口座振替 カクウカ－ド","","5000","205000",""'),
      "bank",
      TODAY,
    );
    expect(gmo.bankId).toBe("gmo-aozora-bank");
    expect(brief(gmo)).toEqual([
      ["2026-04-01", "振込 カ）カクウ", 110_000, 210_000],
      ["2026-04-02", "口座振替 カクウカ－ド", -5_000, 205_000],
    ]);

    const shinsei = parseBankOrCardCsv(
      csv('"取引日","摘要","出金金額","入金金額","残高","メモ"', '"2026/06/22","カード","5000","","95000",""', '"2026/06/20","振込","","100000","100000",""'),
      "bank",
      TODAY,
    );
    expect(shinsei.bankName).toBe("SBI新生銀行");
    expect(shinsei.balance).toMatchObject({ order: "desc", mismatches: 0 });

    const sony = parseBankOrCardCsv(
      csv(
        '"お取り引き日","摘要","参考情報","お預け入れ額","お引き出し額","差し引き残高"',
        '"2026年05月02日","振込","カ）カクウシヨウジ","123,456","","223,456"',
        '"2026年05月03日","Visaデビット　123456","","","3,456","220,000"',
      ),
      "bank",
      TODAY,
    );
    expect(sony.bankId).toBe("sony-bank");
    expect(brief(sony)).toEqual([
      ["2026-05-02", "振込 カ）カクウシヨウジ", 123_456, 223_456],
      ["2026-05-03", "Visaデビット　123456", -3_456, 220_000],
    ]);
  });

  it("りそな銀行 (21 列): 取扱日付の年・月・日・取引名で入出金を決める", () => {
    const r = parseBankOrCardCsv(
      csv(
        "レコード区分,年,月,日,時,分,連絡先名,金融機関名,支店名,口座番号区分,口座種別,口座番号,再送表示,取引名,取扱日付　年,取扱日付　月,取扱日付　日,金額,取引後残高,摘要,コメント",
        "明細,2026,12,10,10,00,架空商店,架空銀行,架空支店,1,普通,1234567,,支払,2026,11,05,30000,120000,カード,",
        "明細,2026,12,10,10,00,架空商店,架空銀行,架空支店,1,普通,1234567,,入金,2026,11,10,50000,170000,振込 カ）カクウ,",
      ),
      "bank",
      TODAY,
    );
    expect(r.bankId).toBe("resona-bank");
    expect(brief(r)).toEqual([
      ["2026-11-05", "カード", -30_000, 120_000],
      ["2026-11-10", "振込 カ）カクウ", 50_000, 170_000],
    ]);
  });

  it("出金の列にマイナスで書く銀行でも、出金として読む。名前の付かない形式は「列の名前から判別」", () => {
    const r = parseBankOrCardCsv(
      csv("お取引日,お取引内容,お支払金額,お預入金額,差引残高", "2026/05/10,ﾃﾞﾝｷﾘﾖｳｷﾝ,-8800,,91200"),
      "bank",
      TODAY,
    );
    expect(r).toMatchObject({ bankId: "unknown", fallback: true, category: "bank" });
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

  it("入金と出金が全部の行で逆に読めた時は、残高の動きに合わせて入れ替える", () => {
    // 出金をプラス・入金をマイナスで書く形式 (残高は、出金で減り、入金で増えている)
    const r = parseBankOrCardCsv(
      csv("日付,摘要,金額,残高", "2026/06/01,カード,1000,99000", "2026/06/02,振込,-50000,149000", "2026/06/03,口座振替,30000,119000"),
      "bank",
      TODAY,
    );
    expect(r.directionFixed).toBe(true);
    expect(r.balance).toMatchObject({ reversed: true });
    expect(brief(r)).toEqual([
      ["2026-06-01", "カード", -1_000, 99_000],
      ["2026-06-02", "振込", 50_000, 149_000],
      ["2026-06-03", "口座振替", -30_000, 119_000],
    ]);
  });

  it("途中の行を読めなかった時は、残高の検算で分かる", () => {
    const r = parseBankOrCardCsv(
      csv(
        "日付,摘要,出金,入金,残高",
        "2026/03/01,ふつうの行,500,,99500",
        "2026/03/02,読めない金額,千円,,98500",
        "2026/03/03,ふつうの行,500,,98000",
      ),
      "bank",
      TODAY,
    );
    expect(r.skippedRows).toBe(1);
    expect(r.balance).toMatchObject({ compared: 1, mismatches: 1 });
    expect(r.balance?.firstMismatch).toMatchObject({ date: "2026-03-03" });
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

  it("「日付・摘要・金額・残高」だけの CSV に、銀行の名前を付けない", () => {
    const r = parseBankOrCardCsv(csv("日付,摘要,金額,残高", "2026/06/01,売上入金,1000,1000"), "bank", TODAY);
    expect(r.bankName).toBe("汎用 (列の名前から判別)");
  });

  it("中身の無い CSV", () => {
    expect(parseBankOrCardCsv("", "bank", TODAY)).toMatchObject({ transactions: [], skippedRows: 0, category: null });
    expect(parseBankOrCardCsv("日付,摘要,金額", "bank", TODAY).transactions).toEqual([]);
  });
});

describe("直前の行の内訳を外す", () => {
  const row = (signed: number, balance: number | null) => ({ amount: Math.abs(signed), is_income: signed > 0, balance_after: balance });
  it("残高の無い行の合計が、直前の行の額と同じ時だけ外す", () => {
    const rows = [row(-100, 900), row(604, 1_504), row(756, null), row(-152, null), row(-4, 1_500)];
    expect(dropBreakdownRows(rows)).toEqual({ rows: [rows[0], rows[1], rows[4]], dropped: 2 });
    // 合計が合わない時は、内訳と決められない
    const other = [row(-100, 900), row(604, 1_504), row(700, null), row(-152, null), row(-4, 1_500)];
    expect(dropBreakdownRows(other)).toEqual({ rows: other, dropped: 0 });
  });
  it("残高の無い行のほうが多い明細・残高の無い行が無い明細では、何もしない", () => {
    const mostlyBlank = [row(100, 1_100), row(100, null), row(-50, null), row(30, null)];
    expect(dropBreakdownRows(mostlyBlank).dropped).toBe(0);
    const full = [row(100, 1_100), row(100, 1_200)];
    expect(dropBreakdownRows(full)).toEqual({ rows: full, dropped: 0 });
  });
});

describe("カードの明細 — 実際の形式 (値は架空)", () => {
  it("楽天カード: 利用金額を取り込む。この月の支払額の合計と支払日 (27 日) を残す", () => {
    const r = parseBankOrCardCsv(
      csv(
        '"利用日","利用店名・商品名","利用者","支払方法","利用金額","支払手数料","支払総額","1月支払金額","2月繰越残高","新規サイン"',
        '"2026/12/03","架空の文具店","本人","1回払い","2750","0","2750","2750","0","*"',
        '"2026/12/05","KAKUU CLOUD SERVICE","本人","1回払い","1479","0","1479","1479","0","*"',
        '"","現地利用額　　　　　　１０．０００変換レート　　１４７．９００円","","","","","","","",""',
        '"2026/12/10","架空の家電店","本人","分割3回払い","48000","720","48720","16240","32480","*"',
        '"2026/12/12","架空の家電店 (返品)","本人","1回払い","-3000","0","-3000","-3000","0","*"',
      ),
      "card",
      TODAY,
    );
    expect(r).toMatchObject({ bankId: "rakuten-card", category: "card", fallback: false, skippedRows: 0 });
    expect(brief(r)).toEqual([
      ["2026-12-03", "架空の文具店", -2_750, null],
      ["2026-12-05", "KAKUU CLOUD SERVICE", -1_479, null],
      ["2026-12-10", "架空の家電店", -48_000, null],
      ["2026-12-12", "架空の家電店 (返品)", 3_000, null],
    ]);
    // 2,750 + 1,479 + 16,240 − 3,000
    expect(r).toMatchObject({ statementTotal: 17_469, totalSource: "derived", billedSum: 17_469, paymentDate: "2027-01-27" });
  });

  it("楽天カード (2026 年の 12 列の形式): 当月請求額を請求額にする", () => {
    const r = parseBankOrCardCsv(
      csv(
        "利用日,利用店名・商品名,利用者,支払方法,利用金額,手数料/利息,支払総額,支払月,7月支払金額,当月請求額,8月繰越残高,8月以降請求額",
        "2026/06/03,架空の文具店,本人,1回払い,2750,0,2750,7月,2750,2750,0,0",
        "■ご利用キャンセルなど",
        "2026/06/08,架空の文具店,本人,1回払い,-550,0,-550,7月,-550,-550,0,0",
      ),
      "card",
      TODAY,
    );
    expect(r.bankId).toBe("rakuten-card");
    expect(brief(r)).toEqual([
      ["2026-06-03", "架空の文具店", -2_750, null],
      ["2026-06-08", "架空の文具店", 550, null],
    ]);
    expect(r).toMatchObject({ statementTotal: 2_200, paymentDate: "2026-07-27", skippedRows: 0 });
  });

  it("PayPayカード: 楽天カードと取り違えない (以前は「支払区分」を金額として読み、全部の行を落とした)", () => {
    const r = parseBankOrCardCsv(
      csv(
        '"利用日/キャンセル日","利用店名・商品名","利用者","決済方法","支払区分","利用金額","手数料","支払総額","当月支払金額","翌月以降繰越金額","調整額","当月お支払日"',
        '"2026/1/31","架空の動画配信","本人*","PayPayカード","1回","2290","0","2290","2290","0","0","2026/2/27"',
        '"2026/2/3","架空の家電店","本人*","PayPayカード","分割3回","48000","720","48720","16240","32480","0","2026/2/27"',
        '"2026/2/12","架空の家電店 キャンセル","本人*","PayPayカード","1回","-3000","0","-3000","-3000","0","0","2026/2/27"',
      ),
      "card",
      TODAY,
    );
    expect(r).toMatchObject({ bankId: "paypay-card", skippedRows: 0 });
    expect(brief(r)).toEqual([
      ["2026-01-31", "架空の動画配信", -2_290, null],
      ["2026-02-03", "架空の家電店", -48_000, null],
      ["2026-02-12", "架空の家電店 キャンセル", 3_000, null],
    ]);
    expect(r).toMatchObject({ statementTotal: 15_530, totalSource: "derived", paymentDate: "2026-02-27" });
  });

  it("セゾンカード: 支払日・請求額の行の後の見出し。合計の行は取り込まない (以前は全部の行を落とした)", () => {
    const r = parseBankOrCardCsv(
      csv(
        "カード名称,架空カード",
        "お支払日,2026/02/04",
        "今回ご請求額,0000001349",
        "",
        "利用日,ご利用店名及び商品名,本人・家族区分,支払区分名称,締前入金区分,利用金額,備考",
        ",ご利用者名:架空 太郎 様,,,,,",
        "2026/01/10,新聞代他,,1回,,123,",
        "2026/01/18,架空のコンビニ,,1回,,456,",
        "2026/01/22,架空の本屋,,1回,,770,",
        ",【小計】,,,,1349,",
        ",【合計】,,,,1349,",
      ),
      "card",
      TODAY,
    );
    expect(r).toMatchObject({ bankId: "saison-card", skippedRows: 0, statementTotal: 1_349, totalSource: "stated", paymentDate: "2026-02-04" });
    expect(brief(r)).toEqual([
      ["2026-01-10", "新聞代他", -123, null],
      ["2026-01-18", "架空のコンビニ", -456, null],
      ["2026-01-22", "架空の本屋", -770, null],
    ]);
    expect(r.undatedRows).toEqual([]);
  });

  it("JCB: 支払日・合計の行の後の見出し。日付の前の空白・分割払い (利用金額と支払額が違う)・取消", () => {
    const r = parseBankOrCardCsv(
      csv(
        '"","","今回のお支払日","2026/06/10"',
        '"","","今回のお支払金額合計(￥)","406"',
        '"",""," うち国内ご利用金額合計(￥)","406"',
        '"",""," うち海外ご利用金額合計(￥)","0"',
        '"【ご利用明細】"',
        '"ご利用者","カテゴリ","ご利用日","ご利用先など","ご利用金額(￥)","支払区分","今回回数","訂正サイン","お支払い金額(￥)","国内／海外","摘要","備考"',
        '"****-****-****-0000　架空カード　様","≪ショッピング取組（国内）≫"," 2026/05/02","架空の高速道路","1,200","1","","","1,200","国内","",""',
        '"****-****-****-0000　架空カード　様","≪ショッピング取組（国内）≫"," 2026/05/07","架空のコンビニ","3,080","8","5","","406","国内","内手数料１９円",""',
        '"****-****-****-0000　架空カード　様","≪ショッピング取消（国内）≫"," 2026/05/10","架空の高速道路 取消","-1,200","1","","*","-1,200","国内","",""',
      ),
      "card",
      TODAY,
    );
    expect(r).toMatchObject({ bankId: "jcb-card", skippedRows: 0, statementTotal: 406, totalSource: "stated", billedSum: 406, paymentDate: "2026-06-10" });
    expect(brief(r)).toEqual([
      ["2026-05-02", "架空の高速道路", -1_200, null],
      ["2026-05-07", "架空のコンビニ", -3_080, null],
      ["2026-05-10", "架空の高速道路 取消", 1_200, null],
    ]);
  });

  it("アメリカン・エキスプレス: 金額の列は「金額」(外貨の額ではない)。前回の引き落としの行は取り込まない", () => {
    const r = parseBankOrCardCsv(
      csv(
        "ご利用日,データ処理日,ご利用内容,カード会員様名,会員番号 #,金額,海外通貨利用金額,換算レート",
        '2026/07/02,2026/07/03,"KAKUU CLOUD, INC.",TARO KAKUU,-12345,"1,479",10.00 USD,147.9',
        "2026/07/05,2026/07/06,架空の航空会社,TARO KAKUU,-12345,\"52,000\",,",
        "2026/07/10,2026/07/10,前回分口座振替金額,TARO KAKUU,-12345,\"-48,000\",,",
        "2026/07/20,2026/07/21,架空の航空会社 払戻,TARO KAKUU,-12345,\"-52,000\",,",
      ),
      "card",
      TODAY,
    );
    expect(r).toMatchObject({ bankId: "amex-jp", skippedRows: 0, paymentRows: 1 });
    expect(brief(r)).toEqual([
      ["2026-07-02", "KAKUU CLOUD, INC.", -1_479, null],
      ["2026-07-05", "架空の航空会社", -52_000, null],
      ["2026-07-20", "架空の航空会社 払戻", 52_000, null],
    ]);
  });

  it("ビューカード: 会員番号の行・払い戻しの列 (以前は払い戻しを落とした)", () => {
    const r = parseBankOrCardCsv(
      csv(
        "会員番号,****-****-****-1234",
        "対象カード,「架空」カード",
        "お支払日,2026年05月07日",
        '今回お支払金額,"2,524"',
        "",
        "ご利用年月日,ご利用箇所,ご利用額,払戻額,ご請求額（うち手数料・利息）,支払区分（回数）,今回回数,今回ご請求額・弁済金（うち手数料・利息）,現地通貨額,通貨略称,換算レート",
        "****-****-****-1234 架空　太郎",
        '2026/03/21,架空駅　オートチャージ,"3,000",,"3,000",１回払,,"3,000",,   ,',
        "2026/03/25,架空駅　払いもどし,,\"1,000\",\"-1,000\",１回払,,\"-1,000\",,   ,",
        "2026/03/31,カード年会費,524,,524,１回払,,524,,   ,",
      ),
      "card",
      TODAY,
    );
    expect(r).toMatchObject({ bankId: "view-card", skippedRows: 0, statementTotal: 2_524, totalSource: "stated", billedSum: 2_524, paymentDate: "2026-05-07" });
    expect(brief(r)).toEqual([
      ["2026-03-21", "架空駅　オートチャージ", -3_000, null],
      ["2026-03-25", "架空駅　払いもどし", 1_000, null],
      ["2026-03-31", "カード年会費", -524, null],
    ]);
  });

  it("イオンカード: 日付は YYMMDD。分割・ボーナス払いの明細 (列の並びが違う) は取り込まない", () => {
    const r = parseBankOrCardCsv(
      csv(
        "ご利用カード,架空カード,,,,,,,",
        "今回ご請求金額,6150,,,,,,,",
        "お支払い日,2026年 7月 2日,,,,,,,",
        "ご指定口座,,,,,,,,",
        "金融機関,支店,口座番号,名義人,,,,,",
        "架空銀行,架空支店,*******,カクウ タロウ,,,,,",
        "ご利用明細,,,,,,,,",
        "ご利用日,利用者区分,ご利用先,支払方法,,,ご利用金額,備考,",
        "260518,本人,架空のコンビニ,１回,,,100,,",
        "260520,本人,架空のスーパー,１回,,,6050,,",
        "分割・ボーナス払い明細,,,,,,,,",
        "ご利用日,ご利用先,支払回数,ご利用金額,実質年率,お支払い総額,今回ご請求金額,内手数料,今回回数",
        "260110,架空の家電店,10,120000,12.00,126000,12600,600,5",
      ),
      "card",
      TODAY,
    );
    expect(r).toMatchObject({
      bankId: "aeon-card",
      skippedRows: 0,
      statementTotal: 6_150,
      totalSource: "stated",
      paymentDate: "2026-07-02",
      otherSectionRows: 1,
    });
    expect(brief(r)).toEqual([
      ["2026-05-18", "架空のコンビニ", -100, null],
      ["2026-05-20", "架空のスーパー", -6_050, null],
    ]);
  });

  it("三菱UFJカード・au PAY カード: 別のカードの名前を付けない (以前は JCB・楽天カードとして読んだ)", () => {
    const mufg = parseBankOrCardCsv(
      csv(
        '"確定情報","お支払日","ご利用店名（海外ご利用店名／海外都市名）","ご利用日","支払回数","何回目","ご利用金額（円）","現地通貨額・通貨名称・換算レート"',
        '"","","【架空　太郎　様】","","","","",""',
        '"確定","2026年4月10日","架空のガソリンスタンド","2026年3月14日","1回払い","","6,050",""',
      ),
      "card",
      TODAY,
    );
    expect(mufg).toMatchObject({ bankId: "mufg-card", bankName: "三菱UFJカード", paymentDate: "2026-04-10", skippedRows: 0 });
    expect(brief(mufg)).toEqual([["2026-03-14", "架空のガソリンスタンド", -6_050, null]]);

    const au = parseBankOrCardCsv(
      csv('"ご利用者","支払区分","利用日","利用店名","利用金額","摘要"', '"本人(0000)","通常払い","2026/02/26","架空の通信料金","330",""'),
      "card",
      TODAY,
    );
    expect(au).toMatchObject({ bankId: "aupay-card", skippedRows: 0 });
    expect(brief(au)).toEqual([["2026-02-26", "架空の通信料金", -330, null]]);
  });

  it("三井住友カード (見出しの無い形式): 分割払い・返品・日付の無い調整の行・合計の行 (以前は読めなかった)", () => {
    const r = parseBankOrCardCsv(
      csv(
        "架空　太郎　様,4980-00**-****-****,架空カード",
        "2026/04/12,架空の家電店,48000,３,１,16000,",
        "2026/04/15,KAKUU CLOUD SERVICE,3530,１,１,3530,24.90　USD　141.767　04 15",
        "2026/04/20,架空の文具店,-1100,１,１,-1100,返品",
        ",ＷＥＢ明細書年会費割引,,,,-1100,（うち消費税等―１００円）",
        "架空　花子　様,4980-00**-****-****,架空カード（家族）",
        "2026/04/22,架空のスーパー,2500,１,１,2500,",
        ",,,,,19830,",
      ),
      "card",
      TODAY,
    );
    expect(r).toMatchObject({ bankId: "smcc-card", bankName: "三井住友カード", category: "card", fallback: false, skippedRows: 0 });
    expect(brief(r)).toEqual([
      ["2026-04-12", "架空の家電店", -48_000, null],
      ["2026-04-15", "KAKUU CLOUD SERVICE", -3_530, null],
      ["2026-04-20", "架空の文具店", 1_100, null],
      ["2026-04-22", "架空のスーパー", -2_500, null],
    ]);
    // 16,000 + 3,530 − 1,100 − 1,100 + 2,500 = 19,830 (合計の行と同じ)
    expect(r).toMatchObject({ statementTotal: 19_830, totalSource: "stated", billedSum: 19_830 });
    expect(r.undatedRows).toEqual([{ description: "ＷＥＢ明細書年会費割引", amount: -1_100 }]);
  });

  it("d カード (同じ見出しの無い形式) は、カードの名前から見分ける", () => {
    const r = parseBankOrCardCsv(
      csv("架空　太郎 様,1234-56**-****-7890,ｄカード", "2026/07/05,ｄ払いＢ／架空のコンビニ,1000,１,１,1000,ｄ払いＢ／架空のコンビニ", ",,,,,1000,"),
      "card",
      TODAY,
    );
    expect(r).toMatchObject({ bankId: "dcard", bankName: "dカード", statementTotal: 1_000 });
    expect(brief(r)).toEqual([["2026-07-05", "ｄ払いＢ／架空のコンビニ", -1_000, null]]);
  });

  it("見出しも 1 行目も無いカードの明細 (未確定分): 行の形から読む", () => {
    const r = parseBankOrCardCsv(
      csv("2026/6/15,架空の文具店,ご本人,1回払い,,'26/07,3645,3645,,,,,", "2026/6/18,架空の本屋,ご本人,1回払い,,'26/07,1980,1980,,,,,"),
      "card",
      TODAY,
    );
    expect(r).toMatchObject({ bankId: "unknown", fallback: true, category: "card" });
    expect(brief(r)).toEqual([
      ["2026-06-15", "架空の文具店", -3_645, null],
      ["2026-06-18", "架空の本屋", -1_980, null],
    ]);
  });

  it("見出しで列を探すので、知らないカードでも金額を取り違えない", () => {
    const r = parseBankOrCardCsv(
      csv("お取引日,ご利用店舗,ご利用金額,備考", "2026/08/03,架空のガソリンスタンド,\"6,050\",", "2026/08/09,架空のガソリンスタンド,\"-6,050\",取消"),
      "card",
      TODAY,
    );
    expect(r).toMatchObject({ fallback: true, statementTotal: null, totalSource: null });
    expect(brief(r)).toEqual([
      ["2026-08-03", "架空のガソリンスタンド", -6_050, null],
      ["2026-08-09", "架空のガソリンスタンド", 6_050, null],
    ]);
  });
});

describe("口座の種類と、CSV の種類が違う時", () => {
  const cardCsv = csv(
    '"利用日","利用店名・商品名","利用者","支払方法","利用金額","支払手数料","支払総額","1月支払金額","2月繰越残高","新規サイン"',
    '"2026/12/03","架空の文具店","本人","1回払い","2750","0","2750","2750","0","*"',
  );
  const amexCsv = csv(
    "ご利用日,データ処理日,ご利用内容,カード会員様名,会員番号 #,金額,海外通貨利用金額,換算レート",
    "2026/07/05,2026/07/06,架空の航空会社,TARO KAKUU,-12345,\"52,000\",,",
  );
  const bankCsv = csv('"日付","内容","出金金額(円)","入金金額(円)","残高(円)","メモ"', '"2026/01/05","振替","10,000",,"190,000","-"');

  it("カードの明細を、銀行の口座に取り込ませない (カードの利用を、口座への入金として読まない)", () => {
    expect(parseBankOrCardCsv(cardCsv, "bank", TODAY)).toMatchObject({
      transactions: [],
      mismatch: { category: "card", bankName: "楽天カード" },
    });
    // 銀行の読み方でも列が見つかってしまう形式 (日付・内容・金額)
    expect(parseBankOrCardCsv(amexCsv, "bank", TODAY)).toMatchObject({
      transactions: [],
      mismatch: { category: "card", bankName: "アメリカン・エキスプレス" },
    });
    // 見出しの無いカードの明細
    expect(
      parseBankOrCardCsv(csv("架空　太郎　様,4980-00**-****-****,架空カード", "2026/04/12,架空の家電店,48000,１,１,48000,", ",,,,,48000,"), "bank", TODAY),
    ).toMatchObject({ transactions: [], mismatch: { category: "card", bankName: "三井住友カード" } });
  });

  it("銀行の明細を、カードの口座に取り込ませない", () => {
    expect(parseBankOrCardCsv(bankCsv, "card", TODAY)).toMatchObject({
      transactions: [],
      mismatch: { category: "bank", bankName: "住信SBIネット銀行" },
    });
    // 名前の付かない銀行の明細: 入金と出金の列が両方あれば、銀行の明細 (以前は、入金の列をカードの利用金額として読んだ)
    expect(
      parseBankOrCardCsv(csv("お取引日,摘要,お支払金額,お預り金額,残高", "2026/05/10,ﾌﾘｺﾐ ｶ)ｶｸｳ,,110000,210000"), "card", TODAY),
    ).toMatchObject({ transactions: [], mismatch: { category: "bank", bankName: null } });
  });

  it("名前の付かないカードの明細を、銀行の口座に取り込ませない (形式の名前は出さない)", () => {
    expect(
      parseBankOrCardCsv(csv("お取引日,ご利用店舗,ご利用金額,備考", "2026/08/03,架空のガソリンスタンド,\"6,050\","), "bank", TODAY),
    ).toMatchObject({ transactions: [], mismatch: { category: "card", bankName: null } });
    expect(
      parseBankOrCardCsv(csv("2026/6/15,架空の文具店,ご本人,1回払い,,'26/07,3645,3645,,,,,", "2026/6/18,架空の本屋,ご本人,1回払い,,'26/07,1980,1980,,,,,"), "bank", TODAY),
    ).toMatchObject({ transactions: [], mismatch: { category: "card", bankName: null } });
  });

  it("種類を決めない時 (auto) は、見出しに合う方で読む", () => {
    expect(parseBankOrCardCsv(cardCsv, "auto", TODAY)).toMatchObject({ bankId: "rakuten-card", category: "card" });
    expect(parseBankOrCardCsv(amexCsv, "auto", TODAY)).toMatchObject({ bankId: "amex-jp", category: "card" });
    expect(parseBankOrCardCsv(bankCsv, "auto", TODAY)).toMatchObject({ bankId: "sumishin-sbi", category: "bank" });
  });
});

describe("文字コード", () => {
  it("Shift_JIS の CSV を読む (半角カナ・円記号)", () => {
    // 「日付,摘要,出金,入金,残高」「2026/04/01,ｶｸｳｼﾖｳｼﾞ,,"\1,000",1000」を Shift_JIS にしたもの
    const hex =
      "93fa95742c934597762c8f6f8be02c93fc8be02c8e638d820d0a323032362f30342f30312cb6b8b3bcd6b3bcde2c2c225c312c303030222c31303030";
    const bytes = new Uint8Array(hex.match(/../g)!.map((b) => parseInt(b, 16)));
    const r = parseBankOrCardCsvBytes(bytes.buffer, "bank", TODAY);
    expect(r.encoding).toBe("shift_jis");
    expect(brief(r)).toEqual([["2026-04-01", "ｶｸｳｼﾖｳｼﾞ", 1_000, 1_000]]);
  });
  it("UTF-8 (BOM 付き) の CSV を読む", () => {
    const r = parseBankOrCardCsvBytes(new TextEncoder().encode("﻿日付,摘要,出金,入金,残高\n2026/04/01,架空の店,500,,9500").buffer as ArrayBuffer, "bank", TODAY);
    expect(r.encoding).toBe("utf-8");
    expect(brief(r)).toEqual([["2026-04-01", "架空の店", -500, 9_500]]);
  });
});

describe("名前を付ける形式の一覧", () => {
  it("銀行とカードの両方がある。id は重ならない", () => {
    const list = supportedBanks();
    expect(new Set(list.map((b) => b.id)).size).toBe(list.length);
    expect(list.filter((b) => b.category === "bank").length).toBeGreaterThanOrEqual(10);
    expect(list.filter((b) => b.category === "card").map((b) => b.id)).toEqual(
      expect.arrayContaining(["rakuten-card", "smcc-card", "dcard", "jcb-card", "amex-jp", "paypay-card"]),
    );
  });
});
