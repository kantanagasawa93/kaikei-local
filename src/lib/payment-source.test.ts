import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { installTestDb, type TestDb } from "@/test-stubs/test-db";
import {
  DEFAULT_PAYMENT_SOURCE,
  countReceiptJournalsWithoutPaymentChoice,
  detectPaymentMethod,
  listPaymentGroups,
  loadPaymentSource,
  normalizePaymentSource,
  paymentAccountFor,
  presetOf,
  resolvePaymentForText,
  savePaymentSource,
  uniformPaymentSource,
} from "@/lib/payment-source";
import { getLastReassign, reassignLines, undoLastReassign } from "@/lib/account-reassign";

// 領収書の本文は、どれも架空の店・架空の金額
describe("detectPaymentMethod: 支払いの行から読む", () => {
  it("お釣りが出ていれば現金", () => {
    const r = detectPaymentMethod("架空マート 千代田店\n合計 ¥1,100\nお預り ¥2,000\nお釣り ¥900");
    expect(r.method).toBe("cash");
    expect(r.evidence).toBe("お釣り ¥900");
  });

  it("「現金 + 金額」の行があれば現金", () => {
    expect(detectPaymentMethod("合計 1,100円\n現金 1,100円").method).toBe("cash");
  });

  it("「お預り」だけでも現金 (お釣り 0 円)", () => {
    expect(detectPaymentMethod("合計 ¥1,100\nお預り ¥1,100\nお釣り ¥0").method).toBe("cash");
  });

  it("「クレジット + 金額」の行があればカード", () => {
    const r = detectPaymentMethod("架空書店\n合計 ¥3,300\nクレジット ¥3,300");
    expect(r).toEqual({ method: "card", evidence: "クレジット ¥3,300" });
  });

  it("半角カナ・全角の円記号でも読める", () => {
    expect(detectPaymentMethod("合計 ￥1,200\nｸﾚｼﾞｯﾄ ￥1,200").method).toBe("card");
  });

  it("カード売上票の項目 (承認番号・取扱区分) があればカード", () => {
    expect(detectPaymentMethod("ご利用金額 ¥8,800\nカード会社 架空カード\n承認番号 123456\n取扱区分 一括").method).toBe(
      "card",
    );
  });

  it("銘柄と伏せ字の番号が同じ行にあればカード", () => {
    expect(detectPaymentMethod("合計 ¥5,500\nVISA ************1234").method).toBe("card");
  });

  it("「お預り」と「クレジット」の両方がある領収書は、カードを採る", () => {
    expect(detectPaymentMethod("合計 ¥1,100\nお預り ¥1,100\n(クレジット ¥1,100)\nお釣り ¥0").method).toBe("card");
  });

  it("交通系 IC・残高の行があれば電子マネー", () => {
    const r = detectPaymentMethod("合計 ¥550\n交通系IC支払 ¥550\n交通系残高 ¥1,234");
    expect(r.method).toBe("emoney");
    expect(r.evidence).toBe("交通系IC支払 ¥550");
  });

  it("QR 決済 (PayPay・d払い) は電子マネー・QR 決済", () => {
    expect(detectPaymentMethod("合計 ¥980\nPayPay支払 ¥980").method).toBe("emoney");
    expect(detectPaymentMethod("合計 ¥980\nd払い ¥980").method).toBe("emoney");
  });

  it("iD 払いは読むが、店舗 ID・取引 ID は読まない", () => {
    expect(detectPaymentMethod("合計 ¥800\niD支払 ¥800").method).toBe("emoney");
    expect(detectPaymentMethod("合計 ¥800\n取引ID:123456\n店舗ID 0042").method).toBe("unknown");
  });

  it("項目名と金額が別の行に分かれて読まれても、項目名の行から読める", () => {
    const text = ["小計", "消費税", "合計", "クレジット", "¥3,000", "¥300", "¥3,300", "¥3,300"].join("\n");
    expect(detectPaymentMethod(text).method).toBe("card");
  });

  it("お釣りの金額が次の行にあっても読める", () => {
    expect(detectPaymentMethod("合計\n¥700\nお預り\n¥1,000\nお釣り\n¥300").method).toBe("cash");
  });
});

describe("detectPaymentMethod: 定型文・案内には反応しない", () => {
  it("取り扱いの案内だけでは決めない", () => {
    const text = [
      "架空ベーカリー",
      "合計 ¥500",
      "各種クレジットカード・電子マネーがご利用いただけます",
      "バーコード決済はじめました",
      "PayPayポイント還元キャンペーン実施中",
    ].join("\n");
    expect(detectPaymentMethod(text)).toEqual({ method: "unknown", evidence: null });
  });

  it("短い案内 (「各種電子マネー使えます」「現金のみ」) でも決めない", () => {
    expect(detectPaymentMethod("合計 ¥500\n各種電子マネー使えます").method).toBe("unknown");
    expect(detectPaymentMethod("合計 ¥500\nお支払いは現金のみ").method).toBe("unknown");
  });

  it("ポイントの行 (nanaco ポイントなど) は、電子マネーで払った根拠にしない", () => {
    const r = detectPaymentMethod("合計 ¥550\nお預り ¥1,000\nお釣り ¥450\nnanacoポイント 今回 5P\nnanaco番号 ****1234");
    expect(r.method).toBe("cash");
  });

  it("選択肢が並んだ行 (「現金・クレジット・その他」) では決めない", () => {
    expect(detectPaymentMethod("領収書\n金額 ¥10,000\n現金・クレジット・その他").method).toBe("unknown");
  });

  it("電子マネーのチャージは、電子マネーで払ったことにしない", () => {
    expect(detectPaymentMethod("交通系ICチャージ ¥3,000\n合計 ¥3,000").method).toBe("unknown");
  });

  it("「現金 ¥0」のように 0 円の行は数えない", () => {
    expect(detectPaymentMethod("合計 ¥1,100\n現金 ¥0\nクレジット ¥1,100").method).toBe("card");
  });

  it("本文が無い・空なら読み取れない", () => {
    expect(detectPaymentMethod(null).method).toBe("unknown");
    expect(detectPaymentMethod("").method).toBe("unknown");
    expect(detectPaymentMethod("架空商店\n合計 ¥1,000").method).toBe("unknown");
  });
});

describe("detectPaymentMethod: 決めきれない時は利用者に任せる", () => {
  it("現金とカードの両方に金額がある (分けて払った) → 読み取れない", () => {
    expect(detectPaymentMethod("合計 ¥5,000\n現金 ¥2,000\nクレジット ¥3,000").method).toBe("unknown");
  });

  it("お釣りが出ているのにカードの行もある → 読み取れない", () => {
    expect(detectPaymentMethod("クレジット ¥3,000\nお預り ¥2,000\nお釣り ¥500").method).toBe("unknown");
  });

  it("カードと電子マネーの両方がある → 読み取れない", () => {
    expect(detectPaymentMethod("クレジット ¥1,000\nPayPay支払 ¥500").method).toBe("unknown");
  });
});

describe("支払元の設定", () => {
  let t: TestDb;
  beforeEach(() => {
    t = installTestDb();
  });
  afterEach(() => t.close());

  it("選ぶまでは、すべて現金 (これまでと同じ)", async () => {
    const loaded = await loadPaymentSource();
    expect(loaded.configured).toBe(false);
    expect(loaded.settings).toEqual(DEFAULT_PAYMENT_SOURCE);
    expect(presetOf(loaded.settings)).toBe("cash");
    const r = await resolvePaymentForText("合計 ¥3,300\nクレジット ¥3,300");
    expect(r.method).toBe("card");
    expect(r.account).toEqual({ code: "100", name: "現金" });
    // 読めたのに現金になる理由を、画面で説明できるように
    expect(r.configured).toBe(false);
  });

  it("保存した設定で、支払方法ごとの貸方が決まる", async () => {
    await savePaymentSource({ cash: "100", card: "210", emoney: "290", unknown: "100" });
    const loaded = await loadPaymentSource();
    expect(loaded.configured).toBe(true);
    expect(presetOf(loaded.settings)).toBe("custom");
    expect(await resolvePaymentForText("クレジット ¥3,300")).toMatchObject({
      account: { code: "210", name: "未払金" },
      configured: true,
    });
    expect((await resolvePaymentForText("PayPay支払 ¥980")).account).toEqual({ code: "290", name: "事業主借" });
    expect((await resolvePaymentForText("お預り ¥1,000\nお釣り ¥20")).account).toEqual({ code: "100", name: "現金" });
    expect((await resolvePaymentForText("合計 ¥1,000")).account).toEqual({ code: "100", name: "現金" });
  });

  it("「すべて事業主借」は 1 つの選び方として見分けられる", async () => {
    await savePaymentSource(uniformPaymentSource("290"));
    const { settings } = await loadPaymentSource();
    expect(presetOf(settings)).toBe("owner");
    expect(paymentAccountFor(settings, "unknown")).toEqual({ code: "290", name: "事業主借" });
  });

  it("選べない科目・壊れた値は現金に戻す", async () => {
    expect(normalizePaymentSource({ cash: "605", card: 210, emoney: "290" })).toEqual({
      cash: "100",
      card: "100",
      emoney: "290",
      unknown: "100",
    });
    t.raw
      .prepare("INSERT INTO app_settings (id, value, updated_at) VALUES ('payment_source', '{壊れた JSON', '')")
      .run();
    const loaded = await loadPaymentSource();
    expect(loaded.configured).toBe(false);
    expect(loaded.settings).toEqual(DEFAULT_PAYMENT_SOURCE);
  });
});

describe("登録済みの領収書を、支払方法ごとにまとめる", () => {
  let t: TestDb;
  beforeEach(() => {
    t = installTestDb();
  });
  afterEach(() => t.close());

  const YEAR = { from: "2026-01-01", to: "2026-12-31" };

  /** 領収書つきの仕訳 (借方: 消耗品費 / 貸方: credit の科目)。 */
  function addReceiptJournal(seed: {
    id: string;
    date: string;
    vendor: string;
    amount: number;
    ocrText: string | null;
    credit?: [string, string];
    photoText?: string;
  }) {
    const [code, name] = seed.credit ?? ["100", "現金"];
    t.raw
      .prepare(
        "INSERT INTO receipts (id, image_url, ocr_text, vendor_name, amount, date, account_code, account_name, status) VALUES (?, ?, ?, ?, ?, ?, '605', '消耗品費', 'confirmed')",
      )
      .run(`r-${seed.id}`, `file:///tmp/${seed.id}.jpg`, seed.ocrText, seed.vendor, seed.amount, seed.date);
    t.raw
      .prepare("INSERT INTO journals (id, date, description, receipt_id) VALUES (?, ?, ?, ?)")
      .run(seed.id, seed.date, `${seed.vendor} - 消耗品費`, `r-${seed.id}`);
    const line = t.raw.prepare(
      "INSERT INTO journal_lines (id, journal_id, account_code, account_name, debit_amount, credit_amount, tax_code, tax_amount) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    );
    line.run(`${seed.id}-d`, seed.id, "605", "消耗品費", seed.amount, 0, "P10", Math.floor((seed.amount * 10) / 110));
    line.run(`${seed.id}-c`, seed.id, code, name, 0, seed.amount, "OUT", 0);
    if (seed.photoText) {
      t.raw
        .prepare(
          "INSERT INTO photo_inbox (id, source_asset_id, taken_at, file_path, ocr_text, state, imported_receipt_id) VALUES (?, ?, ?, ?, ?, 'imported', ?)",
        )
        .run(`p-${seed.id}`, `asset-${seed.id}`, `${seed.date}T12:00:00`, `/tmp/${seed.id}.jpg`, seed.photoText, `r-${seed.id}`);
    }
  }

  const creditOf = (id: string) =>
    t.all<{ account_code: string; account_name: string; tax_code: string; tax_amount: number }>(
      "SELECT account_code, account_name, tax_code, tax_amount FROM journal_lines WHERE id = ?",
      `${id}-c`,
    )[0];

  it("読み取れた支払方法 × いまの貸方でまとまる (現金 → カード → 電子マネー → 読み取れない の順)", async () => {
    addReceiptJournal({ id: "j1", date: "2026-03-01", vendor: "架空書店", amount: 3300, ocrText: "クレジット ¥3,300" });
    addReceiptJournal({ id: "j2", date: "2026-03-05", vendor: "架空文具", amount: 1100, ocrText: "クレジット ¥1,100" });
    addReceiptJournal({ id: "j3", date: "2026-04-02", vendor: "架空マート", amount: 550, ocrText: "お預り ¥1,000\nお釣り ¥450" });
    addReceiptJournal({ id: "j4", date: "2026-04-10", vendor: "架空商店", amount: 880, ocrText: "合計 ¥880" });
    addReceiptJournal({ id: "j5", date: "2026-05-01", vendor: "架空鉄道", amount: 200, ocrText: "交通系IC ¥200" });
    // 前の年・領収書の無い仕訳は対象外
    addReceiptJournal({ id: "old", date: "2025-12-31", vendor: "架空書店", amount: 999, ocrText: "クレジット ¥999" });
    t.raw.prepare("INSERT INTO journals (id, date, description) VALUES ('manual', '2026-06-01', '手入力')").run();
    t.raw
      .prepare(
        "INSERT INTO journal_lines (id, journal_id, account_code, account_name, debit_amount, credit_amount, tax_code) VALUES ('m-c', 'manual', '100', '現金', 0, 500, 'OUT')",
      )
      .run();

    const { groups, source } = await listPaymentGroups(YEAR);
    expect(source.configured).toBe(false);
    expect(groups.map((g) => [g.method, g.accountCode, g.journalCount, g.amount])).toEqual([
      ["cash", "100", 1, 550],
      ["card", "100", 2, 4400],
      ["emoney", "100", 1, 200],
      ["unknown", "100", 1, 880],
    ]);
    const card = groups[1];
    expect(card.lines.map((l) => l.lineId)).toEqual(["j1-c", "j2-c"]);
    expect(card.lines[0]).toMatchObject({ journalId: "j1", receiptId: "r-j1", evidence: "クレジット ¥3,300", amount: 3300 });
    expect(card.firstDate).toBe("2026-03-01");
    expect(card.lastDate).toBe("2026-03-05");
    // 設定を選ぶ前は、どれも「現金」が設定どおり
    expect(groups.every((g) => g.expected.code === "100")).toBe(true);
  });

  it("設定を選ぶと、設定どおりの科目 (expected) が変わる", async () => {
    addReceiptJournal({ id: "j1", date: "2026-03-01", vendor: "架空書店", amount: 3300, ocrText: "クレジット ¥3,300" });
    addReceiptJournal({ id: "j3", date: "2026-04-02", vendor: "架空マート", amount: 550, ocrText: "お釣り ¥450" });
    await savePaymentSource({ cash: "100", card: "210", emoney: "290", unknown: "290" });
    const { groups } = await listPaymentGroups(YEAR);
    expect(groups.map((g) => [g.method, g.accountName, g.expected.name])).toEqual([
      ["cash", "現金", "現金"],
      ["card", "現金", "未払金"],
    ]);
  });

  it("AI の書き起こしに支払いの行が無くても、端末内 OCR の全文から読む", async () => {
    addReceiptJournal({
      id: "j1",
      date: "2026-03-01",
      vendor: "架空書店",
      amount: 3300,
      ocrText: "架空書店\n合計 ¥3,300",
      photoText: "架空書店\n合計 ¥3,300\nクレジット ¥3,300",
    });
    const { groups } = await listPaymentGroups(YEAR);
    expect(groups.map((g) => g.method)).toEqual(["card"]);
  });

  it("他社ソフトの証憑を取り込んだ領収書の仕訳は出さない", async () => {
    addReceiptJournal({
      id: "zip",
      date: "2026-03-01",
      vendor: "架空書店",
      amount: 3300,
      ocrText: "[freee_file_no:123]\n(ZIP取込: 123.pdf)",
      credit: ["210", "未払金"],
    });
    expect((await listPaymentGroups(YEAR)).groups).toEqual([]);
  });

  it("貸方が売上などの行は出さない (お金の出どころだけ)", async () => {
    addReceiptJournal({ id: "j1", date: "2026-03-01", vendor: "架空書店", amount: 3300, ocrText: null, credit: ["400", "売上高"] });
    expect((await listPaymentGroups(YEAR)).groups).toEqual([]);
  });

  it("貸方を付け替えても、摘要・領収書の科目・税区分は変わらず、取り消すと元に戻る", async () => {
    addReceiptJournal({ id: "j1", date: "2026-03-01", vendor: "架空書店", amount: 3300, ocrText: "クレジット ¥3,300" });
    addReceiptJournal({ id: "j2", date: "2026-03-05", vendor: "架空文具", amount: 1100, ocrText: "クレジット ¥1,100" });
    const before = t.all("SELECT * FROM journal_lines ORDER BY id");

    const card = (await listPaymentGroups(YEAR)).groups[0];
    const result = await reassignLines({ lineIds: card.lines.map((l) => l.lineId), toCode: "210" });
    expect(result).toMatchObject({ lines: 2, taxChanged: 0, toName: "未払金" });
    expect(creditOf("j1")).toEqual({ account_code: "210", account_name: "未払金", tax_code: "OUT", tax_amount: 0 });
    expect(t.scalar("SELECT description FROM journals WHERE id = 'j1'")).toBe("架空書店 - 消耗品費");
    expect(t.scalar("SELECT account_code FROM receipts WHERE id = 'r-j1'")).toBe("605");
    // 借方 (経費) の行は触らない
    expect(t.scalar("SELECT account_code FROM journal_lines WHERE id = 'j1-d'")).toBe("605");

    const after = (await listPaymentGroups(YEAR)).groups;
    expect(after.map((g) => [g.method, g.accountCode, g.journalCount])).toEqual([["card", "210", 2]]);

    expect((await getLastReassign())?.toName).toBe("未払金");
    expect(await undoLastReassign()).toEqual({ lines: 2, partners: 0, links: 0, restoredJournals: 0 });
    expect(t.all("SELECT * FROM journal_lines ORDER BY id")).toEqual(before);
  });

  it("支払元を選んでいない間だけ、領収書の仕訳の件数を案内用に返す", async () => {
    expect(await countReceiptJournalsWithoutPaymentChoice()).toBe(0);
    addReceiptJournal({ id: "j1", date: "2026-03-01", vendor: "架空書店", amount: 3300, ocrText: null });
    addReceiptJournal({ id: "j2", date: "2026-03-05", vendor: "架空文具", amount: 1100, ocrText: null });
    expect(await countReceiptJournalsWithoutPaymentChoice()).toBe(2);
    await savePaymentSource(uniformPaymentSource("100"));
    expect(await countReceiptJournalsWithoutPaymentChoice()).toBe(0);
  });
});
