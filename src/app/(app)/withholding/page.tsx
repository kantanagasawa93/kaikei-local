"use client";

import { useEffect, useMemo, useState } from "react";
import { supabase } from "@/lib/supabase";
import { ReceiptUpload } from "@/components/receipt-upload";
import { processWithholdingSlip, type WithholdingOcrResult } from "@/lib/withholding-ocr";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Plus, FileText, Trash2, Sparkles, Save, Pencil } from "lucide-react";
import type { WithholdingIncomeKind, WithholdingSlip } from "@/types";
import { confirmDialog } from "@/lib/confirm";
import { toast } from "@/lib/toast";
import {
  DEFAULT_SHUMOKU,
  SLIP_KIND_LABEL,
  looksLikeBusinessPayment,
  slipKind,
  totalSlips,
} from "@/lib/income-tax-return";

/** 入力欄の文字列 → 0 以上の整数 (空・数字でない時は 0) */
const toAmount = (v: string): number => Math.max(0, parseInt(v.replace(/[,，\s]/g, ""), 10) || 0);

/** 種類の選択肢の名前 */
const KIND_OPTION_LABEL: Record<WithholdingIncomeKind, string> = {
  salary: "給与（給与所得の源泉徴収票）",
  business: "事業の報酬（報酬・料金などの支払調書・請求書の源泉徴収）",
  pension: "公的年金等（公的年金等の源泉徴収票）",
};

export default function WithholdingPage() {
  const currentYear = new Date().getFullYear();
  const [slips, setSlips] = useState<WithholdingSlip[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [isProcessing, setIsProcessing] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [ocrResult, setOcrResult] = useState<WithholdingOcrResult | null>(null);
  const [selectedFile, setSelectedFile] = useState<File | null>(null);

  // フォーム
  const [kind, setKind] = useState<WithholdingIncomeKind>("salary");
  const [year, setYear] = useState(String(currentYear - 1));
  const [payerName, setPayerName] = useState("");
  const [payerAddress, setPayerAddress] = useState("");
  const [shumoku, setShumoku] = useState("");
  const [paymentAmount, setPaymentAmount] = useState("");
  const [withholdingTax, setWithholdingTax] = useState("");
  const [socialInsurance, setSocialInsurance] = useState("");
  const [lifeInsurance, setLifeInsurance] = useState("");
  const [earthquakeInsurance, setEarthquakeInsurance] = useState("");
  const [housingLoan, setHousingLoan] = useState("");
  // 公的年金等: 受け取る人が、その年の 12 月 31 日に 65 歳以上
  const [pensionOver65, setPensionOver65] = useState(false);

  useEffect(() => {
    loadSlips();
  }, []);

  async function loadSlips() {
    const { data, error } = await supabase
      .from("withholding_slips")
      .select("*")
      .order("year", { ascending: false });
    if (error) {
      setLoadError("源泉徴収票を読み込めませんでした。");
      return;
    }
    setLoadError(null);
    setSlips((data ?? []) as WithholdingSlip[]);
  }

  function resetForm() {
    setEditingId(null);
    setKind("salary");
    setYear(String(currentYear - 1));
    setPayerName("");
    setPayerAddress("");
    setShumoku("");
    setPaymentAmount("");
    setWithholdingTax("");
    setSocialInsurance("");
    setLifeInsurance("");
    setEarthquakeInsurance("");
    setHousingLoan("");
    setPensionOver65(false);
    setOcrResult(null);
    setSelectedFile(null);
  }

  function openNew() {
    resetForm();
    setDialogOpen(true);
  }

  function openEdit(slip: WithholdingSlip) {
    resetForm();
    setEditingId(slip.id);
    setKind(slipKind(slip));
    setYear(String(slip.year));
    setPayerName(slip.payer_name ?? "");
    setPayerAddress(slip.payer_address ?? "");
    setShumoku(slip.shumoku ?? "");
    const str = (v: number | null | undefined) => (v ? String(v) : "");
    setPaymentAmount(str(slip.payment_amount));
    setWithholdingTax(str(slip.withholding_tax));
    setSocialInsurance(str(slip.social_insurance));
    setLifeInsurance(str(slip.life_insurance_deduction));
    setEarthquakeInsurance(str(slip.earthquake_insurance_deduction));
    setHousingLoan(str(slip.housing_loan_deduction));
    setPensionOver65(Boolean(Number(slip.pension_over_65)));
    setDialogOpen(true);
  }

  const handleFileSelect = async (file: File) => {
    setSelectedFile(file);
    setIsProcessing(true);
    try {
      const result = await processWithholdingSlip(file);
      setOcrResult(result);
      if (result.payer_name) setPayerName(result.payer_name);
      if (result.payment_amount) setPaymentAmount(result.payment_amount.toString());
      if (result.withholding_tax) setWithholdingTax(result.withholding_tax.toString());
      if (result.social_insurance) setSocialInsurance(result.social_insurance.toString());
    } catch (error) {
      console.error("OCR処理に失敗しました:", error);
      toast.error("画像から読み取れませんでした。金額を手で入力してください。");
    } finally {
      setIsProcessing(false);
    }
  };

  /** 保存する前に、申告に使えない値を止める */
  function formProblem(): string | null {
    const y = Number(year);
    if (!Number.isInteger(y) || y < 2000 || y > currentYear) return `年分は 2000〜${currentYear} の数字で入れてください。`;
    if (toAmount(paymentAmount) <= 0) return "支払金額を入れてください。";
    if (toAmount(withholdingTax) > toAmount(paymentAmount)) return "源泉徴収税額が支払金額より大きくなっています。";
    return null;
  }

  async function handleSave() {
    const problem = formProblem();
    if (problem) {
      toast.error(problem);
      return;
    }
    setIsSaving(true);
    try {
      const isSalary = kind === "salary";
      const row = {
        year: Number(year),
        income_kind: kind,
        shumoku: shumoku.trim() || null,
        payer_name: payerName.trim() || null,
        payer_address: payerAddress.trim() || null,
        payment_amount: toAmount(paymentAmount),
        withholding_tax: toAmount(withholdingTax),
        // 報酬の支払調書には、社会保険料・保険料控除の欄が無い (入っていても計算に使わないので 0 にする)。
        // 公的年金等の源泉徴収票は、社会保険料 (介護保険料など) だけ
        social_insurance: kind === "business" ? 0 : toAmount(socialInsurance),
        life_insurance_deduction: isSalary ? toAmount(lifeInsurance) : 0,
        earthquake_insurance_deduction: isSalary ? toAmount(earthquakeInsurance) : 0,
        housing_loan_deduction: isSalary ? toAmount(housingLoan) : 0,
        pension_over_65: kind === "pension" && pensionOver65 ? 1 : 0,
      };

      if (editingId) {
        const { error } = await supabase.from("withholding_slips").update(row).eq("id", editingId);
        if (error) throw error;
      } else {
        let imageUrl: string | null = null;
        if (selectedFile) {
          const {
            data: { user },
          } = await supabase.auth.getUser();
          const fileName = `${user?.id ?? "local-user"}/withholding/${Date.now()}-${selectedFile.name}`;
          await supabase.storage.from("receipts").upload(fileName, selectedFile);
          const { data } = supabase.storage.from("receipts").getPublicUrl(fileName);
          imageUrl = data.publicUrl;
        }
        const { error } = await supabase.from("withholding_slips").insert({
          ...row,
          image_url: imageUrl,
          ocr_text: ocrResult?.raw_text || null,
        });
        if (error) throw error;
      }
      toast.success(editingId ? "源泉徴収票を直しました" : "源泉徴収票を登録しました");
      // フォームは開く時に空にする (閉じる途中で空に戻すと、消えていく窓に空のフォームが一瞬見える)
      setDialogOpen(false);
      await loadSlips();
    } catch (e) {
      console.error("源泉徴収票の保存に失敗:", e);
      toast.error(`保存できませんでした: ${(e as Error)?.message ?? String(e)}`);
    } finally {
      setIsSaving(false);
    }
  }

  async function changeKind(slip: WithholdingSlip, next: WithholdingIncomeKind) {
    const patch =
      next === "business"
        ? {
            income_kind: next,
            social_insurance: 0,
            life_insurance_deduction: 0,
            earthquake_insurance_deduction: 0,
            housing_loan_deduction: 0,
          }
        : { income_kind: next };
    const { error } = await supabase.from("withholding_slips").update(patch).eq("id", slip.id);
    if (error) {
      toast.error("種類を変えられませんでした");
      return;
    }
    toast.success(`「${SLIP_KIND_LABEL[next]}」にしました。確定申告ページで計算し直してください`);
    await loadSlips();
  }

  async function handleDelete(id: string) {
    if (!(await confirmDialog("この源泉徴収票を削除しますか？"))) return;
    const { error } = await supabase.from("withholding_slips").delete().eq("id", id);
    if (error) {
      toast.error("削除できませんでした");
      return;
    }
    setSlips((prev) => prev.filter((s) => s.id !== id));
  }

  const formatCurrency = (amount: number) =>
    new Intl.NumberFormat("ja-JP", { style: "currency", currency: "JPY" }).format(amount);

  // 年分ごとの合計 (給与と事業の報酬は、申告書での扱いが違うので分けて出す)
  const byYear = useMemo(() => {
    const years = [...new Set(slips.map((s) => s.year))].sort((a, b) => b - a);
    return years.map((y) => ({ year: y, totals: totalSlips(slips.filter((s) => s.year === y)) }));
  }, [slips]);

  const isSalary = kind === "salary";

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="text-2xl font-bold">源泉徴収票</h1>
        <Button onClick={openNew}>
          <Plus className="h-4 w-4" />
          追加
        </Button>
      </div>

      <p className="text-sm text-muted-foreground">
        給与・公的年金等の源泉徴収票と、報酬・料金から源泉徴収された時の支払調書を登録します。給与・年金は確定申告で
        所得に足し、どれも源泉徴収税額を差し引きます (事業の報酬の金額は、帳簿の売上に入っている前提です)。
      </p>

      <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
        <DialogContent className="max-w-2xl max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{editingId ? "源泉徴収票を直す" : "源泉徴収票を登録"}</DialogTitle>
          </DialogHeader>
          <div className="space-y-4">
            {!editingId && <ReceiptUpload onFileSelect={handleFileSelect} isProcessing={isProcessing} />}

            {ocrResult && (
              <div className="flex items-center gap-2 text-sm text-muted-foreground">
                <Sparkles className="h-4 w-4" />
                画像から読み取った値を入れました。源泉徴収票と見比べてください
              </div>
            )}

            <div className="space-y-1">
              <Label>種類</Label>
              <Select value={kind} onValueChange={(v) => v && setKind(v as WithholdingIncomeKind)}>
                <SelectTrigger className="w-full">
                  <SelectValue>{KIND_OPTION_LABEL[kind]}</SelectValue>
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="salary">{KIND_OPTION_LABEL.salary}</SelectItem>
                  <SelectItem value="business">{KIND_OPTION_LABEL.business}</SelectItem>
                  <SelectItem value="pension">{KIND_OPTION_LABEL.pension}</SelectItem>
                </SelectContent>
              </Select>
              {kind === "business" && (
                <p className="text-xs text-muted-foreground">
                  支払金額は帳簿の売上として入れてください。確定申告では、源泉徴収税額だけを差し引きます。
                </p>
              )}
              {kind === "pension" && (
                <div className="space-y-1 pt-1">
                  <label className="flex items-center gap-2 text-sm">
                    <input type="checkbox" checked={pensionOver65} onChange={(e) => setPensionOver65(e.target.checked)} />
                    受け取る人が、{year || "その"}年の 12 月 31 日に 65 歳以上
                  </label>
                  <p className="text-xs text-muted-foreground">
                    65 歳以上かどうかで公的年金等控除の額が変わります (65 歳以上は 110 万円まで、65 歳未満は 60 万円まで所得になりません)。
                    企業年金・個人年金保険は、ここではなく雑所得 (その他) です。
                  </p>
                </div>
              )}
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div className="space-y-1">
                <Label>年分</Label>
                <Input type="number" value={year} onChange={(e) => setYear(e.target.value)} />
              </div>
              <div className="space-y-1">
                <Label>種目（e-Tax の所得の内訳）</Label>
                <Input
                  value={shumoku}
                  onChange={(e) => setShumoku(e.target.value)}
                  placeholder={kind === "business" ? "原稿料・デザイン料 など" : DEFAULT_SHUMOKU[kind]}
                  maxLength={10}
                />
              </div>
              <div className="space-y-1">
                <Label>支払者の名前</Label>
                <Input value={payerName} onChange={(e) => setPayerName(e.target.value)} placeholder="会社名" />
              </div>
              <div className="space-y-1">
                <Label>支払者の所在地（または法人番号）</Label>
                <Input
                  value={payerAddress}
                  onChange={(e) => setPayerAddress(e.target.value)}
                  placeholder="e-Tax の所得の内訳に要ります"
                  maxLength={100}
                />
              </div>
              <div className="space-y-1">
                <Label>支払金額</Label>
                <Input type="number" min={0} value={paymentAmount} onChange={(e) => setPaymentAmount(e.target.value)} placeholder="0" />
              </div>
              <div className="space-y-1">
                <Label>源泉徴収税額</Label>
                <Input type="number" min={0} value={withholdingTax} onChange={(e) => setWithholdingTax(e.target.value)} placeholder="0" />
              </div>
              {kind === "pension" && (
                <div className="space-y-1">
                  <Label>社会保険料の金額（介護保険料・後期高齢者医療保険料など）</Label>
                  <Input type="number" min={0} value={socialInsurance} onChange={(e) => setSocialInsurance(e.target.value)} placeholder="0" />
                </div>
              )}
              {isSalary && (
                <>
                  <div className="space-y-1">
                    <Label>社会保険料等の金額</Label>
                    <Input type="number" min={0} value={socialInsurance} onChange={(e) => setSocialInsurance(e.target.value)} placeholder="0" />
                  </div>
                  <div className="space-y-1">
                    <Label>生命保険料の控除額</Label>
                    <Input type="number" min={0} value={lifeInsurance} onChange={(e) => setLifeInsurance(e.target.value)} placeholder="0" />
                  </div>
                  <div className="space-y-1">
                    <Label>地震保険料の控除額</Label>
                    <Input type="number" min={0} value={earthquakeInsurance} onChange={(e) => setEarthquakeInsurance(e.target.value)} placeholder="0" />
                  </div>
                  <div className="space-y-1">
                    <Label>住宅借入金等特別控除の額</Label>
                    <Input type="number" min={0} value={housingLoan} onChange={(e) => setHousingLoan(e.target.value)} placeholder="0" />
                  </div>
                </>
              )}
            </div>

            <Button onClick={handleSave} disabled={isSaving || isProcessing} className="w-full">
              <Save className="h-4 w-4 mr-1" />
              {isSaving ? "保存中..." : "保存"}
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      {loadError && (
        <div className="rounded-md border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900">{loadError}</div>
      )}

      {byYear.length > 0 && (
        <div className="space-y-1 text-sm">
          {byYear.map(({ year: y, totals: t }) => (
            <div key={y} className="flex flex-wrap gap-x-4 gap-y-1">
              <span className="font-medium">{y}年分</span>
              {t.salaryCount > 0 && (
                <span className="text-muted-foreground">
                  給与 {t.salaryCount}枚: 支払金額 {formatCurrency(t.salaryRevenue)}・源泉徴収税額 {formatCurrency(t.salaryWithholding)}
                </span>
              )}
              {t.businessCount > 0 && (
                <span className="text-muted-foreground">
                  事業の報酬 {t.businessCount}枚: 支払金額 {formatCurrency(t.businessPayments)}・源泉徴収税額{" "}
                  {formatCurrency(t.businessWithholding)}
                </span>
              )}
              {t.pensionCount > 0 && (
                <span className="text-muted-foreground">
                  公的年金等 {t.pensionCount}枚: 支払金額 {formatCurrency(t.pensionRevenue)}・源泉徴収税額{" "}
                  {formatCurrency(t.pensionWithholding)}
                </span>
              )}
            </div>
          ))}
        </div>
      )}

      {slips.length === 0 && !loadError ? (
        <Card>
          <CardContent className="py-12 text-center">
            <FileText className="h-12 w-12 mx-auto text-muted-foreground mb-4" />
            <p className="text-muted-foreground">源泉徴収票がまだありません</p>
            <p className="text-sm text-muted-foreground mt-1">
              画像を選ぶと、この Mac の中で文字を読み取って入力します
            </p>
          </CardContent>
        </Card>
      ) : (
        slips.length > 0 && (
          <Card>
            <CardContent className="p-0">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>年分</TableHead>
                    <TableHead>支払者</TableHead>
                    <TableHead className="text-right">支払金額</TableHead>
                    <TableHead className="text-right">源泉徴収税額</TableHead>
                    <TableHead className="text-right">社会保険料</TableHead>
                    <TableHead className="w-20"></TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {slips.map((slip) => {
                    const k = slipKind(slip);
                    const suspicious = looksLikeBusinessPayment(slip);
                    const noAddress = !(slip.payer_address ?? "").trim() || !(slip.payer_name ?? "").trim();
                    return (
                      <TableRow key={slip.id}>
                        <TableCell className="align-top">{slip.year}年</TableCell>
                        <TableCell className="min-w-48 whitespace-normal align-top">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="[overflow-wrap:anywhere]">{slip.payer_name || "（支払者なし）"}</span>
                            <Badge variant={k === "business" ? "outline" : "secondary"}>
                              {SLIP_KIND_LABEL[k]}
                              {slip.shumoku ? `・${slip.shumoku}` : ""}
                              {k === "pension" ? (Number(slip.pension_over_65) ? "・65歳以上" : "・65歳未満") : ""}
                            </Badge>
                          </div>
                          {slip.payer_address && (
                            <div className="text-xs text-muted-foreground [overflow-wrap:anywhere]">{slip.payer_address}</div>
                          )}
                          {noAddress && (
                            <div className="text-xs text-amber-700">
                              支払者の名前か所在地がありません (e-Tax の所得の内訳に要ります)
                            </div>
                          )}
                          {suspicious && (
                            <div className="text-xs text-amber-700">
                              源泉徴収税額が支払金額のちょうど 10.21% で、社会保険料がありません。報酬・料金の支払調書なら{" "}
                              <button
                                type="button"
                                className="font-medium underline underline-offset-2"
                                onClick={() => changeKind(slip, "business")}
                              >
                                「事業の報酬」にする
                              </button>
                            </div>
                          )}
                          {k === "business" && (
                            <button
                              type="button"
                              className="text-xs text-muted-foreground underline underline-offset-2"
                              onClick={() => changeKind(slip, "salary")}
                            >
                              給与の源泉徴収票だった
                            </button>
                          )}
                        </TableCell>
                        <TableCell className="text-right align-top">{formatCurrency(slip.payment_amount)}</TableCell>
                        <TableCell className="text-right align-top">{formatCurrency(slip.withholding_tax)}</TableCell>
                        <TableCell className="text-right align-top">
                          {k === "business" ? "-" : formatCurrency(slip.social_insurance)}
                        </TableCell>
                        <TableCell className="align-top">
                          <div className="flex justify-end gap-1">
                            <Button
                              variant="ghost"
                              size="sm"
                              onClick={() => openEdit(slip)}
                              className="h-8 w-8 p-0"
                              aria-label="直す"
                            >
                              <Pencil className="h-3 w-3" />
                            </Button>
                            <Button
                              variant="ghost"
                              size="sm"
                              onClick={() => handleDelete(slip.id)}
                              className="h-8 w-8 p-0"
                              aria-label="削除"
                            >
                              <Trash2 className="h-3 w-3" />
                            </Button>
                          </div>
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            </CardContent>
          </Card>
        )
      )}
    </div>
  );
}
