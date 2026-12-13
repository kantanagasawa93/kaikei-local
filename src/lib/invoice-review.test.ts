import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { installTestDb, type TestDb } from "@/test-stubs/test-db";
import {
  countDismissedInvoiceReview,
  defaultInvoiceReviewYear,
  dismissInvoiceReview,
  estimateLostCredit,
  findInvoiceNumber,
  getLastInvoiceChange,
  invoiceReviewYears,
  isSmallPurchaseExempt,
  isValidInvoiceNumber,
  listInvoiceReviewRows,
  markNoInvoice,
  resetDismissedInvoiceReview,
  undoLastInvoiceChange,
} from "@/lib/invoice-review";
import { aggregateConsumption } from "@/lib/consumption-tax";

describe("登録番号を本文から探す", () => {
  it("T + 13 桁。空白・ハイフン・全角・小文字の t を許す", () => {
    expect(findInvoiceNumber("登録番号 T1234567890123")).toBe("T1234567890123");
    expect(findInvoiceNumber("登録番号:T1-2345-6789-0123")).toBe("T1234567890123");
    expect(findInvoiceNumber("登録番号 Ｔ１２３４ ５６７８ ９０１２ ３")).toBe("T1234567890123");
    expect(findInvoiceNumber("登録No. t1234567890123")).toBe("T1234567890123");
    expect(findInvoiceNumber("T1234567890123\n合計 ¥12,000")).toBe("T1234567890123");
  });

  it("桁の足りない・多い番号、英字の続きの T (品名 + JAN コード) は登録番号にしない", () => {
    expect(findInvoiceNumber("T123456789012")).toBeNull();
    expect(findInvoiceNumber("T12345678901234")).toBeNull();
    expect(findInvoiceNumber("SHIRT 4901234567890")).toBeNull();
    expect(findInvoiceNumber("TEL 03-1234-5678")).toBeNull();
    expect(findInvoiceNumber("")).toBeNull();
    expect(findInvoiceNumber(null)).toBeNull();
  });

  it("取引先マスタの登録番号は T + 13 桁の形だけを正しいとする", () => {
    expect(isValidInvoiceNumber("T1234567890123")).toBe(true);
    expect(isValidInvoiceNumber("t1234-5678-9012-3")).toBe(true);
    expect(isValidInvoiceNumber("1234567890123")).toBe(false);
    expect(isValidInvoiceNumber("登録あり")).toBe(false);
    expect(isValidInvoiceNumber(null)).toBe(false);
  });
});

describe("少額特例・年の選び方・控除が減る額の目安", () => {
  it("税込 1 万円未満は 2029-09-30 まで出さない", () => {
    expect(isSmallPurchaseExempt("2026-05-01", 9_999)).toBe(true);
    expect(isSmallPurchaseExempt("2026-05-01", 10_000)).toBe(false);
    expect(isSmallPurchaseExempt("2029-09-30", 9_999)).toBe(true);
    expect(isSmallPurchaseExempt("2029-10-01", 9_999)).toBe(false);
  });

  it("1〜3 月は前の年、4 月からは今年。2023 年より前は選ばない", () => {
    expect(defaultInvoiceReviewYear("2027-02-10")).toBe(2026);
    expect(defaultInvoiceReviewYear("2026-12-13")).toBe(2026);
    expect(defaultInvoiceReviewYear("2023-02-01")).toBe(2023);
    expect(invoiceReviewYears("2026-12-13")).toEqual([2026, 2025, 2024, 2023]);
  });

  it("控除できなくなる消費税: 税込の額の税額 × (100 − 控除できる割合)%", () => {
    // 11,000 円 (10%) の税額 1,000 円の 20% = 200 円 / 10,800 円 (8%) の税額 800 円の 30% = 240 円
    expect(estimateLostCredit([{ standard: 11_000, reduced: 0, creditPercent: 80 }])).toBe(200);
    expect(estimateLostCredit([{ standard: 0, reduced: 10_800, creditPercent: 70 }])).toBe(240);
    expect(estimateLostCredit([])).toBe(0);
  });
});

describe("インボイスの見直し (DB)", () => {
  let t: TestDb;
  beforeEach(() => {
    t = installTestDb();
  });
  afterEach(() => t.close());

  function addReceiptJournal(seed: {
    id: string;
    date: string;
    amount: number;
    text?: string;
    taxCode?: string;
    partnerId?: string | null;
    vendor?: string;
  }) {
    const receiptId = `r-${seed.id}`;
    t.raw
      .prepare(
        "INSERT INTO receipts (id, image_url, ocr_text, vendor_name, amount, date, partner_id, status) VALUES (?, ?, ?, ?, ?, ?, ?, 'confirmed')",
      )
      .run(
        receiptId,
        `file:///tmp/${seed.id}.jpg`,
        seed.text ?? "領収書 合計",
        seed.vendor ?? "架空工務店",
        seed.amount,
        seed.date,
        seed.partnerId ?? null,
      );
    t.raw
      .prepare("INSERT INTO journals (id, date, description, receipt_id) VALUES (?, ?, ?, ?)")
      .run(seed.id, seed.date, `${seed.vendor ?? "架空工務店"} - 修繕費`, receiptId);
    t.raw
      .prepare(
        "INSERT INTO journal_lines (id, journal_id, account_code, account_name, debit_amount, credit_amount, tax_code, tax_amount) VALUES (?, ?, '612', '修繕費', ?, 0, ?, ?), (?, ?, '100', '現金', 0, ?, 'OUT', 0)",
      )
      .run(
        `${seed.id}-d`,
        seed.id,
        seed.amount,
        seed.taxCode ?? "P10",
        Math.floor((seed.amount * 10) / 110),
        `${seed.id}-c`,
        seed.id,
        seed.amount,
      );
  }
  const taxCodeOf = (journalId: string) =>
    t.scalar<string>("SELECT tax_code FROM journal_lines WHERE id = ?", `${journalId}-d`);

  it("登録番号の無い 1 万円以上の領収書だけを出す (少額・制度の前・番号あり・登録済みの取引先・インボイスなしは出さない)", async () => {
    t.raw.exec(
      "INSERT INTO partners (id, name, registered_number) VALUES ('p-reg', '登録済みの店', 'T9876543210987'), ('p-none', '未登録の店', NULL)",
    );
    addReceiptJournal({ id: "big", date: "2026-05-10", amount: 33_000 });
    addReceiptJournal({ id: "small", date: "2026-05-11", amount: 9_900 });
    addReceiptJournal({ id: "before", date: "2023-09-30", amount: 50_000 });
    addReceiptJournal({ id: "numbered", date: "2026-05-12", amount: 22_000, text: "登録番号 T1234567890123" });
    addReceiptJournal({ id: "partner", date: "2026-05-13", amount: 22_000, partnerId: "p-reg" });
    addReceiptJournal({ id: "partner-none", date: "2026-05-14", amount: 22_000, partnerId: "p-none" });
    addReceiptJournal({ id: "already", date: "2026-05-15", amount: 22_000, taxCode: "P10N" });
    addReceiptJournal({ id: "late", date: "2026-10-01", amount: 10_800, taxCode: "P08R" });

    const rows = await listInvoiceReviewRows(2026);
    expect(rows.map((r) => r.journalId)).toEqual(["big", "partner-none", "late"]);
    expect(rows[0]).toMatchObject({
      receiptId: "r-big",
      date: "2026-05-10",
      vendorName: "架空工務店",
      amount: 33_000,
      standard: 33_000,
      reduced: 0,
      creditPercent: 80,
      taxNames: ["課対仕入10%"],
    });
    // 2026-10-01 からの仕入は 70%。軽減税率
    expect(rows[2]).toMatchObject({ creditPercent: 70, standard: 0, reduced: 10_800, taxNames: ["課対仕入8%(軽)"] });
    // 2023 年は 10 月からだけを見る
    expect(await listInvoiceReviewRows(2023)).toEqual([]);
  });

  it("インボイスなしにする → 消費税の集計で経過措置の割合に入る → 取り消すと元の税区分に戻る", async () => {
    addReceiptJournal({ id: "big", date: "2026-05-10", amount: 33_000 });
    addReceiptJournal({ id: "late", date: "2026-10-01", amount: 10_800, taxCode: "P08R" });

    expect(await markNoInvoice(["big", "late"])).toEqual({ journals: 2, lines: 2 });
    expect(taxCodeOf("big")).toBe("P10N");
    expect(taxCodeOf("late")).toBe("P08RN");
    // 税額の欄は変えない (控除できる額は消費税の計算で決まる)
    expect(t.scalar<number>("SELECT tax_amount FROM journal_lines WHERE id = 'big-d'")).toBe(3_000);
    expect(await listInvoiceReviewRows(2026)).toEqual([]);

    const agg = await aggregateConsumption(2026);
    expect(agg.taxablePurchases).toEqual({ standard: 0, reduced: 0 });
    expect(agg.noInvoicePurchases).toEqual([
      { percent: 80, amounts: { standard: 33_000, reduced: 0 } },
      { percent: 70, amounts: { standard: 0, reduced: 10_800 } },
    ]);

    expect(await getLastInvoiceChange()).toMatchObject({ journals: 2, older: 0 });
    expect(await undoLastInvoiceChange()).toEqual({ lines: 2 });
    expect(taxCodeOf("big")).toBe("P10");
    expect(taxCodeOf("late")).toBe("P08R");
    expect(await getLastInvoiceChange()).toBeNull();
    expect(await undoLastInvoiceChange()).toBeNull();
  });

  it("取り消しは、その後に利用者が変えた行を戻さない。続けて取り消すと前の変更も戻る", async () => {
    addReceiptJournal({ id: "a", date: "2026-05-10", amount: 33_000 });
    addReceiptJournal({ id: "b", date: "2026-05-11", amount: 44_000 });
    await markNoInvoice(["a"]);
    await markNoInvoice(["b"]);
    expect(await getLastInvoiceChange()).toMatchObject({ journals: 1, older: 1 });
    // b はその後に利用者が別の税区分にした
    t.raw.exec("UPDATE journal_lines SET tax_code = 'EXM' WHERE id = 'b-d'");
    expect(await undoLastInvoiceChange()).toEqual({ lines: 0 });
    expect(taxCodeOf("b")).toBe("EXM");
    expect(await undoLastInvoiceChange()).toEqual({ lines: 1 });
    expect(taxCodeOf("a")).toBe("P10");
  });

  it("このままでよい: 一覧から外す。金額が変わったら、もう一度出す。もう一度すべて確かめられる", async () => {
    addReceiptJournal({ id: "a", date: "2026-05-10", amount: 33_000 });
    addReceiptJournal({ id: "b", date: "2026-05-11", amount: 44_000 });
    const rows = await listInvoiceReviewRows(2026);
    await dismissInvoiceReview(rows.filter((r) => r.journalId === "a"));
    expect((await listInvoiceReviewRows(2026)).map((r) => r.journalId)).toEqual(["b"]);
    expect(await countDismissedInvoiceReview()).toBe(1);

    t.raw.exec("UPDATE journal_lines SET debit_amount = 35000 WHERE id = 'a-d'");
    expect((await listInvoiceReviewRows(2026)).map((r) => r.journalId)).toEqual(["a", "b"]);

    t.raw.exec("UPDATE journal_lines SET debit_amount = 33000 WHERE id = 'a-d'");
    expect((await listInvoiceReviewRows(2026)).map((r) => r.journalId)).toEqual(["b"]);
    await resetDismissedInvoiceReview();
    expect(await countDismissedInvoiceReview()).toBe(0);
    expect((await listInvoiceReviewRows(2026)).map((r) => r.journalId)).toEqual(["a", "b"]);
  });

  it("インボイスありの税区分が無い仕訳は、何も変えない", async () => {
    addReceiptJournal({ id: "a", date: "2026-05-10", amount: 33_000, taxCode: "P10N" });
    expect(await markNoInvoice(["a"])).toEqual({ journals: 0, lines: 0 });
    expect(await getLastInvoiceChange()).toBeNull();
    await expect(markNoInvoice([])).rejects.toThrow(/選ばれていません/);
  });
});
