import { describe, it, expect } from "vitest";
import {
  applyLossCarryforward,
  carriedLossesFromReturns,
  computeIncomeTaxReturn,
  looksLikeBusinessPayment,
  parseLossDetail,
  taxReturnColumns,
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
    expect(loss.netLoss).toBe(200_000);
    expect(loss.info.some((n) => n.includes("繰り越せます") && n.includes("第四表"))).toBe(true);
    // 白色申告の赤字は繰り越せない
    const whiteLoss = computeIncomeTaxReturn(input({ returnType: "white", revenue: 100_000, expense: 300_000 }));
    expect(whiteLoss.netLoss).toBe(0);
    expect(whiteLoss.notes.some((n) => n.includes("白色申告では翌年に繰り越せません"))).toBe(true);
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

  it("給与が 850 万円を超える・住宅借入金等特別控除がある時に、入れていなければ知らせる", () => {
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

describe("所得金額調整控除", () => {
  it("子ども・特別障害者等: (給与の収入 − 850 万円) × 10% を給与所得から引く (1,000 万円まで・1 円未満切上げ)", () => {
    const base = { slips: [slip({ payment_amount: 9_000_000 })], incomeAdjustmentChild: true };
    const r = computeIncomeTaxReturn(input(base));
    expect(r.salaryAfterDeduction).toBe(7_050_000);
    expect(r.incomeAdjustment).toEqual({ child: 50_000, pension: 0, total: 50_000 });
    expect(r.salaryIncome).toBe(7_000_000);
    expect(r.notes.some((n) => n.includes("所得金額調整控除"))).toBe(false);
    expect(r.info.some((n) => n.includes("所得金額調整控除 50,000 円"))).toBe(true);
    const top = computeIncomeTaxReturn(input({ ...base, slips: [slip({ payment_amount: 12_000_000 })] }));
    expect(top.incomeAdjustment.child).toBe(150_000);
    const odd = computeIncomeTaxReturn(input({ ...base, slips: [slip({ payment_amount: 8_500_005 })] }));
    expect(odd.incomeAdjustment.child).toBe(1);
    // 850 万円以下では差し引かない (印を付けていても)
    const low = computeIncomeTaxReturn(input({ ...base, slips: [slip({ payment_amount: 8_500_000 })] }));
    expect(low.incomeAdjustment.child).toBe(0);
    expect(low.info.some((n) => n.includes("8,500,000 円"))).toBe(true);
  });

  it("給与と公的年金等の両方: 10 万円ずつを上限に足して 10 万円を引く", () => {
    const r = computeIncomeTaxReturn(
      input({
        slips: [
          slip({ payment_amount: 1_500_000 }),
          slip({ income_kind: "pension", payment_amount: 2_000_000, pension_over_65: 1, payer_name: "架空年金機構" }),
        ],
      }),
    );
    expect(r.salaryAfterDeduction).toBe(760_000);
    expect(r.pensionIncome).toBe(900_000); // 65 歳以上: 2,000,000 − 1,100,000
    expect(r.incomeAdjustment).toEqual({ child: 0, pension: 100_000, total: 100_000 });
    expect(r.salaryIncome).toBe(660_000);
    expect(r.totalIncome).toBe(1_560_000);
    // 片方が 10 万円未満なら、その額まで
    const small = computeIncomeTaxReturn(
      input({
        slips: [
          slip({ payment_amount: 1_500_000 }),
          slip({ income_kind: "pension", payment_amount: 1_130_000, pension_over_65: 1 }),
        ],
      }),
    );
    expect(small.pensionIncome).toBe(30_000);
    expect(small.incomeAdjustment.pension).toBe(30_000);
  });
});

describe("公的年金等", () => {
  it("65 歳以上・未満で公的年金等控除の表が違う。源泉徴収税額・社会保険料も入れる", () => {
    const over = computeIncomeTaxReturn(
      input({
        slips: [
          slip({ income_kind: "pension", payment_amount: 2_500_000, withholding_tax: 30_000, social_insurance: 80_000, pension_over_65: 1 }),
        ],
      }),
    );
    expect(over.pensionRevenue).toBe(2_500_000);
    expect(over.pensionIncome).toBe(1_400_000);
    expect(over.salaryRevenue).toBe(0);
    expect(over.totalIncome).toBe(1_400_000);
    expect(over.socialInsurance).toBe(80_000);
    expect(over.withholdingTotal).toBe(30_000);
    const under = computeIncomeTaxReturn(input({ slips: [slip({ income_kind: "pension", payment_amount: 3_000_000 })] }));
    expect(under.pensionIncome).toBe(1_975_000); // 3,000,000 × 0.75 − 275,000
  });

  it("年金以外の所得が 1,000 万円を超えると、公的年金等控除が 10 万円少なくなる", () => {
    const r = computeIncomeTaxReturn(
      input({
        revenue: 11_650_000,
        expense: 0,
        slips: [slip({ income_kind: "pension", payment_amount: 2_000_000, pension_over_65: 1 })],
      }),
    );
    expect(r.otherIncomeForPension).toBe(11_000_000);
    expect(r.pensionIncome).toBe(1_000_000); // 2,000,000 − (1,100,000 − 100,000)
  });

  it("65 歳以上の印が源泉徴収票ごとに違えば知らせる", () => {
    const t = totalSlips([
      slip({ income_kind: "pension", payment_amount: 100, pension_over_65: 1 }),
      slip({ income_kind: "pension", payment_amount: 100, pension_over_65: 0 }),
    ]);
    expect(t).toMatchObject({ pensionCount: 2, pensionRevenue: 200, pensionOver65: true, pensionAgeMixed: true });
    const r = computeIncomeTaxReturn(
      input({
        slips: [
          slip({ income_kind: "pension", payment_amount: 1_000_000, pension_over_65: 1 }),
          slip({ income_kind: "pension", payment_amount: 1_000_000, pension_over_65: 0 }),
        ],
      }),
    );
    expect(r.notes.some((n) => n.includes("65 歳以上の印"))).toBe(true);
  });
});

describe("純損失の繰越し", () => {
  it("赤字の年: 給与から引き切れない事業の赤字を純損失として残す (青色だけ)", () => {
    const r = computeIncomeTaxReturn(
      input({ revenue: 200_000, expense: 1_200_000, slips: [slip({ payment_amount: 1_000_000 })] }),
    );
    expect(r.businessIncome).toBe(-1_000_000);
    expect(r.salaryIncome).toBe(260_000);
    expect(r.ordinaryIncome).toBe(-740_000);
    expect(r.totalIncome).toBe(0);
    expect(r.netLoss).toBe(740_000);
    expect(r.basicDeduction).toBe(1_040_000);
  });

  it("前の年の損失を、古い年の分から所得控除より先に差し引く。基礎控除は差し引く前の合計所得金額で決める", () => {
    const r = computeIncomeTaxReturn(
      input({
        revenue: 3_000_000,
        expense: 1_350_000, // 事業所得 1,000,000 (青色申告特別控除 650,000 の後)
        carriedLosses: [
          { year: 2025, available: 500_000 },
          { year: 2023, available: 700_000 },
        ],
      }),
    );
    expect(r.totalIncome).toBe(1_000_000);
    expect(r.basicDeduction).toBe(1_040_000);
    expect(r.lossCarryforward).toEqual([
      { year: 2023, available: 700_000, used: 700_000 },
      { year: 2025, available: 500_000, used: 300_000 },
    ]);
    expect(r.lossCarryforwardUsed).toBe(1_000_000);
    expect(r.incomeAfterCarryforward).toBe(0);
    expect(r.taxableIncome).toBe(0);
    expect(r.info.some((n) => n.includes("2023年分 700,000 円"))).toBe(true);
  });

  it("3 年目で使い切れない損失は、期間が終わることを知らせる", () => {
    const r = computeIncomeTaxReturn(
      input({ revenue: 1_850_000, expense: 1_000_000, carriedLosses: [{ year: 2023, available: 500_000 }] }),
    );
    expect(r.lossCarryforwardUsed).toBe(200_000);
    expect(r.info.some((n) => n.includes("2023年分の損失のうち 300,000 円") && n.includes("終わります"))).toBe(true);
  });

  it("前の年までの申告から、繰り越されてくる損失を求める (利用者が直した額があれば、そこから)", () => {
    const rows = [
      { year: 2022, return_type: "blue" as const, net_loss: 900_000, loss_carryforward_detail: null }, // 4 年前は使えない
      { year: 2023, return_type: "blue" as const, net_loss: 1_000_000, loss_carryforward_detail: null },
      {
        year: 2024,
        return_type: "blue" as const,
        net_loss: 0,
        loss_carryforward_detail: JSON.stringify([{ year: 2023, available: 1_000_000, used: 400_000 }]),
      },
      {
        year: 2025,
        return_type: "white" as const,
        net_loss: 0,
        loss_carryforward_detail: JSON.stringify([{ year: 2023, available: 600_000, used: 100_000 }]),
      },
    ];
    expect(carriedLossesFromReturns(2026, rows)).toEqual([{ year: 2023, available: 500_000 }]);
    // 2025 年に利用者が直した額 (700,000) を起点にする
    const fixed = rows.map((r) =>
      r.year === 2025 ? { ...r, loss_carryforward_detail: JSON.stringify([{ year: 2023, available: 700_000, used: 0 }]) } : r,
    );
    expect(carriedLossesFromReturns(2026, fixed)).toEqual([{ year: 2023, available: 700_000 }]);
    // 赤字の年が白色なら繰り越せない
    expect(carriedLossesFromReturns(2025, [{ year: 2024, return_type: "white", net_loss: 300_000, loss_carryforward_detail: null }])).toEqual([]);
    expect(parseLossDetail("壊れた値")).toEqual([]);
    expect(applyLossCarryforward(-5, [{ year: 2025, available: 10 }])).toEqual([{ year: 2025, available: 10, used: 0 }]);
  });

  it("繰越しの内訳を tax_returns に保存する形", () => {
    const i = input({ revenue: 2_000_000, expense: 0, carriedLosses: [{ year: 2024, available: 300_000 }] });
    const cols = taxReturnColumns(i, computeIncomeTaxReturn(i));
    expect(cols).toMatchObject({ total_income: 1_350_000, net_loss: 0, loss_carryforward_used: 300_000 });
    expect(JSON.parse(cols.loss_carryforward_detail!)).toEqual([{ year: 2024, available: 300_000, used: 300_000 }]);
  });
});

describe("住宅借入金等特別控除", () => {
  it("算出税額から差し引き (百円未満切捨て)、復興特別所得税は差し引いた後の税額に掛ける", () => {
    // 事業所得 3,000,000・社会保険料 0 → 課税される所得 1,960,000 → 算出税額 98,500
    const base = { revenue: 3_650_000, expense: 0 };
    const r = computeIncomeTaxReturn(input({ ...base, housingLoanCredit: 50_050 }));
    expect(r.taxableIncome).toBe(1_960_000);
    expect(r.incomeTax).toBe(98_500);
    expect(r.housingLoanCreditInput).toBe(50_000);
    expect(r.housingLoanCredit).toBe(50_000);
    expect(r.taxAfterCredits).toBe(48_500);
    expect(r.reconstructionTax).toBe(1_018);
    expect(r.taxDue).toBe(49_500);
    // 税額より大きい時は、所得税は 0 まで (引き切れない分は住民税の側)
    const big = computeIncomeTaxReturn(input({ ...base, housingLoanCredit: 300_000 }));
    expect(big.housingLoanCredit).toBe(98_500);
    expect(big.taxAfterCredits).toBe(0);
    expect(big.reconstructionTax).toBe(0);
    expect(big.info.some((n) => n.includes("住民税"))).toBe(true);
    const cols = taxReturnColumns(input({ ...base, housingLoanCredit: 300_000 }), big);
    expect(cols).toMatchObject({ income_tax: 98_500, housing_loan_credit_input: 300_000, housing_loan_credit: 98_500 });
  });
});

describe("配偶者控除の上限 (本人の合計所得金額)", () => {
  it("900 万円を超えると減り、1,000 万円を超えると受けられない", () => {
    const at = (businessIncome: number, spouse: number) =>
      computeIncomeTaxReturn(input({ revenue: businessIncome + 650_000, expense: 0, spouse })).notes;
    expect(at(8_000_000, 380_000)).toEqual([]);
    expect(at(9_200_000, 380_000).some((n) => n.includes("320,000 円 まで"))).toBe(true);
    expect(at(9_200_000, 260_000)).toEqual([]);
    expect(at(10_500_000, 130_000).some((n) => n.includes("受けられません"))).toBe(true);
  });
});
