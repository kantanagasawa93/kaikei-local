"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { supabase } from "@/lib/supabase";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Separator } from "@/components/ui/separator";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { getTaxBracketInfo } from "@/lib/tax-calculator";
import {
  computeIncomeTaxReturn,
  taxReturnColumns,
  totalSlips,
  type IncomeTaxReturnInput,
  type SlipTotals,
} from "@/lib/income-tax-return";
import { classifyAccountCode, loadAccountCategoryMap } from "@/lib/accounts";
import { toast } from "@/lib/toast";
import { FileCheck, Calculator, FileDown } from "lucide-react";
import type { TaxReturn, TaxReturnExpense, JournalLine, WithholdingSlip } from "@/types";
import { exportTaxReturnPdf, downloadBlob } from "@/lib/pdf-export";

export default function TaxReturnPage() {
  const currentYear = new Date().getFullYear();
  const [year, setYear] = useState(currentYear - 1);
  const [taxReturn, setTaxReturn] = useState<TaxReturn | null>(null);
  const [expenses, setExpenses] = useState<TaxReturnExpense[]>([]);
  const [returnType, setReturnType] = useState<"blue" | "white">("blue");
  const [saving, setSaving] = useState(false);

  // 控除入力。社会保険料・源泉徴収税額は「源泉徴収票に載っていない分」(源泉徴収票の分は計算で足す)
  const [extraSocialInsurance, setExtraSocialInsurance] = useState(0);
  const [lifeInsurance, setLifeInsurance] = useState(0);
  const [earthquakeInsurance, setEarthquakeInsurance] = useState(0);
  const [spouseDeduction, setSpouseDeduction] = useState(0);
  const [dependentsDeduction, setDependentsDeduction] = useState(0);
  const [medicalDeduction, setMedicalDeduction] = useState(0);
  const [smallBusinessDeduction, setSmallBusinessDeduction] = useState(0);
  const [extraWithholding, setExtraWithholding] = useState(0);
  // その年の源泉徴収票 (給与・事業の報酬) の合計。読めなかった時は null
  const [slipTotals, setSlipTotals] = useState<SlipTotals | null>(null);
  // 集計に入れられなかった明細 (科目が未分類) と、この計算に入っていないもの
  const [warnings, setWarnings] = useState<string[]>([]);

  useEffect(() => {
    loadTaxReturn();
  }, [year]);

  async function loadTaxReturn() {
    const { data } = await supabase
      .from("tax_returns")
      .select("*")
      .eq("year", year)
      .single();

    const { data: slipRows, error: slipsError } = await supabase
      .from("withholding_slips")
      .select("*")
      .eq("year", year);
    setSlipTotals(slipsError ? null : totalSlips((slipRows ?? []) as WithholdingSlip[]));

    if (data) {
      setTaxReturn(data);
      setReturnType(data.return_type);
      setExtraSocialInsurance(data.extra_social_insurance ?? 0);
      setLifeInsurance(data.life_insurance_deduction);
      setEarthquakeInsurance(data.earthquake_insurance_deduction);
      setSpouseDeduction(data.spouse_deduction);
      setDependentsDeduction(data.dependents_deduction);
      setMedicalDeduction(data.medical_deduction);
      setSmallBusinessDeduction(data.small_business_deduction);
      setExtraWithholding(data.extra_withholding ?? 0);

      // 経費内訳を読み込み
      const { data: expData } = await supabase
        .from("tax_return_expenses")
        .select("*")
        .eq("tax_return_id", data.id);
      if (expData) setExpenses(expData);
    } else {
      setTaxReturn(null);
      setExpenses([]);
      // 別の年の控除額・源泉徴収額を引き継がない。引き継いだまま「計算」を押すと、
      // 前の年の数字がこの年の申告として保存されてしまう。
      setExtraSocialInsurance(0);
      setLifeInsurance(0);
      setEarthquakeInsurance(0);
      setSpouseDeduction(0);
      setDependentsDeduction(0);
      setMedicalDeduction(0);
      setSmallBusinessDeduction(0);
      setExtraWithholding(0);
    }
    setWarnings([]);
  }

  async function handleCalculate() {
    if (saving) return;
    setSaving(true);
    try {
      await calculateAndSave();
    } catch (e) {
      console.error("確定申告の計算に失敗:", e);
      toast.error(`計算に失敗しました: ${(e as Error)?.message ?? String(e)}`);
    } finally {
      setSaving(false);
    }
  }

  async function calculateAndSave() {
    // 仕訳から売上と経費を集計
    const startDate = `${year}-01-01`;
    const endDate = `${year}-12-31`;

    // 読み込みに失敗したまま進むと「売上 0・経費 0」で既存の計算結果を上書きして
    // しまうので、エラーは必ずここで止める。
    const { data: journals, error: journalsError } = await supabase
      .from("journals")
      .select("id")
      .gte("date", startDate)
      .lte("date", endDate);
    if (journalsError) throw journalsError;

    const journalIds: string[] = journals?.map((j: { id: string }) => j.id) || [];

    let revenueTotal = 0;
    let expenseTotal = 0;
    const expenseByAccount: Record<string, { code: string; name: string; amount: number }> = {};
    // 科目表に無いコード (取込時に解決できなかった 999 = 未分類 など) の明細。
    // 売上にも経費にも入れられないので、黙って捨てずに利用者へ知らせる。
    const unclassified = new Map<string, { count: number; debit: number; credit: number }>();

    const categories = await loadAccountCategoryMap();
    for (let i = 0; i < journalIds.length; i += 400) {
      const { data: lines, error: linesError } = await supabase
        .from("journal_lines")
        .select("*")
        .in("journal_id", journalIds.slice(i, i + 400));
      if (linesError) throw linesError;

      for (const line of (lines ?? []) as JournalLine[]) {
        // 区分は科目表から引く (コードの先頭桁では判定しない)
        const kind = classifyAccountCode(line.account_code, categories);
        if (kind === "revenue") {
          revenueTotal += line.credit_amount - line.debit_amount;
        } else if (kind === "cogs" || kind === "expense") {
          const amount = line.debit_amount - line.credit_amount;
          expenseTotal += amount;
          if (!expenseByAccount[line.account_code]) {
            expenseByAccount[line.account_code] = {
              code: line.account_code,
              name: line.account_name,
              amount: 0,
            };
          }
          expenseByAccount[line.account_code].amount += amount;
        } else if (kind === null) {
          const key = line.account_name || line.account_code || "(科目なし)";
          const cur = unclassified.get(key) ?? { count: 0, debit: 0, credit: 0 };
          cur.count++;
          cur.debit += line.debit_amount || 0;
          cur.credit += line.credit_amount || 0;
          unclassified.set(key, cur);
        }
      }
    }

    // 源泉徴収票 (給与・事業の報酬)。読めないまま進むと、給与の無い申告として保存してしまう
    const { data: slips, error: slipsError } = await supabase
      .from("withholding_slips")
      .select("*")
      .eq("year", year);
    if (slipsError) throw slipsError;

    const nextWarnings: string[] = [];
    if (unclassified.size > 0) {
      const total = [...unclassified.values()].reduce((a, v) => a + v.count, 0);
      const names = [...unclassified.entries()]
        .sort((a, b) => b[1].count - a[1].count)
        .slice(0, 6)
        .map(([name, v]) => `${name}（${v.count}件・借方 ${v.debit.toLocaleString()}円 / 貸方 ${v.credit.toLocaleString()}円）`)
        .join("、");
      nextWarnings.push(
        `勘定科目が未分類の明細が ${total}件あり、売上にも経費にも集計されていません: ${names}` +
          `${unclassified.size > 6 ? " ほか" : ""}。` +
          "他のソフトから取り込んだ仕訳で科目名が一致しなかったものです。「帳簿の見直し」で正しい勘定科目へ付け替えてから、もう一度計算してください。",
      );
    }

    // 事業所得 + 給与所得 → 所得控除 → 税額 (income-tax-return.ts)
    const input: IncomeTaxReturnInput = {
      year,
      returnType,
      revenue: revenueTotal,
      expense: expenseTotal,
      slips: (slips ?? []) as WithholdingSlip[],
      extraSocialInsurance,
      extraWithholding,
      lifeInsurance,
      earthquakeInsurance,
      spouse: spouseDeduction,
      dependents: dependentsDeduction,
      medical: medicalDeduction,
      smallBusiness: smallBusinessDeduction,
    };
    const result = computeIncomeTaxReturn(input);
    nextWarnings.push(...result.notes);
    const filled = [
      result.filledFromSlips.lifeInsurance ? `生命保険料控除 ${result.lifeInsurance.toLocaleString()}円` : null,
      result.filledFromSlips.earthquakeInsurance ? `地震保険料控除 ${result.earthquakeInsurance.toLocaleString()}円` : null,
    ].filter((v): v is string => v !== null);
    if (filled.length > 0) {
      toast.info(`源泉徴収票の${filled.join("・")}を使いました (年末調整の後に払った分があれば、入力し直してください)`);
    }

    // DB保存
    const taxReturnData = taxReturnColumns(input, result);

    let taxReturnId: string;
    if (taxReturn) {
      const { error } = await supabase
        .from("tax_returns")
        .update(taxReturnData)
        .eq("id", taxReturn.id);
      if (error) throw error;
      taxReturnId = taxReturn.id;
    } else {
      const { data, error: insertErr } = await supabase
        .from("tax_returns")
        .insert(taxReturnData)
        .select()
        .single();
      if (insertErr || !data) throw insertErr ?? new Error("確定申告データを保存できませんでした");
      taxReturnId = data.id;
    }

    // 経費内訳を保存
    const { error: deleteError } = await supabase
      .from("tax_return_expenses")
      .delete()
      .eq("tax_return_id", taxReturnId);
    if (deleteError) throw deleteError;
    const expenseRecords = Object.values(expenseByAccount).map((e) => ({
      tax_return_id: taxReturnId,
      account_code: e.code,
      account_name: e.name,
      amount: e.amount,
    }));
    if (expenseRecords.length > 0) {
      const { error } = await supabase.from("tax_return_expenses").insert(expenseRecords);
      if (error) throw error;
    }

    await loadTaxReturn();
    setWarnings(nextWarnings); // loadTaxReturn が消すので、その後に出す
  }

  const formatCurrency = (amount: number) =>
    new Intl.NumberFormat("ja-JP", { style: "currency", currency: "JPY" }).format(amount);

  const bracketInfo = taxReturn ? getTaxBracketInfo(taxReturn.taxable_income) : null;

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <h1 className="text-2xl font-bold">確定申告</h1>
        <div className="flex items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            disabled={!taxReturn}
            onClick={async () => {
              if (!taxReturn) return;
              const bytes = await exportTaxReturnPdf(taxReturn, expenses);
              downloadBlob(bytes, `kaikei_tax_return_${taxReturn.year}.pdf`);
            }}
          >
            <FileDown className="h-4 w-4 mr-1" />
            PDF出力
          </Button>
          <Select value={year.toString()} onValueChange={(v) => v && setYear(parseInt(v))}>
            <SelectTrigger className="w-32">
              <SelectValue>{year}年分</SelectValue>
            </SelectTrigger>
            <SelectContent>
              {Array.from({ length: 5 }, (_, i) => currentYear - 1 - i).map((y) => (
                <SelectItem key={y} value={y.toString()}>
                  {y}年分
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </div>

      {warnings.length > 0 && (
        <div className="rounded-md border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900 space-y-2">
          <p className="font-semibold">この計算結果は、そのまま申告に使えません</p>
          <ul className="list-disc pl-5 space-y-1">
            {warnings.map((w, i) => (
              <li key={i}>{w}</li>
            ))}
          </ul>
          {warnings.some((w) => w.includes("未分類")) && (
            <Link href="/review?tab=unclassified" className="inline-block font-medium underline underline-offset-4">
              未分類の明細を、元の科目名ごとにまとめて付け替える →
            </Link>
          )}
        </div>
      )}

      <Tabs defaultValue="input">
        <TabsList>
          <TabsTrigger value="input">控除入力</TabsTrigger>
          <TabsTrigger value="result">計算結果</TabsTrigger>
          <TabsTrigger value="expenses">経費内訳</TabsTrigger>
        </TabsList>

        <TabsContent value="input" className="space-y-4">
          <Card>
            <CardHeader>
              <CardTitle className="text-lg">申告の種類</CardTitle>
            </CardHeader>
            <CardContent>
              <Select value={returnType} onValueChange={(v) => v && setReturnType(v as "blue" | "white")}>
                <SelectTrigger className="w-64">
                  <SelectValue placeholder="申告種類を選択">
                    {returnType === "blue" ? "青色申告（65万円控除）" : "白色申告"}
                  </SelectValue>
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="blue">青色申告（65万円控除）</SelectItem>
                  <SelectItem value="white">白色申告</SelectItem>
                </SelectContent>
              </Select>
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <CardTitle className="text-lg">給与・報酬の源泉徴収票</CardTitle>
                <Link href="/withholding" className="text-sm font-medium underline underline-offset-4">
                  登録・直す →
                </Link>
              </div>
            </CardHeader>
            <CardContent className="space-y-2 text-sm">
              {slipTotals === null ? (
                <p className="text-amber-700">源泉徴収票を読み込めませんでした。</p>
              ) : slipTotals.salaryCount + slipTotals.businessCount === 0 ? (
                <p className="text-muted-foreground">
                  {year}年分の源泉徴収票はありません。給与を受け取った年や、報酬から源泉徴収された年は登録してください
                  (給与は所得に、源泉徴収税額は差し引く税額に入ります)。
                </p>
              ) : (
                <>
                  {slipTotals.salaryCount > 0 && (
                    <div className="flex flex-wrap justify-between gap-x-4">
                      <span>給与（{slipTotals.salaryCount}枚）</span>
                      <span className="text-muted-foreground">
                        支払金額 {formatCurrency(slipTotals.salaryRevenue)} ・ 源泉徴収税額{" "}
                        {formatCurrency(slipTotals.salaryWithholding)} ・ 社会保険料{" "}
                        {formatCurrency(slipTotals.salarySocialInsurance)}
                      </span>
                    </div>
                  )}
                  {slipTotals.businessCount > 0 && (
                    <div className="flex flex-wrap justify-between gap-x-4">
                      <span>事業の報酬（{slipTotals.businessCount}枚）</span>
                      <span className="text-muted-foreground">
                        支払金額 {formatCurrency(slipTotals.businessPayments)} ・ 源泉徴収税額{" "}
                        {formatCurrency(slipTotals.businessWithholding)}
                      </span>
                    </div>
                  )}
                  <p className="text-xs text-muted-foreground">
                    給与の支払金額は、給与所得控除を引いて所得に足します。事業の報酬は帳簿の売上に入っているので、
                    源泉徴収税額だけを差し引きます。
                  </p>
                </>
              )}
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-lg">所得控除</CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div className="space-y-1">
                  <Label>社会保険料（源泉徴収票の分を除く）</Label>
                  <Input type="number" min={0} value={extraSocialInsurance || ""} onChange={(e) => setExtraSocialInsurance(Math.max(0, parseInt(e.target.value) || 0))} placeholder="国民年金、国民健康保険等" />
                  {slipTotals && slipTotals.salarySocialInsurance > 0 && (
                    <p className="text-xs text-muted-foreground">
                      源泉徴収票の社会保険料 {formatCurrency(slipTotals.salarySocialInsurance)} は、計算で足します
                    </p>
                  )}
                </div>
                <div className="space-y-1">
                  <Label>生命保険料控除</Label>
                  <Input type="number" min={0} value={lifeInsurance || ""} onChange={(e) => setLifeInsurance(Math.max(0, parseInt(e.target.value) || 0))} />
                </div>
                <div className="space-y-1">
                  <Label>地震保険料控除</Label>
                  <Input type="number" min={0} value={earthquakeInsurance || ""} onChange={(e) => setEarthquakeInsurance(Math.max(0, parseInt(e.target.value) || 0))} />
                </div>
                <div className="space-y-1">
                  <Label>配偶者控除</Label>
                  <Input type="number" min={0} value={spouseDeduction || ""} onChange={(e) => setSpouseDeduction(Math.max(0, parseInt(e.target.value) || 0))} />
                </div>
                <div className="space-y-1">
                  <Label>扶養控除</Label>
                  <Input type="number" min={0} value={dependentsDeduction || ""} onChange={(e) => setDependentsDeduction(Math.max(0, parseInt(e.target.value) || 0))} />
                </div>
                <div className="space-y-1">
                  <Label>医療費控除</Label>
                  <Input type="number" min={0} value={medicalDeduction || ""} onChange={(e) => setMedicalDeduction(Math.max(0, parseInt(e.target.value) || 0))} />
                </div>
                <div className="space-y-1">
                  <Label>小規模企業共済等掛金控除</Label>
                  <Input type="number" min={0} value={smallBusinessDeduction || ""} onChange={(e) => setSmallBusinessDeduction(Math.max(0, parseInt(e.target.value) || 0))} placeholder="iDeCo等" />
                </div>
                <div className="space-y-1">
                  <Label>源泉徴収税額（源泉徴収票を登録していない分）</Label>
                  <Input type="number" min={0} value={extraWithholding || ""} onChange={(e) => setExtraWithholding(Math.max(0, parseInt(e.target.value) || 0))} />
                  {slipTotals && slipTotals.salaryWithholding + slipTotals.businessWithholding > 0 && (
                    <p className="text-xs text-muted-foreground">
                      源泉徴収票の源泉徴収税額{" "}
                      {formatCurrency(slipTotals.salaryWithholding + slipTotals.businessWithholding)} は、計算で足します
                    </p>
                  )}
                </div>
              </div>

              <Button onClick={handleCalculate} disabled={saving} className="w-full">
                <Calculator className="h-4 w-4 mr-1" />
                {saving ? "計算中..." : "税額を計算する"}
              </Button>
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="result" className="space-y-4">
          {!taxReturn || taxReturn.status === "draft" ? (
            <Card>
              <CardContent className="py-12 text-center">
                <FileCheck className="h-12 w-12 mx-auto text-muted-foreground mb-4" />
                <p className="text-muted-foreground">
                  まだ計算されていません。控除入力タブで情報を入力して計算してください。
                </p>
              </CardContent>
            </Card>
          ) : (
            <>
              <Card>
                <CardHeader>
                  <div className="flex items-center justify-between">
                    <CardTitle className="text-lg">{year}年分 確定申告</CardTitle>
                    <Badge>{taxReturn.return_type === "blue" ? "青色申告" : "白色申告"}</Badge>
                  </div>
                </CardHeader>
                <CardContent className="space-y-4">
                  {/* 収支 */}
                  <div>
                    <h3 className="font-semibold text-sm text-muted-foreground mb-2">収支</h3>
                    <div className="space-y-2">
                      <div className="flex justify-between">
                        <span>売上（収入）</span>
                        <span className="font-medium text-green-600">{formatCurrency(taxReturn.revenue_total)}</span>
                      </div>
                      <div className="flex justify-between">
                        <span>経費</span>
                        <span className="font-medium text-red-600">-{formatCurrency(taxReturn.expense_total)}</span>
                      </div>
                      <Separator />
                      <div className="flex justify-between">
                        <span>差引金額（青色申告特別控除前）</span>
                        <span>{formatCurrency(taxReturn.income_total)}</span>
                      </div>
                      {taxReturn.blue_special_deduction > 0 && (
                        <div className="flex justify-between">
                          <span>青色申告特別控除</span>
                          <span className="text-red-600">
                            -{formatCurrency(taxReturn.blue_special_deduction)}
                          </span>
                        </div>
                      )}
                      <div className="flex justify-between font-bold">
                        <span>事業所得</span>
                        <span>
                          {formatCurrency(
                            taxReturn.income_total - taxReturn.blue_special_deduction,
                          )}
                        </span>
                      </div>
                    </div>
                  </div>

                  {(taxReturn.salary_revenue ?? 0) > 0 && (
                    <div>
                      <h3 className="font-semibold text-sm text-muted-foreground mb-2">給与</h3>
                      <div className="space-y-2">
                        <div className="flex justify-between">
                          <span>給与の収入（源泉徴収票の支払金額）</span>
                          <span>{formatCurrency(taxReturn.salary_revenue ?? 0)}</span>
                        </div>
                        <div className="flex justify-between">
                          <span>給与所得控除</span>
                          <span className="text-red-600">
                            -{formatCurrency((taxReturn.salary_revenue ?? 0) - (taxReturn.salary_income ?? 0))}
                          </span>
                        </div>
                        <div className="flex justify-between font-bold">
                          <span>給与所得</span>
                          <span>{formatCurrency(taxReturn.salary_income ?? 0)}</span>
                        </div>
                      </div>
                    </div>
                  )}

                  {(taxReturn.salary_revenue ?? 0) > 0 && (
                    <div className="flex justify-between font-bold">
                      <span>合計所得金額{taxReturn.income_total - taxReturn.blue_special_deduction < 0 ? "（事業の赤字を給与所得から差し引き）" : ""}</span>
                      <span>
                        {formatCurrency(
                          Math.max(
                            0,
                            taxReturn.income_total - taxReturn.blue_special_deduction + (taxReturn.salary_income ?? 0),
                          ),
                        )}
                      </span>
                    </div>
                  )}

                  {/* 控除 */}
                  <div>
                    <h3 className="font-semibold text-sm text-muted-foreground mb-2">所得控除</h3>
                    <div className="space-y-1 text-sm">
                      <div className="flex justify-between"><span>基礎控除</span><span>{formatCurrency(taxReturn.basic_deduction)}</span></div>
                      {taxReturn.social_insurance_deduction > 0 && <div className="flex justify-between"><span>社会保険料控除</span><span>{formatCurrency(taxReturn.social_insurance_deduction)}</span></div>}
                      {taxReturn.life_insurance_deduction > 0 && <div className="flex justify-between"><span>生命保険料控除</span><span>{formatCurrency(taxReturn.life_insurance_deduction)}</span></div>}
                      {taxReturn.earthquake_insurance_deduction > 0 && <div className="flex justify-between"><span>地震保険料控除</span><span>{formatCurrency(taxReturn.earthquake_insurance_deduction)}</span></div>}
                      {taxReturn.spouse_deduction > 0 && <div className="flex justify-between"><span>配偶者控除</span><span>{formatCurrency(taxReturn.spouse_deduction)}</span></div>}
                      {taxReturn.dependents_deduction > 0 && <div className="flex justify-between"><span>扶養控除</span><span>{formatCurrency(taxReturn.dependents_deduction)}</span></div>}
                      {taxReturn.medical_deduction > 0 && <div className="flex justify-between"><span>医療費控除</span><span>{formatCurrency(taxReturn.medical_deduction)}</span></div>}
                      {taxReturn.small_business_deduction > 0 && <div className="flex justify-between"><span>小規模企業共済等掛金控除</span><span>{formatCurrency(taxReturn.small_business_deduction)}</span></div>}
                    </div>
                  </div>

                  <Separator />

                  {/* 税額 */}
                  <div>
                    <h3 className="font-semibold text-sm text-muted-foreground mb-2">税額計算</h3>
                    <div className="space-y-2">
                      <div className="flex justify-between">
                        <span>課税所得金額</span>
                        <span className="font-medium">{formatCurrency(taxReturn.taxable_income)}</span>
                      </div>
                      {bracketInfo && (
                        <p className="text-xs text-muted-foreground">
                          適用税率: {bracketInfo.rate}%（{bracketInfo.bracket}）
                        </p>
                      )}
                      <div className="flex justify-between">
                        <span>所得税額</span>
                        <span>{formatCurrency(taxReturn.income_tax)}</span>
                      </div>
                      <div className="flex justify-between">
                        <span>復興特別所得税</span>
                        <span>{formatCurrency(taxReturn.reconstruction_tax)}</span>
                      </div>
                      <div className="flex justify-between">
                        <span>源泉徴収税額</span>
                        <span className="text-green-600">-{formatCurrency(taxReturn.withholding_total)}</span>
                      </div>
                      <Separator />
                      <div className="flex justify-between text-lg font-bold">
                        <span>{taxReturn.tax_due >= 0 ? "納付税額" : "還付税額"}</span>
                        <span className={taxReturn.tax_due < 0 ? "text-green-600" : "text-red-600"}>
                          {formatCurrency(Math.abs(taxReturn.tax_due))}
                        </span>
                      </div>
                      {taxReturn.tax_due < 0 && (
                        <p className="text-sm text-green-600">
                          {formatCurrency(Math.abs(taxReturn.tax_due))} が還付されます
                        </p>
                      )}
                    </div>
                  </div>
                </CardContent>
              </Card>
            </>
          )}
        </TabsContent>

        <TabsContent value="expenses">
          {expenses.length === 0 ? (
            <Card>
              <CardContent className="py-12 text-center">
                <p className="text-muted-foreground">
                  経費内訳がありません。まず税額を計算してください。
                </p>
              </CardContent>
            </Card>
          ) : (
            <Card>
              <CardHeader>
                <CardTitle className="text-lg">経費内訳（{year}年）</CardTitle>
              </CardHeader>
              <CardContent className="p-0">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>科目コード</TableHead>
                      <TableHead>勘定科目</TableHead>
                      <TableHead className="text-right">金額</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {expenses
                      .sort((a, b) => a.account_code.localeCompare(b.account_code))
                      .map((e) => (
                        <TableRow key={e.id}>
                          <TableCell className="text-muted-foreground">{e.account_code}</TableCell>
                          <TableCell>{e.account_name}</TableCell>
                          <TableCell className="text-right font-medium">
                            {formatCurrency(e.amount)}
                          </TableCell>
                        </TableRow>
                      ))}
                    <TableRow className="font-bold">
                      <TableCell colSpan={2}>合計</TableCell>
                      <TableCell className="text-right">
                        {formatCurrency(expenses.reduce((s, e) => s + e.amount, 0))}
                      </TableCell>
                    </TableRow>
                  </TableBody>
                </Table>
              </CardContent>
            </Card>
          )}
        </TabsContent>
      </Tabs>
    </div>
  );
}
