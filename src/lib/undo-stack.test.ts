import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { installTestDb, type TestDb } from "@/test-stubs/test-db";
import { getSetting, getSettingStrict, setSetting } from "@/lib/app-settings";
import { UNDO_STACK_DEPTH, UNDO_STACK_MAX_CHARS, dropUndo, peekUndo, pushUndo } from "@/lib/undo-stack";

let t: TestDb;
beforeEach(() => {
  t = installTestDb();
});
afterEach(() => t.close());

const KEY = "test_undo";
interface Entry {
  n: number;
  pad?: string;
}

describe("undo-stack — 「取り消す」用の履歴", () => {
  it("積んだ順の逆 (新しい方) から取り出せる", async () => {
    expect(await peekUndo<Entry>(KEY)).toBeNull();
    const a = await pushUndo<Entry>(KEY, { n: 1 });
    const b = await pushUndo<Entry>(KEY, { n: 2 });
    expect(a).not.toBe(b);

    let top = await peekUndo<Entry>(KEY);
    expect(top).toMatchObject({ entry: { n: 2 }, undoId: b, older: 1 });
    await dropUndo(KEY, b);

    top = await peekUndo<Entry>(KEY);
    expect(top).toMatchObject({ entry: { n: 1 }, undoId: a, older: 0 });
    await dropUndo(KEY, a);

    expect(await peekUndo<Entry>(KEY)).toBeNull();
    // 空になったら設定ごと消す
    expect(await getSetting(KEY)).toBeNull();
  });

  it("同じ中身を続けて積んでも、1 回分ずつ外せる", async () => {
    const a = await pushUndo<Entry>(KEY, { n: 1 });
    await pushUndo<Entry>(KEY, { n: 1 });
    await dropUndo(KEY, a);
    expect(await peekUndo<Entry>(KEY)).toMatchObject({ entry: { n: 1 }, older: 0 });
  });

  it("途中の 1 回分 (失敗して巻き戻した操作) だけを外しても、前後は残る", async () => {
    await pushUndo<Entry>(KEY, { n: 1 });
    const failed = await pushUndo<Entry>(KEY, { n: 2 });
    await dropUndo(KEY, failed);
    expect(await peekUndo<Entry>(KEY)).toMatchObject({ entry: { n: 1 }, older: 0 });
    // もう無い印を渡しても何も起きない
    await dropUndo(KEY, failed);
    expect(await peekUndo<Entry>(KEY)).toMatchObject({ entry: { n: 1 }, older: 0 });
  });

  it(`残すのは直近 ${UNDO_STACK_DEPTH} 回分。古い方から捨てる`, async () => {
    for (let n = 1; n <= UNDO_STACK_DEPTH + 3; n++) await pushUndo<Entry>(KEY, { n });
    const top = await peekUndo<Entry>(KEY);
    expect(top).toMatchObject({ entry: { n: UNDO_STACK_DEPTH + 3 }, older: UNDO_STACK_DEPTH - 1 });
    const stored = JSON.parse((await getSetting(KEY)) as string) as Entry[];
    expect(stored.map((e) => e.n)[0]).toBe(4);
  });

  it("大きくなりすぎる時は古い方から捨てる。いちばん新しい 1 回分は必ず残す", async () => {
    const pad = "x".repeat(Math.floor(UNDO_STACK_MAX_CHARS * 0.6));
    await pushUndo<Entry>(KEY, { n: 1, pad });
    await pushUndo<Entry>(KEY, { n: 2, pad });
    expect(await peekUndo<Entry>(KEY)).toMatchObject({ entry: { n: 2 }, older: 0 });
    // 1 回分だけで上限を超えていても、その 1 回分は残す
    await pushUndo<Entry>(KEY, { n: 3, pad: pad + pad });
    expect(await peekUndo<Entry>(KEY)).toMatchObject({ entry: { n: 3 }, older: 0 });
  });

  it("1 回分だけをそのまま保存していた形も読める (印が無いので、いちばん新しいものとして外す)", async () => {
    await setSetting(KEY, JSON.stringify({ n: 7 }));
    const top = await peekUndo<Entry>(KEY);
    expect(top).toMatchObject({ entry: { n: 7 }, undoId: null, older: 0 });
    await dropUndo(KEY, top?.undoId ?? null);
    expect(await peekUndo<Entry>(KEY)).toBeNull();
  });

  it("壊れた中身は、履歴なしとして扱う", async () => {
    await setSetting(KEY, "{こわれた");
    expect(await peekUndo<Entry>(KEY)).toBeNull();
    await pushUndo<Entry>(KEY, { n: 1 });
    expect(await peekUndo<Entry>(KEY)).toMatchObject({ entry: { n: 1 }, older: 0 });
  });

  it("履歴が読めない時は積まずに投げる (読めなかっただけの履歴を、空で上書きしない)", async () => {
    await pushUndo<Entry>(KEY, { n: 1 });
    t.raw.exec("ALTER TABLE app_settings RENAME TO app_settings_hidden");
    await expect(getSettingStrict(KEY)).rejects.toThrow();
    await expect(pushUndo<Entry>(KEY, { n: 2 })).rejects.toThrow();
    // 読めない時でも、ふつうの読み込みは「無い」として返す (既定値で動くため)
    expect(await getSetting(KEY)).toBeNull();
    t.raw.exec("ALTER TABLE app_settings_hidden RENAME TO app_settings");
    expect(await peekUndo<Entry>(KEY)).toMatchObject({ entry: { n: 1 }, older: 0 });
  });
});
