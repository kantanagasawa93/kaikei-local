"use client";

/**
 * 確定申告ページの「家族」: 本人の区分 (障害・寡婦・ひとり親)、配偶者、親族を入れると、配偶者控除・配偶者特別控除・
 * 扶養控除・特定親族特別控除・障害者控除・寡婦控除・ひとり親控除を、本人の合計所得金額とあわせて計算する
 * (family-deductions.ts)。入れた内容は tax_returns.deduction_detail に年分ごとに保存する。
 *
 * マイナンバーは入れない (保存しない)。e-Tax で読み込んだ後に、利用者が e-Tax の画面で入れる。
 */

import { useState } from "react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Button } from "@/components/ui/button";
import { Plus, Trash2 } from "lucide-react";
import { calculateSalaryIncome } from "@/lib/tax-calculator";
import {
  computeFamilyDeductions,
  dependentIncomeLimit,
  isEmptyFamily,
  SPECIFIC_RELATIVE_FROM_YEAR,
  type DependentResult,
  type DisabilityKind,
  type FamilyDependent,
  type FamilyInfo,
  type FamilySpouse,
  type SelfStatus,
  type WidowCause,
} from "@/lib/family-deductions";

const nativeSelect =
  "h-8 max-w-full rounded-lg border border-input bg-transparent px-2 text-sm outline-none focus-visible:border-ring dark:bg-input/30";

const yen = (v: number) => `${v.toLocaleString("ja-JP")} 円`;
/** 控除額の表示 (万円で割り切れる額は「38 万円」) */
const man = (v: number) => (v % 10_000 === 0 ? `${(v / 10_000).toLocaleString("ja-JP")} 万円` : yen(v));

const DISABILITY_OPTIONS: Array<{ value: DisabilityKind; label: string }> = [
  { value: "none", label: "障害者ではない" },
  { value: "general", label: "障害者" },
  { value: "special", label: "特別障害者" },
];

const WIDOW_CAUSES: Array<{ value: WidowCause; label: string }> = [
  { value: 1, label: "死別" },
  { value: 2, label: "離婚" },
  { value: 3, label: "生死不明" },
  { value: 4, label: "未帰還" },
];

const NEW_SPOUSE: FamilySpouse = { name: "", birthday: "", income: 0, disability: "none", livesTogether: true };
const NEW_DEPENDENT: FamilyDependent = {
  name: "",
  relation: "子",
  birthday: "",
  income: 0,
  disability: "none",
  livesTogether: true,
  linealAscendant: false,
};

const numberOf = (v: string) => Math.max(0, parseInt(v) || 0);

/** 親族 1 人の控除の見込み */
function dependentText(r: DependentResult): string {
  const base =
    r.kind === "under16"
      ? "16 歳未満 (扶養控除は無し。申告書には書きます)"
      : r.kind === "general"
        ? `扶養控除 ${man(r.deduction)}`
        : r.kind === "specific"
          ? `扶養控除 ${man(r.deduction)} (特定扶養親族・19〜22 歳)`
          : r.kind === "elderly"
            ? `扶養控除 ${man(r.deduction)} (70 歳以上)`
            : r.kind === "elderly_cohabiting"
              ? `扶養控除 ${man(r.deduction)} (同居老親等)`
              : r.kind === "specific_relative"
                ? `特定親族特別控除 ${man(r.specificRelative)}`
                : "控除なし";
  return r.disability > 0 ? `${base} + 障害者控除 ${man(r.disability)}` : base;
}

/** 合計所得金額の欄。給与だけの人は、給与の収入から計算できる */
function IncomeField({
  id,
  year,
  value,
  onChange,
}: {
  id: string;
  year: number;
  value: number;
  onChange: (v: number) => void;
}) {
  const [open, setOpen] = useState(false);
  const [salary, setSalary] = useState(0);
  return (
    <div className="space-y-1">
      <Label htmlFor={id}>{year}年の合計所得金額</Label>
      <Input
        id={id}
        type="number"
        min={0}
        value={value || ""}
        placeholder="0"
        onChange={(e) => onChange(numberOf(e.target.value))}
      />
      {open ? (
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <label htmlFor={`${id}-salary`}>給与の収入</label>
          <Input
            id={`${id}-salary`}
            type="number"
            min={0}
            className="h-7 w-32"
            value={salary || ""}
            placeholder="源泉徴収票の支払金額"
            onChange={(e) => {
              const v = numberOf(e.target.value);
              setSalary(v);
              onChange(calculateSalaryIncome(v, year));
            }}
          />
          <span>→ 所得 {yen(calculateSalaryIncome(salary, year))}</span>
        </div>
      ) : (
        <button
          type="button"
          className="text-xs text-muted-foreground underline underline-offset-2"
          onClick={() => setOpen(true)}
        >
          給与だけの人: 給与の収入から計算する
        </button>
      )}
    </div>
  );
}

function Check({
  checked,
  onChange,
  children,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  children: React.ReactNode;
}) {
  return (
    <label className="flex items-start gap-2 text-sm">
      <input type="checkbox" className="mt-1" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      <span>{children}</span>
    </label>
  );
}

export interface FamilyCardProps {
  year: number;
  family: FamilyInfo;
  onChange: (next: FamilyInfo) => void;
  /** 見込みに使う本人の合計所得金額 (前回の計算結果)。まだ計算していなければ null */
  ownTotalIncome: number | null;
  /** 前の年の申告に保存した家族。この年にまだ何も入れていない時に、写すボタンを出す */
  previous: { year: number; family: FamilyInfo } | null;
}

export function FamilyCard({ year, family, onChange, ownTotalIncome, previous }: FamilyCardProps) {
  // 親族を外した時に、行の中の入力 (給与の収入の欄) を作り直す
  const [listKey, setListKey] = useState(0);
  const empty = isEmptyFamily(family);
  const preview = empty ? null : computeFamilyDeductions(family, year, ownTotalIncome ?? 0);
  const limit = dependentIncomeLimit(year);

  const setSelf = (patch: Partial<FamilyInfo["self"]>) => {
    const self = { ...family.self, ...patch };
    // 寡婦の原因は、寡婦の時だけ持つ
    if (self.status !== "widow") delete self.widowCause;
    else if (!self.widowCause) self.widowCause = 1;
    onChange({ ...family, self });
  };
  const setSpouse = (patch: Partial<FamilySpouse>) => {
    if (!family.spouse) return;
    onChange({ ...family, spouse: { ...family.spouse, ...patch } });
  };
  const setDependent = (index: number, patch: Partial<FamilyDependent>) => {
    onChange({ ...family, dependents: family.dependents.map((d, i) => (i === index ? { ...d, ...patch } : d)) });
  };

  const previewParts = preview
    ? [
        preview.spouse > 0
          ? `${preview.spouseKind === "special" ? "配偶者特別控除" : "配偶者控除"} ${man(preview.spouse)}`
          : null,
        preview.dependents > 0 ? `扶養控除 ${man(preview.dependents)}` : null,
        preview.specificRelative > 0 ? `特定親族特別控除 ${man(preview.specificRelative)}` : null,
        preview.disability > 0 ? `障害者控除 ${man(preview.disability)}` : null,
        preview.widow > 0
          ? `${preview.widowKind === "single_parent" ? "ひとり親控除" : "寡婦控除"} ${man(preview.widow)}`
          : null,
      ].filter((v): v is string => v !== null)
    : [];

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-lg">家族（配偶者・扶養親族・本人の区分）</CardTitle>
      </CardHeader>
      <CardContent className="space-y-5 text-sm">
        <p className="text-xs text-muted-foreground">
          配偶者や親族を入れると、配偶者控除・配偶者特別控除・扶養控除
          {year >= SPECIFIC_RELATIVE_FROM_YEAR ? "・特定親族特別控除" : ""}
          ・障害者控除・寡婦控除・ひとり親控除を、本人の所得とあわせて計算します。{year}年分は、配偶者・親族の合計所得金額が{" "}
          {man(limit)}以下なら配偶者控除・扶養控除の対象です。16 歳未満の子も入れてください (扶養控除はありませんが、
          申告書に書きます)。マイナンバーは保存しません (e-Tax の画面で入れます)。
        </p>

        {empty && previous && (
          <div className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs">
            {previous.year}年分の申告に、家族の情報があります。{" "}
            <button
              type="button"
              className="font-medium underline underline-offset-2"
              onClick={() => {
                setListKey((k) => k + 1);
                onChange(previous.family);
              }}
            >
              {previous.year}年分の家族を写す
            </button>
            <span className="text-muted-foreground"> (所得は前の年の額のまま入るので、{year}年の額に直してください)</span>
          </div>
        )}

        {/* 本人 */}
        <div className="space-y-2">
          <div className="font-medium">本人</div>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
            <label className="flex items-center gap-2">
              <span>障害</span>
              <select
                aria-label="本人の障害"
                className={nativeSelect}
                value={family.self.disability}
                onChange={(e) => setSelf({ disability: e.target.value as DisabilityKind })}
              >
                {DISABILITY_OPTIONS.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="flex items-center gap-2">
              <span>区分</span>
              <select
                aria-label="本人の区分 (寡婦・ひとり親)"
                className={nativeSelect}
                value={family.self.status}
                onChange={(e) => setSelf({ status: e.target.value as SelfStatus })}
              >
                <option value="none">寡婦・ひとり親ではない</option>
                <option value="single_parent">ひとり親 (婚姻しておらず、生計を一にする子がいる)</option>
                <option value="widow">寡婦 (夫と死別・離婚した後、婚姻していない)</option>
              </select>
            </label>
            {family.self.status === "widow" && (
              <label className="flex items-center gap-2">
                <span>寡婦になった理由</span>
                <select
                  aria-label="寡婦になった理由"
                  className={nativeSelect}
                  value={family.self.widowCause ?? 1}
                  onChange={(e) => setSelf({ widowCause: Number(e.target.value) as WidowCause })}
                >
                  {WIDOW_CAUSES.map((o) => (
                    <option key={o.value} value={o.value}>
                      {o.label}
                    </option>
                  ))}
                </select>
              </label>
            )}
          </div>
          {family.self.status !== "none" && (
            <p className="text-xs text-muted-foreground">
              寡婦控除・ひとり親控除は、本人の合計所得金額が 500 万円以下で、事実上婚姻関係と同様の事情にある人がいない時だけです
              (事実婚は、この画面では確かめていません)。
            </p>
          )}
        </div>

        {/* 配偶者 */}
        <div className="space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="font-medium">配偶者</div>
            {family.spouse ? (
              <Button type="button" variant="ghost" size="sm" onClick={() => onChange({ ...family, spouse: null })}>
                <Trash2 className="h-4 w-4 mr-1" />
                配偶者を外す
              </Button>
            ) : (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => onChange({ ...family, spouse: { ...NEW_SPOUSE } })}
              >
                <Plus className="h-4 w-4 mr-1" />
                配偶者を入れる
              </Button>
            )}
          </div>
          {family.spouse && (
            <div className="space-y-3 rounded-lg border border-border p-3">
              <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
                <div className="space-y-1">
                  <Label htmlFor="family-spouse-name">名前</Label>
                  <Input
                    id="family-spouse-name"
                    value={family.spouse.name}
                    onChange={(e) => setSpouse({ name: e.target.value })}
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="family-spouse-birthday">生年月日</Label>
                  <Input
                    id="family-spouse-birthday"
                    type="date"
                    value={family.spouse.birthday}
                    onChange={(e) => setSpouse({ birthday: e.target.value })}
                  />
                </div>
                <IncomeField
                  id="family-spouse-income"
                  year={year}
                  value={family.spouse.income}
                  onChange={(income) => setSpouse({ income })}
                />
              </div>
              <div className="flex flex-wrap items-start gap-x-5 gap-y-2">
                <label className="flex items-center gap-2">
                  <span>障害</span>
                  <select
                    aria-label="配偶者の障害"
                    className={nativeSelect}
                    value={family.spouse.disability}
                    onChange={(e) => setSpouse({ disability: e.target.value as DisabilityKind })}
                  >
                    {DISABILITY_OPTIONS.map((o) => (
                      <option key={o.value} value={o.value}>
                        {o.label}
                      </option>
                    ))}
                  </select>
                </label>
                <Check checked={family.spouse.livesTogether} onChange={(livesTogether) => setSpouse({ livesTogether })}>
                  同居している
                </Check>
                <Check
                  checked={Boolean(family.spouse.businessEmployee)}
                  onChange={(businessEmployee) => setSpouse({ businessEmployee })}
                >
                  事業専従者 (この事業から専従者給与を受けている)
                </Check>
              </div>
              {preview && (
                <p className="text-xs text-muted-foreground">
                  見込み:{" "}
                  {preview.spouse > 0
                    ? `${preview.spouseKind === "special" ? "配偶者特別控除" : "配偶者控除"} ${man(preview.spouse)}` +
                      (preview.spouseElderly ? " (70 歳以上)" : "")
                    : "配偶者控除・配偶者特別控除は無し"}
                  {preview.disabilityDetail.spouse > 0 ? ` + 障害者控除 ${man(preview.disabilityDetail.spouse)}` : ""}
                </p>
              )}
            </div>
          )}
        </div>

        {/* 親族 */}
        <div className="space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="font-medium">親族（子・父母など。生計を一にしている人）</div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => onChange({ ...family, dependents: [...family.dependents, { ...NEW_DEPENDENT }] })}
            >
              <Plus className="h-4 w-4 mr-1" />
              親族を足す
            </Button>
          </div>
          {family.dependents.map((d, i) => {
            const id = `family-dependent-${i}`;
            const result = preview?.dependentResults[i];
            return (
              <div key={`${listKey}-${i}`} className="space-y-3 rounded-lg border border-border p-3">
                <div className="grid grid-cols-1 gap-3 md:grid-cols-4">
                  <div className="space-y-1">
                    <Label htmlFor={`${id}-name`}>名前</Label>
                    <Input id={`${id}-name`} value={d.name} onChange={(e) => setDependent(i, { name: e.target.value })} />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor={`${id}-relation`}>続柄</Label>
                    <Input
                      id={`${id}-relation`}
                      value={d.relation}
                      maxLength={5}
                      placeholder="子・父・母など"
                      onChange={(e) => setDependent(i, { relation: e.target.value })}
                    />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor={`${id}-birthday`}>生年月日</Label>
                    <Input
                      id={`${id}-birthday`}
                      type="date"
                      value={d.birthday}
                      onChange={(e) => setDependent(i, { birthday: e.target.value })}
                    />
                  </div>
                  <IncomeField
                    id={`${id}-income`}
                    year={year}
                    value={d.income}
                    onChange={(income) => setDependent(i, { income })}
                  />
                </div>
                <div className="flex flex-wrap items-start gap-x-5 gap-y-2">
                  <label className="flex items-center gap-2">
                    <span>障害</span>
                    <select
                      aria-label={`${d.name || `親族 ${i + 1}`} の障害`}
                      className={nativeSelect}
                      value={d.disability}
                      onChange={(e) => setDependent(i, { disability: e.target.value as DisabilityKind })}
                    >
                      {DISABILITY_OPTIONS.map((o) => (
                        <option key={o.value} value={o.value}>
                          {o.label}
                        </option>
                      ))}
                    </select>
                  </label>
                  <Check checked={d.livesTogether} onChange={(livesTogether) => setDependent(i, { livesTogether })}>
                    同居している
                  </Check>
                  <Check
                    checked={Boolean(d.linealAscendant)}
                    onChange={(linealAscendant) => setDependent(i, { linealAscendant })}
                  >
                    本人か配偶者の父母・祖父母
                  </Check>
                  <Check
                    checked={Boolean(d.businessEmployee)}
                    onChange={(businessEmployee) => setDependent(i, { businessEmployee })}
                  >
                    事業専従者
                  </Check>
                </div>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="text-xs text-muted-foreground">
                    {result
                      ? `見込み: ${result.age !== null ? `${year}年 12 月 31 日に ${result.age} 歳・` : ""}${dependentText(result)}`
                      : ""}
                  </p>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    aria-label={`${d.name || `親族 ${i + 1}`} を外す`}
                    onClick={() => {
                      setListKey((k) => k + 1);
                      onChange({ ...family, dependents: family.dependents.filter((_, j) => j !== i) });
                    }}
                  >
                    <Trash2 className="h-4 w-4 mr-1" />
                    外す
                  </Button>
                </div>
              </div>
            );
          })}
          {family.dependents.length === 0 && (
            <p className="text-xs text-muted-foreground">親族は入っていません。</p>
          )}
        </div>

        {preview && (
          <div className="space-y-1 rounded-md bg-muted/60 px-3 py-2 text-xs">
            <p className="font-medium text-foreground">
              この内容での控除の見込み: {previewParts.length > 0 ? previewParts.join("・") : "家族の控除は無し"}
            </p>
            <p className="text-muted-foreground">
              {ownTotalIncome === null
                ? "本人の合計所得金額が 900 万円以下の時の額です (配偶者控除は 900 万円を超えると減り、1,000 万円を超えると無くなります)。"
                : `前回の計算の合計所得金額 (${yen(ownTotalIncome)}) で見た額です。`}
              「税額を計算する」を押すと、その時の所得で計算し直して保存します。
            </p>
            {preview.problems.length > 0 && (
              <ul className="list-disc pl-5 text-amber-800">
                {preview.problems.map((n) => (
                  <li key={n}>{n}</li>
                ))}
              </ul>
            )}
            {preview.notes.length > 0 && (
              <ul className="list-disc pl-5 text-muted-foreground">
                {preview.notes.map((n) => (
                  <li key={n}>{n}</li>
                ))}
              </ul>
            )}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
