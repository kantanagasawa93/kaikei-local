import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { installTestDb, type TestDb } from "@/test-stubs/test-db";
import { findStaleRules, matchingRules, ruleTextMatches } from "@/lib/auto-rules";
import { pickRecurringLine, recurringRuleKey, detectRecurringCandidates, createAutoRuleFromCandidate } from "@/lib/recurring";
import { addDaysToDateString } from "@/lib/date-utils";
import type { AutoRule } from "@/types";

const rule = (over: Partial<AutoRule> = {}): AutoRule => ({
  id: "r1",
  user_id: "local",
  bank_account_id: null,
  is_income: null,
  match_text: "デンキ",
  match_type: "contains",
  amount_min: null,
  amount_max: null,
  priority: 0,
  action_type: "suggest_journal",
  account_code: "603",
  account_name: "水道光熱費",
  tax_code: null,
  partner_id: null,
  applied_count: 0,
  accepted_count: 0,
  is_enabled: true,
  created_at: "2025-01-01 00:00:00",
  ...over,
});

describe("ルールの文字の当て方", () => {
  it("半角カナ・小さいカナを大きく書いた摘要にも当たる", () => {
    expect(ruleTextMatches(rule(), "ｺｳｻﾞﾌﾘｶｴ ﾃﾞﾝｷﾘﾖｳｷﾝ 0627")).toBe(true);
    expect(ruleTextMatches(rule({ match_text: "電気" }), "ﾃﾞﾝｷﾘﾖｳｷﾝ")).toBe(false);
    expect(ruleTextMatches(rule({ match_text: "ｷｬｯｼｭ" }), "キヤツシユカード")).toBe(true);
    expect(ruleTextMatches(rule({ match_text: "adobe" }), "ADOBE *CREATIVE CLOUD")).toBe(true);
    expect(ruleTextMatches(rule({ match_type: "starts", match_text: "振込" }), "振込 ｶ)ﾃｽﾄ")).toBe(true);
    expect(ruleTextMatches(rule({ match_type: "equals", match_text: "ﾃﾞﾝｷ" }), "デンキ")).toBe(true);
    expect(ruleTextMatches(rule({ match_type: "regex", match_text: "^ATM" }), "ATM 引出")).toBe(true);
    expect(ruleTextMatches(rule({ match_text: "" }), "なんでも")).toBe(false);
  });
  it("口座・入出金・金額で絞り、優先度の高い順", () => {
    const rules = [
      rule({ id: "low", priority: 0 }),
      rule({ id: "high", priority: 10 }),
      rule({ id: "income", is_income: 1 as unknown as boolean }),
      rule({ id: "other-bank", bank_account_id: "b2" }),
      rule({ id: "big", amount_min: 100_000 }),
    ];
    const tx = { bank_account_id: "b1", description: "ﾃﾞﾝｷﾘﾖｳｷﾝ", amount: 8_800, is_income: 0 as unknown as boolean };
    expect(matchingRules(rules, tx).map((r) => r.id)).toEqual(["high", "low"]);
  });
});

describe("見直したほうがよいルール", () => {
  const today = "2026-12-13";
  const tx = (date: string, description: string, amount = 1_000, is_income = false) => ({
    bank_account_id: "b1",
    description,
    amount,
    is_income,
    date,
  });

  it("半年使われていない・ほかのルールに負けている・正答率が低い・同じ条件・科目表に無い科目", () => {
    const rules = [
      rule({ id: "used", match_text: "デンキ", priority: 5 }),
      rule({ id: "unused", match_text: "解約したサブスク" }),
      rule({ id: "shadowed", match_text: "ﾃﾞﾝｷﾘﾖｳ", priority: 1 }),
      rule({ id: "dup", match_text: "ﾃﾞﾝｷ", priority: 5, created_at: "2025-02-01 00:00:00" }),
      rule({ id: "bad", match_text: "ガス", applied_count: 4, accepted_count: 1 }),
      rule({ id: "unknown", match_text: "スイドウ", account_code: "Z99", account_name: "消した科目" }),
      rule({ id: "new", match_text: "作ったばかり", created_at: "2026-12-01 00:00:00" }),
      rule({ id: "off", match_text: "無効のルール", is_enabled: 0 as unknown as boolean }),
    ];
    const txs = [
      tx("2026-11-27", "ｺｳｻﾞﾌﾘｶｴ ﾃﾞﾝｷﾘﾖｳｷﾝ"),
      tx("2026-10-27", "ｺｳｻﾞﾌﾘｶｴ ﾃﾞﾝｷﾘﾖｳｷﾝ"),
      tx("2026-11-20", "ガス料金"),
      tx("2026-11-21", "ｽｲﾄﾞｳﾘﾖｳｷﾝ"),
      tx("2025-01-10", "解約したサブスク"), // 半年より前
    ];
    const found = findStaleRules(rules, txs, { today });
    const byId = Object.fromEntries(found.map((f) => [f.rule.id, f.reasons]));
    expect(byId).toEqual({
      unused: ["unused"],
      shadowed: ["shadowed"],
      dup: ["duplicate"],
      bad: ["low_accuracy"],
      unknown: ["unknown_account"],
    });
  });

  it("作ってから半年たっていないルールは、当たっていなくても出さない", () => {
    const created = `${addDaysToDateString(today, -30)} 00:00:00`;
    expect(findStaleRules([rule({ created_at: created })], [], { today })).toEqual([]);
  });
});

describe("定期取引: ルールにする科目と金額", () => {
  const l = (account_code: string, debit: number, credit: number, partner_id: string | null = null) => ({
    partner_id,
    account_code,
    account_name: account_code,
    debit_amount: debit,
    credit_amount: credit,
  });
  it("入金: 売上の行を科目に、口座に入った額を金額に (以前は普通預金を科目にしていた)", () => {
    expect(pickRecurringLine([l("110", 32_560, 0), l("609", 440, 0), l("400", 0, 33_000)])).toMatchObject({
      isIncome: true,
      line: { account_code: "400" },
      amount: 32_560,
    });
  });
  it("出金: いちばん大きい経費の行を科目に、口座から出た額を金額に", () => {
    expect(pickRecurringLine([l("605", 8_000, 0), l("190", 2_000, 0), l("110", 0, 10_000)])).toMatchObject({
      isIncome: false,
      line: { account_code: "605" },
      amount: 10_000,
    });
  });
  it("振替 (借入金の返済) は借方の行", () => {
    expect(pickRecurringLine([l("240", 50_000, 0), l("110", 0, 50_000)])).toMatchObject({
      isIncome: false,
      line: { account_code: "240" },
      amount: 50_000,
    });
    expect(pickRecurringLine([])).toBeNull();
  });
  it("登録済みかは、半角・全角の違いを無視して比べる", () => {
    expect(recurringRuleKey("ﾃﾞﾝｷﾘﾖｳｷﾝ", "603")).toBe(recurringRuleKey("デンキリヨウキン", "603"));
  });
});

describe("定期取引からルールを作る (DB)", () => {
  let t: TestDb;
  beforeEach(() => {
    t = installTestDb();
  });
  afterEach(() => t.close());

  function journal(id: string, date: string, description: string, lines: [string, number, number][]) {
    t.raw.prepare("INSERT INTO journals (id, date, description) VALUES (?, ?, ?)").run(id, date, description);
    const stmt = t.raw.prepare(
      "INSERT INTO journal_lines (id, journal_id, account_code, account_name, debit_amount, credit_amount) VALUES (?, ?, ?, ?, ?, ?)",
    );
    lines.forEach(([code, debit, credit], i) => stmt.run(`${id}-${i}`, id, code, code, debit, credit));
  }

  it("毎月の入金: 売上高・入金のルールを、日付を外した摘要で作る", async () => {
    const base = new Date();
    const ymd = (monthsAgo: number) => {
      const d = new Date(base.getFullYear(), base.getMonth() - monthsAgo, 10);
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-10`;
    };
    for (const m of [1, 2, 3]) {
      journal(`in${m}`, ymd(m), `振込 ｶ)ﾃｽﾄｼﾖｳｼﾞ ${String(m).padStart(4, "0")}`, [
        ["110", 32_560, 0],
        ["609", 440, 0],
        ["400", 0, 33_000],
      ]);
    }
    const found = await detectRecurringCandidates();
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ isIncome: true, accountCode: "400", amount: 32_560, rhythm: "monthly" });
    expect(found[0].matchText).toBe("カ)テストシヨウジ");
    await createAutoRuleFromCandidate(found[0]);
    expect(t.all("SELECT match_text, is_income, account_code, amount_min, amount_max FROM auto_rules")).toEqual([
      { match_text: "カ)テストシヨウジ", is_income: 1, account_code: "400", amount_min: 31_583, amount_max: 33_537 },
    ]);
  });
});
