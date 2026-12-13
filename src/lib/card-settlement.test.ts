import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { installTestDb, type TestDb } from "@/test-stubs/test-db";
import {
  findSettlementsBookedAsExpense,
  looksLikeCardSettlement,
  looksLikeCardSettlementText,
  normalizeStatementText,
} from "@/lib/card-settlement";
import { importBankTransactions, journalizeBankTransaction } from "@/lib/bank-journal";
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
    "",
  ])("引き落としではない: %s", (d) => {
    expect(looksLikeCardSettlementText(d)).toBe(false);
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
