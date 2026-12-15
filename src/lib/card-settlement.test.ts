import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { installTestDb, type TestDb } from "@/test-stubs/test-db";
import {
  cannotBeCardSettlementText,
  findCombinedEvidence,
  findSettlementEvidence,
  findSettlementsBookedAsExpense,
  indexCardUsage,
  loadImportSettlements,
  loadSettlementEvidence,
  looksLikeCardSettlement,
  looksLikeCardSettlementText,
  matchStatementUnit,
  normalizeStatementText,
  settlementEvidenceText,
  type CardStatementUnit,
  type CardUsageRow,
} from "@/lib/card-settlement";
import { importBankTransactions, journalizeBankTransaction, loadStatementImports } from "@/lib/bank-journal";
import { reassignLines, undoLastReassign } from "@/lib/account-reassign";
import type { ParsedTransaction } from "@/lib/csv-import";
import type { BankTransaction } from "@/types";

describe("カードの引き落としの見分け (摘要の文字)", () => {
  it("半角カナ・長音のゆれを揃える", () => {
    expect(normalizeStatementText("ﾐﾂｲｽﾐﾄﾓｶ-ﾄﾞ")).toBe("ミツイスミトモカード");
    expect(normalizeStatementText("ﾗｸﾃﾝ ｶｰﾄﾞ ｻｰﾋﾞｽ")).toBe("ラクテンカードサービス");
    // 小さいカナは大きく (銀行の明細は「ｸﾚｼﾞﾂﾄ」と書く)
    expect(normalizeStatementText("クレジット")).toBe(normalizeStatementText("ｸﾚｼﾞﾂﾄ"));
  });

  it("濁点・半濁点を 1 文字として書く銀行の摘要 (「ト゛」「ヒ゜」) も、前の文字と 1 つにする", () => {
    expect(normalizeStatementText("ラクテンカ－ト゛サ－ヒ゛ス")).toBe("ラクテンカードサービス");
    expect(normalizeStatementText("ヘ゜イヘ゜イ")).toBe("ペイペイ");
  });

  it.each([
    "ﾐﾂｲｽﾐﾄﾓｶ-ﾄﾞ",
    "ラクテンカードサービス",
    "口座振替 ＪＣＢ",
    "ｸﾚｼﾞｯﾄ ｾｿﾞﾝ",
    "ｸﾚｼﾞﾂﾄ ｶｸｳ",
    "AMEX",
    "ｵﾘｺ",
    "イオンカード",
    "ﾋﾞﾕｰｶｰﾄﾞ",
    // 実際の明細の書き方 (会社の名前は一般のもの)
    "ラクテンカ－ト゛サ－ヒ゛ス",
    "ミツイスミトモカード（カ",
    "カ)ビユ-カ-ド",
    "口座振替３ ＧＰマ－ケテイング",
    "ｼﾞｴ-ｼ-ﾋﾞ-",
    "アメリカン・エキスプレス",
    "自払 ｶｸｳｶｰﾄﾞ",
  ])("引き落とし: %s", (d) => {
    expect(looksLikeCardSettlementText(d)).toBe(true);
  });

  it.each([
    "カード", // 通帳の ATM 引き出し
    "ｶｰﾄﾞ",
    "カード ATM",
    "カード 引出",
    "ｶｰﾄﾞ ｾﾌﾞﾝｷﾞﾝｺｳ",
    "Vデビット アマゾン",
    "VISAデビット ｺﾝﾋﾞﾆ",
    "ﾋﾞｻﾞﾃﾞﾋﾞﾂﾄ ｶｸｳｼｮｳﾃﾝ",
    "VISAﾃﾞﾋﾞﾂﾄ ｶｸｳｼｮｳﾃﾝ",
    "ｷﾔﾂｼﾕｶｰﾄﾞ ﾃｽｳﾘﾖｳ",
    "カードローン返済",
    "振込 カ)サンプル",
    "電気料金 4月分",
    "口座振替３ カクウデンリヨク",
    "",
  ])("引き落としではない: %s", (d) => {
    expect(looksLikeCardSettlementText(d)).toBe(false);
  });

  it("摘要から、カードの引き落としではないと分かるもの (金額が同じでも候補にしない)", () => {
    for (const d of ["Vデビット アマゾン", "カード ATM", "振込 カ)サンプル", "カードローン返済", "ｶｰﾄﾞ ｾﾌﾞﾝｷﾞﾝｺｳ"]) {
      expect(cannotBeCardSettlementText(d)).toBe(true);
    }
    for (const d of ["口座振替３ ＧＰマ－ケテイング", "自払", "電気料金 4月分", ""]) {
      expect(cannotBeCardSettlementText(d)).toBe(false);
    }
  });

  it("銀行口座から出ていった明細だけ (入金・カードの明細は対象外)", () => {
    const tx = { description: "ﾐﾂｲｽﾐﾄﾓｶ-ﾄﾞ", is_income: false };
    expect(looksLikeCardSettlement(tx, { account_type: "bank" })).toBe(true);
    expect(looksLikeCardSettlement(tx, undefined)).toBe(true);
    expect(looksLikeCardSettlement({ ...tx, is_income: true }, { account_type: "bank" })).toBe(false);
    expect(looksLikeCardSettlement({ ...tx, is_income: 1 as unknown as boolean }, { account_type: "bank" })).toBe(false);
    expect(looksLikeCardSettlement(tx, { account_type: "credit_card" })).toBe(false);
  });
});

const parsed = (date: string, description: string, amount: number, extra: Partial<ParsedTransaction> = {}) => ({
  date,
  description,
  amount,
  is_income: false,
  balance_after: null,
  suggested_account_code: null,
  suggested_account_name: null,
  ...extra,
});

describe("カードの引き落としの仕訳 (DB)", () => {
  let t: TestDb;
  beforeEach(() => {
    t = installTestDb();
    t.raw.exec(
      `INSERT INTO bank_accounts (id, name, bank_name, account_type) VALUES
         ('bank', '事業用口座', 'サンプル銀行', 'bank'),
         ('card', '事業用カード', 'サンプルカード', 'credit_card')`,
    );
  });
  afterEach(() => t.close());

  const txRows = () => t.all<BankTransaction>("SELECT * FROM bank_transactions ORDER BY date, description");
  const lines = (journalId: string) =>
    t.all<{ account_code: string; debit_amount: number; credit_amount: number; tax_code: string; tax_amount: number }>(
      "SELECT account_code, debit_amount, credit_amount, tax_code, tax_amount FROM journal_lines WHERE journal_id = ? ORDER BY debit_amount DESC",
      journalId,
    );

  it("未払金の支払い (借方 未払金 / 貸方 普通預金・消費税なし) にする。自動登録ルールの科目は使わない", async () => {
    t.raw.exec(
      `INSERT INTO auto_rules (id, is_income, match_text, match_type, action_type, account_code, account_name, tax_code, is_enabled)
       VALUES ('r1', 0, 'カード', 'contains', 'suggest_journal', '699', '雑費', 'P10', 1)`,
    );
    await importBankTransactions("bank", [parsed("2026-04-27", "ﾐﾂｲｽﾐﾄﾓｶ-ﾄﾞ", 52_300)]);
    const journalId = await journalizeBankTransaction(txRows()[0], { account_type: "bank" }, { asCardSettlement: true });
    expect(lines(journalId)).toEqual([
      { account_code: "210", debit_amount: 52_300, credit_amount: 0, tax_code: "OUT", tax_amount: 0 },
      { account_code: "110", debit_amount: 0, credit_amount: 52_300, tax_code: "OUT", tax_amount: 0 },
    ]);
    expect(txRows()[0]).toMatchObject({ status: "matched", journal_id: journalId });
    expect(t.scalar("SELECT accepted_count FROM auto_rules WHERE id = 'r1'")).toBe(0);
  });

  it("入金・カードの明細は、引き落としにできない", async () => {
    await importBankTransactions("bank", [parsed("2026-04-10", "振込", 1_000, { is_income: true })]);
    await importBankTransactions("card", [parsed("2026-04-05", "文具店", 2_200)]);
    const [income, cardRow] = [txRows().find((r) => r.bank_account_id === "bank")!, txRows().find((r) => r.bank_account_id === "card")!];
    await expect(
      journalizeBankTransaction(income, { account_type: "bank" }, { asCardSettlement: true }),
    ).rejects.toThrow("入金");
    await expect(
      journalizeBankTransaction(cardRow, { account_type: "credit_card" }, { asCardSettlement: true }),
    ).rejects.toThrow("カードの明細");
    expect(t.scalar("SELECT COUNT(*) FROM journals")).toBe(0);
  });

  it("経費で仕訳した引き落としを見つけ、未払金に付け替えて、取り消しで戻せる", async () => {
    await importBankTransactions("bank", [
      parsed("2026-03-27", "ﾐﾂｲｽﾐﾄﾓｶ-ﾄﾞ", 30_000),
      parsed("2026-04-27", "ﾐﾂｲｽﾐﾄﾓｶ-ﾄﾞ", 52_300),
      parsed("2026-04-28", "電気料金", 8_800, { suggested_account_name: "水道光熱費" }),
    ]);
    const rows = txRows();
    // 3 月は未払金の支払いとして、4 月は「仕訳」(雑費) で作ってしまった
    await journalizeBankTransaction(rows[0], { account_type: "bank" }, { asCardSettlement: true });
    const wrong = await journalizeBankTransaction(rows[1], { account_type: "bank" });
    await journalizeBankTransaction(rows[2], { account_type: "bank" });
    expect(lines(wrong)[0]).toMatchObject({ account_code: "699", tax_code: "P10" });

    const found = await findSettlementsBookedAsExpense({ from: "2026-01-01", to: "2026-12-31" });
    expect(found.map((f) => [f.date, f.amount, f.accountNames])).toEqual([["2026-04-27", 52_300, ["雑費"]]]);
    expect(await findSettlementsBookedAsExpense({ from: "2025-01-01", to: "2025-12-31" })).toEqual([]);

    await reassignLines({ lineIds: found[0].lineIds, toCode: "210" });
    expect(lines(wrong)[0]).toMatchObject({ account_code: "210", tax_code: "OUT", tax_amount: 0 });
    expect(await findSettlementsBookedAsExpense()).toEqual([]);

    await undoLastReassign();
    expect(lines(wrong)[0]).toMatchObject({ account_code: "699", tax_code: "P10", tax_amount: 4_754 });
  });

  it("仕訳帳で手で入れた引き落としも見つける (預金から払って、借方が経費のものだけ)", async () => {
    const journal = (id: string, date: string, description: string, ls: [string, number, number][]) => {
      t.raw.prepare("INSERT INTO journals (id, date, description) VALUES (?, ?, ?)").run(id, date, description);
      const stmt = t.raw.prepare(
        "INSERT INTO journal_lines (id, journal_id, account_code, account_name, debit_amount, credit_amount, tax_code) VALUES (?, ?, ?, ?, ?, ?, 'P10')",
      );
      ls.forEach(([code, debit, credit], i) => stmt.run(`${id}-${i}`, id, code, code === "699" ? "雑費" : code, debit, credit));
    };
    journal("m1", "2026-05-27", "ラクテンカードサービス 5月分", [["699", 41_000, 0], ["110", 0, 41_000]]);
    journal("m2", "2026-05-27", "ラクテンカードサービス 5月分", [["210", 41_000, 0], ["110", 0, 41_000]]); // 未払金で入れた (正しい)
    journal("m3", "2026-05-28", "デビット コンビニ", [["699", 500, 0], ["110", 0, 500]]); // デビットは引き落としではない
    journal("m4", "2026-05-29", "セゾンカード 返金", [["110", 1_000, 0], ["699", 0, 1_000]]); // 入金
    journal("m5", "2025-05-27", "ラクテンカードサービス 前の年", [["699", 9_000, 0], ["110", 0, 9_000]]);
    const found = await findSettlementsBookedAsExpense({ from: "2026-01-01", to: "2026-12-31" });
    expect(found.map((f) => [f.journalId, f.tx, f.date, f.amount, f.accountNames])).toEqual([
      ["m1", null, "2026-05-27", 41_000, ["雑費"]],
    ]);
    expect((await findSettlementsBookedAsExpense()).map((f) => f.journalId)).toEqual(["m1", "m5"]);
    await reassignLines({ lineIds: found[0].lineIds, toCode: "210" });
    expect((await findSettlementsBookedAsExpense()).map((f) => f.journalId)).toEqual(["m5"]);
  });
});

describe("金額で突き合わせる (カードの請求額 ↔ 銀行口座からの引き落とし) — 純関数", () => {
  const unit = (over: Partial<CardStatementUnit> = {}): CardStatementUnit => ({
    importId: "imp-1",
    cardAccountId: "card",
    cardAccountName: "事業用カード",
    dateFrom: "2026-03-01",
    dateTo: "2026-03-31",
    count: 12,
    netTotal: 52_300,
    statementTotal: null,
    paymentDate: null,
    ...over,
  });
  const usage = (rows: [string, number][], card = "card"): CardUsageRow[] =>
    rows.map(([date, signed]) => ({
      cardAccountId: card,
      cardAccountName: card === "card" ? "事業用カード" : "もう 1 枚のカード",
      date,
      amount: Math.abs(signed),
      is_income: signed < 0,
    }));
  const none = indexCardUsage([]);

  it("取り込んだ明細の利用の合計と同じ金額で、最後の利用日の翌日〜75 日後の出金", () => {
    const u = unit();
    expect(matchStatementUnit({ date: "2026-04-27", amount: 52_300 }, u)).toBe("import");
    expect(matchStatementUnit({ date: "2026-04-01", amount: 52_300 }, u)).toBe("import");
    expect(matchStatementUnit({ date: "2026-06-14", amount: 52_300 }, u)).toBe("import"); // 75 日後
    expect(matchStatementUnit({ date: "2026-03-31", amount: 52_300 }, u)).toBeNull(); // 利用の期間の中
    expect(matchStatementUnit({ date: "2026-06-15", amount: 52_300 }, u)).toBeNull(); // 76 日後
    expect(matchStatementUnit({ date: "2026-04-27", amount: 52_301 }, u)).toBeNull();
    expect(matchStatementUnit({ date: "2026-04-27", amount: 0 }, unit({ netTotal: 0 }))).toBeNull();
  });

  it("請求額が分かる明細は、請求額と比べる (分割払いで、利用の合計と違う)。支払日が分かる時は、その 3 日前〜10 日後", () => {
    const u = unit({ netTotal: 100_000, statementTotal: 36_240, paymentDate: "2026-04-27" });
    expect(matchStatementUnit({ date: "2026-04-27", amount: 36_240 }, u)).toBe("statement_total");
    expect(matchStatementUnit({ date: "2026-04-24", amount: 36_240 }, u)).toBe("statement_total");
    expect(matchStatementUnit({ date: "2026-05-07", amount: 36_240 }, u)).toBe("statement_total"); // 連休の後
    expect(matchStatementUnit({ date: "2026-04-23", amount: 36_240 }, u)).toBeNull();
    expect(matchStatementUnit({ date: "2026-05-08", amount: 36_240 }, u)).toBeNull();
    // 利用の合計と同じ金額でも根拠にする (一括払いだけの月は、請求額と同じ)
    expect(matchStatementUnit({ date: "2026-04-27", amount: 100_000 }, u)).toBe("import");
  });

  it("根拠: 請求額と同じ明細を、利用の合計と同じ明細より先に。同じ順位なら利用日が新しい方", () => {
    const march = unit({ importId: "mar", netTotal: 30_000 });
    const april = unit({ importId: "apr", dateFrom: "2026-04-01", dateTo: "2026-04-30", netTotal: 30_000 });
    const stated = unit({ importId: "st", dateFrom: "2026-02-01", dateTo: "2026-04-10", netTotal: 99_999, statementTotal: 30_000 });
    expect(findSettlementEvidence({ date: "2026-05-27", amount: 30_000 }, [march, april], none)).toMatchObject({
      basis: "import",
      importId: "apr",
      from: "2026-04-01",
      to: "2026-04-30",
      count: 12,
      total: 30_000,
    });
    expect(findSettlementEvidence({ date: "2026-05-27", amount: 30_000 }, [march, april, stated], none)).toMatchObject({
      basis: "statement_total",
      importId: "st",
    });
    expect(findSettlementEvidence({ date: "2026-05-27", amount: 30_001 }, [march, april, stated], none)).toBeNull();
  });

  it("明細を月ごとに取り込んでいない時: 締め日で区切った 1 か月の利用の合計と同じ金額 (月末締め・翌月 27 日払い)", () => {
    const rows = usage([
      ["2026-02-27", 9_999],
      ["2026-03-03", 12_000],
      ["2026-03-15", 3_300],
      ["2026-03-20", -1_100], // 返金
      ["2026-03-31", 8_800],
      ["2026-04-02", 7_000],
    ]);
    const found = findSettlementEvidence({ date: "2026-04-27", amount: 23_000 }, [], indexCardUsage(rows));
    expect(found).toEqual({
      cardAccountId: "card",
      cardAccountName: "事業用カード",
      basis: "period",
      importId: null,
      from: "2026-03-03",
      to: "2026-03-31",
      count: 4,
      total: 23_000,
    });
    expect(settlementEvidenceText(found!)).toBe(
      "カード「事業用カード」の 2026-03-03〜2026-03-31 の利用 4 件の合計 23,000 円と同じ金額です。",
    );
  });

  it("締め日が月の途中の会社 (15 日締め・翌月 10 日払い) でも、区切って合う期間があれば見つける", () => {
    const rows = usage([
      ["2026-03-10", 5_000], // 前の期間
      ["2026-03-16", 12_000],
      ["2026-03-30", 3_300],
      ["2026-04-15", 8_800],
      ["2026-04-16", 7_000], // 次の期間
    ]);
    expect(findSettlementEvidence({ date: "2026-05-11", amount: 24_100 }, [], indexCardUsage(rows))).toMatchObject({
      basis: "period",
      from: "2026-03-16",
      to: "2026-04-15",
      count: 3,
    });
  });

  it("1 件だけの期間・締めてから 10 日未満の出金・66 日より後の出金は、根拠にしない", () => {
    expect(findSettlementEvidence({ date: "2026-04-27", amount: 3_000 }, [], indexCardUsage(usage([["2026-03-10", 3_000]])))).toBeNull();
    const two = indexCardUsage(usage([["2026-03-10", 3_000], ["2026-03-12", 2_000]]));
    expect(findSettlementEvidence({ date: "2026-03-20", amount: 5_000 }, [], two)).toBeNull(); // 8 日後
    expect(findSettlementEvidence({ date: "2026-03-22", amount: 5_000 }, [], two)).toMatchObject({ basis: "period", count: 2 });
    expect(findSettlementEvidence({ date: "2026-05-16", amount: 5_000 }, [], two)).toMatchObject({ basis: "period" });
    expect(findSettlementEvidence({ date: "2026-06-20", amount: 5_000 }, [], two)).toBeNull();
  });

  it("カードが 2 枚ある時は、合う方のカードを根拠にする", () => {
    const rows = [
      ...usage([["2026-03-05", 1_000], ["2026-03-06", 2_000]]),
      ...usage([["2026-03-05", 4_000], ["2026-03-06", 5_000]], "card2"),
    ];
    expect(findSettlementEvidence({ date: "2026-04-10", amount: 9_000 }, [], indexCardUsage(rows))).toMatchObject({
      cardAccountId: "card2",
      cardAccountName: "もう 1 枚のカード",
      total: 9_000,
    });
  });

  describe("まとめて引き落とされた明細 (同じ会社のカード 2 枚・本会員と家族カード)", () => {
    const second = (over: Partial<CardStatementUnit> = {}) =>
      unit({ importId: "b", cardAccountId: "card2", cardAccountName: "もう 1 枚のカード", dateFrom: "2026-03-02", dateTo: "2026-03-30", count: 5, netTotal: 12_500, ...over });

    it("同じ支払いの回の明細 2 回分を足した額と同じ出金", () => {
      const a = unit({ importId: "a", netTotal: 30_000 });
      const b = second();
      expect(findCombinedEvidence({ date: "2026-04-27", amount: 42_500 }, [a, b])).toEqual({
        cardAccountId: "card",
        cardAccountName: "事業用カード",
        basis: "combined",
        importId: null,
        from: "2026-03-01",
        to: "2026-03-31",
        count: 17,
        total: 42_500,
        parts: [
          { cardAccountId: "card", cardAccountName: "事業用カード", importId: "a", from: "2026-03-01", to: "2026-03-31", count: 12, total: 30_000 },
          { cardAccountId: "card2", cardAccountName: "もう 1 枚のカード", importId: "b", from: "2026-03-02", to: "2026-03-30", count: 5, total: 12_500 },
        ],
      });
      // 1 回分とそのまま合う出金は、そちらが先
      expect(findSettlementEvidence({ date: "2026-04-27", amount: 30_000 }, [a, b], none)).toMatchObject({ basis: "import", importId: "a" });
      expect(findSettlementEvidence({ date: "2026-04-27", amount: 42_500 }, [a, b], none)).toMatchObject({ basis: "combined" });
      // 足しても合わない・明細が 1 回分しか無い
      expect(findCombinedEvidence({ date: "2026-04-27", amount: 42_501 }, [a, b])).toBeNull();
      expect(findCombinedEvidence({ date: "2026-04-27", amount: 42_500 }, [a])).toBeNull();
      // 利用が 0 円・返金だけの明細は足さない
      expect(findCombinedEvidence({ date: "2026-04-27", amount: 30_000 }, [a, second({ netTotal: 0 })])).toBeNull();
    });

    it("同じカードの続きの月 (3 月分と 4 月分) は、足さない (支払いの回が違う)", () => {
      const march = unit({ importId: "mar", netTotal: 30_000 });
      const april = unit({ importId: "apr", dateFrom: "2026-04-01", dateTo: "2026-04-30", netTotal: 12_500 });
      expect(findCombinedEvidence({ date: "2026-05-27", amount: 42_500 }, [march, april])).toBeNull();
    });

    it("請求額・支払日が分かる明細は、請求額を足す。支払日が違う明細は足さない", () => {
      const p1 = unit({ importId: "p1", netTotal: 100_000, statementTotal: 20_000, paymentDate: "2026-04-27" });
      const p2 = second({ importId: "p2", dateFrom: "2026-02-16", dateTo: "2026-03-15", count: 12, netTotal: 15_000, statementTotal: 15_000, paymentDate: "2026-04-27" });
      expect(findCombinedEvidence({ date: "2026-04-27", amount: 35_000 }, [p1, p2])).toMatchObject({
        cardAccountId: "card2",
        from: "2026-02-16",
        to: "2026-03-31",
        count: 24,
        parts: [
          { importId: "p2", total: 15_000 },
          { importId: "p1", total: 20_000 },
        ],
      });
      const other = { ...p2, paymentDate: "2026-04-10" };
      expect(findCombinedEvidence({ date: "2026-04-27", amount: 35_000 }, [p1, other])).toBeNull();
      expect(findCombinedEvidence({ date: "2026-04-10", amount: 35_000 }, [p1, other])).toBeNull();
      // 片方だけ支払日が分かる時は、利用の期間が 1 回の締めに収まるかで見る
      expect(findCombinedEvidence({ date: "2026-04-27", amount: 32_500 }, [p1, second()])).toMatchObject({ count: 17, total: 32_500 });
    });

    it("3 回分まで足す。同じ数の組が 2 つあって決められない時は、根拠にしない", () => {
      const a = unit({ importId: "a", netTotal: 10_000 });
      const b = second({ importId: "b", netTotal: 7_000 });
      const c = second({ importId: "c", cardAccountId: "card3", cardAccountName: "3 枚目のカード", netTotal: 5_500 });
      expect(
        findCombinedEvidence({ date: "2026-04-27", amount: 22_500 }, [a, b, c])
          ?.parts?.map((p) => p.importId)
          .sort(),
      ).toEqual(["a", "b", "c"]);
      const d = second({ importId: "d", cardAccountId: "card4", cardAccountName: "4 枚目のカード", netTotal: 1_000 });
      expect(findCombinedEvidence({ date: "2026-04-27", amount: 23_500 }, [a, b, c, d])).toBeNull(); // 4 回分は探さない
      // 10,000 + 20,000 が 2 通り
      const x = unit({ importId: "x", netTotal: 10_000 });
      const y = second({ importId: "y", netTotal: 10_000 });
      const z = second({ importId: "z", cardAccountId: "card3", cardAccountName: "3 枚目のカード", netTotal: 20_000 });
      expect(findCombinedEvidence({ date: "2026-04-27", amount: 30_000 }, [x, y, z])).toBeNull();
    });
  });

  it("根拠の文", () => {
    const base = { cardAccountId: "card", cardAccountName: "事業用カード", importId: "i", from: "2026-03-01", to: "2026-03-31", count: 12, total: 52_300 };
    expect(
      settlementEvidenceText({
        ...base,
        basis: "combined",
        importId: null,
        count: 17,
        total: 42_500,
        parts: [
          { cardAccountId: "card", cardAccountName: "事業用カード", importId: "a", from: "2026-03-01", to: "2026-03-31", count: 12, total: 30_000 },
          { cardAccountId: "card2", cardAccountName: "もう 1 枚のカード", importId: "b", from: "2026-03-30", to: "2026-03-30", count: 5, total: 12_500 },
        ],
      }),
    ).toBe(
      "カードの明細 2 回分 (「事業用カード」の明細 (2026-03-01〜2026-03-31 の利用 12 件) 30,000 円 + " +
        "「もう 1 枚のカード」の明細 (2026-03-30 の利用 5 件) 12,500 円) を足した額 42,500 円と同じ金額です (まとめて引き落とされた分)。",
    );
    expect(settlementEvidenceText({ ...base, basis: "statement_total" })).toBe(
      "カード「事業用カード」の明細 (2026-03-01〜2026-03-31 の利用 12 件) の今回の請求額 52,300 円と同じ金額です。",
    );
    expect(settlementEvidenceText({ ...base, basis: "import", from: "2026-03-31" })).toBe(
      "カード「事業用カード」の明細 (2026-03-31 の利用 12 件) の合計 52,300 円と同じ金額です。",
    );
  });
});

describe("金額で突き合わせる (DB)", () => {
  let t: TestDb;
  beforeEach(() => {
    t = installTestDb();
    t.raw.exec(
      `INSERT INTO bank_accounts (id, name, bank_name, account_type) VALUES
         ('bank', '事業用口座', 'サンプル銀行', 'bank'),
         ('card', '事業用カード', 'サンプルカード', 'credit_card')`,
    );
  });
  afterEach(() => t.close());
  const bankRows = () => t.all<BankTransaction>("SELECT * FROM bank_transactions WHERE bank_account_id = 'bank' ORDER BY date, description");

  it("摘要から読めない引き落としを、カードの明細の合計と同じ金額で見つける。同じ金額でも ATM・デビット・入金は候補にしない", async () => {
    await importBankTransactions("card", [
      parsed("2026-03-03", "架空の文具店", 12_000),
      parsed("2026-03-15", "架空のクラウド", 3_300),
      parsed("2026-03-31", "架空の本屋", 8_800),
    ]);
    await importBankTransactions("bank", [
      parsed("2026-04-27", "口座振替３ カクウフアイナンス", 24_100),
      parsed("2026-04-27", "カード ATM", 24_100),
      parsed("2026-04-28", "Vデビット カクウストア", 24_100),
      parsed("2026-04-28", "振込 カ）カクウ", 24_100, { is_income: true }),
      parsed("2026-04-30", "電気料金", 8_800),
    ]);
    const evidence = await loadSettlementEvidence(bankRows());
    const byText = new Map(bankRows().map((r) => [r.id, r.description]));
    expect([...evidence.keys()].map((id) => byText.get(id))).toEqual(["口座振替３ カクウフアイナンス"]);
    expect([...evidence.values()][0]).toMatchObject({
      cardAccountId: "card",
      cardAccountName: "事業用カード",
      basis: "import",
      from: "2026-03-03",
      to: "2026-03-31",
      count: 3,
      total: 24_100,
    });
  });

  it("カードの明細に書かれていた請求額・支払日で突き合わせる (分割払い)", async () => {
    await importBankTransactions(
      "card",
      [parsed("2026-03-03", "架空の家電店", 48_000), parsed("2026-03-15", "架空のクラウド", 3_300)],
      { statementTotal: 19_540, paymentDate: "2026-04-27" },
    );
    await importBankTransactions("bank", [
      parsed("2026-04-27", "口座振替３ カクウフアイナンス", 19_540),
      parsed("2026-05-27", "口座振替３ カクウフアイナンス", 19_540), // 次の月の同じ金額は、支払日から離れている
    ]);
    const evidence = await loadSettlementEvidence(bankRows());
    expect(evidence.size).toBe(1);
    expect(evidence.get(bankRows()[0].id)).toMatchObject({ basis: "statement_total", total: 19_540, count: 2 });
  });

  it("取り込みの記録が無い明細 (この機能の前に取り込んだ) でも、締め日で区切った合計で見つける。除外した明細も請求に数える", async () => {
    await importBankTransactions("card", [
      parsed("2026-03-03", "架空の文具店", 12_000),
      parsed("2026-03-15", "家事の買い物", 3_300),
      parsed("2026-03-31", "架空の本屋", 8_800),
    ]);
    t.raw.exec("UPDATE bank_transactions SET import_id = NULL; DELETE FROM bank_statement_imports");
    t.raw.exec("UPDATE bank_transactions SET status = 'ignored' WHERE description = '家事の買い物'");
    await importBankTransactions("bank", [parsed("2026-04-27", "口座振替３ カクウフアイナンス", 24_100)]);
    const evidence = await loadSettlementEvidence(bankRows());
    expect([...evidence.values()]).toEqual([
      expect.objectContaining({ basis: "period", importId: null, from: "2026-03-03", to: "2026-03-31", count: 3, total: 24_100 }),
    ]);
  });

  it("カードの口座が無い・出金が無い時は、何も返さない", async () => {
    t.raw.exec("DELETE FROM bank_accounts WHERE id = 'card'");
    await importBankTransactions("bank", [parsed("2026-04-27", "口座振替", 24_100)]);
    expect((await loadSettlementEvidence(bankRows())).size).toBe(0);
    expect((await loadSettlementEvidence([])).size).toBe(0);
  });

  it("カードの明細の側から: 取り込みごとに、同じ金額の引き落としが銀行の明細にあるかを探す", async () => {
    const march = await importBankTransactions("card", [parsed("2026-03-03", "架空の文具店", 12_000), parsed("2026-03-31", "架空の本屋", 8_800)]);
    const april = await importBankTransactions("card", [parsed("2026-04-05", "架空のクラウド", 3_300)]);
    const may = await importBankTransactions("card", [parsed("2026-05-05", "架空のクラウド", 3_300)], { statementTotal: 3_300, paymentDate: "2026-06-29" });
    await importBankTransactions("bank", [
      parsed("2026-04-27", "口座振替３ カクウフアイナンス", 20_800),
      parsed("2026-05-27", "口座振替３ カクウフアイナンス", 3_000), // 4 月分とは金額が違う
      parsed("2026-05-28", "電気料金", 8_800),
    ]);
    const imports = await loadStatementImports("card");
    const result = await loadImportSettlements(imports, "事業用カード");
    expect(result.get(march.importId!)).toMatchObject({
      match: { accountName: "事業用口座", basis: "import", tx: { date: "2026-04-27", amount: 20_800 } },
    });
    // 4 月分 (最後の利用日 4/5 → 4/6〜6/19 の出金 3 件): 銀行の明細は取り込んであるが、同じ金額の出金が無い
    expect(result.get(april.importId!)).toEqual({ match: null, withdrawalsInWindow: 3 });
    // 5 月分: 支払日の前後の銀行の明細を、まだ取り込んでいない
    expect(result.get(may.importId!)).toEqual({ match: null, withdrawalsInWindow: 0 });
  });

  it("カード 2 枚の明細をまとめた引き落とし: 足した額と同じ金額の出金を、銀行の側・カードの側の両方で見つける", async () => {
    t.raw.exec("INSERT INTO bank_accounts (id, name, bank_name, account_type) VALUES ('card2', '家族カード', 'サンプルカード', 'credit_card')");
    const main = await importBankTransactions("card", [parsed("2026-03-03", "架空の文具店", 12_000), parsed("2026-03-31", "架空の本屋", 8_800)]);
    const family = await importBankTransactions("card2", [parsed("2026-03-05", "架空のクラウド", 3_300), parsed("2026-03-20", "架空の喫茶店", 5_500)]);
    await importBankTransactions("bank", [
      parsed("2026-04-27", "口座振替３ カクウフアイナンス", 29_600), // 20,800 + 8,800
      parsed("2026-04-30", "電気料金", 7_700),
    ]);
    const evidence = await loadSettlementEvidence(bankRows());
    expect(evidence.size).toBe(1);
    const withdrawal = bankRows().find((r) => r.amount === 29_600)!;
    expect(evidence.get(withdrawal.id)).toMatchObject({
      basis: "combined",
      importId: null,
      from: "2026-03-03",
      to: "2026-03-31",
      count: 4,
      total: 29_600,
      parts: [
        { cardAccountName: "事業用カード", importId: main.importId, total: 20_800 },
        { cardAccountName: "家族カード", importId: family.importId, total: 8_800 },
      ],
    });
    // カードの側から
    const mainSide = await loadImportSettlements(await loadStatementImports("card"), "事業用カード");
    expect(mainSide.get(main.importId!)).toMatchObject({
      match: { accountName: "事業用口座", basis: "combined", others: ["家族カード"], tx: { id: withdrawal.id, amount: 29_600 } },
    });
    const familySide = await loadImportSettlements(await loadStatementImports("card2"), "家族カード");
    expect(familySide.get(family.importId!)).toMatchObject({ match: { basis: "combined", others: ["事業用カード"], tx: { id: withdrawal.id } } });
  });

  it("それぞれ別に引き落とされた 2 枚のカードの合計と、たまたま同じ金額の出金は、根拠にしない", async () => {
    t.raw.exec("INSERT INTO bank_accounts (id, name, bank_name, account_type) VALUES ('card2', '家族カード', 'サンプルカード', 'credit_card')");
    const main = await importBankTransactions("card", [parsed("2026-03-03", "架空の文具店", 12_000), parsed("2026-03-31", "架空の本屋", 8_800)]);
    await importBankTransactions("card2", [parsed("2026-03-05", "架空のクラウド", 3_300), parsed("2026-03-20", "架空の喫茶店", 5_500)]);
    await importBankTransactions("bank", [
      parsed("2026-04-27", "口座振替３ カクウフアイナンス", 20_800),
      parsed("2026-04-27", "口座振替４ カクウフアイナンス", 8_800),
      parsed("2026-04-28", "口座振替５ ベツノシハライ", 29_600),
    ]);
    const evidence = await loadSettlementEvidence(bankRows());
    const amounts = new Map(bankRows().map((r) => [r.id, r.amount]));
    expect([...evidence.entries()].map(([id, e]) => [amounts.get(id), e.basis]).sort()).toEqual([
      [20_800, "import"],
      [8_800, "import"],
    ]);
    const mainSide = await loadImportSettlements(await loadStatementImports("card"), "事業用カード");
    expect(mainSide.get(main.importId!)).toMatchObject({ match: { basis: "import", tx: { amount: 20_800 } } });
  });

  it("銀行の口座が無い時は、何も返さない", async () => {
    const r = await importBankTransactions("card", [parsed("2026-03-03", "架空の文具店", 12_000)]);
    t.raw.exec("DELETE FROM bank_accounts WHERE id = 'bank'");
    expect((await loadImportSettlements(await loadStatementImports("card"), "事業用カード")).size).toBe(0);
    expect(r.importId).not.toBeNull();
  });
});
