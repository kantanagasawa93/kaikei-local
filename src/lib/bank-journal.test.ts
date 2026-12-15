import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { installTestDb, type TestDb } from "@/test-stubs/test-db";
import {
  countUnrecordedStatementRows,
  deleteStatementRows,
  deleteUnrecordedStatementRows,
  peekStatementDelete,
  undoStatementDelete,
  BankTxAlreadyHandledError,
  createRuleFromChoice,
  fallbackJournalChoice,
  looksLikeSubsidyText,
  importBankTransactions,
  journalizeBankTransaction,
  loadStatementImports,
  ruleTextFromDescription,
  matchStatementRows,
  selectNewTransactions,
  suggestJournalChoice,
  taxCodeForBankChoice,
  undoStatementImport,
} from "@/lib/bank-journal";
import type { ParsedTransaction } from "@/lib/csv-import";
import type { BankTransaction } from "@/types";

const parsed = (
  date: string,
  description: string,
  amount: number,
  extra: Partial<ParsedTransaction> = {},
): ParsedTransaction => ({
  date,
  description,
  amount,
  is_income: false,
  balance_after: null,
  suggested_account_code: null,
  suggested_account_name: null,
  ...extra,
});

describe("selectNewTransactions — 取込済みの明細を飛ばす", () => {
  it("同じ明細は件数で比べる (本当に 2 回ある取引は 2 件とも残す)", () => {
    const csv = [
      parsed("2025-04-01", "コンビニ", 500),
      parsed("2025-04-01", "コンビニ", 500),
      parsed("2025-04-02", "電車", 300),
    ];
    // DB にコンビニが 1 件だけ入っている → もう 1 件と電車が新規
    const fresh = selectNewTransactions(csv, [
      { date: "2025-04-01", description: "コンビニ", amount: 500, is_income: false, balance_after: null },
    ]);
    expect(fresh.map((t) => t.description)).toEqual(["コンビニ", "電車"]);
  });
  it("SQLite の 0/1 と boolean の違いで別物扱いしない", () => {
    const csv = [parsed("2025-04-01", "売上入金", 10_000, { is_income: true, balance_after: 50_000 })];
    const fresh = selectNewTransactions(csv, [
      {
        date: "2025-04-01",
        description: "売上入金",
        amount: 10_000,
        is_income: 1 as unknown as boolean,
        balance_after: 50_000,
      },
    ]);
    expect(fresh).toEqual([]);
  });
  it("残高のある行は、日付・金額・向き・残高で比べる (摘要の書き方が変わっても、二重に取り込まない)", () => {
    const existing = [
      { id: "a", date: "2025-04-27", description: "口座振替３", amount: 59_260, is_income: false, balance_after: 320_740 },
      { id: "b", date: "2025-04-28", description: "カ－ド", amount: 10_000, is_income: false, balance_after: 310_740 },
    ];
    const csv = [
      parsed("2025-04-27", "口座振替３ カクウカ－ドサ－ビス", 59_260, { balance_after: 320_740 }),
      parsed("2025-04-28", "カ－ド", 10_000, { balance_after: 310_740 }),
      // 同じ日・同じ摘要・同じ金額でも、残高が違えば別の明細 (ATM で 2 回引き出した)
      parsed("2025-04-28", "カ－ド", 10_000, { balance_after: 300_740 }),
    ];
    const r = matchStatementRows(csv, existing);
    expect(r.fresh.map((t) => t.balance_after)).toEqual([300_740]);
    // 摘要が「いまの摘要 + 続き」になった明細は、摘要を新しい方に直す
    expect(r.refresh).toEqual([{ id: "a", description: "口座振替３ カクウカ－ドサ－ビス" }]);
  });
  it("向き・金額・残高のどれかが違えば、別の明細", () => {
    const existing = [{ date: "2025-04-01", description: "振込", amount: 1_000, is_income: false, balance_after: 9_000 }];
    expect(selectNewTransactions([parsed("2025-04-01", "振込", 1_000, { is_income: true, balance_after: 9_000 })], existing)).toHaveLength(1);
    expect(selectNewTransactions([parsed("2025-04-01", "振込", 1_001, { balance_after: 9_000 })], existing)).toHaveLength(1);
    expect(selectNewTransactions([parsed("2025-04-01", "振込", 1_000, { balance_after: 8_000 })], existing)).toHaveLength(1);
    expect(selectNewTransactions([parsed("2025-04-02", "振込", 1_000, { balance_after: 9_000 })], existing)).toHaveLength(1);
  });
  it("どちらかに残高が無い時は、日付・摘要・金額・向きで比べる (残高の列が無い CSV で取り込み直した)", () => {
    const withBalance = [{ date: "2025-04-01", description: "振込", amount: 1_000, is_income: false, balance_after: 9_000 }];
    expect(selectNewTransactions([parsed("2025-04-01", "振込", 1_000)], withBalance)).toEqual([]);
    const withoutBalance = [{ date: "2025-04-01", description: "振込", amount: 1_000, is_income: false, balance_after: null }];
    expect(selectNewTransactions([parsed("2025-04-01", "振込", 1_000, { balance_after: 9_000 })], withoutBalance)).toEqual([]);
    // 摘要が違えば別の明細 (残高で確かめられないので、摘要を見る)
    expect(selectNewTransactions([parsed("2025-04-01", "振込 カ）カクウ", 1_000)], withBalance)).toHaveLength(1);
    // 件数で比べる: 取込済み 1 件に、CSV の 2 件
    expect(selectNewTransactions([parsed("2025-04-01", "振込", 1_000), parsed("2025-04-01", "振込", 1_000)], withBalance)).toHaveLength(1);
  });
});

describe("明細の取り込み・仕訳化 (DB)", () => {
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

  const txRows = () =>
    t.all<BankTransaction>("SELECT * FROM bank_transactions ORDER BY date, description");
  const lines = (journalId: string) =>
    t.all<{ account_code: string; debit_amount: number; credit_amount: number; tax_code: string; tax_amount: number }>(
      "SELECT account_code, debit_amount, credit_amount, tax_code, tax_amount FROM journal_lines WHERE journal_id = ? ORDER BY debit_amount DESC",
      journalId,
    );

  it("同じ CSV を 2 回取り込んでも二重にならない", async () => {
    const csv = [
      parsed("2025-04-01", "コンビニ", 500),
      parsed("2025-04-01", "コンビニ", 500),
      parsed("2025-04-02", "電車", 300),
    ];
    expect(await importBankTransactions("bank", csv)).toMatchObject({ added: 3, skipped: 0 });
    expect(await importBankTransactions("bank", csv)).toEqual({ added: 0, skipped: 3, importId: null, updated: 0 });
    // 期間が重なる次の CSV: 新しい 1 件だけ入る
    expect(
      await importBankTransactions("bank", [...csv, parsed("2025-04-03", "書籍", 1980)]),
    ).toMatchObject({ added: 1, skipped: 3 });
    expect(txRows()).toHaveLength(4);
    // 別の口座は別物
    expect(await importBankTransactions("card", csv)).toMatchObject({ added: 3, skipped: 0 });
  });

  it("摘要の続きの列を読むようになった CSV を取り込み直すと、取込済みの明細の摘要を直す (二重には入れない)", async () => {
    await importBankTransactions("bank", [
      parsed("2025-04-27", "口座振替３", 59_260, { balance_after: 320_740 }),
      parsed("2025-04-28", "カ－ド", 10_000, { balance_after: 310_740 }),
    ]);
    const again = await importBankTransactions("bank", [
      parsed("2025-04-27", "口座振替３ カクウカ－ドサ－ビス", 59_260, { balance_after: 320_740 }),
      parsed("2025-04-28", "カ－ド", 10_000, { balance_after: 310_740 }),
      parsed("2025-04-10", "振込９ カ）カクウシヨウジ", 110_000, { is_income: true, balance_after: 380_000 }),
    ]);
    expect(again).toMatchObject({ added: 1, skipped: 2, updated: 1 });
    expect(txRows().map((r) => [r.date, r.description, r.amount])).toEqual([
      ["2025-04-10", "振込９ カ）カクウシヨウジ", 110_000],
      ["2025-04-27", "口座振替３ カクウカ－ドサ－ビス", 59_260],
      ["2025-04-28", "カ－ド", 10_000],
    ]);
  });

  it("取り込みごとに記録を残す (件数・期間・合計・CSV の名前)。1 件も入らなかった取り込みは残さない", async () => {
    const csv = [
      parsed("2025-04-03", "書籍", 1_980),
      parsed("2025-04-01", "コンビニ", 500),
      parsed("2025-04-02", "売上入金", 30_000, { is_income: true }),
    ];
    const first = await importBankTransactions("bank", csv, { fileName: "架空の明細.csv", formatName: "サンプル銀行" });
    expect(first.importId).toBeTruthy();
    expect(await importBankTransactions("bank", csv, { fileName: "架空の明細.csv" })).toEqual({ added: 0, skipped: 3, importId: null, updated: 0 });
    // 期間が重なる CSV: 新しい 1 件だけが、2 つ目の取り込みに入る
    const second = await importBankTransactions("bank", [...csv, parsed("2025-04-04", "電車", 300)], { fileName: "架空の明細 (2).csv" });

    const imports = await loadStatementImports("bank");
    expect(imports.map((m) => m.id).sort()).toEqual([first.importId, second.importId].sort());
    expect(imports.find((m) => m.id === first.importId)).toMatchObject({
      file_name: "架空の明細.csv",
      format_name: "サンプル銀行",
      row_count: 3,
      added_count: 3,
      date_from: "2025-04-01",
      date_to: "2025-04-03",
      total_out: 2_480,
      total_in: 30_000,
      statement_total: null,
      payment_date: null,
      remaining: 3,
      handled: 0,
    });
    expect(imports.find((m) => m.id === second.importId)).toMatchObject({ row_count: 4, added_count: 1, remaining: 1, handled: 0 });
    expect(t.all("SELECT import_id FROM bank_transactions WHERE description = '電車'")).toEqual([{ import_id: second.importId }]);
    // ほかの口座の記録は出ない
    expect(await loadStatementImports("card")).toEqual([]);
  });

  it("カードの明細の合計・支払日を記録に残す", async () => {
    const r = await importBankTransactions("card", [parsed("2025-04-01", "架空ストア", 12_000)], {
      formatName: "サンプルカード",
      statementTotal: 12_000,
      paymentDate: "2025-05-27",
    });
    expect((await loadStatementImports("card"))[0]).toMatchObject({ id: r.importId, statement_total: 12_000, payment_date: "2025-05-27" });
  });

  it("取り込みを取り消す: その取り込みで入った、まだ何もしていない明細だけを消す", async () => {
    const before = await importBankTransactions("bank", [parsed("2025-03-31", "前の取り込み", 100)]);
    const csv = [
      parsed("2025-04-01", "コンビニ", 500),
      parsed("2025-04-02", "電車", 1_100, { suggested_account_name: "旅費交通費" }),
      parsed("2025-04-03", "除外する明細", 300),
    ];
    const { importId } = await importBankTransactions("bank", csv);
    await t.raw.exec("UPDATE bank_transactions SET status = 'ignored' WHERE description = '除外する明細'");

    expect(await undoStatementImport(importId!)).toEqual({ removed: 3, kept: 0 });
    expect(txRows().map((r) => r.description)).toEqual(["前の取り込み"]);
    // 記録も消える (前の取り込みは残る)
    expect((await loadStatementImports("bank")).map((m) => m.id)).toEqual([before.importId]);
    // 同じ CSV をもう一度取り込める
    expect(await importBankTransactions("bank", csv)).toMatchObject({ added: 3, skipped: 0 });
  });

  it("取り込みを取り消しても、仕訳にした明細は残す (記録も残り、残りの件数が分かる)", async () => {
    const { importId } = await importBankTransactions("bank", [
      parsed("2025-04-01", "コンビニ", 500),
      parsed("2025-04-02", "電車", 1_100, { suggested_account_name: "旅費交通費" }),
    ]);
    const tx = txRows().find((r) => r.description === "電車")!;
    const journalId = await journalizeBankTransaction(tx, { account_type: "bank" });

    expect(await undoStatementImport(importId!)).toEqual({ removed: 1, kept: 1 });
    expect(txRows()).toMatchObject([{ description: "電車", status: "matched", journal_id: journalId }]);
    expect(t.scalar("SELECT COUNT(*) FROM journals")).toBe(1);
    expect(await loadStatementImports("bank")).toMatchObject([{ id: importId, added_count: 2, remaining: 1, handled: 1 }]);
    // もう一度取り消しても、何も消えない
    expect(await undoStatementImport(importId!)).toEqual({ removed: 0, kept: 1 });
  });

  it("この機能の前に取り込んだ明細 (import_id が無い) は、どの取り込みにも数えない", async () => {
    t.raw.exec(
      "INSERT INTO bank_transactions (id, bank_account_id, date, description, amount, is_income, status) VALUES ('old', 'bank', '2025-01-05', '前からある明細', 800, 0, 'unmatched')",
    );
    expect(await loadStatementImports("bank")).toEqual([]);
    const { importId } = await importBankTransactions("bank", [parsed("2025-01-05", "前からある明細", 800), parsed("2025-01-06", "新しい明細", 900)]);
    expect(await loadStatementImports("bank")).toMatchObject([{ id: importId, row_count: 2, added_count: 1, remaining: 1 }]);
    await undoStatementImport(importId!);
    expect(txRows().map((r) => r.id)).toEqual(["old"]);
  });

  it("明細を 1 件ずつ消す: まだ何もしていない明細だけ。「削除を取り消す」で、同じ id・状態・取り込みの記録のまま戻る", async () => {
    const { importId } = await importBankTransactions("bank", [
      parsed("2025-04-01", "コンビニ", 500),
      parsed("2025-04-02", "電車", 1_100, { suggested_account_name: "旅費交通費" }),
      parsed("2025-04-03", "家事の買い物", 2_000),
    ]);
    t.raw.exec("UPDATE bank_transactions SET status = 'ignored' WHERE description = '家事の買い物'");
    const before = txRows();
    const train = before.find((r) => r.description === "電車")!;
    const journalId = await journalizeBankTransaction(train, { account_type: "bank" });
    const excluded = before.find((r) => r.description === "家事の買い物")!;

    // 仕訳にした明細は消さない
    expect(await deleteStatementRows([train.id])).toEqual({ removed: 0, kept: 1 });
    expect(await peekStatementDelete()).toBeNull();

    expect(await deleteStatementRows([excluded.id])).toEqual({ removed: 1, kept: 0 });
    expect(txRows().map((r) => r.description)).toEqual(["コンビニ", "電車"]);
    expect(await peekStatementDelete()).toEqual({ count: 1, bankAccountIds: ["bank"], older: 0 });
    // 取り込みの記録は残る (ほかの明細がある)
    expect(await loadStatementImports("bank")).toMatchObject([{ id: importId, remaining: 2, handled: 1 }]);

    expect(await undoStatementDelete()).toEqual({ restored: 1, skipped: 0 });
    expect(txRows()).toEqual(
      before.map((r) => (r.id === train.id ? { ...r, status: "matched", journal_id: journalId } : r)),
    );
    expect(await peekStatementDelete()).toBeNull();
    expect(await undoStatementDelete()).toBeNull();
  });

  it("取り込みで入った明細が 1 件も残らなくなったら、取り込みの記録も消す。取り消すと、記録ごと戻る", async () => {
    const { importId } = await importBankTransactions(
      "card",
      [parsed("2025-04-01", "架空の文具店", 500), parsed("2025-04-02", "架空の本屋", 1_100)],
      { fileName: "card-2025-04.csv", statementTotal: 1_600, paymentDate: "2025-05-27" },
    );
    const before = txRows();
    const record = t.all("SELECT * FROM bank_statement_imports");
    expect(await deleteStatementRows([before[0].id])).toEqual({ removed: 1, kept: 0 });
    expect(t.scalar("SELECT COUNT(*) FROM bank_statement_imports")).toBe(1);
    expect(await deleteStatementRows([before[1].id])).toEqual({ removed: 1, kept: 0 });
    expect(t.scalar("SELECT COUNT(*) FROM bank_statement_imports")).toBe(0);
    expect(await peekStatementDelete()).toMatchObject({ count: 1, older: 1 });

    // 新しい方から 1 回ずつ戻す
    expect(await undoStatementDelete()).toEqual({ restored: 1, skipped: 0 });
    expect(t.all("SELECT * FROM bank_statement_imports")).toEqual(record);
    expect(txRows()).toEqual([before[1]]);
    expect(await undoStatementDelete()).toEqual({ restored: 1, skipped: 0 });
    expect(txRows()).toEqual(before);
    expect(await loadStatementImports("card")).toMatchObject([{ id: importId, remaining: 2, statement_total: 1_600 }]);
  });

  it("取り込みの取り消しも、「削除を取り消す」で戻せる", async () => {
    const { importId } = await importBankTransactions("bank", [parsed("2025-04-01", "コンビニ", 500), parsed("2025-04-02", "電車", 300)]);
    const before = txRows();
    expect(await undoStatementImport(importId!)).toEqual({ removed: 2, kept: 0 });
    expect(txRows()).toEqual([]);
    expect(await undoStatementDelete()).toEqual({ restored: 2, skipped: 0 });
    expect(txRows()).toEqual(before);
    expect((await loadStatementImports("bank")).map((m) => m.id)).toEqual([importId]);
  });

  it("消した後で同じ CSV を取り込み直してあれば、取り消しても二重にしない。前からある同じ内容の明細は、別の明細として戻す", async () => {
    const csv = [parsed("2025-04-01", "コンビニ", 500), parsed("2025-04-01", "コンビニ", 500), parsed("2025-04-02", "電車", 300)];
    await importBankTransactions("bank", csv);
    const before = txRows();
    const [twinA] = before.filter((r) => r.description === "コンビニ");
    const train = before.find((r) => r.description === "電車")!;

    // 同じ日・同じ摘要・同じ金額の 2 件のうち 1 件を消して戻す → 2 件に戻る (残っていた方と同じ、とは数えない)
    await deleteStatementRows([twinA.id]);
    expect(txRows()).toHaveLength(2);
    expect(await undoStatementDelete()).toEqual({ restored: 1, skipped: 0 });
    const byId = (rows: BankTransaction[]) => [...rows].sort((a, b) => a.id.localeCompare(b.id));
    expect(byId(txRows())).toEqual(byId(before));

    // 消した後で、同じ CSV を取り込み直した (消した 2 件が、新しい id で入る)
    await deleteStatementRows([twinA.id, train.id]);
    expect(await importBankTransactions("bank", csv)).toMatchObject({ added: 2, skipped: 1 });
    t.raw.exec(
      `UPDATE bank_transactions SET created_at = '2099-01-01 00:00:00' WHERE id NOT IN (${before.map((r) => `'${r.id}'`).join(",")})`,
    );
    expect(await undoStatementDelete()).toEqual({ restored: 0, skipped: 2 });
    expect(txRows()).toHaveLength(3);
  });

  it("取り込みの記録が無い明細 (前の版で取り込んだもの) を、まとめて消す。仕訳にした明細と、記録のある明細は残す", async () => {
    t.raw.exec(
      `INSERT INTO bank_transactions (id, bank_account_id, date, description, amount, is_income, status, category) VALUES
         ('old-1', 'bank', '2025-01-05', '前からある明細', 800, 0, 'unmatched', NULL),
         ('old-2', 'bank', '2025-01-06', '除外した明細', 900, 0, 'ignored', NULL),
         ('old-3', 'bank', '2025-01-07', '電車', 1100, 0, 'unmatched', '旅費交通費'),
         ('old-card', 'card', '2025-01-08', 'ほかの口座の明細', 700, 0, 'unmatched', NULL)`,
    );
    await importBankTransactions("bank", [parsed("2025-02-01", "記録のある明細", 500)]);
    const old3 = txRows().find((r) => r.id === "old-3")!;
    await journalizeBankTransaction(old3, { account_type: "bank" });
    const before = txRows();

    expect(await countUnrecordedStatementRows("bank")).toEqual({ total: 3, removable: 2 });
    expect(await countUnrecordedStatementRows("card")).toEqual({ total: 1, removable: 1 });
    expect(await deleteUnrecordedStatementRows("bank")).toEqual({ removed: 2, kept: 1 });
    expect(txRows().map((r) => r.description).sort()).toEqual(["ほかの口座の明細", "記録のある明細", "電車"].sort());
    expect(await countUnrecordedStatementRows("bank")).toEqual({ total: 1, removable: 0 });
    expect(await deleteUnrecordedStatementRows("bank")).toEqual({ removed: 0, kept: 1 });

    expect(await undoStatementDelete()).toEqual({ restored: 2, skipped: 0 });
    expect(txRows()).toEqual(before);
  });

  it("口座ごと削除した後は、消した明細を戻さない (履歴からは外す)", async () => {
    await importBankTransactions("card", [parsed("2025-04-01", "架空の文具店", 500)]);
    await deleteStatementRows(txRows().map((r) => r.id));
    t.raw.exec("DELETE FROM bank_accounts WHERE id = 'card'");
    expect(await undoStatementDelete()).toEqual({ restored: 0, skipped: 1 });
    expect(await peekStatementDelete()).toBeNull();
  });

  it("出金: 経費 / 普通預金。消費税は税区分に従う", async () => {
    await importBankTransactions("bank", [
      parsed("2025-04-02", "電車", 1100, { suggested_account_name: "旅費交通費" }),
    ]);
    const [tx] = txRows();
    const journalId = await journalizeBankTransaction(tx, { account_type: "bank" });
    expect(lines(journalId)).toEqual([
      { account_code: "604", debit_amount: 1100, credit_amount: 0, tax_code: "P10", tax_amount: 100 },
      { account_code: "110", debit_amount: 0, credit_amount: 1100, tax_code: "OUT", tax_amount: 0 },
    ]);
    expect(txRows()[0]).toMatchObject({ status: "matched", journal_id: journalId });
  });

  it("租税公課のように課税対象外の科目には消費税を立てない", async () => {
    await importBankTransactions("bank", [
      parsed("2025-05-31", "自動車税", 39_500, { suggested_account_name: "租税公課" }),
    ]);
    const journalId = await journalizeBankTransaction(txRows()[0], { account_type: "bank" });
    const [debit] = lines(journalId);
    expect(debit).toMatchObject({ account_code: "601", tax_code: "OUT", tax_amount: 0 });
  });

  it("カード明細の相手科目は未払金、入金は売上", async () => {
    await importBankTransactions("card", [parsed("2025-04-05", "文具店", 2200)]);
    await importBankTransactions("bank", [
      parsed("2025-04-10", "振込 カ)サンプル", 110_000, { is_income: true }),
    ]);
    const all = txRows();
    const cardJournal = await journalizeBankTransaction(all[0], { account_type: "credit_card" });
    expect(lines(cardJournal).map((l) => l.account_code)).toEqual(["699", "210"]);
    const incomeJournal = await journalizeBankTransaction(all[1], { account_type: "bank" });
    expect(lines(incomeJournal)).toEqual([
      { account_code: "110", debit_amount: 110_000, credit_amount: 0, tax_code: "OUT", tax_amount: 0 },
      { account_code: "400", debit_amount: 0, credit_amount: 110_000, tax_code: "S10", tax_amount: 10_000 },
    ]);
  });

  it("同じ明細を 2 回仕訳にできない (連打・古い画面からの操作)", async () => {
    await importBankTransactions("bank", [parsed("2025-04-02", "電車", 1100)]);
    const [tx] = txRows(); // 画面が持っている古い行 (status = unmatched)
    const results = await Promise.allSettled([
      journalizeBankTransaction(tx, { account_type: "bank" }),
      journalizeBankTransaction(tx, { account_type: "bank" }),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    await expect(journalizeBankTransaction(tx, { account_type: "bank" })).rejects.toBeInstanceOf(
      BankTxAlreadyHandledError,
    );
    expect(t.scalar("SELECT COUNT(*) FROM journals")).toBe(1);
  });

  it("収支を指定した自動ルールが当たる (0/1 と boolean の比較)", async () => {
    t.raw.exec(
      `INSERT INTO auto_rules (id, is_income, match_text, match_type, action_type, account_code, account_name, tax_code, is_enabled)
       VALUES ('r1', 0, '電気', 'contains', 'suggest_journal', '603', '水道光熱費', 'P10', 1)`,
    );
    await importBankTransactions("bank", [parsed("2025-04-20", "電気料金 4月分", 8800)]);
    const journalId = await journalizeBankTransaction(txRows()[0], { account_type: "bank" });
    expect(lines(journalId)[0]).toMatchObject({ account_code: "603", tax_code: "P10", tax_amount: 800 });
    expect(t.scalar("SELECT accepted_count FROM auto_rules WHERE id = 'r1'")).toBe(1);
  });
});

describe("科目を選んで仕訳にする / 固定資産・補助金・自動登録ルール (DB)", () => {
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

  it("ルールが無い時の科目: 銀行の入金は売上高、カードの入金 (返金) は雑費 (経費から差し引く)、出金は雑費", () => {
    expect(fallbackJournalChoice({ is_income: true, category: null }, { account_type: "bank" })).toMatchObject({
      accountCode: "400",
      taxCode: "S10",
      source: "income",
    });
    expect(fallbackJournalChoice({ is_income: 1 as unknown as boolean, category: null }, { account_type: "credit_card" })).toMatchObject({
      accountCode: "699",
      taxCode: "P10",
      source: "card_refund",
    });
    expect(fallbackJournalChoice({ is_income: false, category: "旅費交通費" }, { account_type: "bank" })).toMatchObject({
      accountCode: "604",
      source: "category",
    });
    expect(fallbackJournalChoice({ is_income: false, category: null }, { account_type: "bank" })).toMatchObject({
      accountCode: "699",
      source: "default",
    });
  });

  it("補助金・助成金らしい入金は、売上高ではなく雑収入 (不課税)。カードの返金・出金には当てない", () => {
    const bank = { account_type: "bank" as const };
    for (const description of [
      "ﾌﾘｺﾐ ｶｸｳｼﾝｺｳｾﾝﾀ- ﾎｼﾞﾖｷﾝ",
      "振込 架空市 補助金",
      "ﾌﾘｺﾐ ｼﾞｾﾀﾞｲｼﾞﾄﾞｳｼﾔｼﾝｺｳｾﾝﾀ-",
      "フリコミ カクウシ ジョセイキン",
      "ﾌﾘｺﾐ ｶｸｳｷﾕｳﾌｷﾝ",
    ]) {
      expect(looksLikeSubsidyText(description)).toBe(true);
      expect(fallbackJournalChoice({ is_income: true, category: null, description }, bank)).toMatchObject({
        accountCode: "410",
        taxCode: "NT",
        source: "subsidy",
      });
    }
    expect(looksLikeSubsidyText("ﾌﾘｺﾐ ｶ)ｶｸｳｼﾖｳｼﾞ")).toBe(false);
    expect(looksLikeSubsidyText("")).toBe(false);
    expect(
      fallbackJournalChoice({ is_income: true, category: null, description: "ﾎｼﾞﾖｷﾝ" }, { account_type: "credit_card" }),
    ).toMatchObject({ source: "card_refund" });
    expect(fallbackJournalChoice({ is_income: false, category: null, description: "ﾎｼﾞﾖｷﾝ ﾍﾝｶﾝ" }, bank)).toMatchObject({
      accountCode: "699",
      source: "default",
    });
  });

  it("固定資産の科目の税区分: 買った (出金) 時は課税仕入、補助金 (入金) は対象外、土地は非課税", () => {
    expect(taxCodeForBankChoice("162", false)).toBe("P10");
    expect(taxCodeForBankChoice("162", true)).toBe("OUT");
    expect(taxCodeForBankChoice("164", false)).toBe("EXM");
    expect(taxCodeForBankChoice("699", false)).toBe("P10");
  });

  it("車の代金: 借方 車両運搬具 (課税仕入) / 貸方 普通預金。台帳に登録して、買った時の仕訳と結び付ける", async () => {
    await importBankTransactions("bank", [parsed("2026-06-17", "ﾌﾘｺﾐ ｼﾞﾄﾞｳｼﾔﾊﾝﾊﾞｲ(ｶ", 3_300_000)]);
    const tx = txRows()[0];
    const journalId = await journalizeBankTransaction(tx, { account_type: "bank" }, {
      choice: { accountCode: "162", accountName: "車両運搬具", taxCode: "P10", description: "乗用車の購入" },
      fixedAsset: {
        kind: "create",
        input: { name: "乗用車 (架空)", useful_life_years: 6, depreciation_method: "straight_line", business_ratio: 80 },
      },
    });
    expect(lines(journalId)).toEqual([
      { account_code: "162", debit_amount: 3_300_000, credit_amount: 0, tax_code: "P10", tax_amount: 300_000 },
      { account_code: "110", debit_amount: 0, credit_amount: 3_300_000, tax_code: "OUT", tax_amount: 0 },
    ]);
    expect(t.all("SELECT description FROM journals WHERE id = ?", journalId)).toEqual([{ description: "乗用車の購入" }]);
    const assets = t.all<Record<string, unknown>>(
      "SELECT name, asset_account_code, acquisition_date, acquisition_cost, useful_life_years, business_ratio, purchase_journal_id FROM fixed_assets",
    );
    expect(assets).toEqual([
      {
        name: "乗用車 (架空)",
        asset_account_code: "162",
        acquisition_date: "2026-06-17",
        acquisition_cost: 3_300_000,
        useful_life_years: 6,
        business_ratio: 80,
        purchase_journal_id: journalId,
      },
    ]);
  });

  it("登録済みの資産に結び付ける", async () => {
    t.raw.exec(
      `INSERT INTO fixed_assets (id, name, asset_account_code, acquisition_date, acquisition_cost, useful_life_years, business_ratio)
       VALUES ('car', '乗用車', '162', '2026-06-17', 3300000, 6, 80)`,
    );
    await importBankTransactions("bank", [parsed("2026-06-18", "ﾌﾘｺﾐ ｼﾞﾄﾞｳｼﾔﾊﾝﾊﾞｲ(ｶ", 3_300_000)]);
    const journalId = await journalizeBankTransaction(txRows()[0], { account_type: "bank" }, {
      choice: { accountCode: "162", accountName: "車両運搬具", taxCode: "P10" },
      fixedAsset: { kind: "link", assetId: "car" },
    });
    expect(t.all("SELECT purchase_journal_id FROM fixed_assets WHERE id = 'car'")).toEqual([{ purchase_journal_id: journalId }]);
  });

  it("台帳に登録できない時は、仕訳も明細の状態も戻す (台帳に無い固定資産の仕訳を残さない)", async () => {
    await importBankTransactions("bank", [parsed("2026-06-17", "ﾌﾘｺﾐ ｼﾞﾄﾞｳｼﾔﾊﾝﾊﾞｲ(ｶ", 3_300_000)]);
    await expect(
      journalizeBankTransaction(txRows()[0], { account_type: "bank" }, {
        choice: { accountCode: "162", accountName: "車両運搬具", taxCode: "P10" },
        fixedAsset: {
          kind: "create",
          input: { name: "乗用車", useful_life_years: 6, depreciation_method: "straight_line", business_ratio: 150 },
        },
      }),
    ).rejects.toThrow(/割合/);
    expect(t.all("SELECT id FROM journals")).toEqual([]);
    expect(txRows()[0]).toMatchObject({ status: "unmatched", journal_id: null });
    expect(t.all("SELECT id FROM fixed_assets")).toEqual([]);
  });

  it("補助金の入金: 借方 普通預金 / 貸方 車両運搬具 (対象外)。台帳の資産の補助金に足す", async () => {
    t.raw.exec(
      `INSERT INTO fixed_assets (id, name, asset_account_code, acquisition_date, acquisition_cost, useful_life_years, business_ratio)
       VALUES ('car', '乗用車', '162', '2026-06-17', 3300000, 6, 80)`,
    );
    await importBankTransactions("bank", [parsed("2026-10-01", "ﾌﾘｺﾐ ﾎｼﾞﾖｷﾝ", 500_000, { is_income: true })]);
    const journalId = await journalizeBankTransaction(txRows()[0], { account_type: "bank" }, {
      choice: { accountCode: "162", accountName: "車両運搬具", taxCode: "OUT" },
      subsidy: { assetId: "car", name: "架空の補助金" },
    });
    expect(lines(journalId)).toEqual([
      { account_code: "110", debit_amount: 500_000, credit_amount: 0, tax_code: "OUT", tax_amount: 0 },
      { account_code: "162", debit_amount: 0, credit_amount: 500_000, tax_code: "OUT", tax_amount: 0 },
    ]);
    expect(t.all("SELECT subsidy_amount, subsidy_name, subsidy_received_on FROM fixed_assets")).toEqual([
      { subsidy_amount: 500_000, subsidy_name: "架空の補助金", subsidy_received_on: "2026-10-01" },
    ]);
  });

  it("相手の科目と同じ科目 (普通預金 / 普通預金) は選べない", async () => {
    await importBankTransactions("bank", [parsed("2026-06-17", "ATM", 10_000)]);
    await expect(
      journalizeBankTransaction(txRows()[0], { account_type: "bank" }, {
        choice: { accountCode: "110", accountName: "普通預金", taxCode: "OUT" },
      }),
    ).rejects.toThrow(/同じ科目/);
  });

  it("自動登録ルール: 半角カナの摘要にも当たる。同じルールは 2 つ作らない", async () => {
    await importBankTransactions("bank", [
      parsed("2026-06-27", "ｺｳｻﾞﾌﾘｶｴ ﾃﾞﾝｷﾘﾖｳｷﾝ 0627", 8_800),
      parsed("2026-07-27", "ｺｳｻﾞﾌﾘｶｴ ﾃﾞﾝｷﾘﾖｳｷﾝ 0727", 9_350),
    ]);
    const [first, second] = txRows();
    const text = ruleTextFromDescription(first.description);
    expect(text).toBe("デンキリヨウキン");
    const choice = { accountCode: "603", accountName: "水道光熱費", taxCode: "P10" };
    expect(await createRuleFromChoice(first, choice, text)).toBe("created");
    expect(await createRuleFromChoice(first, choice, "ﾃﾞﾝｷﾘﾖｳｷﾝ")).toBe("exists");
    const suggested = await suggestJournalChoice(second, { account_type: "bank" });
    expect(suggested).toMatchObject({ accountCode: "603", taxCode: "P10", source: "rule" });
    // 入金・別の口座には当たらない
    expect(t.all("SELECT bank_account_id, is_income FROM auto_rules")).toEqual([{ bank_account_id: "bank", is_income: 0 }]);
  });

  it("画面で出したルールの候補: そのまま仕訳したら採用、選び直したら却下として数える (ルールの取引先は採用の時だけ付ける)", async () => {
    t.raw.exec(
      `INSERT INTO partners (id, name) VALUES ('p-denki', '架空電力');
       INSERT INTO auto_rules (id, match_text, match_type, priority, action_type, account_code, account_name, tax_code, partner_id, is_enabled)
       VALUES ('r-denki', 'デンキ', 'contains', 10, 'suggest_journal', '603', '水道光熱費', 'P10', 'p-denki', 1)`,
    );
    await importBankTransactions("bank", [
      parsed("2026-06-27", "ｺｳｻﾞﾌﾘｶｴ ﾃﾞﾝｷﾘﾖｳｷﾝ 0627", 8_800),
      parsed("2026-07-27", "ｺｳｻﾞﾌﾘｶｴ ﾃﾞﾝｷﾘﾖｳｷﾝ 0727", 9_350),
    ]);
    const [first, second] = txRows();
    const suggested = await suggestJournalChoice(first, { account_type: "bank" });
    expect(suggested).toMatchObject({ source: "rule", rule: { id: "r-denki" } });
    const accepted = await journalizeBankTransaction(first, { account_type: "bank" }, {
      choice: { accountCode: "603", accountName: "水道光熱費", taxCode: "P10", ruleId: "r-denki" },
    });
    const rejected = await journalizeBankTransaction(second, { account_type: "bank" }, {
      choice: { accountCode: "605", accountName: "通信費", taxCode: "P10", ruleId: "r-denki" },
    });
    expect(t.all("SELECT applied_count, accepted_count FROM auto_rules WHERE id = 'r-denki'")).toEqual([
      { applied_count: 2, accepted_count: 1 },
    ]);
    expect(
      t.all("SELECT bank_transaction_id, accepted FROM auto_rule_applications ORDER BY bank_transaction_id"),
    ).toEqual(
      [
        { bank_transaction_id: first.id, accepted: 1 },
        { bank_transaction_id: second.id, accepted: 0 },
      ].sort((a, b) => a.bank_transaction_id.localeCompare(b.bank_transaction_id)),
    );
    const partnerOf = (journalId: string) =>
      t.all<{ partner_id: string | null }>(
        "SELECT partner_id FROM journal_lines WHERE journal_id = ? AND account_code <> '110'",
        journalId,
      )[0]?.partner_id;
    expect(partnerOf(accepted)).toBe("p-denki");
    expect(partnerOf(rejected)).toBeNull();
  });
});

describe("ruleTextFromDescription — 摘要からルールの文字の候補", () => {
  it("振込・振替などの種類の語と、前後の数字を外す", () => {
    expect(ruleTextFromDescription("振込 ｶ)ﾃｽﾄｼﾖｳｼﾞ")).toBe("カ)テストシヨウジ");
    expect(ruleTextFromDescription("ｺｳｻﾞﾌﾘｶｴ ｹｲﾀｲﾃﾞﾝﾜ 1205")).toBe("ケイタイデンワ");
    expect(ruleTextFromDescription("デビット 12/05 コンビニ")).toBe("12/05コンビニ".replace(/^[0-9/]+/, ""));
    // 外すと短くなりすぎる時は、そのまま
    expect(ruleTextFromDescription("振込 A")).toBe("振込A");
  });
});

describe("車を買い替えた時: 下取り・ローン・ローンの返済 (DB)", () => {
  let t: TestDb;
  beforeEach(() => {
    t = installTestDb();
    t.raw.exec(
      `INSERT INTO bank_accounts (id, name, bank_name, account_type) VALUES ('bank', '事業用口座', 'サンプル銀行', 'bank')`,
    );
  });
  afterEach(() => t.close());

  const txRows = () => t.all<BankTransaction>("SELECT * FROM bank_transactions ORDER BY date, description");
  const lines = (journalId: string) =>
    t.all<{ account_code: string; debit_amount: number; credit_amount: number; tax_code: string; tax_amount: number }>(
      "SELECT account_code, debit_amount, credit_amount, tax_code, tax_amount FROM journal_lines WHERE journal_id = ? ORDER BY rowid",
      journalId,
    );

  it("頭金だけを払った: 借方 車両運搬具 (頭金 + 下取り + ローン・課税仕入) / 貸方 普通預金・未収入金・長期借入金", async () => {
    await importBankTransactions("bank", [parsed("2026-07-01", "ﾌﾘｺﾐ ｼﾞﾄﾞｳｼﾔﾊﾝﾊﾞｲ(ｶ", 500_000)]);
    const journalId = await journalizeBankTransaction(txRows()[0], { account_type: "bank" }, {
      choice: { accountCode: "162", accountName: "車両運搬具", taxCode: "P10", description: "乗用車の購入" },
      assetPayments: { tradeIn: 1_000_000, loan: 2_800_000 },
      fixedAsset: {
        kind: "create",
        input: { name: "乗用車 (架空)", useful_life_years: 6, depreciation_method: "straight_line", business_ratio: 80 },
      },
    });
    expect(lines(journalId)).toEqual([
      { account_code: "162", debit_amount: 4_300_000, credit_amount: 0, tax_code: "P10", tax_amount: 390_909 },
      { account_code: "110", debit_amount: 0, credit_amount: 500_000, tax_code: "OUT", tax_amount: 0 },
      { account_code: "122", debit_amount: 0, credit_amount: 1_000_000, tax_code: "OUT", tax_amount: 0 },
      { account_code: "241", debit_amount: 0, credit_amount: 2_800_000, tax_code: "OUT", tax_amount: 0 },
    ]);
    // 台帳の取得価額は、買った物の額 (明細の金額ではない)
    expect(t.all("SELECT acquisition_cost, purchase_journal_id FROM fixed_assets")).toEqual([
      { acquisition_cost: 4_300_000, purchase_journal_id: journalId },
    ]);
  });

  it("ローンの返済: 借方 長期借入金 (元本) + 利子割引料 (利息・非課税) / 貸方 普通預金", async () => {
    await importBankTransactions("bank", [parsed("2026-08-27", "ｼﾞﾄﾞｳｼﾔﾛ-ﾝ", 50_000)]);
    const journalId = await journalizeBankTransaction(txRows()[0], { account_type: "bank" }, {
      choice: { accountCode: "241", accountName: "長期借入金", taxCode: "OUT" },
      loanInterest: 3_200,
    });
    expect(lines(journalId)).toEqual([
      { account_code: "241", debit_amount: 46_800, credit_amount: 0, tax_code: "OUT", tax_amount: 0 },
      { account_code: "615", debit_amount: 3_200, credit_amount: 0, tax_code: "EXM", tax_amount: 0 },
      { account_code: "110", debit_amount: 0, credit_amount: 50_000, tax_code: "OUT", tax_amount: 0 },
    ]);
  });

  it("下取り・ローン・利息を付けられない明細は断る (仕訳も明細の状態も変えない)", async () => {
    await importBankTransactions("bank", [
      parsed("2026-07-01", "ｶﾞｿﾘﾝ", 5_000),
      parsed("2026-07-02", "ｼﾞﾄﾞｳｼﾔﾛ-ﾝ", 50_000),
    ]);
    const [gas, loan] = txRows();
    await expect(
      journalizeBankTransaction(gas, { account_type: "bank" }, {
        choice: { accountCode: "623", accountName: "車両費", taxCode: "P10" },
        assetPayments: { tradeIn: 1_000 },
      }),
    ).rejects.toThrow(/固定資産の科目/);
    await expect(
      journalizeBankTransaction(gas, { account_type: "bank" }, {
        choice: { accountCode: "623", accountName: "車両費", taxCode: "P10" },
        loanInterest: 100,
      }),
    ).rejects.toThrow(/長期借入金/);
    await expect(
      journalizeBankTransaction(loan, { account_type: "bank" }, {
        choice: { accountCode: "241", accountName: "長期借入金", taxCode: "OUT" },
        loanInterest: 50_000,
      }),
    ).rejects.toThrow(/利息が/);
    expect(t.all("SELECT id FROM journals")).toEqual([]);
    expect(txRows().map((r) => r.status)).toEqual(["unmatched", "unmatched"]);
  });
});
