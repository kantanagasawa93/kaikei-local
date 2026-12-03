import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { installTestDb, type TestDb } from "@/test-stubs/test-db";
import {
  applyDateFixes,
  countDateReviewRows,
  countDismissedDateReview,
  dateFixProblem,
  dismissDateReview,
  getLastDateFix,
  listDateReviewRows,
  resetDismissedDateReview,
  undoLastDateFix,
} from "@/lib/date-review";

let t: TestDb;
beforeEach(() => {
  t = installTestDb();
});
afterEach(() => t.close());

/**
 * 領収書つきの仕訳を作る。
 * taken を渡すと写真 (受信箱) から取り込んだもの、渡さなければファイルで取り込んだもの (imported の日時)。
 * 時刻は UTC の昼前にしてあるので、どのタイムゾーンで動かしても同じ日付になる。
 */
function addReceiptJournal(seed: {
  id: string;
  date: string;
  text?: string;
  taken?: string;
  imported?: string;
  receiptDate?: string | null;
  amount?: number;
  vendor?: string;
}) {
  const receiptId = `r-${seed.id}`;
  t.raw
    .prepare(
      "INSERT INTO receipts (id, image_url, ocr_text, vendor_name, amount, date, status, created_at) VALUES (?, ?, ?, ?, ?, ?, 'confirmed', ?)",
    )
    .run(
      receiptId,
      `file:///tmp/${seed.id}.jpg`,
      seed.text ?? null,
      seed.vendor ?? "テスト商店",
      seed.amount ?? 1100,
      seed.receiptDate === undefined ? seed.date : seed.receiptDate,
      `${seed.imported ?? seed.taken ?? "2026-06-01"} 03:00:00`,
    );
  t.raw
    .prepare("INSERT INTO journals (id, date, description, receipt_id) VALUES (?, ?, ?, ?)")
    .run(seed.id, seed.date, `${seed.vendor ?? "テスト商店"} - 消耗品費`, receiptId);
  const amount = seed.amount ?? 1100;
  t.raw
    .prepare(
      "INSERT INTO journal_lines (id, journal_id, account_code, account_name, debit_amount, credit_amount, tax_code) VALUES (?, ?, '610', '消耗品費', ?, 0, 'P10'), (?, ?, '100', '現金', 0, ?, 'OUT')",
    )
    .run(`${seed.id}-d`, seed.id, amount, `${seed.id}-c`, seed.id, amount);
  if (seed.taken) {
    t.raw
      .prepare(
        "INSERT INTO photo_inbox (id, source_asset_id, taken_at, state, imported_receipt_id) VALUES (?, ?, ?, 'imported', ?)",
      )
      .run(`p-${seed.id}`, `asset-${seed.id}`, `${seed.taken}T03:00:00Z`, receiptId);
  }
}

const journalDate = (id: string) => t.scalar<string>("SELECT date FROM journals WHERE id = ?", id);
const receiptDate = (id: string) => t.scalar<string | null>("SELECT date FROM receipts WHERE id = ?", `r-${id}`);

describe("listDateReviewRows — 取り込み済みの仕訳の日付を確かめる", () => {
  it("年が 2 桁の日付を平成と読んだもの: 本文を根拠に直す候補を出す", async () => {
    addReceiptJournal({ id: "j1", date: "2014-04-14", text: "領収書 26年04月14日 合計 ¥1,100", taken: "2026-04-15" });
    expect(await listDateReviewRows()).toEqual([
      {
        journalId: "j1",
        receiptId: "r-j1",
        description: "テスト商店 - 消耗品費",
        vendorName: "テスト商店",
        amount: 1100,
        date: "2014-04-14",
        referenceDate: "2026-04-15",
        referenceKind: "taken",
        reason: "too_old",
        suggestion: "2026-04-14",
        suggestionSource: "text",
        evidence: "26年04月14日",
        confident: true,
      },
    ]);
  });

  it("和暦の変換まちがい・西暦の読み違いも拾う", async () => {
    addReceiptJournal({ id: "j1", date: "2024-06-18", text: "令和8年6月18日 お買上げ", taken: "2026-06-18" });
    addReceiptJournal({ id: "j2", date: "2020-05-05", text: "2026/05/05 12:30", taken: "2026-05-05" });
    const rows = await listDateReviewRows();
    expect(rows.map((r) => [r.journalId, r.suggestion, r.confident])).toEqual([
      ["j2", "2026-05-05", true],
      ["j1", "2026-06-18", true],
    ]);
  });

  it("撮影日より後の日付で、本文に根拠が無いもの: 撮影日を候補にする (まとめて直す対象にはしない)", async () => {
    addReceiptJournal({ id: "j1", date: "2026-09-01", text: "合計 ¥1,100", taken: "2026-05-01" });
    const [row] = await listDateReviewRows();
    expect(row).toMatchObject({
      reason: "after_reference",
      suggestion: "2026-05-01",
      suggestionSource: "taken",
      evidence: null,
      confident: false,
    });
  });

  it("年だけ直すと撮影日の直前になる時は、候補として添える (まとめて直す対象にはしない)", async () => {
    addReceiptJournal({ id: "j1", date: "2016-03-28", text: "合計 ¥1,100", taken: "2026-04-02" });
    const [row] = await listDateReviewRows();
    expect(row).toMatchObject({
      reason: "too_old",
      suggestion: "2026-03-28",
      suggestionSource: "year",
      evidence: null,
      confident: false,
    });
  });

  it("本文に別の年の同じ月日があるもの (日付はあり得る範囲) は、最後に並べる", async () => {
    addReceiptJournal({ id: "j1", date: "2025-05-05", text: "2026/05/05 ご利用", taken: "2026-05-06" });
    addReceiptJournal({ id: "j2", date: "2014-04-14", text: "26.4.14", taken: "2026-04-15" });
    const rows = await listDateReviewRows();
    expect(rows.map((r) => [r.journalId, r.reason, r.confident])).toEqual([
      ["j2", "too_old", true],
      ["j1", "text_mismatch", false],
    ]);
  });

  it("あり得る日付・本文どおりの日付は出さない", async () => {
    addReceiptJournal({ id: "ok1", date: "2026-04-14", text: "2026年4月14日", taken: "2026-04-14" });
    addReceiptJournal({ id: "ok2", date: "2025-12-20", text: "合計", taken: "2026-02-10" });
    // 撮影の翌日付け (時計のずれ) は許す
    addReceiptJournal({ id: "ok3", date: "2026-04-15", text: "合計", taken: "2026-04-14" });
    expect(await listDateReviewRows()).toEqual([]);
    expect(await countDateReviewRows()).toBe(0);
  });

  it("本当に古い書類 (本文にもその年が書いてある) は、候補なしで知らせる", async () => {
    addReceiptJournal({ id: "j1", date: "2023-08-01", text: "2023年8月1日 領収書", taken: "2026-04-14" });
    const [row] = await listDateReviewRows();
    expect(row).toMatchObject({ reason: "too_old", suggestion: null, suggestionSource: null, confident: false });
  });

  it("ファイルで取り込んだ領収書は、取り込んだ日を基準にして、古さの基準をゆるめる", async () => {
    // 前年分をまとめて取り込んだ (460 日より前だが普通にある)
    addReceiptJournal({ id: "ok", date: "2025-01-10", text: "2025年1月10日", imported: "2026-04-20" });
    // 12 年前は怪しい。本文に根拠があれば直す候補にする
    addReceiptJournal({ id: "j1", date: "2014-04-14", text: "26年04月14日", imported: "2026-04-20" });
    // 取り込んだ日より後
    addReceiptJournal({ id: "j2", date: "2026-08-08", text: "合計", imported: "2026-04-20" });
    const rows = await listDateReviewRows();
    expect(rows.map((r) => [r.journalId, r.referenceKind, r.referenceDate, r.reason, r.suggestion])).toEqual([
      ["j1", "imported", "2026-04-20", "too_old", "2026-04-14"],
      ["j2", "imported", "2026-04-20", "after_reference", null],
    ]);
  });

  it("写真の無い領収書は、本文に候補があっても「まとめて直す」に入れない (平成 26 年の古い書類かもしれない)", async () => {
    addReceiptJournal({ id: "j1", date: "2014-04-14", text: "26年04月14日", imported: "2026-04-20" });
    const [row] = await listDateReviewRows();
    expect(row).toMatchObject({
      referenceKind: "imported",
      suggestion: "2026-04-14",
      suggestionSource: "text",
      evidence: "26年04月14日",
      confident: false,
    });
  });

  it("撮影日時の無い写真 (1970 年で記録される) は、撮影日として使わず、取り込んだ日を基準にする", async () => {
    addReceiptJournal({ id: "ok", date: "2026-04-14", text: "2026年4月14日", imported: "2026-04-20" });
    addReceiptJournal({ id: "j1", date: "2014-04-14", text: "26年04月14日", imported: "2026-04-20" });
    for (const id of ["ok", "j1"]) {
      t.raw
        .prepare(
          "INSERT INTO photo_inbox (id, source_asset_id, taken_at, state, imported_receipt_id) VALUES (?, ?, '1970-01-01T00:00:00.000Z', 'imported', ?)",
        )
        .run(`p-${id}`, `asset-${id}`, `r-${id}`);
    }
    const rows = await listDateReviewRows();
    expect(rows.map((r) => [r.journalId, r.referenceKind, r.referenceDate, r.confident])).toEqual([
      ["j1", "imported", "2026-04-20", false],
    ]);
  });

  it("領収書の無い仕訳 (手入力・明細取込) は対象外", async () => {
    t.raw.prepare("INSERT INTO journals (id, date, description) VALUES ('m1', '2014-04-14', '手入力')").run();
    expect(await listDateReviewRows()).toEqual([]);
  });

  it("金額は借方の合計", async () => {
    addReceiptJournal({ id: "j1", date: "2014-04-14", text: "26年04月14日", taken: "2026-04-15", amount: 4000 });
    t.raw
      .prepare(
        "INSERT INTO journal_lines (id, journal_id, account_code, account_name, debit_amount, credit_amount, tax_code) VALUES ('x', 'j1', '607', '接待交際費', 500, 0, 'P10')",
      )
      .run();
    expect((await listDateReviewRows())[0].amount).toBe(4500);
  });
});

describe("dismissDateReview — このままでよい", () => {
  it("一覧から外す。あとで日付が変わったら、もう一度確かめる", async () => {
    addReceiptJournal({ id: "j1", date: "2023-08-01", text: "2023年8月1日", taken: "2026-04-14" });
    addReceiptJournal({ id: "j2", date: "2014-04-14", text: "26年04月14日", taken: "2026-04-15" });
    await dismissDateReview([{ journalId: "j1", date: "2023-08-01" }]);
    expect((await listDateReviewRows()).map((r) => r.journalId)).toEqual(["j2"]);
    expect(await countDateReviewRows()).toBe(1);
    expect(await countDismissedDateReview()).toBe(1);

    t.raw.prepare("UPDATE journals SET date = '2022-08-01' WHERE id = 'j1'").run();
    expect((await listDateReviewRows()).map((r) => r.journalId).sort()).toEqual(["j1", "j2"]);
  });

  it("外したものを戻せる", async () => {
    addReceiptJournal({ id: "j1", date: "2023-08-01", text: "2023年8月1日", taken: "2026-04-14" });
    await dismissDateReview([{ journalId: "j1", date: "2023-08-01" }]);
    await resetDismissedDateReview();
    expect(await countDismissedDateReview()).toBe(0);
    expect((await listDateReviewRows()).map((r) => r.journalId)).toEqual(["j1"]);
  });
});

describe("applyDateFixes — 日付を直す", () => {
  it("仕訳と領収書の日付を直し、一覧から消える", async () => {
    addReceiptJournal({ id: "j1", date: "2014-04-14", text: "26年04月14日", taken: "2026-04-15" });
    addReceiptJournal({ id: "j2", date: "2024-06-18", text: "令和8年6月18日", taken: "2026-06-18" });
    const rows = await listDateReviewRows();
    const result = await applyDateFixes(
      rows.filter((r) => r.confident).map((r) => ({ journalId: r.journalId, newDate: r.suggestion as string })),
    );
    expect(result).toEqual({ journals: 2 });
    expect(journalDate("j1")).toBe("2026-04-14");
    expect(receiptDate("j1")).toBe("2026-04-14");
    expect(journalDate("j2")).toBe("2026-06-18");
    expect(await listDateReviewRows()).toEqual([]);
  });

  it("領収書の日付が仕訳と違う時は領収書を触らない。空なら埋める", async () => {
    addReceiptJournal({ id: "j1", date: "2014-04-14", taken: "2026-04-15", receiptDate: "2026-04-10" });
    addReceiptJournal({ id: "j2", date: "2014-04-14", taken: "2026-04-15", receiptDate: null });
    await applyDateFixes([
      { journalId: "j1", newDate: "2026-04-14" },
      { journalId: "j2", newDate: "2026-04-14" },
    ]);
    expect(journalDate("j1")).toBe("2026-04-14");
    expect(receiptDate("j1")).toBe("2026-04-10");
    expect(receiptDate("j2")).toBe("2026-04-14");
  });

  it("日付の形式が正しくない・何も選んでいない時はエラー (何も変えない)", async () => {
    addReceiptJournal({ id: "j1", date: "2014-04-14", taken: "2026-04-15" });
    await expect(applyDateFixes([{ journalId: "j1", newDate: "2026/04/14" }])).rejects.toThrow(/形式/);
    await expect(applyDateFixes([])).rejects.toThrow(/選ばれていません/);
    expect(journalDate("j1")).toBe("2014-04-14");
    expect(await getLastDateFix()).toBeNull();
  });

  it("あり得ない日付 (年を 2 桁で打った 0026 年・存在しない日・今日より後) には直さない", async () => {
    addReceiptJournal({ id: "j1", date: "2014-04-14", taken: "2026-04-15" });
    addReceiptJournal({ id: "j2", date: "2014-05-12", taken: "2026-05-13" });
    // まとめて直す中に 1 件でもあれば、全部を止める (一部だけ直さない)
    await expect(
      applyDateFixes([
        { journalId: "j2", newDate: "2026-05-12" },
        { journalId: "j1", newDate: "0026-04-14" },
      ]),
    ).rejects.toThrow(/年を確かめて/);
    await expect(applyDateFixes([{ journalId: "j1", newDate: "2026-02-31" }])).rejects.toThrow(/存在しない/);
    await expect(applyDateFixes([{ journalId: "j1", newDate: "2999-01-01" }])).rejects.toThrow(/今日より後/);
    expect(journalDate("j1")).toBe("2014-04-14");
    expect(journalDate("j2")).toBe("2014-05-12");
    expect(await getLastDateFix()).toBeNull();
  });

  it("もう同じ日付になっているものは数えない", async () => {
    addReceiptJournal({ id: "j1", date: "2026-04-14", taken: "2026-04-15" });
    expect(await applyDateFixes([{ journalId: "j1", newDate: "2026-04-14" }])).toEqual({ journals: 0 });
    expect(await getLastDateFix()).toBeNull();
  });

  it("途中で失敗したら、直した分を元に戻す", async () => {
    addReceiptJournal({ id: "j1", date: "2014-04-14", taken: "2026-04-15" });
    addReceiptJournal({ id: "j2", date: "2014-05-12", taken: "2026-05-13" });
    t.raw.exec(
      "CREATE TRIGGER fail_j2 BEFORE UPDATE ON journals WHEN NEW.id = 'j2' AND NEW.date = '2026-05-12' BEGIN SELECT RAISE(ABORT, 'テスト用の失敗'); END;",
    );
    await expect(
      applyDateFixes([
        { journalId: "j1", newDate: "2026-04-14" },
        { journalId: "j2", newDate: "2026-05-12" },
      ]),
    ).rejects.toThrow();
    expect(journalDate("j1")).toBe("2014-04-14");
    expect(receiptDate("j1")).toBe("2014-04-14");
    expect(journalDate("j2")).toBe("2014-05-12");
    expect(await getLastDateFix()).toBeNull();
  });

  it("失敗した修正は履歴に残さず、その前の修正は引き続き取り消せる", async () => {
    addReceiptJournal({ id: "j1", date: "2014-04-14", taken: "2026-04-15" });
    addReceiptJournal({ id: "j2", date: "2014-05-12", taken: "2026-05-13" });
    await applyDateFixes([{ journalId: "j1", newDate: "2026-04-14" }]);
    t.raw.exec(
      "CREATE TRIGGER fail_j2 BEFORE UPDATE ON journals WHEN NEW.id = 'j2' BEGIN SELECT RAISE(ABORT, 'テスト用の失敗'); END;",
    );
    await expect(applyDateFixes([{ journalId: "j2", newDate: "2026-05-12" }])).rejects.toThrow();
    t.raw.exec("DROP TRIGGER fail_j2");

    expect(await getLastDateFix()).toMatchObject({ journals: 1, older: 0 });
    expect(await undoLastDateFix()).toEqual({ journals: 1 });
    expect(journalDate("j1")).toBe("2014-04-14");
  });
});

describe("dateFixProblem — 直す先の日付として使えるか", () => {
  it("今日 (と時計のずれの 1 日) までの、2000 年以降の実在する日付だけを通す", () => {
    const today = "2026-12-03";
    expect(dateFixProblem("2026-04-14", today)).toBeNull();
    expect(dateFixProblem("2000-01-01", today)).toBeNull();
    expect(dateFixProblem("2026-12-04", today)).toBeNull();
    expect(dateFixProblem("2024-02-29", today)).toBeNull();
    expect(dateFixProblem("2026-12-05", today)).toMatch(/今日より後/);
    expect(dateFixProblem("1999-12-31", today)).toMatch(/年を確かめて/);
    expect(dateFixProblem("0026-04-14", today)).toMatch(/年を確かめて/);
    expect(dateFixProblem("2026-02-30", today)).toMatch(/存在しない/);
    expect(dateFixProblem("2026/04/14", today)).toMatch(/形式/);
    expect(dateFixProblem("", today)).toMatch(/形式/);
    expect(dateFixProblem(null, today)).toMatch(/形式/);
  });
});

describe("undoLastDateFix — 直前の日付の修正を取り消す", () => {
  it("仕訳と領収書の日付を戻す", async () => {
    addReceiptJournal({ id: "j1", date: "2014-04-14", taken: "2026-04-15" });
    addReceiptJournal({ id: "j2", date: "2014-04-14", taken: "2026-04-15", receiptDate: null });
    await applyDateFixes([
      { journalId: "j1", newDate: "2026-04-14" },
      { journalId: "j2", newDate: "2026-04-14" },
    ]);
    expect(await getLastDateFix()).toMatchObject({ journals: 2 });

    expect(await undoLastDateFix()).toEqual({ journals: 2 });
    expect(journalDate("j1")).toBe("2014-04-14");
    expect(receiptDate("j1")).toBe("2014-04-14");
    expect(receiptDate("j2")).toBeNull();
    expect(await getLastDateFix()).toBeNull();
    expect(await undoLastDateFix()).toBeNull();
  });

  it("直した後に利用者が変えた日付は触らない", async () => {
    addReceiptJournal({ id: "j1", date: "2014-04-14", taken: "2026-04-15" });
    addReceiptJournal({ id: "j2", date: "2014-05-12", taken: "2026-05-13" });
    await applyDateFixes([
      { journalId: "j1", newDate: "2026-04-14" },
      { journalId: "j2", newDate: "2026-05-12" },
    ]);
    t.raw.prepare("UPDATE journals SET date = '2026-05-10' WHERE id = 'j2'").run();
    expect(await undoLastDateFix()).toEqual({ journals: 1 });
    expect(journalDate("j1")).toBe("2014-04-14");
    expect(receiptDate("j1")).toBe("2014-04-14");
    expect(journalDate("j2")).toBe("2026-05-10");
    // 仕訳を利用者が直しているので、領収書も読み違えた日付には戻さない
    expect(receiptDate("j2")).toBe("2026-05-12");
  });

  it("続けて取り消せる: 1 件ずつ直した後でも、その前の「まとめて直す」を戻せる", async () => {
    addReceiptJournal({ id: "j1", date: "2014-04-14", taken: "2026-04-15" });
    addReceiptJournal({ id: "j2", date: "2014-05-12", taken: "2026-05-13" });
    addReceiptJournal({ id: "j3", date: "2016-03-28", taken: "2026-04-02" });
    await applyDateFixes([
      { journalId: "j1", newDate: "2026-04-14" },
      { journalId: "j2", newDate: "2026-05-12" },
    ]);
    await applyDateFixes([{ journalId: "j3", newDate: "2026-03-28" }]);
    expect(await getLastDateFix()).toMatchObject({ journals: 1, older: 1 });

    expect(await undoLastDateFix()).toEqual({ journals: 1 });
    expect(journalDate("j3")).toBe("2016-03-28");
    expect(journalDate("j1")).toBe("2026-04-14");
    expect(await getLastDateFix()).toMatchObject({ journals: 2, older: 0 });

    expect(await undoLastDateFix()).toEqual({ journals: 2 });
    expect(journalDate("j1")).toBe("2014-04-14");
    expect(journalDate("j2")).toBe("2014-05-12");
    expect(await getLastDateFix()).toBeNull();
  });

  it("同じ仕訳を続けて直しても、新しい方から順に戻せる", async () => {
    addReceiptJournal({ id: "j1", date: "2014-04-14", taken: "2026-04-15" });
    await applyDateFixes([{ journalId: "j1", newDate: "2026-04-14" }]);
    await applyDateFixes([{ journalId: "j1", newDate: "2026-04-13" }]);
    expect(receiptDate("j1")).toBe("2026-04-13");
    await undoLastDateFix();
    expect(journalDate("j1")).toBe("2026-04-14");
    expect(receiptDate("j1")).toBe("2026-04-14");
    await undoLastDateFix();
    expect(journalDate("j1")).toBe("2014-04-14");
    expect(receiptDate("j1")).toBe("2014-04-14");
  });
});

describe("「このままでよい」の一覧が読めない時", () => {
  it("足して書き戻さない (読めなかっただけの一覧を、新しい 1 件で上書きしない)", async () => {
    addReceiptJournal({ id: "j1", date: "2023-08-01", text: "2023年8月1日", taken: "2026-04-14" });
    addReceiptJournal({ id: "j2", date: "2022-08-01", text: "2022年8月1日", taken: "2026-04-14" });
    await dismissDateReview([{ journalId: "j1", date: "2023-08-01" }]);

    t.raw.exec("ALTER TABLE app_settings RENAME TO app_settings_hidden");
    await expect(dismissDateReview([{ journalId: "j2", date: "2022-08-01" }])).rejects.toThrow();
    t.raw.exec("ALTER TABLE app_settings_hidden RENAME TO app_settings");

    expect(await countDismissedDateReview()).toBe(1);
    expect((await listDateReviewRows()).map((r) => r.journalId)).toEqual(["j2"]);
  });
});
