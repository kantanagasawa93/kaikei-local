/**
 * 「取り消す」用の履歴 (app_settings に JSON の配列で持つ。新しい操作が末尾)。
 *
 * localDb にトランザクションは無いので、まとめて書き換える操作は「変更前の値」を先にここへ積み、
 * 途中で失敗した時と、利用者が「取り消す」を押した時に、同じ値から戻す
 * (account-reassign.ts / date-review.ts)。
 *
 * 1 回分しか持たないと、次の操作 (「このままでよい」のような小さなものでも) をした時点で、
 * その前の大きな付け替えが取り消せなくなる。直近の数回分を残し、新しい方から順に 1 回ずつ取り消す。
 * 戻す側は「いまも自分が書いた値のままの行」だけを戻すので、新しい方から順に戻せば、
 * 同じ行を続けて書き換えた操作も正しく巻き戻る。
 */

import { deleteSetting, getSettingStrict, setSetting } from "@/lib/app-settings";

/** 残しておく回数 */
export const UNDO_STACK_DEPTH = 10;
/**
 * 保存する文字数の上限。超える分は古い方から捨てる (いちばん新しい 1 回分は必ず残す)。
 * 1,000 行の付け替え 1 回で 20 万字ほどになる。
 */
export const UNDO_STACK_MAX_CHARS = 3_000_000;

/** 履歴の中の 1 回分を見分ける印 (pushUndo が付ける)。 */
type Stored<T> = T & { undoId?: string };

let sequence = 0;

function parseStack<T>(raw: string | null): Stored<T>[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed.filter((e): e is Stored<T> => !!e && typeof e === "object" && !Array.isArray(e));
    }
    // 1 回分だけをそのまま保存していた形も読む
    if (parsed && typeof parsed === "object") return [parsed as Stored<T>];
  } catch {
    /* 壊れている時は、履歴なしとして扱う */
  }
  return [];
}

async function readStack<T>(key: string): Promise<Stored<T>[]> {
  return parseStack<T>(await getSettingStrict(key));
}

/**
 * いちばん新しい操作として積み、その操作の印 (dropUndo に渡す) を返す。
 * 書き換えを始める前に呼ぶ (途中で落ちても、積んだ値から戻せるように)。
 */
export async function pushUndo<T extends object>(key: string, entry: T): Promise<string> {
  const undoId = `${Date.now().toString(36)}-${(sequence++).toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const stack: Stored<T>[] = [...(await readStack<T>(key)), { ...entry, undoId }].slice(-UNDO_STACK_DEPTH);
  let json = JSON.stringify(stack);
  while (stack.length > 1 && json.length > UNDO_STACK_MAX_CHARS) {
    stack.shift();
    json = JSON.stringify(stack);
  }
  await setSetting(key, json);
  return undoId;
}

/** いちばん新しい操作と、その前に残っている回数。履歴が無ければ null。 */
export async function peekUndo<T extends object>(
  key: string,
): Promise<{ entry: T; undoId: string | null; older: number } | null> {
  const stack = await readStack<T>(key);
  const top = stack[stack.length - 1];
  if (!top) return null;
  return { entry: top, undoId: top.undoId ?? null, older: stack.length - 1 };
}

/**
 * 履歴に残っている操作を、新しい方から順に返す。
 * ふつうは新しい方から 1 回ずつ取り消す (peekUndo)。途中の 1 回分を名指しで戻すのは、戻す側が
 * 「いまも自分が書いた値のままの行」だけを戻すと分かっている時に限る (明細の結び付けを外す時)。
 */
export async function listUndo<T extends object>(key: string): Promise<{ entry: T; undoId: string | null }[]> {
  const stack = await readStack<T>(key);
  return stack.map((e) => ({ entry: e as T, undoId: e.undoId ?? null })).reverse();
}

/**
 * 操作を履歴から外す (取り消し終わった時・失敗して巻き戻し終わった時)。
 * undoId が null の時 (印の無い古い形) は、いちばん新しい 1 回分を外す。
 */
export async function dropUndo(key: string, undoId: string | null): Promise<void> {
  const stack = await readStack<object>(key);
  const next = undoId === null ? stack.slice(0, -1) : stack.filter((e) => e.undoId !== undoId);
  if (next.length === stack.length) return;
  if (next.length === 0) await deleteSetting(key);
  else await setSetting(key, JSON.stringify(next));
}
