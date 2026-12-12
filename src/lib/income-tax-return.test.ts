import { describe, it, expect } from "vitest";
import {
  computeIncomeTaxReturn,
  looksLikeBusinessPayment,
  totalSlips,
  type IncomeTaxReturnInput,
} from "@/lib/income-tax-return";
import type { WithholdingSlip } from "@/types";

function slip(p: Partial<WithholdingSlip>): WithholdingSlip {
  return {
    id: Math.random().toString(36).slice(2),
    user_id: "local-user",
    year: 2026,
    income_kind: "salary",
    shumoku: null,
    payer_name: "株式会社サンプル",
    payer_address: "東京都千代田区千代田1-1-1",
    payment_amount: 0,
    withholding_tax: 0,
    social_insurance: 0,
    life_insurance_deduction: 0,
    earthquake_insurance_deduction: 0,
    housing_loan_deduction: 0,
    dependents_count: 0,
    image_url: null,
    ocr_text: null,
    created_at: "",
    ...p,
  };
}

function input(p: Partial<IncomeTaxReturnInput>): IncomeTaxReturnInput {
  return {
    year: 2026,
    returnType: "blue",
    revenue: 0,
    expense: 0,
    slips: [],
    extraSocialInsurance: 0,
    extraWithholding: 0,
    lifeInsurance: 0,
    earthquakeInsurance: 0,
    spouse: 0,
    dependents: 0,
    medical: 0,
    smallBusiness: 0,
    ...p,
  };
}

describe("computeIncomeTaxReturn — 事業所得だけ", () => {
  it("青色申告特別控除の後の所得で基礎控除を決め、税額まで", () => {
    const r = computeIncomeTaxReturn(input({ revenue: 3_000_000, expense: 1_000_000, extraSocialInsurance: 200_000 }));
    expect(r.businessProfit).toBe(2_000_000);
    expect(r.blueDeduction).toBe(650_000);
    expect(r.businessIncome).toBe(1_350_000);
    expect(r.salaryRevenue).toBe(0);
    expect(r.totalIncome).toBe(1_350_000);
    expect(r.basicDeduction).toBe(1_040_000);
    expect(r.socialInsurance).toBe(200_000);
    expect(r.taxableIncome).toBe(110_000);
    expect(r.incomeTax).toBe(5_500);
    expect(r.reconstructionTax).toBe(115);
    expect(r.taxDue).toBe(5_600);
    expect(r.notes).toEqual([]);
  });

  it("白色申告は青色申告特別控除なし。赤字の年は 0 で、所得もマイナスのまま", () => {
    const white = computeIncomeTaxReturn(input({ returnType: "white", revenue: 1_000_000, expense: 400_000 }));
    expect(white.blueDeduction).toBe(0);
    expect(white.businessIncome).toBe(600_000);
    const loss = computeIncomeTaxReturn(input({ revenue: 100_000, expense: 300_000 }));
    expect(loss.blueDeduction).toBe(0);
    expect(loss.businessIncome).toBe(-200_000);
    expect(loss.totalIncome).toBe(0);
    expect(loss.taxDue).toBe(0);
    expect(loss.notes.some((n) => n.includes("繰り越せます"))).toBe(true);
  });
});

describe("computeIncomeTaxReturn — 給与所得のある年", () => {
  it("給与所得控除の後の給与所得を足し、源泉徴収票の社会保険料・源泉徴収税額を入れる", () => {
    const r = computeIncomeTaxReturn(
      input({
        revenue: 3_000_000,
        expense: 1_000_000,
        slips: [slip({ payment_amount: 1_200_000, withholding_tax: 20_000, social_insurance: 150_000 })],
      }),
    );
    expect(r.salaryRevenue).toBe(1_200_000);
    expect(r.salaryIncome).toBe(460_000);
    expect(r.totalIncome).toBe(1_810_000);
    expect(r.basicDeduction).toBe(1_040_000);
    expect(r.socialInsurance).toBe(150_000);
    expect(r.taxableIncome).toBe(620_000);
    expect(r.incomeTax).toBe(31_000);
    expect(r.reconstructionTax).toBe(651);
    expect(r.withholdingTotal).toBe(20_000);
    expect(r.taxDue).toBe(11_600);
  });

  it("2 か所の給与は合計してから給与所得控除を引く。画面の社会保険料・源泉徴収税額は足す", () => {
    const r = computeIncomeTaxReturn(
      input({
        slips: [
          slip({ payment_amount: 600_000, withholding_tax: 0, social_insurance: 50_000 }),
          slip({ payment_amount: 900_000, withholding_tax: 30_000, social_insurance: 0 }),
        ],
        extraSocialInsurance: 210_000,
        extraWithholding: 5_000,
      }),
    );
    expect(r.salaryRevenue).toBe(1_500_000);
    expect(r.salaryIncome).toBe(760_000); // 600,000 と 900,000 を別々に引くと 0 + 160,000 になる
    expect(r.socialInsurance).toBe(260_000);
    expect(r.withholdingTotal).toBe(35_000);
    expect(r.taxDue).toBe(-35_000); // 課税される所得が 0 → 全額還付
  });

  it("事業の赤字は給与所得から引く (損益通算)", () => {
    const r = computeIncomeTaxReturn(
      input({ revenue: 500_000, expense: 900_000, slips: [slip({ payment_amount: 3_000_000 })] }),
    );
    expect(r.businessIncome).toBe(-400_000);
    expect(r.salaryIncome).toBe(2_020_000);
    expect(r.totalIncome).toBe(1_620_000);
    expect(r.taxableIncome).toBe(580_000);
    expect(r.notes).toEqual([]);
  });

  it("報酬の支払調書は、源泉徴収税額だけを足す (支払金額は帳簿の売上にある)", () => {
    const r = computeIncomeTaxReturn(
      input({
        revenue: 2_000_000,
        expense: 500_000,
        slips: [slip({ income_kind: "business", payment_amount: 300_000, withholding_tax: 30_630, social_insurance: 9_999 })],
      }),
    );
    expect(r.salaryRevenue).toBe(0);
    expect(r.socialInsurance).toBe(0); // 支払調書の社会保険料欄は使わない
    expect(r.withholdingTotal).toBe(30_630);
    expect(r.slips.businessPayments).toBe(300_000);
    expect(r.totalIncome).toBe(850_000);
  });

  it("生命保険料・地震保険料の控除は、画面が空なら源泉徴収票の額を使う", () => {
    const slips = [slip({ payment_amount: 2_000_000, life_insurance_deduction: 40_000, earthquake_insurance_deduction: 5_000 })];
    const filled = computeIncomeTaxReturn(input({ slips }));
    expect(filled.lifeInsurance).toBe(40_000);
    expect(filled.earthquakeInsurance).toBe(5_000);
    expect(filled.filledFromSlips).toEqual({ lifeInsurance: true, earthquakeInsurance: true });
    const typed = computeIncomeTaxReturn(input({ slips, lifeInsurance: 70_000 }));
    expect(typed.lifeInsurance).toBe(70_000);
    expect(typed.filledFromSlips.lifeInsurance).toBe(false);
  });

  it("給与が 850 万円を超える・住宅借入金等特別控除がある時は、計算していないことを知らせる", () => {
    const r = computeIncomeTaxReturn(
      input({ slips: [slip({ payment_amount: 9_000_000, housing_loan_deduction: 120_000, social_insurance: 1_200_000 })] }),
    );
    expect(r.salaryIncome).toBe(7_050_000);
    expect(r.notes.some((n) => n.includes("所得金額調整控除"))).toBe(true);
    expect(r.notes.some((n) => n.includes("住宅借入金等特別控除"))).toBe(true);
  });

  it("令和7年分は給与所得控除の最低額 65 万円・その年の基礎控除", () => {
    const r = computeIncomeTaxReturn(input({ year: 2025, slips: [slip({ year: 2025, payment_amount: 1_200_000 })] }));
    expect(r.salaryIncome).toBe(550_000);
    expect(r.basicDeduction).toBe(950_000);
    expect(r.taxableIncome).toBe(0);
  });
});

describe("源泉徴収票の集計・見分け", () => {
  it("種類の無い古い行は給与として数える", () => {
    const t = totalSlips([slip({ income_kind: null, payment_amount: 100 }), slip({ income_kind: "business", payment_amount: 50 })]);
    expect(t.salaryCount).toBe(1);
    expect(t.salaryRevenue).toBe(100);
    expect(t.businessCount).toBe(1);
  });

  it("源泉徴収税額がちょうど 10.21% (100 万円超は 20.42%) で社会保険料の無い「給与」は、報酬の支払調書かもしれない", () => {
    expect(looksLikeBusinessPayment(slip({ payment_amount: 300_000, withholding_tax: 30_630 }))).toBe(true);
    expect(looksLikeBusinessPayment(slip({ payment_amount: 1_500_000, withholding_tax: 204_200 }))).toBe(true);
    expect(looksLikeBusinessPayment(slip({ payment_amount: 33_333, withholding_tax: 3_403 }))).toBe(true);
    expect(looksLikeBusinessPayment(slip({ payment_amount: 300_000, withholding_tax: 30_630, social_insurance: 1 }))).toBe(false);
    expect(looksLikeBusinessPayment(slip({ payment_amount: 3_000_000, withholding_tax: 60_000 }))).toBe(false);
    expect(looksLikeBusinessPayment(slip({ income_kind: "business", payment_amount: 300_000, withholding_tax: 30_630 }))).toBe(false);
  });
});
