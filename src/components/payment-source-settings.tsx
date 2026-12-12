"use client";

/**
 * 領収書の支払元 (仕訳の貸方) の設定。設定画面と「帳簿の見直し → 支払元」の両方に置く。
 *
 * 選び方は 3 つ:
 *   - 事業用の現金で払う (すべて現金 = これまでと同じ)
 *   - 個人のお金で立て替える (すべて事業主借)
 *   - 支払方法ごとに決める (現金 / カード / 電子マネー・QR / 読み取れない)
 * 選ぶとすぐ保存する。変わるのはこれから登録する領収書だけで、登録済みの仕訳は
 * 「帳簿の見直し → 支払元」で利用者が付け替える。
 */

import { useCallback, useEffect, useState } from "react";
import {
  DEFAULT_PAYMENT_ACCOUNT_CODE,
  OWNER_PAYMENT_ACCOUNT_CODE,
  PAYMENT_METHODS,
  PAYMENT_SOURCE_CHOICES,
  loadPaymentSource,
  presetOf,
  savePaymentSource,
  uniformPaymentSource,
  type DetectedPayment,
  type LoadedPaymentSource,
  type PaymentSourcePreset,
  type PaymentSourceSettings as Settings,
} from "@/lib/payment-source";
import { toast } from "@/lib/toast";

const METHOD_ROW_LABEL: Record<DetectedPayment, string> = {
  cash: "現金で払った領収書",
  card: "クレジットカードで払った領収書",
  emoney: "電子マネー・QR 決済で払った領収書",
  unknown: "支払方法が読み取れない領収書",
};

const nativeSelect =
  "h-8 rounded-lg border border-input bg-transparent px-2 text-sm outline-none focus-visible:border-ring dark:bg-input/30";

export function PaymentSourceSettings({
  onSaved,
  inReview = false,
}: {
  /** 保存した後に呼ばれる (一覧の「設定どおり」の表示を更新する用) */
  onSaved?: () => void;
  /** 「帳簿の見直し → 支払元」の中に置いている (登録済みの仕訳の一覧が、すぐ下にある) */
  inReview?: boolean;
}) {
  const [loaded, setLoaded] = useState<LoadedPaymentSource | null>(null);
  /** 「支払方法ごとに決める」を開いている (どれも同じ科目のままでも、選択欄を出しておく) */
  const [customOpen, setCustomOpen] = useState(false);
  const [saving, setSaving] = useState(false);

  const reload = useCallback(async () => {
    setLoaded(await loadPaymentSource());
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  async function save(next: Settings, message: string) {
    if (saving) return;
    setSaving(true);
    try {
      await savePaymentSource(next);
      await reload();
      toast.success(message);
      onSaved?.();
    } catch (e) {
      toast.error(`保存できませんでした: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setSaving(false);
    }
  }

  if (!loaded) return <p className="text-sm text-muted-foreground">読み込み中…</p>;

  const { settings, configured } = loaded;
  const preset: PaymentSourcePreset | null = customOpen ? "custom" : configured ? presetOf(settings) : null;

  const options: { value: PaymentSourcePreset; title: string; detail: string }[] = [
    {
      value: "cash",
      title: "事業用の現金で払う",
      detail: "すべて「現金」にします (これまでと同じ)。事業用の現金を分けて持っている人向け。",
    },
    {
      value: "owner",
      title: "個人のお金で立て替える",
      detail: "すべて「事業主借」にします。個人の財布・個人のカードで払っている人向け。",
    },
    {
      value: "custom",
      title: "支払方法ごとに決める",
      detail: "現金・カード・電子マネーで、支払元を分けます。事業用のカードや口座がある人向け。",
    },
  ];

  function choose(value: PaymentSourcePreset) {
    if (value === "custom") {
      setCustomOpen(true);
      // まだ選んでいない時は、いまの動き (すべて現金) を「選んだ」ことにして保存する
      if (!configured) void save(settings, "支払方法ごとに決めます (下で科目を選んでください)");
      return;
    }
    setCustomOpen(false);
    const code = value === "owner" ? OWNER_PAYMENT_ACCOUNT_CODE : DEFAULT_PAYMENT_ACCOUNT_CODE;
    void save(
      uniformPaymentSource(code),
      value === "owner"
        ? "これから登録する領収書の支払元を「事業主借」にします"
        : "これから登録する領収書の支払元を「現金」にします",
    );
  }

  return (
    <div className="space-y-3">
      {!configured && (
        <p className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">
          まだ選んでいません。いまは、どの領収書も「現金」で払ったことになります。
        </p>
      )}
      <div className="space-y-2" role="radiogroup" aria-label="領収書の支払元">
        {options.map((o) => (
          <label key={o.value} className="flex cursor-pointer items-start gap-2 text-sm">
            <input
              type="radio"
              name="payment-source-preset"
              className="mt-1 h-4 w-4"
              checked={preset === o.value}
              disabled={saving}
              onChange={() => choose(o.value)}
            />
            <span>
              <span className="font-medium">{o.title}</span>
              <span className="block text-xs text-muted-foreground">{o.detail}</span>
            </span>
          </label>
        ))}
      </div>

      {preset === "custom" && (
        <div className="space-y-2 rounded-lg border border-border bg-muted/30 p-3">
          {PAYMENT_METHODS.map((m) => (
            <div key={m} className="flex flex-wrap items-center gap-2 text-sm">
              <label htmlFor={`payment-source-${m}`} className="w-64 shrink-0">
                {METHOD_ROW_LABEL[m]}
              </label>
              <select
                id={`payment-source-${m}`}
                className={nativeSelect}
                value={settings[m]}
                disabled={saving}
                onChange={(e) => {
                  const name = PAYMENT_SOURCE_CHOICES.find((c) => c.code === e.target.value)?.name ?? "";
                  void save({ ...settings, [m]: e.target.value }, `「${METHOD_ROW_LABEL[m]}」の支払元を「${name}」にしました`);
                }}
              >
                {PAYMENT_SOURCE_CHOICES.map((c) => (
                  <option key={c.code} value={c.code}>
                    {c.name}（{c.hint}）
                  </option>
                ))}
              </select>
            </div>
          ))}
          <p className="text-xs text-muted-foreground">
            支払方法は、領収書の「クレジット」「お預り」「交通系 IC」などの印字から読み取ります。
          </p>
        </div>
      )}

      <p className="text-xs text-muted-foreground">
        ここで変わるのは、これから登録する領収書です。登録済みの仕訳は、
        {inReview ? "下の一覧で" : "「帳簿の見直し → 支払元」で"}まとめて付け替えられます。
      </p>
    </div>
  );
}
