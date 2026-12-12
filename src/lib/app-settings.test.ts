import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { installTestDb, type TestDb } from "@/test-stubs/test-db";
import { getSettingStrict, setSetting } from "@/lib/app-settings";

let t: TestDb;
beforeEach(() => {
  t = installTestDb();
});
afterEach(() => t.close());

describe("app-settings — setSetting", () => {
  it("まだ無い設定を同時に 2 回保存しても失敗しない (入力欄を離れた直後にボタンを押した時)", async () => {
    // 両方が「まだ無い」と読んでから書くので、後の方の insert は UNIQUE で失敗していた
    // (localDb は失敗を画面にも出すので、失敗してから直すのではなく、失敗させない)
    const dbErrors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await expect(
        Promise.all([setSetting("race_test", "first"), setSetting("race_test", "second")]),
      ).resolves.toBeDefined();
      expect(dbErrors).not.toHaveBeenCalled();
    } finally {
      dbErrors.mockRestore();
    }
    // 呼んだ順に書くので、後に呼んだ方が残る
    expect(await getSettingStrict("race_test")).toBe("second");
  });

  it("1 回目の書き込みが失敗しても、続く書き込みは行う", async () => {
    const dbErrors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      t.raw.exec("CREATE TRIGGER block_once BEFORE INSERT ON app_settings WHEN NEW.value = 'bad' BEGIN SELECT RAISE(ABORT, 'blocked'); END;");
      const results = await Promise.allSettled([setSetting("chain_test", "bad"), setSetting("chain_test", "good")]);
      expect(results.map((r) => r.status)).toEqual(["rejected", "fulfilled"]);
    } finally {
      dbErrors.mockRestore();
    }
    expect(await getSettingStrict("chain_test")).toBe("good");
  });

  it("ある設定は書き換える", async () => {
    await setSetting("plain_test", "a");
    await setSetting("plain_test", "b");
    expect(await getSettingStrict("plain_test")).toBe("b");
  });
});
