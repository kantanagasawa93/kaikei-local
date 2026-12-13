import { describe, it, expect } from "vitest";
import {
  calculateIncomeTax,
  calculateReconstructionTax,
  calculateBasicDeduction,
  calculateTaxableIncome,
  calculateTaxDue,
  calculateMedicalDeduction,
  getBlueReturnDeduction,
  capBlueDeduction,
  calculateSalaryIncome,
  salaryDeductionOf,
  calculatePensionIncome,
  incomeAdjustmentForChildren,
  incomeAdjustmentForPension,
  spouseDeductionCap,
} from "@/lib/tax-calculator";

describe("calculateIncomeTax — 速算表", () => {
  it("各ブラケットの境界値", () => {
    expect(calculateIncomeTax(1950000)).toBe(97500); // 5%
    expect(calculateIncomeTax(3000000)).toBe(202500); // 10% − 97,500
    expect(calculateIncomeTax(7000000)).toBe(974000); // 23% − 636,000
    expect(calculateIncomeTax(20000000)).toBe(5204000); // 40% − 2,796,000
  });
  it("0 以下は 0", () => {
    expect(calculateIncomeTax(0)).toBe(0);
    expect(calculateIncomeTax(-100)).toBe(0);
  });
});

describe("calculateBasicDeduction — 令和7年度改正", () => {
  it("2024年分まで: 旧テーブル (48万)", () => {
    expect(calculateBasicDeduction(5000000, 2024)).toBe(480000);
    expect(calculateBasicDeduction(24100000, 2024)).toBe(320000);
    expect(calculateBasicDeduction(26000000, 2024)).toBe(0);
  });
  it("2025年分以後: 58万ベース + 低所得帯上乗せ", () => {
    expect(calculateBasicDeduction(1000000, 2025)).toBe(950000);
    expect(calculateBasicDeduction(3000000, 2025)).toBe(880000);
    expect(calculateBasicDeduction(4000000, 2025)).toBe(680000);
    expect(calculateBasicDeduction(5000000, 2025)).toBe(630000);
    expect(calculateBasicDeduction(10000000, 2025)).toBe(580000);
    expect(calculateBasicDeduction(24000000, 2025)).toBe(480000);
  });
  it("令和8・9年分 (2026・2027): 489万円以下 104万 / 655万円以下 67万 / それ以上 62万", () => {
    for (const y of [2026, 2027]) {
      expect(calculateBasicDeduction(1000000, y)).toBe(1040000);
      expect(calculateBasicDeduction(3000000, y)).toBe(1040000);
      expect(calculateBasicDeduction(4890000, y)).toBe(1040000);
      expect(calculateBasicDeduction(4890001, y)).toBe(670000);
      expect(calculateBasicDeduction(6550000, y)).toBe(670000);
      expect(calculateBasicDeduction(6550001, y)).toBe(620000);
      expect(calculateBasicDeduction(23500000, y)).toBe(620000);
      expect(calculateBasicDeduction(23500001, y)).toBe(480000);
      expect(calculateBasicDeduction(24500000, y)).toBe(320000);
      expect(calculateBasicDeduction(25000000, y)).toBe(160000);
      expect(calculateBasicDeduction(25000001, y)).toBe(0);
    }
  });
  it("令和10年分 (2028) 以後: 132万円以下 99万、それ以上は 62万", () => {
    expect(calculateBasicDeduction(1320000, 2028)).toBe(990000);
    expect(calculateBasicDeduction(1320001, 2028)).toBe(620000);
    expect(calculateBasicDeduction(5000000, 2030)).toBe(620000);
    expect(calculateBasicDeduction(23500001, 2028)).toBe(480000);
  });
  it("2025年分の境界値", () => {
    expect(calculateBasicDeduction(1320000, 2025)).toBe(950000);
    expect(calculateBasicDeduction(1320001, 2025)).toBe(880000);
    expect(calculateBasicDeduction(3360001, 2025)).toBe(680000);
    expect(calculateBasicDeduction(4890001, 2025)).toBe(630000);
    expect(calculateBasicDeduction(6550001, 2025)).toBe(580000);
    expect(calculateBasicDeduction(23500001, 2025)).toBe(480000);
  });
});

describe("calculateTaxableIncome", () => {
  it("1000円未満切り捨て", () => {
    const d = {
      basic: 480000,
      social_insurance: 0,
      life_insurance: 0,
      earthquake_insurance: 0,
      spouse: 0,
      dependents: 0,
      medical: 0,
      small_business: 0,
      blue_special: 0,
    };
    expect(calculateTaxableIncome(3000999, 0, d)).toBe(2520000);
  });
  it("控除超過は 0 (負にならない)", () => {
    const d = {
      basic: 480000,
      social_insurance: 0,
      life_insurance: 0,
      earthquake_insurance: 0,
      spouse: 0,
      dependents: 0,
      medical: 0,
      small_business: 0,
      blue_special: 650000,
    };
    expect(calculateTaxableIncome(1000000, 200000, d)).toBe(0);
  });
});

describe("calculateTaxDue — 国税通則法119条の端数処理", () => {
  it("納付は 100円未満切り捨て", () => {
    expect(calculateTaxDue(100000, 2100, 89755)).toBe(12300);
  });
  it("還付は円単位のまま", () => {
    expect(calculateTaxDue(10000, 210, 15642)).toBe(-5432);
  });
});

describe("その他の控除", () => {
  it("復興特別所得税 2.1% 切り捨て", () => {
    expect(calculateReconstructionTax(202500)).toBe(4252);
  });
  it("医療費控除: 所得の5% と 10万円の低い方を差し引く", () => {
    expect(calculateMedicalDeduction(300000, 10000000)).toBe(200000);
    expect(calculateMedicalDeduction(300000, 1000000)).toBe(250000); // 閾値 5万
    expect(calculateMedicalDeduction(40000, 10000000)).toBe(0);
  });
  it("青色申告特別控除", () => {
    expect(getBlueReturnDeduction(true, true)).toBe(650000);
    expect(getBlueReturnDeduction(true, false)).toBe(550000);
    expect(getBlueReturnDeduction(false, true)).toBe(0);
  });
});

describe("capBlueDeduction — 青色申告特別控除は事業の所得を超えて引けない", () => {
  it("黒字が控除額以上ならそのまま", () => {
    expect(capBlueDeduction(650000, 3800000)).toBe(650000);
  });
  it("黒字が控除額より小さければ黒字の額まで", () => {
    expect(capBlueDeduction(650000, 300000)).toBe(300000);
  });
  it("赤字・ゼロなら控除なし", () => {
    expect(capBlueDeduction(650000, 0)).toBe(0);
    expect(capBlueDeduction(650000, -200000)).toBe(0);
  });
});

describe("基礎控除は『青色申告特別控除後』の合計所得金額で判定する", () => {
  it("売上 600万・経費 220万・青色 65万 (2025年分) → 合計所得 315万 → 88万", () => {
    const profit = 6000000 - 2200000;
    const blue = capBlueDeduction(650000, profit);
    // 控除前の 380万で判定すると 68万になり、税額が 20,400 円多く出ていた
    expect(calculateBasicDeduction(profit, 2025)).toBe(680000);
    expect(calculateBasicDeduction(profit - blue, 2025)).toBe(880000);
  });
});

describe("calculateSalaryIncome — 給与所得控除 (国税庁 No.1410 / 所得税法別表第五)", () => {
  it("令和8・9年分: 最低 74 万円。境目の行は表のとおり", () => {
    for (const y of [2026, 2027]) {
      expect(calculateSalaryIncome(740_000, y)).toBe(0);
      expect(calculateSalaryIncome(741_000, y)).toBe(1_000);
      expect(calculateSalaryIncome(1_240_000, y)).toBe(500_000);
      expect(calculateSalaryIncome(1_360_000, y)).toBe(620_000);
      expect(calculateSalaryIncome(2_190_999, y)).toBe(1_450_999);
      expect(calculateSalaryIncome(2_191_000, y)).toBe(1_451_000);
      expect(calculateSalaryIncome(2_192_999, y)).toBe(1_451_000);
      expect(calculateSalaryIncome(2_193_000, y)).toBe(1_453_000);
      expect(calculateSalaryIncome(2_195_999, y)).toBe(1_453_000);
      expect(calculateSalaryIncome(2_196_000, y)).toBe(1_456_000);
      expect(calculateSalaryIncome(2_199_999, y)).toBe(1_456_000);
      expect(calculateSalaryIncome(2_200_000, y)).toBe(1_460_000);
    }
    expect(salaryDeductionOf(1_240_000, 2026)).toBe(740_000);
  });

  it("令和7年分: 最低 65 万円 (190 万円まで)", () => {
    expect(calculateSalaryIncome(650_000, 2025)).toBe(0);
    expect(calculateSalaryIncome(651_000, 2025)).toBe(1_000);
    expect(calculateSalaryIncome(1_899_999, 2025)).toBe(1_249_999);
    expect(calculateSalaryIncome(1_900_000, 2025)).toBe(1_250_000);
    expect(calculateSalaryIncome(2_000_000, 2025)).toBe(1_320_000);
  });

  it("令和2〜6年分: 最低 55 万円。162 万円台の行は表のとおり", () => {
    expect(calculateSalaryIncome(550_000, 2024)).toBe(0);
    expect(calculateSalaryIncome(1_618_999, 2024)).toBe(1_068_999);
    expect(calculateSalaryIncome(1_619_000, 2024)).toBe(1_069_000);
    expect(calculateSalaryIncome(1_620_000, 2024)).toBe(1_070_000);
    expect(calculateSalaryIncome(1_623_999, 2024)).toBe(1_072_000);
    expect(calculateSalaryIncome(1_627_999, 2024)).toBe(1_074_000);
    expect(calculateSalaryIncome(1_628_000, 2024)).toBe(1_076_800);
    expect(calculateSalaryIncome(1_799_999, 2024)).toBe(1_177_600);
    expect(calculateSalaryIncome(1_800_000, 2024)).toBe(1_180_000);
  });

  it("360 万円以上は各年共通", () => {
    for (const y of [2024, 2025, 2026, 2028]) {
      expect(calculateSalaryIncome(3_599_999, y)).toBe(2_437_200);
      expect(calculateSalaryIncome(3_600_000, y)).toBe(2_440_000);
      expect(calculateSalaryIncome(5_000_000, y)).toBe(3_560_000);
      expect(calculateSalaryIncome(6_599_999, y)).toBe(4_836_800);
      expect(calculateSalaryIncome(6_600_000, y)).toBe(4_840_000);
      expect(calculateSalaryIncome(6_600_001, y)).toBe(4_840_000);
      expect(calculateSalaryIncome(8_499_999, y)).toBe(6_549_999);
      expect(calculateSalaryIncome(8_500_000, y)).toBe(6_550_000);
      expect(calculateSalaryIncome(10_000_000, y)).toBe(8_050_000);
    }
  });

  it("令和10年分以後: 最低 69 万円 (式との小さい方)", () => {
    expect(calculateSalaryIncome(690_000, 2028)).toBe(0);
    expect(calculateSalaryIncome(691_000, 2028)).toBe(1_000);
    expect(calculateSalaryIncome(1_799_999, 2028)).toBe(1_109_999);
    expect(calculateSalaryIncome(2_000_000, 2028)).toBe(1_310_000);
    expect(calculateSalaryIncome(2_100_000, 2028)).toBe(1_390_000);
  });

  it("0・マイナス・小数", () => {
    expect(calculateSalaryIncome(0, 2026)).toBe(0);
    expect(calculateSalaryIncome(-5, 2026)).toBe(0);
    expect(calculateSalaryIncome(1_240_000.7, 2026)).toBe(500_000);
  });
});

describe("calculatePensionIncome — 公的年金等に係る雑所得 (令和2年分以後の表)", () => {
  it.each([
    // [収入, 65歳以上, 年金以外の合計所得, 雑所得]
    [600_000, false, 0, 0],
    [600_001, false, 0, 1],
    [1_299_999, false, 0, 699_999],
    [1_300_000, false, 0, 700_000],
    [4_099_999, false, 0, 2_799_999],
    [4_100_000, false, 0, 2_800_000],
    [7_699_999, false, 0, 5_859_999],
    [7_700_000, false, 0, 5_860_000],
    [9_999_999, false, 0, 8_044_999],
    [10_000_000, false, 0, 8_045_000],
    [1_100_000, true, 0, 0],
    [3_299_999, true, 0, 2_199_999],
    [3_300_000, true, 0, 2_200_000],
    [3_000_000, false, 0, 1_975_000],
    // 年金以外の合計所得が 1,000 万円超 → 控除 −10 万円 / 2,000 万円超 → −20 万円
    [1_000_000, false, 10_000_000, 400_000],
    [1_000_000, false, 10_000_001, 500_000],
    [2_000_000, true, 20_000_001, 1_100_000],
    [5_000_000, true, 20_000_001, 3_765_000],
    [0, true, 0, 0],
  ])("収入 %d・65歳以上 %s・ほかの所得 %d → %d", (revenue, over65, other, expected) => {
    expect(calculatePensionIncome(revenue, over65, other)).toBe(expected);
  });
});

describe("所得金額調整控除・配偶者控除の上限", () => {
  it("子ども・特別障害者等: 850 万円を超えた分の 10% (1 円未満切上げ・1,000 万円まで)", () => {
    expect(incomeAdjustmentForChildren(8_500_000)).toBe(0);
    expect(incomeAdjustmentForChildren(8_500_001)).toBe(1);
    expect(incomeAdjustmentForChildren(9_000_000)).toBe(50_000);
    expect(incomeAdjustmentForChildren(10_000_000)).toBe(150_000);
    expect(incomeAdjustmentForChildren(15_000_000)).toBe(150_000);
  });
  it("給与と年金の両方: それぞれ 10 万円まで足して 10 万円を引く", () => {
    expect(incomeAdjustmentForPension(0, 500_000)).toBe(0);
    expect(incomeAdjustmentForPension(500_000, 0)).toBe(0);
    expect(incomeAdjustmentForPension(50_000, 80_000)).toBe(30_000);
    expect(incomeAdjustmentForPension(500_000, 500_000)).toBe(100_000);
  });
  it("配偶者控除・配偶者特別控除の上限は、本人の合計所得金額で決まる", () => {
    expect(spouseDeductionCap(9_000_000)).toBe(480_000);
    expect(spouseDeductionCap(9_000_001)).toBe(320_000);
    expect(spouseDeductionCap(9_500_001)).toBe(160_000);
    expect(spouseDeductionCap(10_000_000)).toBe(160_000);
    expect(spouseDeductionCap(10_000_001)).toBe(0);
  });
});
