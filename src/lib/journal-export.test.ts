import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { installTestDb, type TestDb } from "@/test-stubs/test-db";
import {
  shiftYear,
  buildFiscalYearSummary,
  buildMonthlySummaryCsv,
  summarizeByDateRange,
  summarizeByMonth,
  type MonthlySummaryRow,
} from "@/lib/journal-export";

describe("shiftYear", () => {
  it("年だけずらす", () => {
    expect(shiftYear("2026-03-01", -1)).toBe("2025-03-01");
    expect(shiftYear("2026-12-31", 2)).toBe("2028-12-31");
  });
  it("形式不正はそのまま返す", () => {
    expect(shiftYear("2026/03/01", -1)).toBe("2026/03/01");
    expect(shiftYear("", -1)).toBe("");
  });
});

describe("buildMonthlySummaryCsv", () => {
  const rows: MonthlySummaryRow[] = [
    { month: "01", income: 100000, expense: 40000, diff: 60000 },
    { month: "02", income: 0, expense: 15000, diff: -15000 },
  ];

  it("UTF-8 BOM + CRLF + 合計行", () => {
    const csv = buildMonthlySummaryCsv(2026, rows);
    expect(csv.charCodeAt(0)).toBe(0xfeff); // BOM
    const lines = csv.slice(1).trimEnd().split("\r\n");
    expect(lines[0]).toBe("月,売上,経費,差引");
    expect(lines[1]).toBe("2026-01,100000,40000,60000");
    expect(lines[2]).toBe("2026-02,0,15000,-15000");
    expect(lines[3]).toBe("合計,100000,55000,45000");
  });
});

describe("売上・経費の集計は、科目の区分を科目表から引く", () => {
  let t: TestDb;
  beforeEach(() => {
    t = installTestDb();
    // マスタ取込で採番された科目 (コードの先頭が数字ではない)
    t.raw.prepare("INSERT INTO accounts (code, name, category) VALUES ('A900', '架空の外注費', 'expense')").run();
    t.raw.prepare("INSERT INTO accounts (code, name, category) VALUES ('A901', '架空の受取手数料', 'revenue')").run();
  });
  afterEach(() => t.close());

  function journal(id: string, date: string, lines: [string, string, number, number][]) {
    t.raw.prepare("INSERT INTO journals (id, date, description) VALUES (?, ?, ?)").run(id, date, `架空の取引 ${id}`);
    const stmt = t.raw.prepare(
      "INSERT INTO journal_lines (id, journal_id, account_code, account_name, debit_amount, credit_amount) VALUES (?, ?, ?, ?, ?, ?)",
    );
    lines.forEach(([code, name, debit, credit], i) => stmt.run(`${id}-${i}`, id, code, name, debit, credit));
  }

  function seed() {
    journal("a", "2026-03-10", [["110", "普通預金", 110_000, 0], ["400", "売上高", 0, 110_000]]);
    journal("b", "2026-03-20", [["A900", "架空の外注費", 33_000, 0], ["110", "普通預金", 0, 33_000]]);
    journal("c", "2026-03-25", [["110", "普通預金", 5_500, 0], ["A901", "架空の受取手数料", 0, 5_500]]);
    journal("d", "2026-04-02", [["610", "消耗品費", 2_200, 0], ["100", "現金", 0, 2_200]]);
    // 科目表に無いコード: 先頭が 4・6 でも、売上・経費に入れない (帳簿の見直しに「未分類」として出る)
    journal("e", "2026-04-03", [["100", "現金", 9_900, 0], ["499", "不明な科目", 0, 9_900]]);
    journal("f", "2026-04-04", [["650", "不明な科目", 7_700, 0], ["100", "現金", 0, 7_700]]);
    // 仕入の返品 (貸方) は経費から引く
    journal("g", "2026-04-05", [["100", "現金", 200, 0], ["610", "消耗品費", 0, 200]]);
  }

  it("月別: マスタ取込の科目 (A9xx) も売上・経費に入る", async () => {
    seed();
    const rows = await summarizeByMonth(2026);
    expect(rows.find((r) => r.month === "03")).toEqual({ month: "03", income: 115_500, expense: 33_000, diff: 82_500 });
    expect(rows.find((r) => r.month === "04")).toEqual({ month: "04", income: 0, expense: 2_000, diff: -2_000 });
    expect(rows).toHaveLength(12);
  });

  it("期間の合計", async () => {
    seed();
    expect(await summarizeByDateRange("2026-03-01", "2026-03-31")).toEqual({ income: 115_500, expense: 33_000 });
    expect(await summarizeByDateRange("2026-01-01", "2026-12-31")).toEqual({ income: 115_500, expense: 35_000 });
    expect(await summarizeByDateRange("2025-01-01", "2025-12-31")).toEqual({ income: 0, expense: 0 });
  });

  it("年度サマリの経費の内訳にも、マスタ取込の科目が出る (科目表に無いコードは出ない)", async () => {
    seed();
    const summary = await buildFiscalYearSummary(2026);
    expect(summary.topExpenses).toEqual([
      { account_code: "A900", account_name: "架空の外注費", amount: 33_000 },
      { account_code: "610", account_name: "消耗品費", amount: 2_000 },
    ]);
    expect(summary.journalCount).toBe(7);
  });
});
