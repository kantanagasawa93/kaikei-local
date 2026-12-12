/**
 * TaxpayerInfo を app_settings テーブルに永続化するラッパ。
 *
 * 保存形式: id = "taxpayer_info", value = JSON 文字列化した TaxpayerInfo
 *
 * 利用者識別番号を含むため、バックアップ範囲 (kaikei.db) には入るが、
 * ネットワーク送信はしない (ローカルのみ)。
 */

import type { TaxpayerInfo } from "./types";

const STORAGE_KEY = "taxpayer_info";

/**
 * TaxpayerInfo を読み出す。未登録なら null。
 */
export async function loadTaxpayerInfo(): Promise<TaxpayerInfo | null> {
  const { db } = await import("@/lib/localDb");
  const { data } = await db
    .from("app_settings")
    .select("value")
    .eq("id", STORAGE_KEY)
    .single();
  const raw = (data as { value?: string } | null)?.value;
  if (!raw) return null;
  try {
    return JSON.parse(raw) as TaxpayerInfo;
  } catch {
    return null;
  }
}

/**
 * TaxpayerInfo を保存。既存行があれば update、無ければ insert。
 */
export async function saveTaxpayerInfo(info: TaxpayerInfo): Promise<void> {
  const { db } = await import("@/lib/localDb");
  const value = JSON.stringify(info);
  const { data: existing } = await db
    .from("app_settings")
    .select("id")
    .eq("id", STORAGE_KEY)
    .single();
  if (existing) {
    await db
      .from("app_settings")
      .update({ value, updated_at: new Date().toISOString() })
      .eq("id", STORAGE_KEY);
  } else {
    await db
      .from("app_settings")
      .insert({
        id: STORAGE_KEY,
        value,
        updated_at: new Date().toISOString(),
      });
  }
}

/**
 * 空の TaxpayerInfo テンプレート。新規入力フォームの初期値に使う。
 */
export function emptyTaxpayerInfo(): TaxpayerInfo {
  return {
    zeimusho_cd: "",
    zeimusho_nm: "",
    name: "",
    name_kana: "",
    birthday_wareki: { era: "昭和", yy: 60, mm: 1, dd: 1 },
    postal_code: "",
    address: "",
    phone: "",
    riyosha_shikibetsu_bango: "",
  };
}

// ──────────────────────────────────────────────────────────
// 予定納税額 (年分ごと)
// ──────────────────────────────────────────────────────────

/**
 * 予定納税額 (第 1 期分・第 2 期分)。税務署から通知された額を、年分ごとに持つ。
 * 申告書 第一表の「予定納税額 (第 1 期分・第 2 期分)」(ABB00730) には、2 つの合計を書く。
 */
export interface YoteiNouzei {
  /** 第 1 期分 (7 月) */
  dai1ki: number;
  /** 第 2 期分 (11 月) */
  dai2ki: number;
}

export const EMPTY_YOTEI_NOUZEI: YoteiNouzei = { dai1ki: 0, dai2ki: 0 };

/** app_settings の id。年分を含めるので、年分ごとに別の行になる (ほかの年分の値と混ざらない) */
export function yoteiNouzeiSettingId(year: number): string {
  return `etax_yotei_nouzei_${year}`;
}

/** 保存値・入力値を、0 以上の整数 2 つにそろえる (読めない値は 0) */
export function normalizeYoteiNouzei(raw: unknown): YoteiNouzei {
  const amount = (v: unknown): number => {
    const n = Math.floor(Number(v));
    return Number.isFinite(n) && n > 0 ? n : 0;
  };
  const o = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  return { dai1ki: amount(o.dai1ki), dai2ki: amount(o.dai2ki) };
}

/** その年分の予定納税額。保存していない年分は 0。DB を読めなかった時は投げる (0 として申告書を作らない) */
export async function loadYoteiNouzei(year: number): Promise<YoteiNouzei> {
  const { getSettingStrict } = await import("@/lib/app-settings");
  const raw = await getSettingStrict(yoteiNouzeiSettingId(year));
  if (!raw) return { ...EMPTY_YOTEI_NOUZEI };
  try {
    return normalizeYoteiNouzei(JSON.parse(raw));
  } catch {
    return { ...EMPTY_YOTEI_NOUZEI };
  }
}

/** その年分の予定納税額を保存する。保存できなかった時は投げる */
export async function saveYoteiNouzei(year: number, value: YoteiNouzei): Promise<void> {
  const { setSetting } = await import("@/lib/app-settings");
  await setSetting(yoteiNouzeiSettingId(year), JSON.stringify(normalizeYoteiNouzei(value)));
}
