/**
 * app_settings (id → value の文字列) の読み書き。
 *
 * localDb は失敗しても例外を投げず { error } を返すだけなので、書き込みは必ず error を見る。
 * 読み込みは「無い」と「読めない」を区別せず null を返す (設定が読めない時は既定値で動く)。
 */
import { db } from "@/lib/localDb";

export async function getSetting(id: string): Promise<string | null> {
  try {
    const { data, error } = await db.from("app_settings").select("value").eq("id", id).single();
    if (error) return null;
    return (data as { value?: string | null } | null)?.value ?? null;
  } catch {
    return null;
  }
}

/**
 * 「読んで → 足して → 書き戻す」設定用の読み込み。読めなかった時は投げる。
 *
 * getSetting は読めない時も null を返すので、その結果に足して書き戻すと、
 * 読めなかっただけの中身 (それまでの履歴・「このままでよい」の一覧) を空で上書きしてしまう。
 */
export async function getSettingStrict(id: string): Promise<string | null> {
  const { data, error } = await db.from("app_settings").select("value").eq("id", id).single();
  if (error) throw error;
  return (data as { value?: string | null } | null)?.value ?? null;
}

/** 設定ごとの書き込みの列 (同じ設定への書き込みを、呼ばれた順に 1 つずつ行う) */
const pendingWrites = new Map<string, Promise<void>>();

/**
 * 設定を保存する。
 *
 * 「読んで、無ければ insert・あれば update」なので、まだ無い設定を同時に 2 回保存すると (入力欄を離れた時の
 * 保存と、続けて押したボタンの保存)、両方が「まだ無い」と読んで insert し、後の方が UNIQUE で失敗する。
 * localDb は失敗を画面にも出す (「同じデータが既に登録されています」) ので、同じ設定への書き込みは順番に行う。
 */
export async function setSetting(id: string, value: string): Promise<void> {
  const previous = pendingWrites.get(id) ?? Promise.resolve();
  const write = previous.catch(() => undefined).then(() => writeSetting(id, value));
  pendingWrites.set(id, write);
  try {
    await write;
  } finally {
    if (pendingWrites.get(id) === write) pendingWrites.delete(id);
  }
}

async function writeSetting(id: string, value: string): Promise<void> {
  const updated_at = new Date().toISOString();
  const { data } = await db.from("app_settings").select("id").eq("id", id).single();
  if (data) {
    const { error } = await db.from("app_settings").update({ value, updated_at }).eq("id", id);
    if (error) throw error;
    return;
  }
  const { error } = await db.from("app_settings").insert({ id, value, updated_at });
  if (!error) return;
  // この画面の外 (ヘッドレスのスキャナなど) が先に入れていた時は、その行を書き換える
  const { data: existing } = await db.from("app_settings").select("id").eq("id", id).single();
  if (!existing) throw error;
  const { error: updateError } = await db.from("app_settings").update({ value, updated_at }).eq("id", id);
  if (updateError) throw updateError;
}

export async function deleteSetting(id: string): Promise<void> {
  const { error } = await db.from("app_settings").delete().eq("id", id);
  if (error) throw error;
}

/** JSON で保存した設定を読む。壊れている・無い時は fallback。 */
export async function getJsonSetting<T>(id: string, fallback: T): Promise<T> {
  const raw = await getSetting(id);
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}
