import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { installTestDb, type TestDb } from "@/test-stubs/test-db";
import {
  NON_BUSINESS_ACCOUNT_CODE,
  REVIEW_PARTNER_NOTE,
  countUnclassifiedLines,
  getLastReassign,
  listGroupLines,
  listPartnerGroups,
  listUnclassifiedGroups,
  reassignLines,
  replaceAccountInDescription,
  setPartnerDefaultAccount,
  taxAfterReassign,
  undoLastReassign,
} from "@/lib/account-reassign";
import { DEFAULT_CATEGORY_MAP, suggestAccountForVendor } from "@/lib/accounts";

let t: TestDb;
beforeEach(() => {
  t = installTestDb();
});
afterEach(() => t.close());

const YEAR = { from: "2026-01-01", to: "2026-12-31" };

function addPartner(id: string, name: string, code: string | null = null, source: string | null = null) {
  t.raw
    .prepare(
      "INSERT INTO partners (id, name, default_account_code, default_account_source, notes) VALUES (?, ?, ?, ?, ?)",
    )
    .run(id, name, code, source, "[auto-learned] テスト");
}

interface LineSeed {
  id: string;
  code: string;
  name: string;
  debit?: number;
  credit?: number;
  tax?: string | null;
  taxAmount?: number;
  partner?: string | null;
}

/** 領収書つきの仕訳を作る (貸方の現金は自動で足す)。 */
function addJournal(seed: {
  id: string;
  date: string;
  description: string;
  vendor?: string | null;
  receipt?: { account: [string, string]; partner?: string | null } | null;
  lines: LineSeed[];
}) {
  let receiptId: string | null = null;
  if (seed.receipt) {
    receiptId = `r-${seed.id}`;
    t.raw
      .prepare(
        "INSERT INTO receipts (id, image_url, vendor_name, amount, date, account_code, account_name, status, partner_id) VALUES (?, ?, ?, ?, ?, ?, ?, 'confirmed', ?)",
      )
      .run(
        receiptId,
        `file:///tmp/${seed.id}.jpg`,
        seed.vendor ?? null,
        seed.lines.reduce((s, l) => s + (l.debit ?? 0), 0),
        seed.date,
        seed.receipt.account[0],
        seed.receipt.account[1],
        seed.receipt.partner ?? null,
      );
  }
  t.raw
    .prepare("INSERT INTO journals (id, date, description, receipt_id) VALUES (?, ?, ?, ?)")
    .run(seed.id, seed.date, seed.description, receiptId);
  const insertLine = t.raw.prepare(
    "INSERT INTO journal_lines (id, journal_id, account_code, account_name, debit_amount, credit_amount, tax_code, tax_amount, partner_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  );
  let total = 0;
  for (const l of seed.lines) {
    total += (l.debit ?? 0) - (l.credit ?? 0);
    insertLine.run(
      l.id,
      seed.id,
      l.code,
      l.name,
      l.debit ?? 0,
      l.credit ?? 0,
      l.tax === undefined ? "P10" : l.tax,
      l.taxAmount ?? 0,
      l.partner ?? null,
    );
  }
  insertLine.run(`${seed.id}-cash`, seed.id, "100", "現金", 0, total, "OUT", 0, null);
}

const lineOf = (id: string) =>
  t.all<{
    account_code: string;
    account_name: string;
    tax_code: string | null;
    tax_amount: number;
  }>("SELECT account_code, account_name, tax_code, tax_amount FROM journal_lines WHERE id = ?", id)[0];
const descriptionOf = (id: string) => t.scalar<string>("SELECT description FROM journals WHERE id = ?", id);
const receiptAccountOf = (journalId: string) =>
  t.scalar<string>("SELECT account_code FROM receipts WHERE id = ?", `r-${journalId}`);
const partnerOf = (id: string) =>
  t.all<{ default_account_code: string | null; default_account_source: string | null }>(
    "SELECT default_account_code, default_account_source FROM partners WHERE id = ?",
    id,
  )[0];

/** 店 A (新聞図書費 2 件) と店 B (雑費 1 件) の、自動仕訳そっくりの帳簿 */
function seedBooks() {
  addPartner("pa", "フードマート千代田店", "620", "auto");
  addPartner("pb", "テスト商店");
  addJournal({
    id: "j1",
    date: "2026-04-10",
    description: "フードマート千代田店 - 新聞図書費",
    vendor: "フードマート千代田店",
    receipt: { account: ["620", "新聞図書費"], partner: "pa" },
    lines: [{ id: "l1", code: "620", name: "新聞図書費", debit: 3300, taxAmount: 300, partner: "pa" }],
  });
  addJournal({
    id: "j2",
    date: "2026-06-02",
    description: "フードマート千代田店 - 新聞図書費",
    vendor: "フードマート千代田店",
    receipt: { account: ["620", "新聞図書費"], partner: "pa" },
    lines: [{ id: "l2", code: "620", name: "新聞図書費", debit: 1100, taxAmount: 100, partner: "pa" }],
  });
  addJournal({
    id: "j3",
    date: "2026-05-01",
    description: "テスト商店 - 雑費",
    vendor: "テスト商店",
    receipt: { account: ["699", "雑費"], partner: "pb" },
    lines: [{ id: "l3", code: "699", name: "雑費", debit: 550, taxAmount: 50, partner: "pb" }],
  });
}

describe("replaceAccountInDescription — 自動仕訳の摘要の科目名だけを差し替える", () => {
  it("「店名 - 科目名」「店名 / 科目名」", () => {
    expect(replaceAccountInDescription("テスト商店 - 新聞図書費", "新聞図書費", "消耗品費")).toBe(
      "テスト商店 - 消耗品費",
    );
    expect(replaceAccountInDescription("テスト商店 / 新聞図書費", "新聞図書費", "消耗品費")).toBe(
      "テスト商店 / 消耗品費",
    );
  });

  it("Vision の仮仕訳の印は残す", () => {
    expect(replaceAccountInDescription("テスト商店 - 雑費 [Vision 仮]", "雑費", "会議費")).toBe(
      "テスト商店 - 会議費 [Vision 仮]",
    );
  });

  it("利用者が書いた摘要は触らない", () => {
    expect(replaceAccountInDescription("新聞図書費の立替 4 月分", "新聞図書費", "消耗品費")).toBeNull();
    expect(replaceAccountInDescription("打ち合わせ (テスト商店)", "会議費", "接待交際費")).toBeNull();
    expect(replaceAccountInDescription(null, "会議費", "接待交際費")).toBeNull();
    expect(replaceAccountInDescription("テスト商店 - 会議費", "会議費", "会議費")).toBeNull();
  });

  it("店名の中に同じ科目名があっても、末尾だけを変える", () => {
    expect(replaceAccountInDescription("雑費 - 商店 - 雑費", "雑費", "消耗品費")).toBe("雑費 - 商店 - 消耗品費");
  });
});

describe("taxAfterReassign — 科目を変えた時の税区分", () => {
  const line = (code: string, amount: number, tax: string | null, taxAmount: number) => ({
    account_code: code,
    debit_amount: amount,
    credit_amount: 0,
    tax_code: tax,
    tax_amount: taxAmount,
  });

  it("課税の科目どうしなら変えない", () => {
    expect(taxAfterReassign(line("620", 1100, "P10", 100), "610")).toBeNull();
  });

  it("税区分が変わらない時は、税額を計算し直さない (領収書に書かれていた税額を残す)", () => {
    // 税込 1,106 円の 10/110 は 100 円だが、領収書の税額は 101 円だった
    expect(taxAfterReassign(line("620", 1106, "P10", 101), "610")).toBeNull();
    expect(taxAfterReassign(line("620", 1100, "P10", 0), "610")).toBeNull();
    expect(taxAfterReassign(line("601", 1100, "OUT", 5), "601")).toBeNull();
  });

  it("租税公課 (対象外) に入っていた買い物を消耗品費に直すと、課対仕入 10% になる", () => {
    expect(taxAfterReassign(line("601", 5500, "OUT", 0), "610")).toEqual({
      tax_code: "P10",
      tax_amount: 500,
    });
  });

  it("課税にならない科目へ移すと、その科目の税区分になる", () => {
    expect(taxAfterReassign(line("620", 1100, "P10", 100), "601")).toEqual({
      tax_code: "OUT",
      tax_amount: 0,
    });
    expect(taxAfterReassign(line("620", 1080, "P08R", 80), "608")).toEqual({
      tax_code: "EXM",
      tax_amount: 0,
    });
  });

  it("利用者が変えた税区分 (軽減 8%) は残す", () => {
    expect(taxAfterReassign(line("620", 1080, "P08R", 80), "607")).toBeNull();
  });

  it("事業主貸・現金・預金・負債・資本へ移すと対象外・税額 0", () => {
    const out = { tax_code: "OUT", tax_amount: 0 };
    expect(taxAfterReassign(line("620", 1100, "P10", 100), "190")).toEqual(out);
    for (const to of ["100", "110", "120", "210", "290", "300"]) {
      expect(taxAfterReassign(line("620", 1100, "P10", 100), to)).toEqual(out);
    }
    // 取り込んだ時の税区分が付いていても、口座・カードの科目は対象外にする
    expect(taxAfterReassign(line("999", 1100, "P10", 100), "210")).toEqual(out);
    expect(taxAfterReassign(line("999", 1100, "OUT", 0), "210")).toBeNull();
  });

  it("固定資産・棚卸資産・前払いへ移す時は、買った時の税区分と税額を残す (仕入税額を消さない)", () => {
    // 消耗品費に入っていた 33 万円のパソコンを、工具器具備品へ
    expect(taxAfterReassign(line("610", 330000, "P10", 30000), "163")).toBeNull();
    expect(taxAfterReassign(line("999", 5500000, "P10", 500000), "162")).toBeNull();
    expect(taxAfterReassign(line("610", 1080, "P08R", 80), "140")).toBeNull();
    expect(taxAfterReassign(line("610", 11000, "P10", 1000), "130")).toBeNull();
    // マスタに追加した資産の科目も同じ。負債の科目は対象外
    const categories = new Map(DEFAULT_CATEGORY_MAP);
    categories.set("A901", "asset");
    categories.set("A902", "liability");
    expect(taxAfterReassign(line("610", 1100, "P10", 100), "A901", categories)).toBeNull();
    expect(taxAfterReassign(line("610", 1100, "P10", 100), "A902", categories)).toEqual({
      tax_code: "OUT",
      tax_amount: 0,
    });
  });

  it("固定資産から経費へ戻す時も、付いている税区分を残す", () => {
    expect(taxAfterReassign(line("163", 330000, "P10", 30000), "610")).toBeNull();
  });

  it("事業主貸から経費に戻すと、その科目の既定の税区分で税額を計算する", () => {
    expect(taxAfterReassign(line("190", 1100, "OUT", 0), "610")).toEqual({
      tax_code: "P10",
      tax_amount: 100,
    });
  });

  it("未分類からの付け替えは、取り込んだ時の税区分を残す", () => {
    expect(taxAfterReassign(line("999", 1080, "P08", 80), "607")).toBeNull();
    expect(taxAfterReassign(line("999", 1100, "OUT", 0), "607")).toBeNull();
    // 999 以外の「科目表に無い科目」も同じ
    expect(taxAfterReassign(line("Z777", 1100, "OUT", 0), "607")).toBeNull();
    expect(taxAfterReassign(line("Z777", 1100, null, 0), "607")).toBeNull();
  });

  it("区分の分からない科目へは、税区分を触らない", () => {
    expect(taxAfterReassign(line("620", 1100, "P10", 100), "Z777")).toBeNull();
  });

  it("税区分が空の明細は、付け替え先の既定にする", () => {
    expect(taxAfterReassign(line("620", 2200, null, 0), "610")).toEqual({
      tax_code: "P10",
      tax_amount: 200,
    });
  });

  it("売上の科目どうしでは、利用者が変えた税区分を外さない", () => {
    expect(taxAfterReassign(line("400", 108000, "S08R", 8000), "410")).toBeNull();
  });

  it("貸方の明細 (返金) も金額から税額を出す", () => {
    expect(
      taxAfterReassign(
        { account_code: "601", debit_amount: 0, credit_amount: 1100, tax_code: "OUT", tax_amount: 0 },
        "610",
      ),
    ).toEqual({ tax_code: "P10", tax_amount: 100 });
  });
});

describe("listPartnerGroups — 取引先 × いまの科目", () => {
  it("取引先ごとに件数と金額をまとめ、金額の大きい順に返す", async () => {
    seedBooks();
    const groups = await listPartnerGroups(YEAR);
    expect(groups.map((g) => [g.label, g.accountName, g.journalCount, g.debit])).toEqual([
      ["フードマート千代田店", "新聞図書費", 2, 4400],
      ["テスト商店", "雑費", 1, 550],
    ]);
    expect(groups[0]).toMatchObject({
      kind: "partner",
      partnerIds: ["pa"],
      accountCode: "620",
      firstDate: "2026-04-10",
      lastDate: "2026-06-02",
    });
    expect(groups[0].lineIds.sort()).toEqual(["l1", "l2"]);
  });

  it("貸方の現金・売上・期間外の仕訳は入れない", async () => {
    seedBooks();
    addJournal({
      id: "j-old",
      date: "2025-12-31",
      description: "テスト商店 - 雑費",
      vendor: "テスト商店",
      receipt: { account: ["699", "雑費"], partner: "pb" },
      lines: [{ id: "l-old", code: "699", name: "雑費", debit: 9900, partner: "pb" }],
    });
    addJournal({
      id: "j-sales",
      date: "2026-03-01",
      description: "売上",
      lines: [{ id: "l-sales", code: "400", name: "売上高", credit: 110000, tax: "S10", partner: "pb" }],
    });
    const ids = (await listPartnerGroups(YEAR)).flatMap((g) => g.lineIds);
    expect(ids.sort()).toEqual(["l1", "l2", "l3"]);
  });

  it("未分類 (999・科目表から消された科目) の明細は入れない (元の科目名ごとの一覧で扱う)", async () => {
    seedBooks();
    // 他社ソフトから取り込んだ仕訳: 経費も口座も科目表に無い名前で、取引先だけ付いている
    t.raw
      .prepare("INSERT INTO journals (id, date, description, receipt_id) VALUES (?, ?, ?, NULL)")
      .run("j-import", "2026-07-01", "取込");
    const insertLine = t.raw.prepare(
      "INSERT INTO journal_lines (id, journal_id, account_code, account_name, debit_amount, credit_amount, tax_code, tax_amount, partner_id) VALUES (?, 'j-import', ?, ?, ?, ?, ?, 0, 'pb')",
    );
    insertLine.run("u-exp", "999", "交際費", 30000, 0, "P10");
    insertLine.run("u-bank", "999", "架空銀行", 0, 30000, "OUT");
    addJournal({
      id: "j-gone",
      date: "2026-08-01",
      description: "テスト商店",
      lines: [{ id: "l-gone", code: "Z777", name: "消された科目", debit: 800, partner: "pb" }],
    });

    const groups = await listPartnerGroups(YEAR);
    expect(groups.flatMap((g) => g.lineIds).sort()).toEqual(["l1", "l2", "l3"]);
    // 未分類の一覧には出る
    expect((await listUnclassifiedGroups(YEAR)).flatMap((g) => g.lineIds).sort()).toEqual([
      "l-gone",
      "u-bank",
      "u-exp",
    ]);
  });

  it("当て推量で入った既定科目は「決めた科目」として出さない。利用者が決めたものは出す", async () => {
    seedBooks();
    let groups = await listPartnerGroups(YEAR);
    expect(groups.find((g) => g.partnerIds.includes("pa"))?.decided).toBeNull();

    await setPartnerDefaultAccount("pa", "610");
    groups = await listPartnerGroups(YEAR);
    expect(groups.find((g) => g.partnerIds.includes("pa"))?.decided).toEqual({ code: "610", name: "消耗品費" });
  });

  it("取引先の付いていない明細は、領収書の取引先 → 同じ名前の取引先 → 店名 の順でまとめる", async () => {
    addPartner("pa", "フードマート千代田店");
    // 明細に取引先なし・領収書に取引先あり
    addJournal({
      id: "j1",
      date: "2026-02-01",
      description: "フードマート千代田店 - 雑費",
      vendor: "フードマート 千代田店",
      receipt: { account: ["699", "雑費"], partner: "pa" },
      lines: [{ id: "l1", code: "699", name: "雑費", debit: 1000 }],
    });
    // どちらにも取引先なし・店名が取引先と同じ (全角/半角・空白の差は無視)
    addJournal({
      id: "j2",
      date: "2026-02-02",
      description: "ﾌｰﾄﾞﾏｰﾄ千代田店 - 雑費",
      vendor: "ﾌｰﾄﾞﾏｰﾄ 千代田店",
      receipt: { account: ["699", "雑費"] },
      lines: [{ id: "l2", code: "699", name: "雑費", debit: 2000 }],
    });
    // 取引先に無い店名 (2 件)
    for (const [id, vendor] of [
      ["j3", "架空ベーカリー"],
      ["j4", "架空 ベーカリー"],
    ] as const) {
      addJournal({
        id,
        date: "2026-02-03",
        description: `${vendor} - 雑費`,
        vendor,
        receipt: { account: ["699", "雑費"] },
        lines: [{ id: `l-${id}`, code: "699", name: "雑費", debit: 300 }],
      });
    }
    // 取引先も領収書も無い (手入力の仕訳) → 対象外
    addJournal({
      id: "j5",
      date: "2026-02-04",
      description: "手入力",
      lines: [{ id: "l5", code: "699", name: "雑費", debit: 77 }],
    });

    const groups = await listPartnerGroups(YEAR);
    expect(groups.map((g) => [g.kind, g.label, g.journalCount, g.debit])).toEqual([
      ["partner", "フードマート千代田店", 2, 3000],
      ["vendor", "架空ベーカリー", 2, 600],
    ]);
    expect(groups[1]).toMatchObject({ partnerIds: [], vendorName: "架空ベーカリー", decided: null });
  });

  it("表記ゆれで別々に登録された取引先は、1 行にまとめる", async () => {
    addPartner("p1", "架空水産千代田店");
    addPartner("p2", "架空水産 千代田店", "607", "user");
    for (const [id, partner, amount] of [
      ["j1", "p1", 1000],
      ["j2", "p2", 2000],
    ] as const) {
      addJournal({
        id,
        date: "2026-02-01",
        description: "架空水産 - 雑費",
        vendor: "架空水産千代田店",
        receipt: { account: ["699", "雑費"], partner },
        lines: [{ id: `l-${id}`, code: "699", name: "雑費", debit: amount, partner }],
      });
    }
    const groups = await listPartnerGroups(YEAR);
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({ journalCount: 2, debit: 3000, decided: { code: "607", name: "接待交際費" } });
    expect(groups[0].partnerIds.sort()).toEqual(["p1", "p2"]);

    // 「今後もこの科目」は、まとめた取引先すべてに保存する
    await reassignLines({ lineIds: groups[0].lineIds, toCode: "621", remember: { partnerIds: groups[0].partnerIds } });
    expect(partnerOf("p1")).toEqual({ default_account_code: "621", default_account_source: "user" });
    expect(partnerOf("p2")).toEqual({ default_account_code: "621", default_account_source: "user" });
  });

  it("消された取引先を指している明細は、領収書の店名でまとめる", async () => {
    addJournal({
      id: "j1",
      date: "2026-02-01",
      description: "テスト商店 - 雑費",
      vendor: "テスト商店",
      receipt: { account: ["699", "雑費"], partner: "gone" },
      lines: [{ id: "l1", code: "699", name: "雑費", debit: 1000, partner: "gone" }],
    });
    const groups = await listPartnerGroups(YEAR);
    expect(groups.map((g) => [g.kind, g.label])).toEqual([["vendor", "テスト商店"]]);
  });

  it("店名の欄が他社ソフトの証憑番号だけの領収書は、店名なしとして扱う (1 枚ごとの行を並べない)", async () => {
    for (const no of [1041, 1042]) {
      addJournal({
        id: `j${no}`,
        date: "2026-02-01",
        description: `[freee_file_no:${no}]`,
        vendor: `[freee_file_no:${no}]`,
        receipt: { account: ["610", "消耗品費"] },
        lines: [{ id: `l${no}`, code: "610", name: "消耗品費", debit: 1000 }],
      });
    }
    // 番号のあとに店名が続くものは、店名として扱う
    addJournal({
      id: "j9",
      date: "2026-02-02",
      description: "テスト商店 [freee_file_no:9]",
      vendor: "テスト商店 [freee_file_no:9]",
      receipt: { account: ["610", "消耗品費"] },
      lines: [{ id: "l9", code: "610", name: "消耗品費", debit: 500 }],
    });
    const groups = await listPartnerGroups(YEAR);
    expect(groups.map((g) => [g.kind, g.label, g.journalCount])).toEqual([
      ["vendor", "テスト商店 [freee_file_no:9]", 1],
    ]);
  });

  it("同じ仕訳を品目で割った明細は、科目ごとに別のまとまりになる", async () => {
    addPartner("pa", "フードマート千代田店");
    addJournal({
      id: "j1",
      date: "2026-02-01",
      description: "フードマート千代田店 - 雑費",
      vendor: "フードマート千代田店",
      receipt: { account: ["699", "雑費"], partner: "pa" },
      lines: [
        { id: "l1", code: "699", name: "雑費", debit: 1000, partner: "pa" },
        { id: "l2", code: "610", name: "消耗品費", debit: 500, partner: "pa" },
      ],
    });
    const groups = await listPartnerGroups(YEAR);
    expect(groups.map((g) => [g.accountCode, g.lineIds])).toEqual([
      ["699", ["l1"]],
      ["610", ["l2"]],
    ]);
  });

  it("仕訳が無ければ空", async () => {
    expect(await listPartnerGroups(YEAR)).toEqual([]);
  });

  it("まとまりの中身を日付順に見られる", async () => {
    seedBooks();
    const [group] = await listPartnerGroups(YEAR);
    expect(await listGroupLines(group.lineIds)).toEqual([
      {
        lineId: "l1",
        journalId: "j1",
        receiptId: "r-j1",
        date: "2026-04-10",
        description: "フードマート千代田店 - 新聞図書費",
        amount: 3300,
        memo: null,
      },
      {
        lineId: "l2",
        journalId: "j2",
        receiptId: "r-j2",
        date: "2026-06-02",
        description: "フードマート千代田店 - 新聞図書費",
        amount: 1100,
        memo: null,
      },
    ]);
    expect(await listGroupLines([])).toEqual([]);
  });
});

describe("listUnclassifiedGroups — 未分類 (999) を元の科目名ごとに", () => {
  function seedImported() {
    addJournal({
      id: "c1",
      date: "2025-03-01",
      description: "会食",
      lines: [
        { id: "u1", code: "999", name: "交際費", debit: 5500, tax: "P10", taxAmount: 500 },
        { id: "u2", code: "999", name: "架空カード", credit: 5500, tax: "OUT" },
      ],
    });
    addJournal({
      id: "c2",
      date: "2025-04-01",
      description: "手土産",
      lines: [
        { id: "u3", code: "999", name: "交際費", debit: 1080, tax: "P08", taxAmount: 80 },
        { id: "u4", code: "999", name: "架空カード", credit: 1080, tax: "OUT" },
      ],
    });
  }

  it("元の科目名ごとに件数と借方・貸方をまとめる", async () => {
    seedImported();
    const groups = await listUnclassifiedGroups();
    const byLabel = Object.fromEntries(groups.map((g) => [g.label, g]));
    expect(Object.keys(byLabel).sort()).toEqual(["交際費", "架空カード"].sort());
    expect(byLabel["交際費"]).toMatchObject({
      kind: "unclassified",
      accountCode: "999",
      debit: 6580,
      credit: 0,
      journalCount: 2,
      firstDate: "2025-03-01",
      lastDate: "2025-04-01",
    });
    expect(byLabel["架空カード"]).toMatchObject({ debit: 0, credit: 6580 });
    expect(byLabel["架空カード"].lineIds.sort()).toEqual(["u2", "u4"]);
  });

  it("期間を指定するとその中だけ", async () => {
    seedImported();
    const groups = await listUnclassifiedGroups({ from: "2025-04-01", to: "2025-12-31" });
    expect(Object.fromEntries(groups.map((g) => [g.label, g.lineIds]))).toEqual({
      交際費: ["u3"],
      架空カード: ["u4"],
    });
  });

  it("未分類が無ければ空", async () => {
    seedBooks();
    expect(await listUnclassifiedGroups()).toEqual([]);
    expect(await countUnclassifiedLines()).toBe(0);
  });

  it("区分の決まらなかった科目 (マスタ取込)・科目表から消えた科目も、未分類として出す", async () => {
    seedImported();
    // マスタ取込で大分類が読めず、区分が「その他」になった科目。確定申告では「未分類」と警告される
    t.raw.prepare("INSERT INTO accounts (code, name, category) VALUES ('A950', '架空勘定', 'other')").run();
    t.raw.prepare("INSERT INTO accounts (code, name, category) VALUES ('A951', '撮影費', 'expense')").run();
    addJournal({
      id: "c3",
      date: "2025-05-01",
      description: "取込",
      lines: [
        { id: "o1", code: "A950", name: "架空勘定", debit: 3000, tax: "OUT" },
        { id: "o2", code: "Z777", name: "消された科目", debit: 700 },
        { id: "o3", code: "A951", name: "撮影費", debit: 900 },
      ],
    });
    const groups = await listUnclassifiedGroups();
    expect(Object.fromEntries(groups.map((g) => [g.label, g.lineIds.slice().sort()]))).toEqual({
      交際費: ["u1", "u3"],
      架空カード: ["u2", "u4"],
      架空勘定: ["o1"],
      消された科目: ["o2"],
    });
    expect(await countUnclassifiedLines()).toBe(6);
    expect(await countUnclassifiedLines({ from: "2025-05-01", to: "2025-05-31" })).toBe(2);

    // 付け替えると一覧から消える
    await reassignLines({ lineIds: ["o1", "o2"], toCode: "610" });
    expect(await countUnclassifiedLines()).toBe(4);
    expect(lineOf("o1")).toMatchObject({ account_code: "610", tax_code: "OUT" });
  });
});

describe("reassignLines — まとめて付け替える", () => {
  it("明細・摘要・領収書の科目を変える。ほかの店と貸方は変えない", async () => {
    seedBooks();
    const result = await reassignLines({ lineIds: ["l1", "l2"], toCode: "610" });
    expect(result).toMatchObject({ lines: 2, journals: 2, partners: 0, taxChanged: 0, toName: "消耗品費" });

    expect(lineOf("l1")).toMatchObject({ account_code: "610", account_name: "消耗品費", tax_code: "P10", tax_amount: 300 });
    expect(descriptionOf("j1")).toBe("フードマート千代田店 - 消耗品費");
    expect(receiptAccountOf("j1")).toBe("610");
    expect(descriptionOf("j2")).toBe("フードマート千代田店 - 消耗品費");

    expect(lineOf("l3")).toMatchObject({ account_code: "699" });
    expect(descriptionOf("j3")).toBe("テスト商店 - 雑費");
    expect(lineOf("j1-cash")).toMatchObject({ account_code: "100", account_name: "現金" });
    // 取引先の既定科目は、頼まれなければ変えない
    expect(partnerOf("pa")).toEqual({ default_account_code: "620", default_account_source: "auto" });
  });

  it("事業用でないものは事業主貸へ (税区分は対象外・税額 0)", async () => {
    seedBooks();
    const result = await reassignLines({ lineIds: ["l1"], toCode: NON_BUSINESS_ACCOUNT_CODE });
    expect(result).toMatchObject({ lines: 1, taxChanged: 1, toName: "事業主貸" });
    expect(lineOf("l1")).toEqual({ account_code: "190", account_name: "事業主貸", tax_code: "OUT", tax_amount: 0 });
    expect(descriptionOf("j1")).toBe("フードマート千代田店 - 事業主貸");

    // 事業主貸にしたものも一覧に出て、経費に戻せる
    const groups = await listPartnerGroups(YEAR);
    expect(groups.find((g) => g.accountCode === "190")?.lineIds).toEqual(["l1"]);
    await reassignLines({ lineIds: ["l1"], toCode: "610" });
    expect(lineOf("l1")).toEqual({ account_code: "610", account_name: "消耗品費", tax_code: "P10", tax_amount: 300 });
  });

  it("品目で割った仕訳は、元の科目の明細が残るうちは摘要と領収書を変えない", async () => {
    addPartner("pa", "フードマート千代田店");
    addJournal({
      id: "j1",
      date: "2026-02-01",
      description: "フードマート千代田店 - 新聞図書費",
      vendor: "フードマート千代田店",
      receipt: { account: ["620", "新聞図書費"], partner: "pa" },
      lines: [
        { id: "l1", code: "620", name: "新聞図書費", debit: 1000, partner: "pa" },
        { id: "l2", code: "620", name: "新聞図書費", debit: 500, partner: "pa" },
        { id: "l3", code: "607", name: "接待交際費", debit: 300, partner: "pa" },
      ],
    });
    await reassignLines({ lineIds: ["l1"], toCode: "610" });
    expect(descriptionOf("j1")).toBe("フードマート千代田店 - 新聞図書費");
    expect(receiptAccountOf("j1")).toBe("620");

    await reassignLines({ lineIds: ["l2"], toCode: "610" });
    expect(descriptionOf("j1")).toBe("フードマート千代田店 - 消耗品費");
    expect(receiptAccountOf("j1")).toBe("610");
    expect(lineOf("l3")).toMatchObject({ account_code: "607" });
  });

  it("利用者が書いた摘要はそのまま", async () => {
    seedBooks();
    t.raw.prepare("UPDATE journals SET description = ? WHERE id = 'j1'").run("4 月の資料代");
    await reassignLines({ lineIds: ["l1"], toCode: "610" });
    expect(descriptionOf("j1")).toBe("4 月の資料代");
    expect(lineOf("l1")).toMatchObject({ account_code: "610" });
  });

  it("「今後もこの科目」を選ぶと、取引先の既定科目を利用者の決定として保存する", async () => {
    seedBooks();
    // 旧バージョンが保存した当て推量は使われない
    expect((await suggestAccountForVendor("フードマート千代田店"))?.source).not.toBe("partner");

    const result = await reassignLines({
      lineIds: ["l1", "l2"],
      toCode: "607",
      remember: { partnerIds: ["pa"] },
    });
    expect(result.partners).toBe(1);
    expect(partnerOf("pa")).toEqual({ default_account_code: "607", default_account_source: "user" });
    expect(partnerOf("pb")).toEqual({ default_account_code: null, default_account_source: null });
    // 次に同じ店の領収書を読むと、この科目になる
    expect(await suggestAccountForVendor("フードマート千代田店")).toEqual({
      code: "607",
      name: "接待交際費",
      source: "partner",
    });
  });

  it("取引先に登録されていない店も、登録して既定科目を保存する", async () => {
    addJournal({
      id: "j1",
      date: "2026-02-01",
      description: "架空ベーカリー - 雑費",
      vendor: "架空ベーカリー",
      receipt: { account: ["699", "雑費"] },
      lines: [{ id: "l1", code: "699", name: "雑費", debit: 800 }],
    });
    const [group] = await listPartnerGroups(YEAR);
    const result = await reassignLines({
      lineIds: group.lineIds,
      toCode: "621",
      remember: { vendorNames: [group.vendorName as string] },
    });
    expect(result).toMatchObject({ lines: 1, partners: 1 });
    expect(t.all("SELECT name, default_account_code, default_account_source FROM partners")).toEqual([
      { name: "架空ベーカリー", default_account_code: "621", default_account_source: "user" },
    ]);
    // 利用者が決めて登録した取引先なので、「自動学習 (要レビュー・未使用なら削除候補)」の印は付けない
    expect(t.scalar<string>("SELECT notes FROM partners")).not.toContain("[auto-learned]");
    // 以後は取引先としてまとまる
    const [after] = await listPartnerGroups(YEAR);
    expect(after).toMatchObject({ kind: "partner", label: "架空ベーカリー", accountCode: "621" });
    expect(after.decided).toEqual({ code: "621", name: "会議費" });
  });

  it("科目は合っていて既定だけ保存する (明細は変わらない)", async () => {
    seedBooks();
    const result = await reassignLines({ lineIds: ["l3"], toCode: "699", remember: { partnerIds: ["pb"] } });
    expect(result).toMatchObject({ lines: 0, partners: 1 });
    expect(partnerOf("pb")).toEqual({ default_account_code: "699", default_account_source: "user" });
    expect(lineOf("l3")).toMatchObject({ account_code: "699" });
  });

  it("未分類の付け替え: 経費へは取り込んだ税区分を残し、負債へは対象外にする", async () => {
    addJournal({
      id: "c1",
      date: "2025-03-01",
      description: "会食",
      lines: [
        { id: "u1", code: "999", name: "交際費", debit: 1080, tax: "P08", taxAmount: 80 },
        { id: "u2", code: "999", name: "架空カード", credit: 1080, tax: "OUT" },
      ],
    });
    await reassignLines({ lineIds: ["u1"], toCode: "607" });
    await reassignLines({ lineIds: ["u2"], toCode: "210" });
    expect(lineOf("u1")).toEqual({ account_code: "607", account_name: "接待交際費", tax_code: "P08", tax_amount: 80 });
    expect(lineOf("u2")).toEqual({ account_code: "210", account_name: "未払金", tax_code: "OUT", tax_amount: 0 });
    expect(descriptionOf("c1")).toBe("会食");
    expect(await listUnclassifiedGroups()).toEqual([]);
  });

  it("税区分が変わる明細と変わらない明細が混ざっていても、それぞれ正しく直す", async () => {
    addPartner("pa", "フードマート千代田店");
    addJournal({
      id: "j1",
      date: "2026-02-01",
      description: "フードマート千代田店 - 租税公課",
      vendor: "フードマート千代田店",
      receipt: { account: ["601", "租税公課"], partner: "pa" },
      lines: [{ id: "l1", code: "601", name: "租税公課", debit: 5500, tax: "OUT", partner: "pa" }],
    });
    addJournal({
      id: "j2",
      date: "2026-02-02",
      description: "フードマート千代田店 - 新聞図書費",
      vendor: "フードマート千代田店",
      receipt: { account: ["620", "新聞図書費"], partner: "pa" },
      lines: [{ id: "l2", code: "620", name: "新聞図書費", debit: 1080, tax: "P08R", taxAmount: 80, partner: "pa" }],
    });
    const result = await reassignLines({ lineIds: ["l1", "l2"], toCode: "610" });
    expect(result).toMatchObject({ lines: 2, taxChanged: 1 });
    expect(lineOf("l1")).toEqual({ account_code: "610", account_name: "消耗品費", tax_code: "P10", tax_amount: 500 });
    expect(lineOf("l2")).toEqual({ account_code: "610", account_name: "消耗品費", tax_code: "P08R", tax_amount: 80 });
  });

  it("1,000 件近い明細もまとめて付け替えて、取り消せる", async () => {
    t.raw.exec("BEGIN");
    const ids: string[] = [];
    for (let i = 0; i < 950; i++) {
      const id = `bulk-${i}`;
      ids.push(`l-${id}`);
      addJournal({
        id,
        date: "2025-06-01",
        description: "取込",
        lines: [{ id: `l-${id}`, code: "999", name: "交際費", debit: 100 + i, tax: i % 2 ? "P10" : "P08" }],
      });
    }
    t.raw.exec("COMMIT");
    const result = await reassignLines({ lineIds: ids, toCode: "607" });
    expect(result.lines).toBe(950);
    expect(t.scalar("SELECT COUNT(*) FROM journal_lines WHERE account_code = '607'")).toBe(950);
    expect(t.scalar("SELECT COUNT(*) FROM journal_lines WHERE account_code = '607' AND tax_code = 'P08'")).toBe(475);

    expect(await undoLastReassign()).toEqual({ lines: 950, partners: 0, links: 0, restoredJournals: 0 });
    expect(t.scalar("SELECT COUNT(*) FROM journal_lines WHERE account_code = '999' AND account_name = '交際費'")).toBe(950);
  });

  it("科目表に無い科目・未分類へは付け替えない。何も選んでいなければエラー", async () => {
    seedBooks();
    await expect(reassignLines({ lineIds: ["l1"], toCode: "ZZZ" })).rejects.toThrow(/科目表にありません/);
    await expect(reassignLines({ lineIds: ["l1"], toCode: "999" })).rejects.toThrow(/科目表にありません/);
    // 区分の決まらない科目 (マスタ取込で「その他」になったもの) へも付け替えない
    t.raw.prepare("INSERT INTO accounts (code, name, category) VALUES ('A950', '架空勘定', 'other')").run();
    await expect(reassignLines({ lineIds: ["l1"], toCode: "A950" })).rejects.toThrow(/科目表にありません/);
    await expect(reassignLines({ lineIds: [], toCode: "610" })).rejects.toThrow(/選ばれていません/);
    expect(lineOf("l1")).toMatchObject({ account_code: "620" });
    expect(await getLastReassign()).toBeNull();
  });

  it("マスタに追加した科目 (DB の科目表) へも付け替えられる", async () => {
    seedBooks();
    t.raw.prepare("INSERT INTO accounts (code, name, category) VALUES ('A901', '撮影費', 'expense')").run();
    const result = await reassignLines({ lineIds: ["l1"], toCode: "A901" });
    expect(result.toName).toBe("撮影費");
    expect(lineOf("l1")).toMatchObject({ account_code: "A901", account_name: "撮影費", tax_code: "P10" });
  });

  it("途中で失敗したら、書き換えた分を元に戻す", async () => {
    seedBooks();
    t.raw.exec(
      "CREATE TRIGGER fail_receipts BEFORE UPDATE ON receipts BEGIN SELECT RAISE(ABORT, 'テスト用の失敗'); END;",
    );
    await expect(
      reassignLines({ lineIds: ["l1", "l2"], toCode: "610", remember: { partnerIds: ["pa"] } }),
    ).rejects.toThrow();
    t.raw.exec("DROP TRIGGER fail_receipts");

    expect(lineOf("l1")).toMatchObject({ account_code: "620", account_name: "新聞図書費", tax_code: "P10", tax_amount: 300 });
    expect(lineOf("l2")).toMatchObject({ account_code: "620" });
    expect(descriptionOf("j1")).toBe("フードマート千代田店 - 新聞図書費");
    expect(receiptAccountOf("j1")).toBe("620");
    expect(partnerOf("pa")).toEqual({ default_account_code: "620", default_account_source: "auto" });
    expect(await getLastReassign()).toBeNull();
  });

  it("失敗した付け替えは履歴に残さず、その前の付け替えは引き続き取り消せる", async () => {
    seedBooks();
    await reassignLines({ lineIds: ["l3"], toCode: "610" });
    t.raw.exec(
      "CREATE TRIGGER fail_receipts BEFORE UPDATE ON receipts BEGIN SELECT RAISE(ABORT, 'テスト用の失敗'); END;",
    );
    await expect(reassignLines({ lineIds: ["l1", "l2"], toCode: "607" })).rejects.toThrow();
    t.raw.exec("DROP TRIGGER fail_receipts");

    expect(lineOf("l1")).toMatchObject({ account_code: "620" });
    expect(await getLastReassign()).toMatchObject({ toName: "消耗品費", lines: 1, older: 0 });
    expect(await undoLastReassign()).toEqual({ lines: 1, partners: 0, links: 0, restoredJournals: 0 });
    expect(lineOf("l3")).toMatchObject({ account_code: "699", account_name: "雑費" });
    expect(descriptionOf("j3")).toBe("テスト商店 - 雑費");
  });
});

describe("undoLastReassign — 直前の付け替えを取り消す", () => {
  it("明細・税区分・摘要・領収書・取引先の既定科目を戻す", async () => {
    seedBooks();
    await reassignLines({
      lineIds: ["l1", "l2"],
      toCode: NON_BUSINESS_ACCOUNT_CODE,
      remember: { partnerIds: ["pa"] },
    });
    expect(await getLastReassign()).toMatchObject({ toName: "事業主貸", lines: 2, partners: 1 });

    expect(await undoLastReassign()).toEqual({ lines: 2, partners: 1, links: 0, restoredJournals: 0 });
    expect(lineOf("l1")).toEqual({ account_code: "620", account_name: "新聞図書費", tax_code: "P10", tax_amount: 300 });
    expect(descriptionOf("j1")).toBe("フードマート千代田店 - 新聞図書費");
    expect(receiptAccountOf("j1")).toBe("620");
    expect(partnerOf("pa")).toEqual({ default_account_code: "620", default_account_source: "auto" });

    expect(await getLastReassign()).toBeNull();
    expect(await undoLastReassign()).toBeNull();
  });

  it("付け替えた後に利用者が直したものは触らない", async () => {
    seedBooks();
    await reassignLines({ lineIds: ["l1", "l2"], toCode: "610", remember: { partnerIds: ["pa"] } });
    // 利用者が仕訳帳で l2 を会議費に、摘要を自分の言葉に、取引先の既定を旅費交通費に直した
    t.raw.prepare("UPDATE journal_lines SET account_code = '621', account_name = '会議費' WHERE id = 'l2'").run();
    t.raw.prepare("UPDATE journals SET description = '打ち合わせ' WHERE id = 'j2'").run();
    t.raw.prepare("UPDATE receipts SET account_code = '621', account_name = '会議費' WHERE id = 'r-j2'").run();
    await setPartnerDefaultAccount("pa", "604");

    expect(await undoLastReassign()).toEqual({ lines: 1, partners: 0, links: 0, restoredJournals: 0 });
    expect(lineOf("l1")).toMatchObject({ account_code: "620" });
    expect(lineOf("l2")).toMatchObject({ account_code: "621" });
    expect(descriptionOf("j2")).toBe("打ち合わせ");
    expect(receiptAccountOf("j2")).toBe("621");
    expect(partnerOf("pa")).toEqual({ default_account_code: "604", default_account_source: "user" });
  });

  it("付け替えた後に消された仕訳があっても、残りを戻す", async () => {
    seedBooks();
    await reassignLines({ lineIds: ["l1", "l2"], toCode: "610" });
    t.raw.prepare("DELETE FROM journals WHERE id = 'j2'").run();
    expect(await undoLastReassign()).toEqual({ lines: 1, partners: 0, links: 0, restoredJournals: 0 });
    expect(lineOf("l1")).toMatchObject({ account_code: "620" });
  });

  it("続けて取り消せる: 「このままでよい」の後でも、その前の付け替えを戻せる", async () => {
    seedBooks();
    await reassignLines({ lineIds: ["l1", "l2"], toCode: "610", remember: { partnerIds: ["pa"] } });
    // 別の店を「このままでよい」(明細は変わらず、取引先の既定だけ決まる)
    await reassignLines({ lineIds: ["l3"], toCode: "699", remember: { partnerIds: ["pb"] } });
    expect(await getLastReassign()).toMatchObject({ toName: "雑費", lines: 0, partners: 1, older: 1 });

    expect(await undoLastReassign()).toEqual({ lines: 0, partners: 1, links: 0, restoredJournals: 0 });
    expect(partnerOf("pb")).toEqual({ default_account_code: null, default_account_source: null });
    // 1 つ前の付け替えが「直前」になる
    expect(await getLastReassign()).toMatchObject({ toName: "消耗品費", lines: 2, partners: 1, older: 0 });
    expect(lineOf("l1")).toMatchObject({ account_code: "610" });

    expect(await undoLastReassign()).toEqual({ lines: 2, partners: 1, links: 0, restoredJournals: 0 });
    expect(lineOf("l1")).toEqual({ account_code: "620", account_name: "新聞図書費", tax_code: "P10", tax_amount: 300 });
    expect(descriptionOf("j2")).toBe("フードマート千代田店 - 新聞図書費");
    expect(partnerOf("pa")).toEqual({ default_account_code: "620", default_account_source: "auto" });
    expect(await getLastReassign()).toBeNull();
  });

  describe("見直しで新しく登録した取引先", () => {
    const seedBakery = () =>
      addJournal({
        id: "j1",
        date: "2026-02-01",
        description: "架空ベーカリー - 雑費",
        vendor: "架空ベーカリー",
        receipt: { account: ["699", "雑費"] },
        lines: [{ id: "l1", code: "699", name: "雑費", debit: 800 }],
      });
    const partnerCount = () => t.scalar<number>("SELECT COUNT(*) FROM partners");

    it("取り消すと、登録ごと取り消す (科目を決めていない取引先を一覧に残さない)", async () => {
      seedBakery();
      await reassignLines({ lineIds: ["l1"], toCode: "621", remember: { vendorNames: ["架空ベーカリー"] } });
      expect(t.scalar("SELECT notes FROM partners")).toBe(REVIEW_PARTNER_NOTE);

      expect(await undoLastReassign()).toEqual({ lines: 1, partners: 1, links: 0, restoredJournals: 0 });
      expect(partnerCount()).toBe(0);
      expect(lineOf("l1")).toMatchObject({ account_code: "699", account_name: "雑費" });
      // 取り消した後は、また店名だけのまとまりに戻る
      const [group] = await listPartnerGroups(YEAR);
      expect(group).toMatchObject({ kind: "vendor", vendorName: "架空ベーカリー", decided: null });
    });

    it("「このままでよい」だけで登録した取引先も、取り消すと登録ごと取り消す", async () => {
      seedBakery();
      await reassignLines({ lineIds: ["l1"], toCode: "699", remember: { vendorNames: ["架空ベーカリー"] } });
      expect(partnerCount()).toBe(1);
      expect(await undoLastReassign()).toEqual({ lines: 0, partners: 1, links: 0, restoredJournals: 0 });
      expect(partnerCount()).toBe(0);
    });

    it("登録した後に使われた取引先は消さず、既定科目だけを外す", async () => {
      seedBakery();
      await reassignLines({ lineIds: ["l1"], toCode: "621", remember: { vendorNames: ["架空ベーカリー"] } });
      const id = t.scalar<string>("SELECT id FROM partners");
      // その後に読んだ領収書が、この取引先を指している
      t.raw.prepare("UPDATE receipts SET partner_id = ? WHERE id = 'r-j1'").run(id);

      expect(await undoLastReassign()).toEqual({ lines: 1, partners: 1, links: 0, restoredJournals: 0 });
      expect(partnerOf(id)).toEqual({ default_account_code: null, default_account_source: null });
    });

    it("備考を書き換えた取引先・請求書や自動登録ルールで使っている取引先も消さない", async () => {
      for (const touch of ["notes", "invoices", "auto_rules", "journal_lines"] as const) {
        t.close();
        t = installTestDb();
        seedBakery();
        await reassignLines({ lineIds: ["l1"], toCode: "621", remember: { vendorNames: ["架空ベーカリー"] } });
        const id = t.scalar<string>("SELECT id FROM partners");
        if (touch === "notes") t.raw.prepare("UPDATE partners SET notes = '月末締め' WHERE id = ?").run(id);
        if (touch === "invoices") {
          t.raw
            .prepare(
              "INSERT INTO invoices (id, invoice_number, issue_date, partner_id, partner_name) VALUES ('i1', 'T-1', '2026-02-01', ?, '架空ベーカリー')",
            )
            .run(id);
        }
        if (touch === "auto_rules") {
          t.raw
            .prepare(
              "INSERT INTO auto_rules (id, match_text, account_code, account_name, partner_id) VALUES ('ar1', 'テスト', '621', '会議費', ?)",
            )
            .run(id);
        }
        if (touch === "journal_lines") t.raw.prepare("UPDATE journal_lines SET partner_id = ? WHERE id = 'l1'").run(id);

        await undoLastReassign();
        expect(partnerCount(), touch).toBe(1);
        expect(partnerOf(id), touch).toEqual({ default_account_code: null, default_account_source: null });
      }
    });

    it("取り消す前に利用者が既定科目を変えた取引先は、消さない (そのまま)", async () => {
      seedBakery();
      await reassignLines({ lineIds: ["l1"], toCode: "621", remember: { vendorNames: ["架空ベーカリー"] } });
      const id = t.scalar<string>("SELECT id FROM partners");
      await setPartnerDefaultAccount(id, "607");

      expect(await undoLastReassign()).toEqual({ lines: 1, partners: 0, links: 0, restoredJournals: 0 });
      expect(partnerOf(id)).toEqual({ default_account_code: "607", default_account_source: "user" });
    });

    it("もともと登録されていた取引先は、取り消しても消さない", async () => {
      addPartner("pv", "架空ベーカリー");
      t.raw.prepare("UPDATE partners SET notes = ? WHERE id = 'pv'").run(REVIEW_PARTNER_NOTE);
      seedBakery();
      await reassignLines({ lineIds: ["l1"], toCode: "621", remember: { vendorNames: ["架空ベーカリー"] } });
      expect(partnerOf("pv")).toEqual({ default_account_code: "621", default_account_source: "user" });

      await undoLastReassign();
      expect(partnerOf("pv")).toEqual({ default_account_code: null, default_account_source: null });
    });

    it("付け替えが途中で失敗した時も、登録した取引先を残さない", async () => {
      seedBakery();
      for (const table of ["journal_lines", "partners"]) {
        t.raw.exec(
          `CREATE TRIGGER fail_update BEFORE UPDATE ON ${table} BEGIN SELECT RAISE(ABORT, 'テスト用の失敗'); END;`,
        );
        await expect(
          reassignLines({ lineIds: ["l1"], toCode: "621", remember: { vendorNames: ["架空ベーカリー"] } }),
        ).rejects.toThrow();
        t.raw.exec("DROP TRIGGER fail_update");

        expect(partnerCount(), table).toBe(0);
        expect(lineOf("l1"), table).toMatchObject({ account_code: "699", account_name: "雑費" });
        expect(await getLastReassign(), table).toBeNull();
      }
    });
  });

  it("同じ明細を続けて付け替えても、新しい方から順に戻せる", async () => {
    seedBooks();
    await reassignLines({ lineIds: ["l1"], toCode: "610", remember: { partnerIds: ["pa"] } });
    await reassignLines({ lineIds: ["l1"], toCode: NON_BUSINESS_ACCOUNT_CODE, remember: { partnerIds: ["pa"] } });
    expect(lineOf("l1")).toEqual({ account_code: "190", account_name: "事業主貸", tax_code: "OUT", tax_amount: 0 });

    await undoLastReassign();
    expect(lineOf("l1")).toEqual({ account_code: "610", account_name: "消耗品費", tax_code: "P10", tax_amount: 300 });
    expect(descriptionOf("j1")).toBe("フードマート千代田店 - 消耗品費");
    expect(receiptAccountOf("j1")).toBe("610");
    expect(partnerOf("pa")).toEqual({ default_account_code: "610", default_account_source: "user" });

    await undoLastReassign();
    expect(lineOf("l1")).toEqual({ account_code: "620", account_name: "新聞図書費", tax_code: "P10", tax_amount: 300 });
    expect(descriptionOf("j1")).toBe("フードマート千代田店 - 新聞図書費");
    expect(receiptAccountOf("j1")).toBe("620");
    expect(partnerOf("pa")).toEqual({ default_account_code: "620", default_account_source: "auto" });
  });

  it("付け替えた後に仕訳を編集して明細が作り直されていたら、摘要と領収書も戻さない", async () => {
    seedBooks();
    await reassignLines({ lineIds: ["l1", "l2"], toCode: "610" });
    // 仕訳の編集は明細を作り直す (id が変わる)。科目は付け替えた後のまま
    t.raw.exec("DELETE FROM journal_lines WHERE id = 'l1'");
    t.raw
      .prepare(
        "INSERT INTO journal_lines (id, journal_id, account_code, account_name, debit_amount, credit_amount, tax_code, tax_amount) VALUES ('l1-new', 'j1', '610', '消耗品費', 3000, 0, 'P10', 272)",
      )
      .run();

    expect(await undoLastReassign()).toEqual({ lines: 1, partners: 0, links: 0, restoredJournals: 0 });
    // 編集した仕訳は、明細と食い違わないように摘要・領収書の科目も付け替えた後のまま
    expect(lineOf("l1-new")).toMatchObject({ account_code: "610" });
    expect(descriptionOf("j1")).toBe("フードマート千代田店 - 消耗品費");
    expect(receiptAccountOf("j1")).toBe("610");
    // 触っていない仕訳は元に戻る
    expect(lineOf("l2")).toMatchObject({ account_code: "620" });
    expect(descriptionOf("j2")).toBe("フードマート千代田店 - 新聞図書費");
    expect(receiptAccountOf("j2")).toBe("620");
  });

});

describe("setPartnerDefaultAccount — 取引先の既定科目を決める・外す", () => {
  it("決めると出所が user になり、外すと両方 null になる", async () => {
    addPartner("pa", "フードマート千代田店", "620", "auto");
    await setPartnerDefaultAccount("pa", "610");
    expect(partnerOf("pa")).toEqual({ default_account_code: "610", default_account_source: "user" });
    await setPartnerDefaultAccount("pa", null);
    expect(partnerOf("pa")).toEqual({ default_account_code: null, default_account_source: null });
  });

  it("科目表に無い科目は保存しない", async () => {
    addPartner("pa", "フードマート千代田店");
    await expect(setPartnerDefaultAccount("pa", "ZZZ")).rejects.toThrow(/科目表にありません/);
    expect(partnerOf("pa")).toEqual({ default_account_code: null, default_account_source: null });
  });
});
