/**
 * 確定申告・青色申告決算書の簡易PDF出力
 *
 * 注意: 国税庁の正式な OCR 用書類フォーマットを完全再現する訳ではなく、
 * 内容確認用の帳票を生成する。電子申告する場合は、ここで生成したPDFを
 * 参考に国税庁e-Taxサイトに自分で金額を入力する使い方を想定。
 */

import { PDFDocument, rgb } from "pdf-lib";
import type { TaxReturn, TaxReturnExpense } from "@/types";
import { embedJapaneseFonts } from "@/lib/pdf-fonts";
import { parseSeparateDetail } from "@/lib/separate-transfer";

export async function exportTaxReturnPdf(
  taxReturn: TaxReturn,
  expenses: TaxReturnExpense[]
): Promise<Uint8Array> {
  const pdf = await PDFDocument.create();
  const { regular: font, bold } = await embedJapaneseFonts(pdf);

  // ページ1: 確定申告書 概要
  const page1 = pdf.addPage([595, 842]); // A4
  const { width } = page1.getSize();

  let y = 800;
  const drawText = (text: string, x: number, opts: { size?: number; bold?: boolean } = {}) => {
    page1.drawText(text, {
      x,
      y,
      size: opts.size ?? 11,
      font: opts.bold ? bold : font,
      color: rgb(0, 0, 0),
    });
  };
  const hr = () => {
    page1.drawLine({
      start: { x: 40, y: y - 4 },
      end: { x: width - 40, y: y - 4 },
      thickness: 0.5,
      color: rgb(0.6, 0.6, 0.6),
    });
  };

  drawText(`Kakutei Shinkoku ${taxReturn.year}`, 40, { size: 18, bold: true });
  y -= 24;
  drawText(`Return type: ${taxReturn.return_type === "blue" ? "Blue form (65k special deduction)" : "White form"}`, 40);
  y -= 16;
  drawText(`Status: ${taxReturn.status}`, 40);
  y -= 24;
  hr();
  y -= 20;

  // 収支
  drawText("1. Income summary", 40, { size: 13, bold: true });
  y -= 18;
  const rows1: [string, number][] = [
    ["Revenue total", taxReturn.revenue_total],
    ["Expense total", -taxReturn.expense_total],
    ["Income (net)", taxReturn.income_total],
    ["Blue special deduction", -taxReturn.blue_special_deduction],
  ];
  // 給与のある年: 給与の収入・給与所得控除・所得金額調整控除・給与所得
  const salaryRevenue = taxReturn.salary_revenue ?? 0;
  const adjustment = taxReturn.income_adjustment ?? 0;
  if (salaryRevenue > 0) {
    const salaryIncome = taxReturn.salary_income ?? 0;
    rows1.push(["Salary revenue", salaryRevenue], ["Employment income deduction", -(salaryRevenue - salaryIncome - adjustment)]);
    if (adjustment > 0) rows1.push(["Income amount adjustment deduction", -adjustment]);
    rows1.push(["Salary income", salaryIncome]);
  }
  // 公的年金等のある年
  const pensionRevenue = taxReturn.pension_revenue ?? 0;
  if (pensionRevenue > 0) {
    const pensionIncome = taxReturn.pension_income ?? 0;
    rows1.push(
      ["Public pension revenue", pensionRevenue],
      ["Public pension deduction", -(pensionRevenue - pensionIncome)],
      ["Pension income (miscellaneous)", pensionIncome],
    );
  }
  // 土地・建物の譲渡 (分離課税)。益がある年だけ (全体で損の年は、申告書に入れない)。
  // 合計所得金額には、特別控除を差し引く前の益が入る
  const separate = parseSeparateDetail(taxReturn.separate_detail);
  const separateResult = separate.tax ? separate.result : null;
  if (separateResult) {
    rows1.push(["Real estate gains (separate, before deduction)", separateResult.net]);
  }
  if (
    taxReturn.total_income != null &&
    (salaryRevenue > 0 || pensionRevenue > 0 || taxReturn.income_total < 0 || separateResult)
  ) {
    rows1.push(["Total income", taxReturn.total_income]);
  }
  if (separateResult && separateResult.specialTotal > 0) {
    rows1.push(["Special deduction for real estate gains", -separateResult.specialTotal]);
  }
  if ((taxReturn.loss_carryforward_used ?? 0) > 0) {
    rows1.push(["Net loss carried from prior years", -(taxReturn.loss_carryforward_used ?? 0)]);
  }
  if ((taxReturn.transfer_income ?? 0) !== 0) {
    rows1.push(["Capital gains (general, after special deduction)", taxReturn.transfer_income ?? 0]);
  }
  if ((taxReturn.net_loss ?? 0) > 0) {
    const carryback = Math.min(taxReturn.net_loss ?? 0, taxReturn.loss_carryback ?? 0);
    if (carryback > 0) rows1.push(["Net loss carried back to prior year", carryback]);
    rows1.push(["Net loss to carry forward (Table 4)", (taxReturn.net_loss ?? 0) - carryback]);
  }
  for (const [label, amount] of rows1) {
    drawText(label, 60);
    drawText(`${amount.toLocaleString()} JPY`, 380);
    y -= 16;
  }
  y -= 10;
  hr();
  y -= 20;

  // 所得控除
  drawText("2. Deductions", 40, { size: 13, bold: true });
  y -= 18;
  const rows2: [string, number][] = [
    ["Basic", taxReturn.basic_deduction],
    ["Social insurance", taxReturn.social_insurance_deduction],
    ["Life insurance", taxReturn.life_insurance_deduction],
    ["Earthquake insurance", taxReturn.earthquake_insurance_deduction],
    ["Spouse", taxReturn.spouse_deduction],
    ["Dependents", taxReturn.dependents_deduction],
    ["Medical", taxReturn.medical_deduction],
    ["Small business mutual aid", taxReturn.small_business_deduction],
  ];
  // 家族・寄附金の控除は、ある年だけ出す (行が増えてページの下にはみ出さないように)
  const extraDeductions: [string, number][] = [
    ["Specific relative special", taxReturn.specific_relative_deduction ?? 0],
    ["Disability", taxReturn.disability_deduction ?? 0],
    ["Widow / single parent", taxReturn.single_parent_deduction ?? 0],
    ["Donations", taxReturn.donation_deduction ?? 0],
  ];
  rows2.push(...extraDeductions.filter(([, amount]) => amount > 0));
  for (const [label, amount] of rows2) {
    drawText(label, 60);
    drawText(`${amount.toLocaleString()} JPY`, 380);
    y -= 16;
  }
  y -= 10;
  hr();
  y -= 20;

  // 税額
  drawText("3. Tax calculation", 40, { size: 13, bold: true });
  y -= 18;
  const separateTax = Math.max(0, taxReturn.separate_tax ?? 0);
  const rows3: [string, number][] = [
    // 土地・建物を売った年は、総合課税と分離課税の税額を分けて出す
    ...(separateResult
      ? ([
          ["Taxable income (general)", taxReturn.taxable_income],
          ["Income tax (general)", taxReturn.income_tax - separateTax],
          ["Income tax on real estate gains (separate)", separateTax],
          ["Income tax total", taxReturn.income_tax],
        ] as [string, number][])
      : ([
          ["Taxable income", taxReturn.taxable_income],
          ["Income tax", taxReturn.income_tax],
        ] as [string, number][])),
    ...((taxReturn.housing_loan_credit ?? 0) > 0
      ? ([["Housing loan credit", -(taxReturn.housing_loan_credit ?? 0)]] as [string, number][])
      : []),
    ["Reconstruction surtax", taxReturn.reconstruction_tax],
    ["Withholding credit", -taxReturn.withholding_total],
    ["Tax due", taxReturn.tax_due],
  ];
  for (const [label, amount] of rows3) {
    drawText(label, 60, { bold: label === "Tax due" });
    drawText(`${amount.toLocaleString()} JPY`, 380, { bold: label === "Tax due" });
    y -= 16;
  }

  // ページ2: 経費内訳
  if (expenses.length > 0) {
    const page2 = pdf.addPage([595, 842]);
    let py = 800;
    page2.drawText("Expense breakdown", {
      x: 40,
      y: py,
      size: 16,
      font: bold,
      color: rgb(0, 0, 0),
    });
    py -= 24;
    page2.drawText("Code", { x: 40, y: py, size: 10, font: bold });
    page2.drawText("Account", { x: 120, y: py, size: 10, font: bold });
    page2.drawText("Amount", { x: 420, y: py, size: 10, font: bold });
    py -= 14;
    page2.drawLine({
      start: { x: 40, y: py + 2 },
      end: { x: width - 40, y: py + 2 },
      thickness: 0.5,
      color: rgb(0.6, 0.6, 0.6),
    });
    py -= 6;

    for (const e of expenses.sort((a, b) => a.account_code.localeCompare(b.account_code))) {
      if (py < 60) break;
      page2.drawText(e.account_code, { x: 40, y: py, size: 10, font });
      page2.drawText(e.account_name, { x: 120, y: py, size: 10, font });
      page2.drawText(`${e.amount.toLocaleString()} JPY`, { x: 420, y: py, size: 10, font });
      py -= 14;
    }
  }

  return pdf.save();
}

/**
 * Round 22 ⓔ: 会計年度サマリ PDF.
 *
 * 確定申告期に「年間まとめ」を 1 枚で見るためのレビュー用 PDF。
 * - 売上 / 経費 / 仕訳件数 / 領収書件数 / 月次グラフ (ASCII bar)
 * - account_code 別の支出 Top 10
 *
 * embedJapaneseFonts がプロジェクト共通の日本語フォントを埋め込むので
 * 表示はそのまま日本語で描ける。pdf-lib は ASCII フォントしか扱えないので、
 * embed 失敗時は ASCII (英) で fallback する。
 */
export interface FiscalYearSummary {
  year: number;
  receiptCount: number;
  journalCount: number;
  monthly: { month: string; income: number; expense: number }[]; // 12 行
  topExpenses: { account_code: string; account_name: string; amount: number }[];
  /** Round 23 ⓔ: PDF ヘッダに出す発行者情報 (issuer_settings から) */
  issuer?: {
    business_name?: string | null;
    owner_name?: string | null;
    address?: string | null;
    registered_number?: string | null;
  };
}

export async function exportFiscalYearSummaryPdf(
  s: FiscalYearSummary,
): Promise<Uint8Array> {
  const pdf = await PDFDocument.create();
  let regular, bold;
  try {
    const fonts = await embedJapaneseFonts(pdf);
    regular = fonts.regular;
    bold = fonts.bold;
  } catch {
    // 日本語フォント埋め込み失敗 → 標準フォント (ASCII のみ) で fallback
    const { StandardFonts } = await import("pdf-lib");
    regular = await pdf.embedFont(StandardFonts.Helvetica);
    bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  }

  const page = pdf.addPage([595, 842]); // A4
  const { width } = page.getSize();
  let y = 800;

  const fmtJpy = (n: number) =>
    "¥ " + new Intl.NumberFormat("ja-JP").format(Math.round(n));

  const draw = (text: string, x: number, opts: { size?: number; b?: boolean } = {}) => {
    page.drawText(text, {
      x,
      y,
      size: opts.size ?? 11,
      font: opts.b ? bold : regular,
      color: rgb(0, 0, 0),
    });
  };
  const hr = () => {
    page.drawLine({
      start: { x: 40, y: y - 4 },
      end: { x: width - 40, y: y - 4 },
      thickness: 0.5,
      color: rgb(0.6, 0.6, 0.6),
    });
  };

  // ヘッダ (左) — タイトル + 生成日時
  draw(`KAIKEI LOCAL — 年度サマリ FY${s.year}`, 40, { size: 18, b: true });

  // Round 23 ⓔ: 発行者情報 (右上) — issuer_settings から自動引き
  if (s.issuer) {
    const issY = y;
    const rightX = width - 40;
    const drawRight = (text: string, yy: number, opts: { size?: number; b?: boolean } = {}) => {
      const size = opts.size ?? 9;
      const f = opts.b ? bold : regular;
      const w = f.widthOfTextAtSize(text, size);
      page.drawText(text, {
        x: rightX - w,
        y: yy,
        size,
        font: f,
        color: rgb(0, 0, 0),
      });
    };
    let yy = issY + 4;
    if (s.issuer.business_name) {
      drawRight(s.issuer.business_name, yy, { size: 11, b: true });
      yy -= 13;
    }
    if (s.issuer.owner_name) {
      drawRight(s.issuer.owner_name, yy, { size: 9 });
      yy -= 11;
    }
    if (s.issuer.address) {
      // 住所が長い場合は 1 行に収まる程度に切る (PDF は折り返し非対応)
      const addr = s.issuer.address.length > 40
        ? s.issuer.address.slice(0, 40) + "…"
        : s.issuer.address;
      drawRight(addr, yy, { size: 8 });
      yy -= 10;
    }
    if (s.issuer.registered_number) {
      drawRight(`登録番号: ${s.issuer.registered_number}`, yy, { size: 8 });
    }
  }

  y -= 22;
  draw(`生成日時: ${new Date().toLocaleString("ja-JP")}`, 40, { size: 9 });
  y -= 18;
  hr();
  y -= 20;

  // 全体集計
  const totalInc = s.monthly.reduce((a, b) => a + b.income, 0);
  const totalExp = s.monthly.reduce((a, b) => a + b.expense, 0);
  const diff = totalInc - totalExp;

  draw("全体集計", 40, { size: 13, b: true });
  y -= 18;
  draw(`売上合計: ${fmtJpy(totalInc)}`, 50);
  y -= 16;
  draw(`経費合計: ${fmtJpy(totalExp)}`, 50);
  y -= 16;
  draw(`差引 (利益): ${fmtJpy(diff)}`, 50, { b: true });
  y -= 16;
  draw(`仕訳件数: ${s.journalCount} 件 / 領収書件数: ${s.receiptCount} 件`, 50);
  y -= 24;
  hr();
  y -= 20;

  // 月次グラフ (ASCII bar — pdf-lib に matplotlib は無いので簡易表示)
  draw("月次推移", 40, { size: 13, b: true });
  y -= 16;
  const maxVal = Math.max(
    1,
    ...s.monthly.flatMap((m) => [Math.abs(m.income), Math.abs(m.expense)]),
  );
  const BAR_W = 40;
  const BAR_X_START = 90;
  for (const m of s.monthly) {
    const incLen = Math.round((Math.abs(m.income) / maxVal) * 30);
    const expLen = Math.round((Math.abs(m.expense) / maxVal) * 30);
    draw(`${Number(m.month)}月`, 50, { size: 9 });
    // 売上 bar (緑)
    if (incLen > 0) {
      page.drawRectangle({
        x: BAR_X_START,
        y: y - 2,
        width: incLen * 4,
        height: 5,
        color: rgb(0.3, 0.7, 0.3),
      });
    }
    draw(fmtJpy(m.income), BAR_X_START + BAR_W * 3.5, { size: 8 });
    y -= 8;
    // 経費 bar (赤)
    if (expLen > 0) {
      page.drawRectangle({
        x: BAR_X_START,
        y: y - 2,
        width: expLen * 4,
        height: 5,
        color: rgb(0.8, 0.4, 0.4),
      });
    }
    draw(fmtJpy(m.expense), BAR_X_START + BAR_W * 3.5, { size: 8 });
    y -= 12;
  }
  y -= 8;
  hr();
  y -= 16;

  // 支出 Top 10
  draw("勘定科目別 支出 Top 10", 40, { size: 13, b: true });
  y -= 18;
  if (s.topExpenses.length === 0) {
    draw("(該当なし)", 50, { size: 10 });
    y -= 14;
  } else {
    for (const e of s.topExpenses.slice(0, 10)) {
      draw(
        `${e.account_code}  ${e.account_name}`,
        50,
        { size: 10 },
      );
      draw(fmtJpy(e.amount), 400, { size: 10 });
      y -= 14;
    }
  }
  y -= 8;
  hr();
  y -= 16;

  draw(
    "このサマリは確定申告の参考用です。e-Tax 提出前に税理士・税務署にご確認ください。",
    40,
    { size: 8 },
  );

  return pdf.save();
}

export function downloadBlob(data: Uint8Array, filename: string) {
  const blob = new Blob([data as BlobPart], { type: "application/pdf" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}
