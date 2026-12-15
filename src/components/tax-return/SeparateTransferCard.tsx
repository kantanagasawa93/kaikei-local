"use client";

/**
 * 確定申告ページの「土地・建物の譲渡 (分離課税)」: この年に手放した土地・建物 (固定資産台帳の「手放す」から) ごとに、
 * 受ける特別控除と所在地を入れる。税額は、ほかの所得と分けて計算する (separate-transfer.ts)。
 *
 * 特別控除を受けるかどうかは利用者が決める (要件に当てはまるかは、このアプリでは判定しない)。
 * 選ぶ欄は、ふつうの <select> (WebKit の自動確認で値を入れられるように)。
 */

import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  SEPARATE_SPECIALS,
  SEPARATE_SPECIAL_ORDER,
  isSeparateSpecialKind,
  separateSpecialUnavailable,
  type SeparateTransferChoice,
  type SeparateTransferChoices,
  type SeparateTransferPart,
} from "@/lib/separate-transfer";

const SELECT_CLASS =
  "h-9 w-full rounded-lg border border-input bg-transparent px-2 text-sm outline-none focus-visible:border-ring " +
  // 選べない時 (損の資産) は、入力欄と同じ薄い見た目にする (WebKit は、枠を付けた select を自分では薄くしない)
  "disabled:cursor-not-allowed disabled:bg-input/50 disabled:opacity-50 dark:bg-input/30";

const yen = (v: number) => `${v.toLocaleString("ja-JP")} 円`;

export interface SeparateTransferCardProps {
  year: number;
  parts: SeparateTransferPart[];
  choices: SeparateTransferChoices;
  onChange: (next: SeparateTransferChoices) => void;
}

export function SeparateTransferCard({ year, parts, choices, onChange }: SeparateTransferCardProps) {
  if (parts.length === 0) return null;
  const set = (id: string, patch: SeparateTransferChoice) => {
    const next = { ...(choices[id] ?? {}), ...patch };
    if (!next.special) delete next.special;
    onChange({ ...choices, [id]: next });
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-lg">土地・建物の譲渡（分離課税）</CardTitle>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        <p className="text-xs text-muted-foreground">
          {year}年に手放した土地・建物です (固定資産台帳の「手放す」から)。ほかの所得と分けて、短期 (譲渡した年の 1 月 1 日で
          5 年以下) は 30%、長期 (5 年超) は 15% で所得税を計算します。特別控除は、要件に当てはまる時だけ選んでください
          (台帳の日付や金額から使えないと分かるものは出しませんが、当てはまるかどうかは、このアプリでは判定しません)。
          所在地は、申告書に書きます。
        </p>
        {parts.map((p) => {
          const id = `separate-${p.id}`;
          const choice = choices[p.id] ?? {};
          // 台帳の種類・日付・金額から、使えないと決まる特別控除は出さない (建物・短期・取得や譲渡の時期・譲渡価額)
          const options = SEPARATE_SPECIAL_ORDER.filter((k) => separateSpecialUnavailable(p, k) === null);
          // 選んであった特別控除が、いまの資産には使えない時 (台帳で日付や種類を直した後) も、選択肢には残して見せる
          const selected = choice.special && !options.includes(choice.special) ? [choice.special, ...options] : options;
          const noGain = p.gain !== null && p.gain <= 0;
          return (
            <div key={p.id} className="space-y-2 rounded-lg border border-border p-3">
              <div className="space-y-0.5">
                <div className="font-medium [overflow-wrap:anywhere]">
                  {p.assetKind}・{p.name}（{p.term === "long" ? "長期譲渡" : "短期譲渡"}）
                </div>
                <div className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
                  取得した日 {p.acquiredAt} ・ 譲渡した日 {p.disposedAt} ・ 譲渡価額 {yen(p.revenue)} ・ 取得費{" "}
                  {p.cost === null ? "(求められません)" : yen(p.cost)} ・ 譲渡費用 {yen(p.expense)}
                  {p.gain === null ? "" : ` ・ 差引金額 ${p.gain < 0 ? `△${yen(-p.gain)}` : yen(p.gain)}`}
                </div>
              </div>
              {p.cost === null ? (
                <p className="text-xs text-amber-800">
                  家事でも使っていた建物で、家事の分の償却費相当額 (耐用年数の 1.5 倍の年数で計算します) を、このアプリでは
                  求められません。この資産は計算に入れません (税額と合計所得金額が変わります。税務署か税理士に確かめてください)。
                </p>
              ) : (
                <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                  <div className="space-y-1">
                    <Label htmlFor={`${id}-special`}>特別控除</Label>
                    <select
                      id={`${id}-special`}
                      className={SELECT_CLASS}
                      value={choice.special ?? ""}
                      disabled={noGain && !choice.special}
                      onChange={(e) => set(p.id, { special: isSeparateSpecialKind(e.target.value) ? e.target.value : undefined })}
                    >
                      <option value="">受けない</option>
                      {selected.map((k) => (
                        <option key={k} value={k}>
                          {SEPARATE_SPECIALS[k].label}
                        </option>
                      ))}
                    </select>
                    {noGain && <p className="text-xs text-muted-foreground">益が出ていないので、特別控除はありません。</p>}
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor={`${id}-location`}>所在地</Label>
                    <Input
                      id={`${id}-location`}
                      value={choice.location ?? ""}
                      placeholder="例: 東京都千代田区千代田1-1"
                      maxLength={60}
                      onChange={(e) => set(p.id, { location: e.target.value })}
                    />
                  </div>
                </div>
              )}
            </div>
          );
        })}
        <p className="text-xs text-muted-foreground">
          損が出た時は、ほかの土地・建物の譲渡の益からだけ差し引きます (事業や給与の所得からは差し引けません)。
          税率が低くなる特例 (10 年を超えて持っていた居住用財産など)・買換えの特例・取得費が分からない時の概算 (譲渡価額の
          5%)・住んでいた家を売った損の繰越しは、この計算には入れていません。
        </p>
      </CardContent>
    </Card>
  );
}
