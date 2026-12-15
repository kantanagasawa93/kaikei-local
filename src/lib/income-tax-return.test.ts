import { describe, it, expect } from "vitest";
import {
  applyLossCarryforward,
  carriedLossMismatches,
  carriedLossesFromReturns,
  computeIncomeTaxReturn,
  donationDeductionOf,
  carrybackClaimFromReturns,
  estimateLossCarryback,
  lossCarrybackClaim,
  looksLikeBusinessPayment,
  parseDeductionDetail,
  parseLossDetail,
  taxReturnColumns,
  totalSlips,
  type Donation,
  type IncomeTaxReturnInput,
} from "@/lib/income-tax-return";
import { EMPTY_FAMILY, type FamilyInfo } from "@/lib/family-deductions";
import { crossCheckCarriedLosses } from "@/lib/etax/cross-check";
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

describe("家族の情報から計算する控除 (配偶者・扶養・特定親族・障害者・寡婦/ひとり親)", () => {
  /** 配偶者 (所得なし・41 歳) + 16 歳の子 + アルバイトの所得が 100 万円の 20 歳の子 (架空) */
  const family: FamilyInfo = {
    self: { disability: "none", status: "none" },
    spouse: { name: "山田花子", birthday: "1985-04-02", income: 0, disability: "none", livesTogether: true },
    dependents: [
      { name: "山田一郎", relation: "子", birthday: "2010-05-01", income: 0, disability: "none", livesTogether: true },
      { name: "山田二郎", relation: "子", birthday: "2006-04-02", income: 1_000_000, disability: "none", livesTogether: true },
    ],
  };
  const donations: Donation[] = [
    { name: "架空市", address: "東京都千代田区千代田1-1-1", amount: 50_000, furusato: true },
    { name: "認定NPO法人サンプル", amount: 10_000, furusato: false },
  ];

  it("合計所得金額から家族の控除と寄附金控除を計算し、税額まで (手計算)", () => {
    const i = input({ revenue: 8_000_000, expense: 3_000_000, extraSocialInsurance: 500_000, family, donations });
    const r = computeIncomeTaxReturn(i);
    expect(r.totalIncome).toBe(4_350_000);
    expect(r.basicDeduction).toBe(1_040_000);
    expect(r).toMatchObject({
      spouseDeduction: 380_000,
      dependentsDeduction: 380_000,
      specificRelativeDeduction: 410_000,
      disabilityDeduction: 0,
      widowDeduction: 0,
      donationTotal: 60_000,
      furusatoTotal: 50_000,
      donationDeduction: 58_000,
    });
    // 1,040,000 + 500,000 + 380,000 + 380,000 + 410,000 + 58,000
    expect(r.deductionTotal).toBe(2_768_000);
    expect(r.taxableIncome).toBe(1_582_000);
    expect(r.incomeTax).toBe(79_100);
    expect(r.reconstructionTax).toBe(1_661);
    expect(r.taxDue).toBe(80_700);
    const text = r.info.join("\n");
    expect(text).toContain("配偶者控除 380,000 円・扶養控除 380,000 円・特定親族特別控除 410,000 円");
    expect(text).toContain("マイナンバーは保存していない");
    expect(text).toContain("寄附金控除 58,000 円");
    expect(text).toContain("ワンストップ特例");

    const cols = taxReturnColumns(i, r);
    expect(cols).toMatchObject({
      spouse_deduction: 380_000,
      dependents_deduction: 380_000,
      specific_relative_deduction: 410_000,
      disability_deduction: 0,
      single_parent_deduction: 0,
      donation_deduction: 58_000,
      loss_carryback: 0,
    });
    // 保存した行から、家族と寄附金を読み直せる (次に開いた時・翌年に引き継ぐ時)
    expect(parseDeductionDetail(cols.deduction_detail)).toMatchObject({ family, donations });
  });

  it("家族を登録している年は、画面で入れた配偶者控除・扶養控除の額を使わない", () => {
    const self: FamilyInfo = { ...EMPTY_FAMILY, self: { disability: "general", status: "none" } };
    const r = computeIncomeTaxReturn(input({ revenue: 5_000_000, expense: 0, spouse: 380_000, dependents: 760_000, family: self }));
    expect(r).toMatchObject({ spouseDeduction: 0, dependentsDeduction: 0, disabilityDeduction: 270_000 });
    expect(r.family).not.toBeNull();
    // 何も入っていない家族は「登録していない」扱いで、画面の額を使う
    const empty = computeIncomeTaxReturn(
      input({ revenue: 5_000_000, expense: 0, spouse: 380_000, dependents: 760_000, family: EMPTY_FAMILY }),
    );
    expect(empty).toMatchObject({ spouseDeduction: 380_000, dependentsDeduction: 760_000, disabilityDeduction: 0, family: null });
    expect(taxReturnColumns(input({ family: EMPTY_FAMILY }), empty).deduction_detail).toBe('{"family":null,"donations":[]}');
  });

  it("本人の所得で変わる: 1,000 万円を超えると配偶者控除が無くなり、理由を出す", () => {
    const r = computeIncomeTaxReturn(input({ revenue: 12_000_000, expense: 0, family }));
    expect(r.totalIncome).toBe(11_350_000);
    expect(r.spouseDeduction).toBe(0);
    expect(r.dependentsDeduction).toBe(380_000);
    // 決まりどおりで控除が無いことは、警告 (notes) ではなく「計算に入れたこと」(info) に出す
    expect(r.info.some((n) => n.includes("1,000 万円を超える"))).toBe(true);
    expect(r.notes).toEqual([]);
  });

  it("寡婦控除・ひとり親控除は、合計所得金額 500 万円まで。保存する列は single_parent_deduction", () => {
    const widow: FamilyInfo = { ...EMPTY_FAMILY, self: { disability: "none", status: "widow", widowCause: 1 } };
    const i = input({ revenue: 4_000_000, expense: 0, family: widow });
    const r = computeIncomeTaxReturn(i);
    expect(r.widowDeduction).toBe(270_000);
    expect(taxReturnColumns(i, r).single_parent_deduction).toBe(270_000);
    expect(r.info.some((n) => n.includes("寡婦控除 270,000 円"))).toBe(true);
    const over = computeIncomeTaxReturn(input({ revenue: 6_000_000, expense: 0, family: widow }));
    expect(over.widowDeduction).toBe(0);
    expect(over.info.some((n) => n.includes("500 万円を超える"))).toBe(true);
    expect(over.notes).toEqual([]);
    const single: FamilyInfo = {
      self: { disability: "none", status: "single_parent" },
      spouse: null,
      dependents: [family.dependents[0]],
    };
    expect(computeIncomeTaxReturn(input({ revenue: 4_000_000, expense: 0, family: single })).widowDeduction).toBe(350_000);
  });

  it("23 歳未満の扶養親族がいれば、印を付けなくても所得金額調整控除 (給与 850 万円超) を引く", () => {
    const slips = [slip({ payment_amount: 10_000_000 })];
    const withFamily = computeIncomeTaxReturn(input({ slips, family }));
    expect(withFamily.incomeAdjustmentChild).toBe(true);
    expect(withFamily.incomeAdjustment.child).toBe(150_000);
    expect(withFamily.notes.some((n) => n.includes("所得金額調整控除 (最大 15 万円)"))).toBe(false);
    const without = computeIncomeTaxReturn(input({ slips }));
    expect(without.incomeAdjustment.child).toBe(0);
    expect(without.notes.some((n) => n.includes("所得金額調整控除 (最大 15 万円)"))).toBe(true);
    // 配偶者だけ (子も特別障害者もいない) は当てはまらない
    const spouseOnly = computeIncomeTaxReturn(input({ slips, family: { ...family, dependents: [] } }));
    expect(spouseOnly.incomeAdjustment.child).toBe(0);
  });
});

describe("寄附金控除 (所得税法 78 条)", () => {
  it("(寄附金の合計と、総所得金額等の 40% の少ない方) − 2,000 円", () => {
    expect(donationDeductionOf(50_000, 3_000_000)).toBe(48_000);
    expect(donationDeductionOf(2_000, 3_000_000)).toBe(0);
    expect(donationDeductionOf(1_500, 3_000_000)).toBe(0);
    expect(donationDeductionOf(2_000_000, 3_000_000)).toBe(1_198_000);
    expect(donationDeductionOf(1_200_000, 3_000_000)).toBe(1_198_000);
    expect(donationDeductionOf(50_000, 0)).toBe(0);
    expect(donationDeductionOf(50_000, -100)).toBe(0);
    expect(donationDeductionOf(0, 3_000_000)).toBe(0);
  });

  it("所得の 40% を超える寄附は、超えた分を控除に入れないことを知らせる。繰越損失を引いた後の所得で見る", () => {
    const r = computeIncomeTaxReturn(
      input({
        revenue: 2_650_000,
        expense: 0, // 事業所得 2,000,000
        carriedLosses: [{ year: 2025, available: 1_000_000 }],
        donations: [{ name: "架空市", amount: 3_000_000, furusato: true }],
      }),
    );
    expect(r.incomeAfterCarryforward).toBe(1_000_000);
    expect(r.donationDeduction).toBe(398_000);
    // 法律どおりの上限なので、警告 (notes) ではなく「計算に入れたこと」(info) に出す
    expect(r.notes).toEqual([]);
    const text = r.info.join("\n");
    expect(text).toContain("寄附金控除 398,000 円 を差し引きました (寄附金 400,000 円 − 2,000 円)");
    expect(text).toContain("総所得金額等 (1,000,000 円) の 40% までです (寄附金 3,000,000 円 のうち 400,000 円)");
  });

  it("赤字の年・2,000 円以下の寄附は、控除にならなかったことを知らせる (警告にはしない)", () => {
    const loss = computeIncomeTaxReturn(
      input({ revenue: 0, expense: 500_000, donations: [{ name: "架空市", amount: 30_000, furusato: true }] }),
    );
    expect(loss.donationDeduction).toBe(0);
    expect(loss.notes).toEqual([]);
    expect(loss.info.join("\n")).toContain(
      "寄附金 30,000 円 は、寄附金控除になりませんでした。寄附金控除に入れられるのは、総所得金額等 (0 円) の 40% までです (寄附金 30,000 円 のうち 0 円)",
    );
    const small = computeIncomeTaxReturn(
      input({ revenue: 3_000_000, expense: 0, donations: [{ name: "架空団体", amount: 1_500, furusato: false }] }),
    );
    expect(small.donationDeduction).toBe(0);
    expect(small.notes).toEqual([]);
    expect(small.info.join("\n")).toContain("寄附金 1,500 円 は、寄附金控除になりませんでした (2,000 円 を超えた分が控除になります)");
  });

  it("金額の無い寄附は数えない・保存しない", () => {
    const i = input({ revenue: 3_000_000, expense: 0, donations: [{ name: "下書き", amount: 0, furusato: true }] });
    const r = computeIncomeTaxReturn(i);
    expect(r).toMatchObject({ donationTotal: 0, donationDeduction: 0 });
    expect(parseDeductionDetail(taxReturnColumns(i, r).deduction_detail).donations).toEqual([]);
  });

  it("保存した家族・寄附金を読む (壊れた値・古い行は空)", () => {
    expect(parseDeductionDetail(null)).toEqual({ family: null, donations: [] });
    expect(parseDeductionDetail("{")).toEqual({ family: null, donations: [] });
    expect(parseDeductionDetail("null")).toEqual({ family: null, donations: [] });
    expect(
      parseDeductionDetail(
        JSON.stringify({
          family: { self: {}, spouse: null, dependents: [] },
          donations: [null, { name: "架空市", amount: "5000", furusato: 1 }, { name: "x", amount: -3 }],
        }),
      ),
    ).toEqual({ family: null, donations: [{ name: "架空市", address: undefined, amount: 5_000, furusato: true }] });
  });
});

describe("純損失の繰戻し還付 (所得税法 140 条)", () => {
  it("還付の見込み = 前の年の税額 − (前の年の課税所得 − 繰り戻す額) の税額。前の年の所得税額まで", () => {
    // 課税所得 400 万円の税額 372,500 円 → 300 万円の税額 202,500 円
    expect(estimateLossCarryback(4_000_000, 372_500, 1_000_000)).toEqual({ used: 1_000_000, refund: 170_000 });
    // 前の年に税額控除で所得税が少なかった時は、その額まで
    expect(estimateLossCarryback(4_000_000, 100_000, 1_000_000)).toEqual({ used: 1_000_000, refund: 100_000 });
    // 繰り戻せるのは前の年の課税所得まで
    expect(estimateLossCarryback(800_000, 40_000, 2_000_000)).toEqual({ used: 800_000, refund: 40_000 });
    // 差し引いた後の課税所得は千円未満切捨て (2,765,433 → 2,765,000 円 → 税額 179,000 円)
    expect(estimateLossCarryback(4_000_000, 372_500, 1_234_567)).toEqual({ used: 1_234_567, refund: 193_500 });
    expect(estimateLossCarryback(0, 0, 500_000)).toEqual({ used: 0, refund: 0 });
    expect(estimateLossCarryback(4_000_000, 372_500, 0)).toEqual({ used: 0, refund: 0 });
  });

  it("請求書の計算書の欄: 税額は百円未満切捨て (⑬・㉑)・繰戻し後の所得は千円未満切捨て (⑮)", () => {
    // ⑦ 4,000,000 → ⑩ 4,000,000 × 20% − 427,500 = 372,500 / ⑮ 3,000,000 → ⑱ 3,000,000 × 10% − 97,500 = 202,500
    expect(lossCarrybackClaim(4_000_000, 372_500, 1_000_000)).toEqual({
      used: 1_000_000,
      prevTaxable: 4_000_000,
      prevTax: 372_500,
      prevTaxTotal: 372_500,
      prevTaxBeforeWithholding: 372_500,
      afterTaxable: 3_000_000,
      afterTax: 202_500,
      afterTaxTotal: 202_500,
      refund: 170_000,
    });
    // ⑦ 1,001,000 → ⑩ 50,050 → ⑬ 50,000。1,500 円を繰り戻す: ⑮ 999,500 → 999,000 → ⑱ 49,950 → ㉑ 49,900 → ㉒ 100
    expect(lossCarrybackClaim(1_001_000, 50_050, 1_500)).toMatchObject({
      prevTax: 50_050,
      prevTaxTotal: 50_000,
      afterTaxable: 999_000,
      afterTax: 49_950,
      afterTaxTotal: 49_900,
      refund: 100,
    });
    // 500 円を繰り戻す: ⑮ 1,000,500 → 1,000,000 → ⑱ 50,000 → ㉒ 0 (端数を切り捨てないと 50 円になる)
    expect(lossCarrybackClaim(1_001_000, 50_050, 500)).toMatchObject({ afterTaxable: 1_000_000, afterTaxTotal: 50_000, refund: 0 });
    // 繰り戻せるのは ⑦ まで。全部を繰り戻すと ⑮ は 0
    expect(lossCarrybackClaim(800_000, 40_000, 2_000_000)).toMatchObject({ used: 800_000, afterTaxable: 0, afterTaxTotal: 0, refund: 40_000 });
  });

  it("前の年の申告から: ⑭ は所得税額 − 住宅借入金等特別控除。前の年が白色なら使えない", () => {
    const prev = { return_type: "blue" as const, taxable_income: 4_000_000, income_tax: 372_500, housing_loan_credit: 100_000 };
    // ⑭ 272,500 ≥ ⑬ − ㉑ = 170,000
    expect(carrybackClaimFromReturns(prev, 1_000_000)).toMatchObject({ prevTaxBeforeWithholding: 272_500, refund: 170_000 });
    // 控除が多くて ⑭ 72,500 → 還付は 72,500 まで
    expect(carrybackClaimFromReturns({ ...prev, housing_loan_credit: 300_000 }, 1_000_000)).toMatchObject({
      prevTaxBeforeWithholding: 72_500,
      refund: 72_500,
    });
    expect(carrybackClaimFromReturns({ ...prev, housing_loan_credit: null }, 1_000_000)?.refund).toBe(170_000);
    expect(carrybackClaimFromReturns({ ...prev, return_type: "white" }, 1_000_000)).toBeNull();
    expect(carrybackClaimFromReturns(null, 1_000_000)).toBeNull();
  });

  it("繰り戻す額は純損失まで。繰り戻した分は翌年に繰り越さない", () => {
    const base = input({ revenue: 1_000_000, expense: 3_000_000 });
    const part = computeIncomeTaxReturn({ ...base, lossCarryback: 500_000 });
    expect(part).toMatchObject({ netLoss: 2_000_000, lossCarryback: 500_000 });
    expect(part.info.some((n) => n.includes("赤字 1,500,000 円 は、翌年以後 3 年間に繰り越せます") && n.includes("還付請求書"))).toBe(true);
    const cols = taxReturnColumns({ ...base, lossCarryback: 500_000 }, part);
    expect(cols).toMatchObject({ net_loss: 2_000_000, loss_carryback: 500_000 });
    expect(carriedLossesFromReturns(2027, [{ ...cols, loss_carryforward_detail: null }])).toEqual([
      { year: 2026, available: 1_500_000 },
    ]);

    const all = computeIncomeTaxReturn({ ...base, lossCarryback: 2_000_000 });
    expect(all.lossCarryback).toBe(2_000_000);
    expect(all.info.some((n) => n.includes("全額を前の年に繰り戻します"))).toBe(true);
    expect(
      carriedLossesFromReturns(2027, [
        { year: 2026, return_type: "blue", net_loss: 2_000_000, loss_carryback: 2_000_000, loss_carryforward_detail: null },
      ]),
    ).toEqual([]);

    const over = computeIncomeTaxReturn({ ...base, lossCarryback: 3_000_000 });
    expect(over.lossCarryback).toBe(2_000_000);
    expect(over.notes.some((n) => n.includes("純損失 (2,000,000 円) まで"))).toBe(true);
  });

  it("純損失の無い年・白色申告の年は使えない", () => {
    const profit = computeIncomeTaxReturn(input({ revenue: 3_000_000, expense: 0, lossCarryback: 100_000 }));
    expect(profit.lossCarryback).toBe(0);
    expect(profit.notes.some((n) => n.includes("繰戻し還付は使えません"))).toBe(true);
    const white = computeIncomeTaxReturn(input({ returnType: "white", revenue: 0, expense: 1_000_000, lossCarryback: 100_000 }));
    expect(white).toMatchObject({ netLoss: 0, lossCarryback: 0 });
  });

  it("前の年を後から繰戻しに変えたら、翌年分に入れてある繰越損失との食い違いを見つける", () => {
    // 2026 年分: 赤字 800,000 を翌年に繰り越す前提で、2027 年分を計算済み (800,000 を差し引いた)
    const y2026 = { year: 2026, return_type: "blue" as const, net_loss: 800_000, loss_carryback: 0, loss_carryforward_detail: null };
    const entered = [{ year: 2026, available: 800_000 }];
    expect(carriedLossMismatches(2027, entered, [y2026])).toEqual([]);

    // その後、2026 年分を「全額を前の年に繰り戻す」に変えた → 2027 年分に残る額は 0 (もう一度は差し引けない)
    const carriedBack = { ...y2026, loss_carryback: 800_000 };
    expect(carriedLossesFromReturns(2027, [carriedBack])).toEqual([]);
    expect(carriedLossMismatches(2027, entered, [carriedBack])).toEqual([{ year: 2026, entered: 800_000, fromReturns: 0 }]);
    // 一部だけ繰り戻した時は、残りの額と比べる
    expect(carriedLossMismatches(2027, entered, [{ ...y2026, loss_carryback: 300_000 }])).toEqual([
      { year: 2026, entered: 800_000, fromReturns: 500_000 },
    ]);
    // 入れていない (0 円) のに、前の年の申告に赤字が残っている時も見つける
    expect(carriedLossMismatches(2027, [], [y2026])).toEqual([{ year: 2026, entered: 0, fromReturns: 800_000 }]);

    // アプリに申告の無い年 (控えの第四表を見て入れた額) は比べない
    expect(carriedLossMismatches(2027, [{ year: 2025, available: 400_000 }, ...entered], [y2026])).toEqual([]);
    expect(carriedLossMismatches(2027, entered, [])).toEqual([]);

    // e-Tax ページの辻褄チェック: 計算し直すように知らせる
    const saved = { year: 2027, loss_carryforward_detail: JSON.stringify([{ year: 2026, available: 800_000, used: 800_000 }]) };
    expect(crossCheckCarriedLosses(saved, [y2026])).toEqual([]);
    const issues = crossCheckCarriedLosses(saved, [carriedBack]);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toContain("2026年分");
    expect(issues[0]).toContain("800,000 円 として計算していますが");
    expect(issues[0]).toContain("残っているのは 0 円");
  });

  it("繰戻しの列が無い古い行 (v19 までに保存) は、純損失をそのまま繰り越す", () => {
    expect(
      carriedLossesFromReturns(2027, [{ year: 2026, return_type: "blue", net_loss: 700_000, loss_carryforward_detail: null }]),
    ).toEqual([{ year: 2026, available: 700_000 }]);
  });
});
