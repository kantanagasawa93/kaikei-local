import { describe, it, expect } from "vitest";
import {
  RECEIPT_ACCOUNT_CHOICES,
  buildReceiptSystemPrompt,
  todayInJapan,
} from "../../api-server/lib/ocr-prompt";
import { classifyAccountCode, resolveAccountByName } from "@/lib/accounts";
import { suggestAccountFromOcr } from "@/lib/ai-ocr";

describe("領収書 OCR のプロンプト (api-server) とアプリの科目表", () => {
  it("AI に選ばせる科目名は、すべてアプリの科目表にある経費の科目", () => {
    expect(RECEIPT_ACCOUNT_CHOICES.length).toBeGreaterThan(10);
    for (const choice of RECEIPT_ACCOUNT_CHOICES) {
      const account = resolveAccountByName(choice.name);
      expect(account, choice.name).toBeTruthy();
      expect(account!.name, "別名ではなく科目表の名前そのもの").toBe(choice.name);
      expect(classifyAccountCode(account!.code), choice.name).toBe("expense");
      // アプリ側がこの答えを受け取れる
      expect(suggestAccountFromOcr(null, [], choice.name)).toMatchObject({ code: account!.code, source: "ai" });
    }
    const names = RECEIPT_ACCOUNT_CHOICES.map((c) => c.name);
    expect(new Set(names).size).toBe(names.length);
  });

  it("配布済みのアプリが読んでいる項目を残したまま、account を足している", () => {
    const prompt = buildReceiptSystemPrompt(new Date("2026-12-03T03:00:00Z"));
    for (const key of ["vendor_name", "amount", "date", "items", "tax_amount", "raw_text", "account"]) {
      expect(prompt, key).toContain(`"${key}"`);
    }
    for (const choice of RECEIPT_ACCOUNT_CHOICES) expect(prompt).toContain(choice.name);
  });

  it("今日の日付と、2 桁の年・和暦の読み方を具体的な数字で伝える", () => {
    const prompt = buildReceiptSystemPrompt(new Date("2026-12-03T03:00:00Z"));
    expect(prompt).toContain("今日は 2026-12-03 です");
    expect(prompt).toContain("26 → 2026 年");
    expect(prompt).toContain("令和8年 = 2026 年");
    // 年が変われば例も変わる (古い年の例を固定で書かない)
    const next = buildReceiptSystemPrompt(new Date("2027-02-01T03:00:00Z"));
    expect(next).toContain("今日は 2027-02-01 です");
    expect(next).toContain("27 → 2027 年");
    expect(next).toContain("令和9年 = 2027 年");
  });

  it("「今日」は日本時間で数える (UTC の 15 時以降は翌日)", () => {
    expect(todayInJapan(new Date("2026-12-02T14:59:59Z"))).toBe("2026-12-02");
    expect(todayInJapan(new Date("2026-12-02T15:00:00Z"))).toBe("2026-12-03");
    expect(todayInJapan(new Date("2026-12-31T15:30:00Z"))).toBe("2027-01-01");
  });
});
