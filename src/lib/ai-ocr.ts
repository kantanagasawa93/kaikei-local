/**
 * KAIKEI LOCAL のサーバ経由で Claude AI OCR を呼び出す。
 * ユーザはライセンスキーを入力して、サーバ側で API コスト・制限を管理する。
 */

import {
  classifyAccountCode,
  resolveAccountByName,
  suggestAccountFromReceipt,
} from "@/lib/accounts";
import { extractOcrFields, type PartialOcrFields } from "@/lib/partial-json";
import type { OcrResult, OcrItem } from "@/types";

/**
 * Round 8 ㊕: API レスポンスの items[] を string | {name, price} 混在で受けて
 * OcrItem[] (string | {name, price | null}) に正規化する。
 *
 * - 文字列はそのまま (旧形式)
 * - オブジェクトは name を必須、price を Number() で正規化 (失敗で null)
 * - それ以外は捨てる
 */
function normalizeOcrItems(raw: unknown): OcrItem[] {
  if (!Array.isArray(raw)) return [];
  const out: OcrItem[] = [];
  for (const x of raw) {
    if (typeof x === "string") {
      if (x.trim().length > 0) out.push(x);
    } else if (x && typeof x === "object") {
      const obj = x as Record<string, unknown>;
      const name = typeof obj.name === "string" ? obj.name.trim() : "";
      if (!name) continue;
      const priceRaw = obj.price;
      let price: number | null = null;
      if (typeof priceRaw === "number" && isFinite(priceRaw)) price = priceRaw;
      else if (typeof priceRaw === "string") {
        const n = Number(priceRaw.replace(/[,¥￥\s]/g, ""));
        if (isFinite(n)) price = n;
      }
      out.push({ name, price });
    }
  }
  return out;
}

/**
 * 読み取り結果から科目の候補を作る。
 *   - サーバ (AI) が科目を答えていて、それが経費 (または仕入) の科目ならそれ → "ai"
 *   - 無ければ店名・品目名の辞書 → "keyword"
 *
 * 領収書の本文 (raw_text) は見ない。以前は「店名 + 品目 + 本文」をまとめてキーワードに
 * 当てていたため、本文の定型文 (本日・日本・印紙税申告納付…) で科目が決まっていた。
 * 古いサーバは account を返さないので、その時は辞書だけで決まる。
 */
export function suggestAccountFromOcr(
  vendorName: string | null,
  items: OcrItem[],
  aiAccount: unknown,
): { code: string; name: string; source: "ai" | "keyword" } | null {
  if (typeof aiAccount === "string" && aiAccount.trim()) {
    const resolved = resolveAccountByName(aiAccount);
    const kind = resolved ? classifyAccountCode(resolved.code) : null;
    if (resolved && (kind === "expense" || kind === "cogs")) {
      return { ...resolved, source: "ai" };
    }
  }
  const byKeyword = suggestAccountFromReceipt(vendorName, items);
  return byKeyword ? { ...byKeyword, source: "keyword" } : null;
}

// デフォルトのAPIベース。
// カスタムドメイン api.kaikei-local.com は未登録のため、Vercel の自動 alias を使う。
// 将来カスタムドメインを取った時は app_settings.api_base_override で個別に切替可能。
const DEFAULT_API_BASE = "https://api-server-lac.vercel.app";

async function getApiBase(): Promise<string> {
  try {
    const { db } = await import("@/lib/localDb");
    const { data } = await db
      .from("app_settings")
      .select("value")
      .eq("id", "api_base_override")
      .single();
    const override = (data as { value?: string } | null)?.value;
    if (override) return override;
  } catch {}
  return DEFAULT_API_BASE;
}

/**
 * 利用者の同意なしに画像を外部サーバへ送ろうとした時のエラー。
 * メッセージは classifyOcrError の "consent" バケットに入る文言にしている。
 */
export class AiOcrConsentRequiredError extends Error {
  constructor() {
    super("AI OCR の同意がありません。設定 → AI 読み取りで同意してから実行してください");
    this.name = "AiOcrConsentRequiredError";
  }
}

/**
 * 画像を外部へ送る関数は、必ず最初にこれを通す。
 *
 * 同意の確認は以前、呼び出し側 (各画面) の責任になっていた。そのため画面側の
 * 分岐に 1 つ穴があるだけで (例: 同意ダイアログで「同意しない」を押した直後の
 * 再実行)、同意していない利用者の領収書画像が送信されていた。
 * 送信そのものを行うこの層で止めれば、呼び出し側の実装に関わらず守れる。
 */
export async function assertAiOcrConsent(): Promise<void> {
  if (!(await hasAiOcrConsent())) {
    throw new AiOcrConsentRequiredError();
  }
}

/** "1,280" / "¥1,280" / 1280 → 1280。数値にできなければ null。 */
function toAmount(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? Math.round(v) : null;
  if (typeof v === "string") {
    const cleaned = v.normalize("NFKC").replace(/[,¥円\s]/g, "");
    if (!cleaned) return null;
    const n = Number(cleaned);
    return Number.isFinite(n) ? Math.round(n) : null;
  }
  return null;
}

/**
 * 429 のうち「上流 (Gemini) の当日枠切れ」だけをバナー対象にする。
 * ライセンスの月次上限 (「今月の利用上限…」) まで「本日の枠切れ・16 時に復活」と
 * 案内すると、待っても直らないので区別する。
 */
function isUpstreamDailyQuota(message: string): boolean {
  return !/今月|月次|monthly/i.test(message);
}

/** AI が何も読み取れなかった結果 (空の JSON 等) を「成功」として返さない。 */
function assertOcrHasContent(r: OcrResult): void {
  const hasItems = (r.items ?? []).length > 0;
  if (!r.vendor_name && r.amount == null && !r.date && !hasItems && !r.raw_text) {
    throw new Error("AI が領収書の内容を読み取れませんでした（結果が空でした）");
  }
}

async function afterOcrSuccess(): Promise<void> {
  // 成功 = 枠が復活した証拠なのでバナーをクリア
  try {
    const { clearQuotaExhausted } = await import("./ai-ocr-quota");
    await clearQuotaExhausted();
  } catch {
    /* silent */
  }
  // 使用量モニタにカウント (1 時間 100 件超なら warning フラグ)
  try {
    const { recordOcrCall } = await import("./ai-ocr-usage");
    const { overRate, rateCount } = await recordOcrCall();
    if (overRate) {
      const { toast } = await import("./toast");
      toast.info(`AI OCR 使用ペースが速い: 直近 1 時間で ${rateCount} 回`);
    }
  } catch {
    /* silent */
  }
}

async function throwForFailedResponse(response: Response): Promise<never> {
  const err = await response.json().catch(() => ({ error: "unknown" }));
  const message: string = err.error || `API error (${response.status})`;
  // Round 28: 429 = Gemini Free Tier 上限超過 → app_settings に記録してバナー表示
  if (response.status === 429 && isUpstreamDailyQuota(message)) {
    try {
      const { markQuotaExhausted } = await import("./ai-ocr-quota");
      await markQuotaExhausted();
    } catch {
      /* silent */
    }
  }
  throw new Error(message);
}

/**
 * サーバ経由で OCR 実行
 */
export async function ocrWithClaude(
  imageBase64: string,
  mediaType: string,
  licenseKey: string
): Promise<OcrResult & { usage?: { used: number; limit: number } }> {
  await assertAiOcrConsent();
  const base = await getApiBase();
  const response = await fetch(`${base}/api/ocr`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-License-Key": licenseKey,
    },
    body: JSON.stringify({
      image: imageBase64,
      media_type: mediaType,
    }),
  });

  if (!response.ok) await throwForFailedResponse(response);
  await afterOcrSuccess();

  const json = await response.json();

  // 勘定科目の候補 (AI の答え → 店名・品目名の辞書)
  const items = normalizeOcrItems(json.items);
  const vendorName: string | null = json.vendor_name || null;
  const suggested = suggestAccountFromOcr(vendorName, items, json.account);

  const result = {
    raw_text: json.raw_text || "",
    vendor_name: vendorName,
    amount: toAmount(json.amount),
    date: json.date || null,
    suggested_account_code: suggested?.code || null,
    suggested_account_name: suggested?.name || null,
    suggested_account_source: suggested?.source ?? null,
    items, // Round 7 ㊐ + Round 8 ㊕: 仕訳分割で参照 (price 付き対応)
    usage: json.usage,
  };
  assertOcrHasContent(result);
  return result;
}

/**
 * ストリーミング版 OCR。完了済みフィールドが取れる度に onPartial が呼ばれる。
 * Claude の text_delta を SSE で受け、partial-json で正規表現抽出する。
 *
 * UI 体感: 「保存」を押すまでに金額・店名・日付が見え始めるので、
 * 全部届くのを待たずにユーザがフォーム調整に入れる。
 */
export async function ocrWithClaudeStream(
  imageBase64: string,
  mediaType: string,
  licenseKey: string,
  onPartial?: (partial: PartialOcrFields) => void
): Promise<OcrResult & { usage?: { used: number; limit: number } }> {
  await assertAiOcrConsent();
  const base = await getApiBase();
  const response = await fetch(`${base}/api/ocr?stream=1`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-License-Key": licenseKey,
      Accept: "text/event-stream",
    },
    body: JSON.stringify({
      image: imageBase64,
      media_type: mediaType,
    }),
  });

  if (!response.ok) await throwForFailedResponse(response);
  if (!response.body) {
    throw new Error("ストリーム未対応のレスポンスでした");
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  let accumulated = "";
  let usage: { used: number; limit: number } | undefined;
  let lastEmitted = "";
  let serverError: string | null = null;

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });

    const events = buf.split("\n\n");
    buf = events.pop() || "";

    for (const evt of events) {
      const lines = evt.split("\n");
      const eventType = lines.find((l) => l.startsWith("event:"))?.slice(6).trim();
      const dataLine = lines.find((l) => l.startsWith("data:"))?.slice(5).trim();
      if (!eventType || !dataLine) continue;

      let payload: { text?: string; usage?: { used: number; limit: number }; error?: string } = {};
      try {
        payload = JSON.parse(dataLine);
      } catch {
        continue;
      }

      if (eventType === "chunk" && typeof payload.text === "string") {
        accumulated += payload.text;
        if (onPartial) {
          const partial = extractOcrFields(accumulated);
          const sig = JSON.stringify(partial);
          if (sig !== lastEmitted) {
            lastEmitted = sig;
            onPartial(partial);
          }
        }
      } else if (eventType === "done") {
        usage = payload.usage;
      } else if (eventType === "error") {
        serverError = payload.error || "ストリームでエラーが発生しました";
      }
    }
  }

  if (serverError) throw new Error(serverError);
  await afterOcrSuccess();

  // 蓄積テキストから最終 JSON を抽出
  let finalParsed: Record<string, unknown> = {};
  try {
    const match = accumulated.match(/\{[\s\S]*\}/);
    if (match) finalParsed = JSON.parse(match[0]);
  } catch {
    // パース失敗。partial が取れていれば最低限の result を返す。
  }

  const items = normalizeOcrItems(finalParsed.items);
  const vendorName = (finalParsed.vendor_name as string) || null;
  const suggested = suggestAccountFromOcr(vendorName, items, finalParsed.account);

  const result = {
    raw_text: (finalParsed.raw_text as string) || "",
    vendor_name: vendorName,
    amount: toAmount(finalParsed.amount),
    date: (finalParsed.date as string) || null,
    suggested_account_code: suggested?.code || null,
    suggested_account_name: suggested?.name || null,
    suggested_account_source: suggested?.source ?? null,
    items, // Round 7 ㊐ + Round 8 ㊕
    usage,
  };
  // 途中で切れた JSON などで何も取れていない時は「成功」にしない
  // (呼び出し側が非ストリーミングに切り替えて取り直せるようにする)
  assertOcrHasContent(result);
  return result;
}

/**
 * ライセンスキー検証
 */
export async function verifyLicense(licenseKey: string): Promise<{
  valid: boolean;
  status?: string;
  plan?: string;
  expires_at?: string;
  monthly_limit?: number;
  used_this_month?: number;
  reason?: string;
}> {
  const base = await getApiBase();
  const res = await fetch(`${base}/api/license/verify`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ license_key: licenseKey }),
  });
  if (!res.ok) return { valid: false, reason: "network_error" };
  return res.json();
}

export function fileToBase64(file: File): Promise<{ base64: string; mediaType: string }> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = reader.result as string;
      const [header, base64] = dataUrl.split(",");
      const mediaType = header.match(/data:(.*);/)?.[1] || "image/jpeg";
      resolve({ base64, mediaType });
    };
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

/**
 * ライセンスキーをローカル DB に保存/読み込み
 */
export async function getLicenseKey(): Promise<string | null> {
  try {
    const { db } = await import("@/lib/localDb");
    const { data } = await db
      .from("app_settings")
      .select("value")
      .eq("id", "license_key")
      .single();
    return (data as { value?: string } | null)?.value || null;
  } catch {
    return null;
  }
}

export async function saveLicenseKey(key: string): Promise<void> {
  const { db } = await import("@/lib/localDb");
  const { data: existing } = await db
    .from("app_settings")
    .select("id")
    .eq("id", "license_key")
    .single();
  if (existing) {
    await db
      .from("app_settings")
      .update({ value: key, updated_at: new Date().toISOString() })
      .eq("id", "license_key");
  } else {
    await db.from("app_settings").insert({
      id: "license_key",
      value: key,
      updated_at: new Date().toISOString(),
    });
  }
}

// 後方互換: 既存コードが getApiKey を参照している
export const getApiKey = getLicenseKey;
export const saveApiKey = saveLicenseKey;

/**
 * API サーバーが生きているか確認する。
 * 未デプロイだと AI OCR/ライセンス系機能が全滅するので、UI で
 * 「有料プラン準備中」と表示するために使う。
 *
 * 判定:
 *   - 保存済みライセンスキーがあれば /api/license/verify をそのキーで叩く
 *     → valid なら生存、status < 500 でも (4xx = キー無効だがサーバーは生きている) 生存
 *   - キー未保存なら /api/ocr に空ボディ POST → 401 (= 認証必須だがサーバー稼働中) が返れば生存
 *   - fetch が throw (DNS 失敗 / timeout / 接続拒否) した時だけ「死亡」
 *
 * 注意: 旧実装は /api/license/verify に "__probe__" を投げていたが、
 * ライセンス基盤 (Upstash) 未整備の現状ではオーナーキー以外は 503 を返すため
 * 「準備中」と誤判定していた。生存判定はオーナーキー or /api/ocr の 401 で行う。
 * 結果は 5分キャッシュ (頻繁に叩かない)。
 */
let _probeCache: { ok: boolean; at: number } | null = null;
const PROBE_TTL_MS = 5 * 60 * 1000;

export async function probeApiServer(): Promise<boolean> {
  const now = Date.now();
  if (_probeCache && now - _probeCache.at < PROBE_TTL_MS) return _probeCache.ok;
  const base = await getApiBase();
  let key = "";
  try {
    key = ((await getLicenseKey()) ?? "").trim();
  } catch {
    /* キー取得失敗は無視 → /api/ocr 経路で判定 */
  }
  try {
    // 3秒 timeout
    const controller = new AbortController();
    const t = setTimeout(() => controller.abort(), 3000);
    const res = key
      ? await fetch(`${base}/api/license/verify`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ license_key: key }),
          signal: controller.signal,
        })
      : await fetch(`${base}/api/ocr`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "{}",
          signal: controller.signal,
        });
    clearTimeout(t);
    // 401/403/400 等 4xx でもサーバー生存。5xx (= function クラッシュ / gateway 不調) のみ「死亡」
    const ok = res.status < 500;
    _probeCache = { ok, at: now };
    return ok;
  } catch {
    _probeCache = { ok: false, at: now };
    return false;
  }
}

// ──────────────────────────────────────────────────────────
// AI OCR データ送信同意フラグ
// ──────────────────────────────────────────────────────────
//
// 領収書画像を外部サーバー (kaikei の AI OCR API 経由 Gemini Vision) に送信するため、
// 初回に明示同意を取得する。app_settings.id="ai_ocr_consent" に "1" / "0" で保持。

const CONSENT_KEY = "ai_ocr_consent";

export async function hasAiOcrConsent(): Promise<boolean> {
  try {
    const { db } = await import("@/lib/localDb");
    const { data } = await db
      .from("app_settings")
      .select("value")
      .eq("id", CONSENT_KEY)
      .single();
    return (data as { value?: string } | null)?.value === "1";
  } catch {
    return false;
  }
}

export async function setAiOcrConsent(consented: boolean): Promise<void> {
  const { db } = await import("@/lib/localDb");
  const value = consented ? "1" : "0";
  const { data: existing } = await db
    .from("app_settings")
    .select("id")
    .eq("id", CONSENT_KEY)
    .single();
  if (existing) {
    await db
      .from("app_settings")
      .update({ value, updated_at: new Date().toISOString() })
      .eq("id", CONSENT_KEY);
  } else {
    await db.from("app_settings").insert({
      id: CONSENT_KEY,
      value,
      updated_at: new Date().toISOString(),
    });
  }
}
