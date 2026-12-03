import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { installTestDb, type TestDb } from "@/test-stubs/test-db";
import { checkPartnerCleanup, findOrCreatePartner } from "@/lib/partner-cleanup";

let t: TestDb;
beforeEach(() => {
  t = installTestDb();
});
afterEach(() => t.close());

/** 60 日前に自動で覚えた取引先 (名前だけ) を足す */
function addLearnedPartner(id: string, defaultCode: string | null = null, source: string | null = null) {
  t.raw
    .prepare(
      `INSERT INTO partners (id, name, is_customer, is_vendor, notes, created_at,
                             default_account_code, default_account_source)
       VALUES (?, ?, 0, 1, '[auto-learned] OCR 領収書 で初出 — レビューしてください',
               datetime('now', '-60 days'), ?, ?)`,
    )
    .run(id, `テスト商店 ${id}`, defaultCode, source);
}

describe("checkPartnerCleanup — 使われていない自動学習の取引先", () => {
  it("利用者が領収書の科目を決めた取引先は、仕訳が無くても削除候補にしない", async () => {
    addLearnedPartner("unused"); // 候補
    addLearnedPartner("decided", "610", "user"); // 利用者が科目を決めた → 候補にしない
    addLearnedPartner("guessed", "610", "auto"); // 当て推量の既定は「決めた」うちに入らない → 候補
    addLearnedPartner("used"); // 領収書で使っている → 候補にしない
    t.raw
      .prepare(
        `INSERT INTO receipts (id, image_url, vendor_name, amount, date, status, partner_id)
         VALUES ('r1', 'file:///tmp/r1.jpg', 'テスト商店 used', 1100, '2026-03-09', 'confirmed', 'used')`,
      )
      .run();

    expect(await checkPartnerCleanup()).toEqual({ candidates: 2, ran: true });
    // 1 か月に 1 回だけ
    expect(await checkPartnerCleanup()).toEqual({ candidates: 0, ran: false });
  });

  it("備考を指定して登録した取引先 (帳簿の見直しで科目を決めた店) は、自動学習として数えない", async () => {
    const id = await findOrCreatePartner({
      name: "架空ベーカリー",
      isVendor: true,
      note: "帳簿の見直しで、領収書の科目を決めた取引先",
    });
    expect(id).toBeTruthy();
    expect(t.scalar("SELECT notes FROM partners WHERE id = ?", id)).toBe("帳簿の見直しで、領収書の科目を決めた取引先");
    t.raw.exec("UPDATE partners SET created_at = datetime('now', '-60 days')");

    expect(await checkPartnerCleanup()).toEqual({ candidates: 0, ran: true });
  });

  it("OCR から覚えた取引先には、これまでどおり自動学習の印が付く", async () => {
    const id = await findOrCreatePartner({ name: "テスト商店", isVendor: true, source: "OCR 領収書" });
    expect(t.scalar<string>("SELECT notes FROM partners WHERE id = ?", id)).toContain("[auto-learned]");
  });
});
