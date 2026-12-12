/**
 * 確定申告 (所得税) の計算。事業所得 (帳簿) + 給与所得 (源泉徴収票) から税額までを、申告書と同じ順で求める。
 *
 *   事業所得 = 売上 − 経費 − 青色申告特別控除 (控除は事業の所得が上限)
 *   給与所得 = 給与の収入 (源泉徴収票の支払金額の合計) − 給与所得控除 (tax-calculator.ts calculateSalaryIncome)
 *   合計所得金額 = 事業所得 + 給与所得 (事業の赤字は給与所得から引く = 損益通算。0 未満は 0)
 *   基礎控除は合計所得金額で判定する
 *   課税される所得金額 = 合計所得金額 − 所得控除 (千円未満切捨て)
 *   源泉徴収税額 = 源泉徴収票 (給与・事業の報酬) の合計 + 画面で入れた分
 *
 * 源泉徴収票は 2 種類ある (withholding_slips.income_kind):
 *   salary   = 給与所得の源泉徴収票。支払金額を給与の収入に、社会保険料を社会保険料控除に足す
 *   business = 報酬・料金などの支払調書。売上は帳簿に入っているので、源泉徴収税額だけを足す
 *
 * 計算していないもの (notes で知らせる): 所得金額調整控除 / 住宅借入金等特別控除 / 純損失の繰越し
 */
import type { WithholdingIncomeKind, WithholdingSlip } from "@/types";
import {
  calculateBasicDeduction,
  calculateIncomeTax,
  calculateReconstructionTax,
  calculateSalaryIncome,
  calculateTaxDue,
  capBlueDeduction,
} from "@/lib/tax-calculator";

/** 青色申告特別控除の上限 (e-Tax で申告・電子帳簿の要件を満たす時) */
export const BLUE_SPECIAL_DEDUCTION_MAX = 650_000;

/** 所得金額調整控除が関わる給与の収入 (これを超えると、子・特別障害者がいる人は控除を受けられる) */
export const INCOME_ADJUSTMENT_SALARY_THRESHOLD = 8_500_000;

/** 源泉徴収票の種類 (古い行・不明な値は給与) */
export function slipKind(slip: Pick<WithholdingSlip, "income_kind">): WithholdingIncomeKind {
  return slip.income_kind === "business" ? "business" : "salary";
}

export const SLIP_KIND_LABEL: Record<WithholdingIncomeKind, string> = {
  salary: "給与",
  business: "事業の報酬",
};

/** e-Tax「所得の内訳」の種目の既定 (利用者が書いていない時) */
export const DEFAULT_SHUMOKU: Record<WithholdingIncomeKind, string> = {
  salary: "給料・賞与",
  business: "報酬",
};

export interface SlipTotals {
  salaryCount: number;
  /** 給与の収入金額 (給与の源泉徴収票の支払金額の合計) */
  salaryRevenue: number;
  salaryWithholding: number;
  salarySocialInsurance: number;
  salaryLifeInsurance: number;
  salaryEarthquakeInsurance: number;
  /** 年末調整で受けた住宅借入金等特別控除の額 (この計算には入れない) */
  salaryHousingLoan: number;
  businessCount: number;
  /** 事業の報酬の支払金額 (帳簿の売上に入っている前提。申告書には足さない) */
  businessPayments: number;
  businessWithholding: number;
}

const int = (v: number | null | undefined): number => Math.max(0, Math.round(Number(v) || 0));

export function totalSlips(slips: WithholdingSlip[]): SlipTotals {
  const t: SlipTotals = {
    salaryCount: 0,
    salaryRevenue: 0,
    salaryWithholding: 0,
    salarySocialInsurance: 0,
    salaryLifeInsurance: 0,
    salaryEarthquakeInsurance: 0,
    salaryHousingLoan: 0,
    businessCount: 0,
    businessPayments: 0,
    businessWithholding: 0,
  };
  for (const s of slips) {
    if (slipKind(s) === "business") {
      t.businessCount++;
      t.businessPayments += int(s.payment_amount);
      t.businessWithholding += int(s.withholding_tax);
    } else {
      t.salaryCount++;
      t.salaryRevenue += int(s.payment_amount);
      t.salaryWithholding += int(s.withholding_tax);
      t.salarySocialInsurance += int(s.social_insurance);
      t.salaryLifeInsurance += int(s.life_insurance_deduction);
      t.salaryEarthquakeInsurance += int(s.earthquake_insurance_deduction);
      t.salaryHousingLoan += int(s.housing_loan_deduction);
    }
  }
  return t;
}

export interface IncomeTaxReturnInput {
  year: number;
  returnType: "blue" | "white";
  /** 帳簿の売上・経費 (売上原価を含む) */
  revenue: number;
  expense: number;
  /** その年の源泉徴収票 */
  slips: WithholdingSlip[];
  /** 源泉徴収票に載っていない社会保険料 (国民年金・国民健康保険など) */
  extraSocialInsurance: number;
  /** 源泉徴収票を登録していない源泉徴収税額 */
  extraWithholding: number;
  /** 生命保険料控除・地震保険料控除の額。0 なら源泉徴収票の控除額を使う */
  lifeInsurance: number;
  earthquakeInsurance: number;
  spouse: number;
  dependents: number;
  medical: number;
  smallBusiness: number;
  /** 青色申告特別控除の上限 (省略時 65 万円) */
  blueMax?: number;
}

export interface IncomeTaxReturnResult {
  /** 事業の「売上 − 経費」(tax_returns.income_total) */
  businessProfit: number;
  blueDeduction: number;
  /** 事業所得 (青色申告特別控除の後。赤字はマイナス) */
  businessIncome: number;
  salaryRevenue: number;
  salaryIncome: number;
  /** 合計所得金額 (損益通算の後。0 未満は 0) */
  totalIncome: number;
  basicDeduction: number;
  /** 社会保険料控除 (源泉徴収票 + 画面の入力) */
  socialInsurance: number;
  lifeInsurance: number;
  earthquakeInsurance: number;
  /** 源泉徴収票の額を使った控除 (画面が空だった) */
  filledFromSlips: { lifeInsurance: boolean; earthquakeInsurance: boolean };
  deductionTotal: number;
  taxableIncome: number;
  incomeTax: number;
  reconstructionTax: number;
  withholdingTotal: number;
  /** 納める税金 (百円未満切捨て)。還付はマイナス */
  taxDue: number;
  slips: SlipTotals;
  /** この計算に入っていないもの (利用者が自分で確かめる) */
  notes: string[];
}

const yen = (v: number) => `${v.toLocaleString("ja-JP")} 円`;

export function computeIncomeTaxReturn(input: IncomeTaxReturnInput): IncomeTaxReturnResult {
  const slips = totalSlips(input.slips);
  const businessProfit = Math.round(input.revenue - input.expense);
  // 青色申告特別控除は事業の所得が上限 (赤字・少額の黒字の年に、所得をマイナスにしない)
  const blueDeduction =
    input.returnType === "blue" ? capBlueDeduction(input.blueMax ?? BLUE_SPECIAL_DEDUCTION_MAX, businessProfit) : 0;
  const businessIncome = businessProfit - blueDeduction;
  const salaryRevenue = slips.salaryRevenue;
  const salaryIncome = calculateSalaryIncome(salaryRevenue, input.year);
  // 事業の赤字は給与所得から引く (損益通算)。引き切れない赤字の繰越しは扱っていない
  const totalIncome = Math.max(0, businessIncome + salaryIncome);
  // 基礎控除は合計所得金額 (青色申告特別控除の後・給与所得を含む) で判定する
  const basicDeduction = calculateBasicDeduction(totalIncome, input.year);

  const socialInsurance = slips.salarySocialInsurance + int(input.extraSocialInsurance);
  const lifeFromSlips = int(input.lifeInsurance) === 0 && slips.salaryLifeInsurance > 0;
  const earthquakeFromSlips = int(input.earthquakeInsurance) === 0 && slips.salaryEarthquakeInsurance > 0;
  const lifeInsurance = lifeFromSlips ? slips.salaryLifeInsurance : int(input.lifeInsurance);
  const earthquakeInsurance = earthquakeFromSlips ? slips.salaryEarthquakeInsurance : int(input.earthquakeInsurance);

  const deductionTotal =
    basicDeduction +
    socialInsurance +
    lifeInsurance +
    earthquakeInsurance +
    int(input.spouse) +
    int(input.dependents) +
    int(input.medical) +
    int(input.smallBusiness);
  const taxableIncome = Math.max(0, Math.floor((totalIncome - deductionTotal) / 1000) * 1000);
  const incomeTax = calculateIncomeTax(taxableIncome);
  const reconstructionTax = calculateReconstructionTax(incomeTax);
  const withholdingTotal = slips.salaryWithholding + slips.businessWithholding + int(input.extraWithholding);
  const taxDue = calculateTaxDue(incomeTax, reconstructionTax, withholdingTotal);

  const notes: string[] = [];
  if (salaryRevenue > INCOME_ADJUSTMENT_SALARY_THRESHOLD) {
    notes.push(
      `給与の収入が ${yen(INCOME_ADJUSTMENT_SALARY_THRESHOLD)} を超えています。23 歳未満の扶養親族・特別障害者 (本人・配偶者・扶養親族) が` +
        "いる時は、所得金額調整控除 (最大 15 万円) を受けられますが、この計算には入っていません。"
    );
  }
  if (slips.salaryHousingLoan > 0) {
    notes.push(
      `源泉徴収票に住宅借入金等特別控除 (${yen(slips.salaryHousingLoan)}) があります。この計算には入っていないので、` +
        "税額が実際より多く出ています。申告する時は、確定申告書等作成コーナーで控除を入れてください。"
    );
  }
  if (businessIncome + salaryIncome < 0) {
    notes.push(
      `事業の赤字 (${yen(-businessIncome)}) が、給与所得から引き切れません。青色申告なら、引き切れない分を翌年以後に` +
        "繰り越せます (純損失の繰越し・第四表)。この計算では扱っていません。"
    );
  }

  return {
    businessProfit,
    blueDeduction,
    businessIncome,
    salaryRevenue,
    salaryIncome,
    totalIncome,
    basicDeduction,
    socialInsurance,
    lifeInsurance,
    earthquakeInsurance,
    filledFromSlips: { lifeInsurance: lifeFromSlips, earthquakeInsurance: earthquakeFromSlips },
    deductionTotal,
    taxableIncome,
    incomeTax,
    reconstructionTax,
    withholdingTotal,
    taxDue,
    slips,
    notes,
  };
}

/** 計算結果を tax_returns の列に (確定申告ページが保存する形。e-Tax の XTX はこの行から作る) */
export function taxReturnColumns(input: IncomeTaxReturnInput, r: IncomeTaxReturnResult) {
  return {
    year: input.year,
    return_type: input.returnType,
    status: "calculated" as const,
    revenue_total: Math.round(input.revenue),
    expense_total: Math.round(input.expense),
    income_total: r.businessProfit,
    salary_revenue: r.salaryRevenue,
    salary_income: r.salaryIncome,
    basic_deduction: r.basicDeduction,
    social_insurance_deduction: r.socialInsurance,
    extra_social_insurance: int(input.extraSocialInsurance),
    life_insurance_deduction: r.lifeInsurance,
    earthquake_insurance_deduction: r.earthquakeInsurance,
    spouse_deduction: int(input.spouse),
    dependents_deduction: int(input.dependents),
    medical_deduction: int(input.medical),
    small_business_deduction: int(input.smallBusiness),
    blue_special_deduction: r.blueDeduction,
    taxable_income: r.taxableIncome,
    income_tax: r.incomeTax,
    reconstruction_tax: r.reconstructionTax,
    withholding_total: r.withholdingTotal,
    extra_withholding: int(input.extraWithholding),
    tax_due: r.taxDue,
  };
}

/**
 * 報酬の支払調書を、給与の源泉徴収票として登録していそうか。
 * 報酬・料金の源泉徴収は支払金額の 10.21% (100 万円を超える分は 20.42%)。給与の源泉徴収票には
 * ふつう社会保険料が載る。両方に当てはまる時だけ疑う (決めつけずに、画面で確かめてもらう)
 */
export function looksLikeBusinessPayment(slip: WithholdingSlip): boolean {
  if (slipKind(slip) !== "salary") return false;
  const pay = int(slip.payment_amount);
  const tax = int(slip.withholding_tax);
  if (pay <= 0 || tax <= 0 || int(slip.social_insurance) > 0) return false;
  // 浮動小数の掛け算で 1 円ずれないよう、整数で計算する
  const expected =
    pay <= 1_000_000 ? Math.floor((pay * 1021) / 10_000) : 102_100 + Math.floor(((pay - 1_000_000) * 2042) / 10_000);
  return Math.abs(tax - expected) <= 1;
}
