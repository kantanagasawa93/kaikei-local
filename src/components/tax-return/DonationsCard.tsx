"use client";

/**
 * 確定申告ページの「寄附金」: その年に払った寄附金 (ふるさと納税など) を入れると、寄附金控除を計算する。
 * 所得税は「寄附金の合計 (総所得金額等の 40% まで) − 2,000 円」を所得から差し引く。ふるさと納税の分は、
 * 申告書第二表の「都道府県、市区町村への寄附 (特例控除対象)」にも書く (住民税から差し引かれる)。
 */

import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Button } from "@/components/ui/button";
import { Plus, Trash2 } from "lucide-react";
import { DONATION_FLOOR, type Donation } from "@/lib/income-tax-return";

const yen = (v: number) => `${v.toLocaleString("ja-JP")} 円`;

export interface DonationsCardProps {
  year: number;
  donations: Donation[];
  onChange: (next: Donation[]) => void;
}

export function DonationsCard({ year, donations, onChange }: DonationsCardProps) {
  const set = (index: number, patch: Partial<Donation>) =>
    onChange(donations.map((d, i) => (i === index ? { ...d, ...patch } : d)));
  const total = donations.reduce((a, d) => a + Math.max(0, Math.round(d.amount) || 0), 0);
  const furusato = donations.filter((d) => d.furusato).reduce((a, d) => a + Math.max(0, Math.round(d.amount) || 0), 0);

  return (
    <Card>
      <CardHeader>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle className="text-lg">寄附金（ふるさと納税など）</CardTitle>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => onChange([...donations, { name: "", address: "", amount: 0, furusato: true }])}
          >
            <Plus className="h-4 w-4 mr-1" />
            寄附を足す
          </Button>
        </div>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        <p className="text-xs text-muted-foreground">
          {year}年に払った寄附金を、寄附先ごとに入れます (同じ寄附先に何回か寄附した時は、合計で 1 行にしてもかまいません)。
          確定申告をする年は、ふるさと納税のワンストップ特例は使えないので、全部の寄附を入れてください。
          政党等寄附金・認定 NPO 法人などへの寄附を税額控除で受ける時は、ここには入れず、e-Tax の画面で入れます。
        </p>
        {donations.map((d, i) => {
          const id = `donation-${i}`;
          return (
            <div key={i} className="space-y-2 rounded-lg border border-border p-3">
              <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
                <div className="space-y-1">
                  <Label htmlFor={`${id}-name`}>寄附先の名前</Label>
                  <Input
                    id={`${id}-name`}
                    value={d.name}
                    placeholder="例: ○○市"
                    onChange={(e) => set(i, { name: e.target.value })}
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor={`${id}-address`}>寄附先の所在地</Label>
                  <Input
                    id={`${id}-address`}
                    value={d.address ?? ""}
                    placeholder="例: ○○県○○市…"
                    onChange={(e) => set(i, { address: e.target.value })}
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor={`${id}-amount`}>寄附金の額</Label>
                  <Input
                    id={`${id}-amount`}
                    type="number"
                    min={0}
                    value={d.amount || ""}
                    placeholder="0"
                    onChange={(e) => set(i, { amount: Math.max(0, parseInt(e.target.value) || 0) })}
                  />
                </div>
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label className="flex items-start gap-2">
                  <input
                    type="checkbox"
                    className="mt-1"
                    checked={d.furusato}
                    onChange={(e) => set(i, { furusato: e.target.checked })}
                  />
                  <span>都道府県・市区町村への寄附 (ふるさと納税)</span>
                </label>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  aria-label={`${d.name || `寄附 ${i + 1}`} を外す`}
                  onClick={() => onChange(donations.filter((_, j) => j !== i))}
                >
                  <Trash2 className="h-4 w-4 mr-1" />
                  外す
                </Button>
              </div>
            </div>
          );
        })}
        {donations.length === 0 ? (
          <p className="text-xs text-muted-foreground">寄附金は入っていません。</p>
        ) : (
          <p className="rounded-md bg-muted/60 px-3 py-2 text-xs">
            寄附金の合計 {yen(total)}
            {furusato > 0 ? ` (うち ふるさと納税 ${yen(furusato)})` : ""}。所得から差し引くのは、合計 (総所得金額等の 40%
            まで) − {yen(DONATION_FLOOR)} です。金額が 0 円の行は保存しません。
          </p>
        )}
      </CardContent>
    </Card>
  );
}
