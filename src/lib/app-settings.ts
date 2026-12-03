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

export async function setSetting(id: string, value: string): Promise<void> {
  const updated_at = new Date().toISOString();
  const { data } = await db.from("app_settings").select("id").eq("id", id).single();
  const { error } = data
    ? await db.from("app_settings").update({ value, updated_at }).eq("id", id)
    : await db.from("app_settings").insert({ id, value, updated_at });
  if (error) throw error;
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
