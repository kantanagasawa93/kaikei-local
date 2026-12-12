import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { installTestDb, type TestDb } from "@/test-stubs/test-db";
import {
  MATCH_DAYS_AFTER,
  daysBetween,
  findDoubleCountedPayments,
  findReceiptCandidates,
  linkTransactionToReceiptJournal,
  loadLinkedReceiptJournals,
  loadReceiptJournalRefs,
  matchTransactionsToReceipts,
  mergeDoubleCounted,
  unlinkTransactionFromReceipt,
  type ReceiptJournalRef,
} from "@/lib/statement-receipt-match";
import {
  describeUndo,
  describeUndone,
  getLastReassign,
  reassignLines,
  undoLastReassign,
} from "@/lib/account-reassign";
import { bulkDeleteJournals, getBulkDeleteUndoCount, undoBulkDelete } from "@/lib/auto-journal";
import { journalizeBankTransaction } from "@/lib/bank-journal";
import { listPaymentGroups } from "@/lib/payment-source";
import type { BankAccount, BankTransaction } from "@/types";

// 店名・金額・口座は、どれも架空

function ref(over: Partial<ReceiptJournalRef> & { journalId: string; date: string; amount: number }): ReceiptJournalRef {
  return {
    receiptId: `r-${over.journalId}`,
    description: "架空商店 - 消耗品費",
    creditLineIds: [`${over.journalId}-c`],
    creditAccountCode: "100",
    creditAccountName: "現金",
    debitAccountName: "消耗品費",
    method: "unknown",
    evidence: null,
    ...over,
  };
}

function txOf(id: string, date: string, amount: number, isIncome = false) {
  return { id, date, amount, is_income: isIncome };
}

describe("daysBetween", () => {
  it("日数の差を返す (月・年をまたいでも)", () => {
    expect(daysBetween("2026-04-10", "2026-04-10")).toBe(0);
    expect(daysBetween("2026-04-10", "2026-04-13")).toBe(3);
    expect(daysBetween("2026-04-10", "2026-04-09")).toBe(-1);
    expect(daysBetween("2026-12-30", "2027-01-02")).toBe(3);
    expect(daysBetween("2026-02-27", "2026-03-01")).toBe(2);
  });

  it("読めない日付は NaN", () => {
    expect(Number.isNaN(daysBetween("", "2026-04-10"))).toBe(true);
  });
});

describe("matchTransactionsToReceipts: 同じ金額・近い日付を 1 対 1 で組にする", () => {
  it("同じ金額で、明細が領収書の当日〜数日後なら組になる", () => {
    const m = matchTransactionsToReceipts(
      [txOf("t1", "2026-04-12", 3300)],
      [ref({ journalId: "j1", date: "2026-04-10", amount: 3300 })],
    );
    expect(m.get("t1")?.journalId).toBe("j1");
  });

  it("金額が違えば組にならない", () => {
    const m = matchTransactionsToReceipts(
      [txOf("t1", "2026-04-10", 3301)],
      [ref({ journalId: "j1", date: "2026-04-10", amount: 3300 })],
    );
    expect(m.size).toBe(0);
  });

  it("明細が領収書より 2 日以上前・8 日以上後なら組にならない", () => {
    const receipts = [ref({ journalId: "j1", date: "2026-04-10", amount: 3300 })];
    expect(matchTransactionsToReceipts([txOf("t1", "2026-04-09", 3300)], receipts).size).toBe(1);
    expect(matchTransactionsToReceipts([txOf("t1", "2026-04-08", 3300)], receipts).size).toBe(0);
    expect(matchTransactionsToReceipts([txOf("t1", "2026-04-17", 3300)], receipts).size).toBe(1);
    expect(matchTransactionsToReceipts([txOf("t1", "2026-04-18", 3300)], receipts).size).toBe(0);
    expect(MATCH_DAYS_AFTER).toBe(7);
  });

  it("入金の明細は対象外", () => {
    const m = matchTransactionsToReceipts(
      [txOf("t1", "2026-04-10", 3300, true)],
      [ref({ journalId: "j1", date: "2026-04-10", amount: 3300 })],
    );
    expect(m.size).toBe(0);
  });

  it("SQLite の 0 / 1 で来た is_income も読める", () => {
    const receipts = [ref({ journalId: "j1", date: "2026-04-10", amount: 3300 })];
    expect(matchTransactionsToReceipts([{ id: "t1", date: "2026-04-10", amount: 3300, is_income: 1 }], receipts).size).toBe(0);
    expect(matchTransactionsToReceipts([{ id: "t1", date: "2026-04-10", amount: 3300, is_income: 0 }], receipts).size).toBe(1);
  });

  it("同じ金額の領収書が 2 枚ある時は、日付の近い方と組む", () => {
    const m = matchTransactionsToReceipts(
      [txOf("t1", "2026-04-15", 550)],
      [
        ref({ journalId: "far", date: "2026-04-09", amount: 550 }),
        ref({ journalId: "near", date: "2026-04-15", amount: 550 }),
      ],
    );
    expect(m.get("t1")?.journalId).toBe("near");
  });

  it("1 枚の領収書を、2 件の明細に結び付けない", () => {
    const m = matchTransactionsToReceipts(
      [txOf("t1", "2026-04-10", 550), txOf("t2", "2026-04-11", 550)],
      [ref({ journalId: "j1", date: "2026-04-10", amount: 550 })],
    );
    expect(m.size).toBe(1);
    expect(m.get("t1")?.journalId).toBe("j1");
    expect(m.has("t2")).toBe(false);
  });

  it("同じ金額の明細 2 件と領収書 2 枚は、日付の近い組どうしになる", () => {
    const m = matchTransactionsToReceipts(
      [txOf("t1", "2026-04-10", 550), txOf("t2", "2026-04-14", 550)],
      [
        ref({ journalId: "a", date: "2026-04-14", amount: 550 }),
        ref({ journalId: "b", date: "2026-04-10", amount: 550 }),
      ],
    );
    expect(m.get("t1")?.journalId).toBe("b");
    expect(m.get("t2")?.journalId).toBe("a");
  });

  it("金額が負で入っている明細も、絶対値で比べる", () => {
    const m = matchTransactionsToReceipts(
      [txOf("t1", "2026-04-10", -3300)],
      [ref({ journalId: "j1", date: "2026-04-10", amount: 3300 })],
    );
    expect(m.size).toBe(1);
  });
});

describe("明細と領収書の結び付け (DB)", () => {
  let t: TestDb;
  const card: BankAccount = {
    id: "acc-card",
    user_id: "",
    name: "架空カード",
    bank_name: "架空カード",
    account_type: "credit_card",
    account_number_last4: null,
    balance: 0,
    is_active: true,
    created_at: "",
  };
  const bank: BankAccount = { ...card, id: "acc-bank", name: "架空銀行 普通", bank_name: "架空銀行", account_type: "bank" };

  beforeEach(() => {
    t = installTestDb();
    for (const a of [card, bank]) {
      t.raw
        .prepare("INSERT INTO bank_accounts (id, name, bank_name, account_type) VALUES (?, ?, ?, ?)")
        .run(a.id, a.name, a.bank_name, a.account_type);
    }
  });
  afterEach(() => t.close());

  function seedReceiptJournal(seed: {
    id: string;
    date: string;
    amount: number;
    ocrText?: string;
    creditCode?: string;
    creditName?: string;
    vendor?: string;
  }) {
    const vendor = seed.vendor ?? "架空商店";
    t.raw
      .prepare(
        "INSERT INTO receipts (id, image_url, ocr_text, vendor_name, amount, date, account_code, account_name, status) VALUES (?, ?, ?, ?, ?, ?, '605', '消耗品費', 'confirmed')",
      )
      .run(`r-${seed.id}`, `file:///tmp/${seed.id}.jpg`, seed.ocrText ?? "", vendor, seed.amount, seed.date);
    t.raw
      .prepare("INSERT INTO journals (id, date, description, receipt_id) VALUES (?, ?, ?, ?)")
      .run(seed.id, seed.date, `${vendor} - 消耗品費`, `r-${seed.id}`);
    const line = t.raw.prepare(
      "INSERT INTO journal_lines (id, journal_id, account_code, account_name, debit_amount, credit_amount, tax_code, tax_amount) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    );
    line.run(`${seed.id}-d`, seed.id, "605", "消耗品費", seed.amount, 0, "P10", Math.floor((seed.amount * 10) / 110));
    line.run(`${seed.id}-c`, seed.id, seed.creditCode ?? "100", seed.creditName ?? "現金", 0, seed.amount, "OUT", 0);
  }

  function seedTx(seed: {
    id: string;
    date: string;
    amount: number;
    account?: BankAccount;
    isIncome?: boolean;
    description?: string;
  }): BankTransaction {
    const account = seed.account ?? card;
    const description = seed.description ?? "カクウシヨウテン";
    t.raw
      .prepare(
        "INSERT INTO bank_transactions (id, bank_account_id, date, description, amount, is_income, status) VALUES (?, ?, ?, ?, ?, ?, 'unmatched')",
      )
      .run(seed.id, account.id, seed.date, description, seed.amount, seed.isIncome ? 1 : 0);
    return {
      id: seed.id,
      bank_account_id: account.id,
      user_id: "",
      date: seed.date,
      description,
      amount: seed.amount,
      balance_after: null,
      category: null,
      is_income: !!seed.isIncome,
      journal_id: null,
      status: "unmatched",
      created_at: "",
    };
  }

  const txRow = (id: string) =>
    t.all<{ status: string; journal_id: string | null }>("SELECT status, journal_id FROM bank_transactions WHERE id = ?", id)[0];
  const creditOf = (journalId: string) =>
    t.all<{ account_code: string; account_name: string; tax_code: string }>(
      "SELECT account_code, account_name, tax_code FROM journal_lines WHERE journal_id = ? AND credit_amount > 0",
      journalId,
    )[0];
  const journalCount = () => t.scalar("SELECT COUNT(*) FROM journals");

  it("候補: まだ仕訳にしていない出金の明細に、同じ金額・近い日付の領収書の仕訳を出す", async () => {
    seedReceiptJournal({ id: "j1", date: "2026-04-10", amount: 3300, ocrText: "合計 ¥3,300\nクレジット ¥3,300" });
    seedReceiptJournal({ id: "j2", date: "2026-04-11", amount: 880 });
    const tx1 = seedTx({ id: "t1", date: "2026-04-11", amount: 3300 });
    const tx2 = seedTx({ id: "t2", date: "2026-04-11", amount: 12000 });
    const income = seedTx({ id: "t3", date: "2026-04-11", amount: 880, isIncome: true, account: bank });

    const m = await findReceiptCandidates([tx1, tx2, income]);
    expect([...m.keys()]).toEqual(["t1"]);
    const c = m.get("t1");
    expect(c).toMatchObject({
      journalId: "j1",
      receiptId: "r-j1",
      amount: 3300,
      creditAccountCode: "100",
      debitAccountName: "消耗品費",
      method: "card",
      evidence: "クレジット ¥3,300",
    });
  });

  it("候補: 領収書の印字が現金のものは出さない (口座・カードの明細には載らない)", async () => {
    seedReceiptJournal({ id: "j1", date: "2026-04-10", amount: 1100, ocrText: "合計 ¥1,100\nお預り ¥2,000\nお釣り ¥900" });
    const tx = seedTx({ id: "t1", date: "2026-04-10", amount: 1100 });
    expect((await findReceiptCandidates([tx])).size).toBe(0);
  });

  it("候補: 仕訳済み・除外済みの明細には出さない", async () => {
    seedReceiptJournal({ id: "j1", date: "2026-04-10", amount: 3300 });
    const tx = seedTx({ id: "t1", date: "2026-04-10", amount: 3300 });
    expect((await findReceiptCandidates([{ ...tx, status: "ignored" }])).size).toBe(0);
    expect((await findReceiptCandidates([{ ...tx, status: "matched", journal_id: "x" }])).size).toBe(0);
  });

  it("結び付ける (カード): 明細は仕訳済みになり、領収書の仕訳の支払元が未払金になる。仕訳は増えない", async () => {
    seedReceiptJournal({ id: "j1", date: "2026-04-10", amount: 3300 });
    const tx = seedTx({ id: "t1", date: "2026-04-11", amount: 3300 });
    const before = journalCount();

    const r = await linkTransactionToReceiptJournal(tx, card, { journalId: "j1" });
    expect(r).toEqual({ toName: "未払金", changedLines: 1 });
    expect(txRow("t1")).toEqual({ status: "matched", journal_id: "j1" });
    expect(creditOf("j1")).toEqual({ account_code: "210", account_name: "未払金", tax_code: "OUT" });
    expect(journalCount()).toBe(before);
    // 借方 (経費)・摘要・領収書の科目は変わらない
    expect(
      t.all("SELECT account_code, tax_code, tax_amount FROM journal_lines WHERE journal_id = 'j1' AND debit_amount > 0"),
    ).toEqual([{ account_code: "605", tax_code: "P10", tax_amount: 300 }]);
    expect(t.scalar<string>("SELECT description FROM journals WHERE id = 'j1'")).toBe("架空商店 - 消耗品費");
    expect(t.scalar<string>("SELECT account_code FROM receipts WHERE id = 'r-j1'")).toBe("605");
  });

  it("結び付ける (銀行): 支払元は普通預金になる", async () => {
    seedReceiptJournal({ id: "j1", date: "2026-04-10", amount: 3300 });
    const tx = seedTx({ id: "t1", date: "2026-04-11", amount: 3300, account: bank });
    const r = await linkTransactionToReceiptJournal(tx, bank, { journalId: "j1" });
    expect(r.toName).toBe("普通預金");
    expect(creditOf("j1").account_code).toBe("110");
  });

  it("取り消す: 支払元と結び付けの両方が戻る", async () => {
    seedReceiptJournal({ id: "j1", date: "2026-04-10", amount: 3300 });
    const tx = seedTx({ id: "t1", date: "2026-04-11", amount: 3300 });
    await linkTransactionToReceiptJournal(tx, card, { journalId: "j1" });

    const last = await getLastReassign();
    expect(last).toMatchObject({ toName: "未払金", lines: 1, links: 1 });
    expect(describeUndo(last!)).toBe("直前の操作: 明細 1 件を、領収書の仕訳に結び付けました (支払元を「未払金」へ)");

    expect(await undoLastReassign()).toEqual({ lines: 1, partners: 0, links: 1, restoredJournals: 0 });
    expect(txRow("t1")).toEqual({ status: "unmatched", journal_id: null });
    expect(creditOf("j1")).toEqual({ account_code: "100", account_name: "現金", tax_code: "OUT" });
    expect(await getLastReassign()).toBeNull();
  });

  it("支払元が既にその口座の科目でも、結び付けだけは行い、取り消せる", async () => {
    seedReceiptJournal({ id: "j1", date: "2026-04-10", amount: 3300, creditCode: "210", creditName: "未払金" });
    const tx = seedTx({ id: "t1", date: "2026-04-11", amount: 3300 });
    const r = await linkTransactionToReceiptJournal(tx, card, { journalId: "j1" });
    expect(r.changedLines).toBe(0);
    expect(txRow("t1")).toEqual({ status: "matched", journal_id: "j1" });

    const last = await getLastReassign();
    expect(last).toMatchObject({ lines: 0, links: 1 });
    expect(describeUndo(last!)).toBe("直前の操作: 明細 1 件を、領収書の仕訳に結び付けました");
    expect(await undoLastReassign()).toEqual({ lines: 0, partners: 0, links: 1, restoredJournals: 0 });
    expect(txRow("t1")).toEqual({ status: "unmatched", journal_id: null });
    expect(creditOf("j1").account_code).toBe("210");
  });

  it("取り消す: その後に別の仕訳に付け替わった明細は触らない (支払元だけ戻す)", async () => {
    seedReceiptJournal({ id: "j1", date: "2026-04-10", amount: 3300 });
    const tx = seedTx({ id: "t1", date: "2026-04-11", amount: 3300 });
    await linkTransactionToReceiptJournal(tx, card, { journalId: "j1" });
    // 結び付けが外れて (履歴はそのまま)、明細から仕訳が作られた
    t.raw.prepare("UPDATE bank_transactions SET status = 'unmatched', journal_id = NULL WHERE id = 't1'").run();
    await journalizeBankTransaction(tx, card);
    const own = txRow("t1").journal_id;
    expect(own).not.toBe("j1");

    const undone = await undoLastReassign();
    expect(undone).toEqual({ lines: 1, partners: 0, links: 0, restoredJournals: 0 });
    expect(txRow("t1")).toEqual({ status: "matched", journal_id: own });
    expect(creditOf("j1").account_code).toBe("100");
  });

  it("結び付けた領収書の仕訳は、ほかの明細の候補にも「支払元の見直し」にも出ない", async () => {
    seedReceiptJournal({ id: "j1", date: "2026-04-10", amount: 3300 });
    seedReceiptJournal({ id: "j2", date: "2026-04-20", amount: 550 });
    const tx1 = seedTx({ id: "t1", date: "2026-04-11", amount: 3300 });
    const tx2 = seedTx({ id: "t2", date: "2026-04-12", amount: 3300 });
    await linkTransactionToReceiptJournal(tx1, card, { journalId: "j1" });

    expect((await findReceiptCandidates([tx2])).size).toBe(0);
    expect((await loadReceiptJournalRefs({ from: "2026-01-01", to: "2026-12-31" })).map((r) => r.journalId)).toEqual(["j2"]);
    const groups = await listPaymentGroups({ from: "2026-01-01", to: "2026-12-31" });
    expect(groups.linkedJournals).toBe(1);
    expect(groups.groups.flatMap((g) => g.lines.map((l) => l.journalId))).toEqual(["j2"]);
    await expect(linkTransactionToReceiptJournal(tx2, card, { journalId: "j1" })).rejects.toThrow("別の明細に結び付いています");
    expect(txRow("t2")).toEqual({ status: "unmatched", journal_id: null });
  });

  it("既に仕訳済みの明細・消えた仕訳には結び付けない (何も書き換えない)", async () => {
    seedReceiptJournal({ id: "j1", date: "2026-04-10", amount: 3300 });
    const tx = seedTx({ id: "t1", date: "2026-04-11", amount: 3300 });
    await journalizeBankTransaction(tx, card);
    await expect(linkTransactionToReceiptJournal(tx, card, { journalId: "j1" })).rejects.toThrow("既に仕訳済み");
    expect(creditOf("j1").account_code).toBe("100");

    const tx2 = seedTx({ id: "t2", date: "2026-04-11", amount: 3300 });
    await expect(linkTransactionToReceiptJournal(tx2, card, { journalId: "missing" })).rejects.toThrow("見つかりません");
    expect(txRow("t2")).toEqual({ status: "unmatched", journal_id: null });
    expect(await getLastReassign()).toBeNull();
  });

  it("結び付け済みの明細の一覧: 領収書の仕訳に結び付けたものだけ (明細から作った仕訳は含めない)", async () => {
    seedReceiptJournal({ id: "j1", date: "2026-04-10", amount: 3300 });
    const tx1 = seedTx({ id: "t1", date: "2026-04-11", amount: 3300 });
    const tx2 = seedTx({ id: "t2", date: "2026-04-12", amount: 999 });
    await linkTransactionToReceiptJournal(tx1, card, { journalId: "j1" });
    await journalizeBankTransaction(tx2, card);
    const rows = t
      .all<{ id: string; status: string; journal_id: string | null }>("SELECT id, status, journal_id FROM bank_transactions ORDER BY id")
      .map((r) => ({ ...tx1, id: r.id, status: r.status as BankTransaction["status"], journal_id: r.journal_id }));

    const linked = await loadLinkedReceiptJournals(rows);
    expect([...linked.keys()]).toEqual(["t1"]);
    expect(linked.get("t1")).toEqual({ journalId: "j1", date: "2026-04-10", description: "架空商店 - 消耗品費" });
  });

  it("外す: 明細は未処理に戻り、支払元も結び付ける前の科目に戻る (履歴からも外れる)", async () => {
    seedReceiptJournal({ id: "j1", date: "2026-04-10", amount: 3300 });
    const tx1 = seedTx({ id: "t1", date: "2026-04-11", amount: 3300 });
    await linkTransactionToReceiptJournal(tx1, card, { journalId: "j1" });

    expect(await unlinkTransactionFromReceipt("t1")).toEqual({ creditRestored: true, statementJournalRestored: false, creditAccountName: "現金" });
    expect(txRow("t1")).toEqual({ status: "unmatched", journal_id: null });
    expect(creditOf("j1").account_code).toBe("100");
    expect(await getLastReassign()).toBeNull();
    // 外した仕訳は、また「支払元の見直し」に出る
    const groups = await listPaymentGroups({ from: "2026-01-01", to: "2026-12-31" });
    expect(groups.linkedJournals).toBe(0);
    expect(groups.groups.flatMap((g) => g.lines.map((l) => l.journalId))).toEqual(["j1"]);
    await expect(unlinkTransactionFromReceipt("t1")).rejects.toThrow("既に結び付けが外れています");
  });

  it("外す: 後から別の付け替えをしていても、その結び付けだけを戻す (ほかの操作の履歴は残る)", async () => {
    seedReceiptJournal({ id: "j1", date: "2026-04-10", amount: 3300 });
    seedReceiptJournal({ id: "j2", date: "2026-04-20", amount: 550 });
    const tx1 = seedTx({ id: "t1", date: "2026-04-11", amount: 3300 });
    await linkTransactionToReceiptJournal(tx1, card, { journalId: "j1" });
    // その後に、別の領収書の支払元を見直しで付け替えた
    await reassignLines({ lineIds: ["j2-c"], toCode: "290" });

    expect(await unlinkTransactionFromReceipt("t1")).toEqual({ creditRestored: true, statementJournalRestored: false, creditAccountName: "現金" });
    expect(txRow("t1")).toEqual({ status: "unmatched", journal_id: null });
    expect(creditOf("j1").account_code).toBe("100");
    // 後からの付け替えはそのまま。履歴にも残っていて、取り消せる
    expect(creditOf("j2").account_code).toBe("290");
    expect(await getLastReassign()).toMatchObject({ toName: "事業主借", lines: 1, links: 0, older: 0 });
    expect(await undoLastReassign()).toEqual({ lines: 1, partners: 0, links: 0, restoredJournals: 0 });
    expect(creditOf("j2").account_code).toBe("100");
  });

  it("外す: 結び付けた後に利用者が支払元を直していたら、支払元には触らない", async () => {
    seedReceiptJournal({ id: "j1", date: "2026-04-10", amount: 3300 });
    const tx1 = seedTx({ id: "t1", date: "2026-04-11", amount: 3300 });
    await linkTransactionToReceiptJournal(tx1, card, { journalId: "j1" });
    t.raw.prepare("UPDATE journal_lines SET account_code = '110', account_name = '普通預金' WHERE id = 'j1-c'").run();

    expect(await unlinkTransactionFromReceipt("t1")).toEqual({ creditRestored: false, statementJournalRestored: false, creditAccountName: "普通預金" });
    expect(txRow("t1")).toEqual({ status: "unmatched", journal_id: null });
    expect(creditOf("j1").account_code).toBe("110");
  });

  it("外す: 取り消しの履歴に残っていない結び付けは、結び付けだけを外す (支払元はそのまま)", async () => {
    seedReceiptJournal({ id: "j1", date: "2026-04-10", amount: 3300 });
    const tx1 = seedTx({ id: "t1", date: "2026-04-11", amount: 3300 });
    await linkTransactionToReceiptJournal(tx1, card, { journalId: "j1" });
    t.raw.prepare("DELETE FROM app_settings WHERE id = 'account_reassign_undo'").run();

    expect(await unlinkTransactionFromReceipt("t1")).toEqual({ creditRestored: false, statementJournalRestored: false, creditAccountName: "未払金" });
    expect(txRow("t1")).toEqual({ status: "unmatched", journal_id: null });
    expect(creditOf("j1").account_code).toBe("210");
  });

  it("外す: 同じ明細を別の領収書に結び付け直した後は、いまの結び付けの方を戻す", async () => {
    seedReceiptJournal({ id: "j1", date: "2026-04-10", amount: 3300 });
    seedReceiptJournal({ id: "j2", date: "2026-04-11", amount: 3300, creditCode: "290", creditName: "事業主借" });
    const tx1 = seedTx({ id: "t1", date: "2026-04-11", amount: 3300 });
    await linkTransactionToReceiptJournal(tx1, card, { journalId: "j1" });
    // 領収書の仕訳 j1 への結び付けを、履歴を使わずに外して (= 履歴に古い結び付けが残る)、j2 に結び付け直す
    t.raw.prepare("UPDATE bank_transactions SET status = 'unmatched', journal_id = NULL WHERE id = 't1'").run();
    await linkTransactionToReceiptJournal(tx1, card, { journalId: "j2" });

    expect(await unlinkTransactionFromReceipt("t1")).toEqual({ creditRestored: true, statementJournalRestored: false, creditAccountName: "事業主借" });
    expect(txRow("t1")).toEqual({ status: "unmatched", journal_id: null });
    expect(creditOf("j2").account_code).toBe("290");
    // 古い結び付け (j1) の支払元は、そのまま
    expect(creditOf("j1").account_code).toBe("210");
  });

  it("外す: 明細から作った仕訳は外せない", async () => {
    const tx2 = seedTx({ id: "t2", date: "2026-04-12", amount: 999 });
    await journalizeBankTransaction(tx2, card);
    await expect(unlinkTransactionFromReceipt("t2")).rejects.toThrow("明細から作ったもの");
    expect(txRow("t2").status).toBe("matched");
  });

  it("二重計上を見つける: 明細から作った仕訳と、同じ支払いの領収書の仕訳", async () => {
    seedReceiptJournal({ id: "j1", date: "2026-04-10", amount: 3300 });
    seedReceiptJournal({ id: "j2", date: "2026-05-01", amount: 880 });
    seedReceiptJournal({ id: "cash", date: "2026-05-10", amount: 700, ocrText: "現金 ¥700" });
    const tx1 = seedTx({ id: "t1", date: "2026-04-11", amount: 3300 });
    const tx2 = seedTx({ id: "t2", date: "2026-05-02", amount: 880 });
    const tx3 = seedTx({ id: "t3", date: "2026-05-10", amount: 700 });
    const tx4 = seedTx({ id: "t4", date: "2026-06-01", amount: 4400 });
    await journalizeBankTransaction(tx1, card);
    await linkTransactionToReceiptJournal(tx2, card, { journalId: "j2" });
    await journalizeBankTransaction(tx3, card);
    await journalizeBankTransaction(tx4, card);

    const found = await findDoubleCountedPayments();
    expect(found.map((d) => d.tx.id)).toEqual(["t1"]);
    expect(found[0]).toMatchObject({
      account: { id: "acc-card", name: "架空カード", account_type: "credit_card" },
      statementJournalId: txRow("t1").journal_id,
      receipt: { journalId: "j1", debitAccountName: "消耗品費", creditAccountName: "現金" },
    });
    expect(found[0].statementAccountName).not.toBe("");
    // 期間で絞れる
    expect(await findDoubleCountedPayments({ from: "2026-05-01", to: "2026-12-31" })).toEqual([]);
  });

  /** 明細から作った仕訳と、同じ支払いの領収書の仕訳を用意する */
  async function seedDouble(n = 1, amount = 3300) {
    const txs: BankTransaction[] = [];
    for (let i = 1; i <= n; i++) {
      const day = String(i).padStart(2, "0");
      seedReceiptJournal({ id: `j${i}`, date: `2026-04-${day}`, amount: amount + i });
      const tx = seedTx({ id: `t${i}`, date: `2026-04-${day}`, amount: amount + i });
      await journalizeBankTransaction(tx, card);
      txs.push(tx);
    }
    return txs;
  }
  const journalRows = (id: string) =>
    t.all<Record<string, unknown>>("SELECT * FROM journals WHERE id = ?", id);
  const lineRows = (journalId: string) =>
    t.all<Record<string, unknown>>("SELECT * FROM journal_lines WHERE journal_id = ? ORDER BY id", journalId);

  it("1 つにする: 明細から作った仕訳を消して、領収書の仕訳に結び付ける", async () => {
    await seedDouble();
    const statementJournalId = txRow("t1").journal_id as string;
    const [d] = await findDoubleCountedPayments();
    const before = journalCount();

    const r = await mergeDoubleCounted(d);
    expect(r.toName).toBe("未払金");
    expect(journalCount()).toBe(before - 1);
    expect(t.scalar("SELECT COUNT(*) FROM journals WHERE id = ?", statementJournalId)).toBe(0);
    expect(t.scalar("SELECT COUNT(*) FROM journal_lines WHERE journal_id = ?", statementJournalId)).toBe(0);
    expect(txRow("t1")).toEqual({ status: "matched", journal_id: "j1" });
    expect(creditOf("j1").account_code).toBe("210");
    expect(await findDoubleCountedPayments()).toEqual([]);

    // 仕訳帳の「直近の一括削除を取り消す」の履歴には積まない (片方だけを戻すと、気づけない二重計上になる)
    expect(await getBulkDeleteUndoCount()).toBe(0);
    expect((await undoBulkDelete()).restored).toBe(0);
    expect(t.scalar("SELECT COUNT(*) FROM journals WHERE id = ?", statementJournalId)).toBe(0);

    const last = await getLastReassign();
    expect(last).toMatchObject({ toName: "未払金", lines: 1, links: 1, replaced: 1 });
    expect(describeUndo(last!)).toBe(
      "直前の操作: 二重になっていた支払い 1 件を、1 つにまとめました (明細から作った仕訳を削除) (支払元を「未払金」へ)",
    );
  });

  it("1 つにする → 取り消す: 削除した仕訳・結び付け・支払元が、まとめて元に戻る", async () => {
    await seedDouble();
    const statementJournalId = txRow("t1").journal_id as string;
    const journalBefore = journalRows(statementJournalId);
    const linesBefore = lineRows(statementJournalId);
    expect(linesBefore).toHaveLength(2);
    const [d] = await findDoubleCountedPayments();
    await mergeDoubleCounted(d);

    const undone = await undoLastReassign();
    expect(undone).toEqual({ lines: 1, partners: 0, links: 1, restoredJournals: 1 });
    expect(describeUndone(undone!)).toBe("1 つにまとめる前に戻しました (明細から作った仕訳 1 件を戻しました)");
    // 明細は、戻した仕訳に結び付いた「仕訳済」
    expect(txRow("t1")).toEqual({ status: "matched", journal_id: statementJournalId });
    expect(journalRows(statementJournalId)).toEqual(journalBefore);
    expect(lineRows(statementJournalId)).toEqual(linesBefore);
    expect(creditOf("j1").account_code).toBe("100");
    // 二重計上として、また見つかる
    expect((await findDoubleCountedPayments()).map((x) => x.tx.id)).toEqual(["t1"]);
    expect(await getLastReassign()).toBeNull();
  });

  it("1 つにする → 明細取込の「外す」: まとめる前に戻る (明細から作った仕訳も戻る)", async () => {
    await seedDouble();
    const statementJournalId = txRow("t1").journal_id as string;
    const [d] = await findDoubleCountedPayments();
    await mergeDoubleCounted(d);

    expect(await unlinkTransactionFromReceipt("t1")).toEqual({
      creditRestored: true,
      statementJournalRestored: true,
      creditAccountName: "現金",
    });
    expect(txRow("t1")).toEqual({ status: "matched", journal_id: statementJournalId });
    expect(lineRows(statementJournalId)).toHaveLength(2);
    expect(await getLastReassign()).toBeNull();
  });

  it("続けて 5 件まとめても、どれも取り消せる (仕訳帳の取り消しは 3 回分しか無い)", async () => {
    await seedDouble(5);
    const statementIds = [1, 2, 3, 4, 5].map((i) => txRow(`t${i}`).journal_id as string);
    const before = journalCount();
    for (const d of await findDoubleCountedPayments()) await mergeDoubleCounted(d);
    expect(journalCount()).toBe(before - 5);
    expect(await getBulkDeleteUndoCount()).toBe(0);

    for (let i = 0; i < 5; i++) {
      expect(await undoLastReassign()).toEqual({ lines: 1, partners: 0, links: 1, restoredJournals: 1 });
    }
    expect(journalCount()).toBe(before);
    for (let i = 1; i <= 5; i++) {
      expect(txRow(`t${i}`)).toEqual({ status: "matched", journal_id: statementIds[i - 1] });
      expect(creditOf(`j${i}`).account_code).toBe("100");
    }
  });

  it("1 つにした後で、仕訳帳で別の仕訳を一括削除しても、取り消しは互いに混ざらない", async () => {
    await seedDouble();
    const statementJournalId = txRow("t1").journal_id as string;
    seedReceiptJournal({ id: "other", date: "2026-06-01", amount: 500 });
    const [d] = await findDoubleCountedPayments();
    await mergeDoubleCounted(d);
    expect(await bulkDeleteJournals(["other"])).toBe(1);

    // 仕訳帳の取り消し: 一括削除した仕訳だけが戻る
    expect((await undoBulkDelete()).restored).toBe(1);
    expect(journalRows("other")).toHaveLength(1);
    expect(journalRows(statementJournalId)).toHaveLength(0);
    // 見直しの取り消し: まとめた分だけが戻る
    expect(await undoLastReassign()).toMatchObject({ links: 1, restoredJournals: 1 });
    expect(journalRows(statementJournalId)).toHaveLength(1);
  });

  it("取り消す: その後に明細から別の仕訳を作っていたら、削除した仕訳は戻さない (二重にしない)", async () => {
    const [tx] = await seedDouble();
    const statementJournalId = txRow("t1").journal_id as string;
    const [d] = await findDoubleCountedPayments();
    await mergeDoubleCounted(d);
    // 利用者が領収書の仕訳を消して (明細は「未処理」に戻る)、明細からあらためて仕訳を作った
    await bulkDeleteJournals(["j1"]);
    expect(txRow("t1")).toEqual({ status: "unmatched", journal_id: null });
    await journalizeBankTransaction({ ...tx, status: "unmatched", journal_id: null }, card);
    const newJournalId = txRow("t1").journal_id as string;
    expect(newJournalId).not.toBe(statementJournalId);
    const before = journalCount();

    expect(await undoLastReassign()).toEqual({ lines: 0, partners: 0, links: 0, restoredJournals: 0 });
    expect(journalCount()).toBe(before);
    expect(journalRows(statementJournalId)).toHaveLength(0);
    expect(txRow("t1")).toEqual({ status: "matched", journal_id: newJournalId });
  });

  it("取り消す: 領収書の仕訳が消されて明細が「未処理」の時は、削除した仕訳を戻して結び直す", async () => {
    await seedDouble();
    const statementJournalId = txRow("t1").journal_id as string;
    const [d] = await findDoubleCountedPayments();
    await mergeDoubleCounted(d);
    await bulkDeleteJournals(["j1"]);
    expect(txRow("t1")).toEqual({ status: "unmatched", journal_id: null });

    expect(await undoLastReassign()).toEqual({ lines: 0, partners: 0, links: 0, restoredJournals: 1 });
    expect(txRow("t1")).toEqual({ status: "matched", journal_id: statementJournalId });
    expect(lineRows(statementJournalId)).toHaveLength(2);
  });

  it("取り消す: 明細そのものが消えている時は、削除した仕訳を戻さない", async () => {
    await seedDouble();
    const statementJournalId = txRow("t1").journal_id as string;
    const [d] = await findDoubleCountedPayments();
    await mergeDoubleCounted(d);
    t.raw.prepare("DELETE FROM bank_transactions WHERE id = 't1'").run();

    expect(await undoLastReassign()).toEqual({ lines: 1, partners: 0, links: 0, restoredJournals: 0 });
    expect(journalRows(statementJournalId)).toHaveLength(0);
    expect(creditOf("j1").account_code).toBe("100");
  });

  it("1 つにする: 結び付けの書き込みに失敗したら、削除した仕訳を戻して、履歴にも残さない", async () => {
    await seedDouble();
    const statementJournalId = txRow("t1").journal_id as string;
    const linesBefore = lineRows(statementJournalId);
    const [d] = await findDoubleCountedPayments();
    const before = journalCount();
    // 明細を「仕訳済」にする書き込みだけを失敗させる (削除の時の「未処理」への更新は通す)
    t.raw.exec(
      "CREATE TRIGGER fail_link BEFORE UPDATE OF journal_id ON bank_transactions WHEN NEW.journal_id = 'j1' BEGIN SELECT RAISE(ABORT, 'link failed'); END;",
    );

    await expect(mergeDoubleCounted(d)).rejects.toThrow();
    t.raw.exec("DROP TRIGGER fail_link");
    expect(journalCount()).toBe(before);
    expect(txRow("t1")).toEqual({ status: "matched", journal_id: statementJournalId });
    expect(lineRows(statementJournalId)).toEqual(linesBefore);
    expect(creditOf("j1").account_code).toBe("100");
    expect(await getLastReassign()).toBeNull();
    expect((await findDoubleCountedPayments()).map((x) => x.tx.id)).toEqual(["t1"]);
  });

  it("1 つにする: 明細の仕訳に領収書が付いていたら、消さない", async () => {
    await seedDouble();
    const statementJournalId = txRow("t1").journal_id as string;
    const [d] = await findDoubleCountedPayments();
    seedReceiptJournal({ id: "extra", date: "2026-07-01", amount: 100 });
    t.raw.prepare("UPDATE journals SET receipt_id = 'r-extra' WHERE id = ?").run(statementJournalId);
    const before = journalCount();

    await expect(mergeDoubleCounted(d)).rejects.toThrow("領収書が付いています");
    expect(journalCount()).toBe(before);
    expect(txRow("t1").journal_id).toBe(statementJournalId);
  });

  it("1 つにする: 一覧を出した後に明細の仕訳が変わっていたら、何も消さない", async () => {
    seedReceiptJournal({ id: "j1", date: "2026-04-10", amount: 3300 });
    const tx = seedTx({ id: "t1", date: "2026-04-11", amount: 3300 });
    await journalizeBankTransaction(tx, card);
    const [d] = await findDoubleCountedPayments();
    const before = journalCount();

    await expect(mergeDoubleCounted({ ...d, statementJournalId: "other" })).rejects.toThrow("既に変更されています");
    await expect(
      mergeDoubleCounted({ ...d, receipt: { ...d.receipt, journalId: "missing" } }),
    ).rejects.toThrow("見つかりません");
    expect(journalCount()).toBe(before);
    expect(txRow("t1").journal_id).toBe(d.statementJournalId);
  });
});
