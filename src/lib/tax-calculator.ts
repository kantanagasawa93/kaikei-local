// 所得税の税率テーブル（2024年現在）
const INCOME_TAX_BRACKETS = [
  { limit: 1950000, rate: 0.05, deduction: 0 },
  { limit: 3300000, rate: 0.10, deduction: 97500 },
  { limit: 6950000, rate: 0.20, deduction: 427500 },
  { limit: 9000000, rate: 0.23, deduction: 636000 },
  { limit: 18000000, rate: 0.33, deduction: 1536000 },
  { limit: 40000000, rate: 0.40, deduction: 2796000 },
  { limit: Infinity, rate: 0.45, deduction: 4796000 },
];

// 所得税を計算
export function calculateIncomeTax(taxableIncome: number): number {
  if (taxableIncome <= 0) return 0;
  for (const bracket of INCOME_TAX_BRACKETS) {
    if (taxableIncome <= bracket.limit) {
      return Math.floor(taxableIncome * bracket.rate - bracket.deduction);
    }
  }
  return 0;
}

// 復興特別所得税（2.1%）
export function calculateReconstructionTax(incomeTax: number): number {
  return Math.floor(incomeTax * 0.021);
}

// 基礎控除の計算 (所得税)。国税庁タックスアンサー No.1199 (令和8年4月1日現在法令等)。
//
//   合計所得金額        〜令和6年分  令和7年分  令和8・9年分  令和10年分〜
//   132万円以下            48万       95万       104万         99万
//   132万超〜336万以下     48万       88万       104万         62万
//   336万超〜489万以下     48万       68万       104万         62万
//   489万超〜655万以下     48万       63万        67万         62万
//   655万超〜2,350万以下   48万       58万        62万         62万
//   2,350万超〜2,400万以下 48万 / 2,400万超〜2,450万以下 32万 /
//   2,450万超〜2,500万以下 16万 / 2,500万超 0 (各年共通)
//
// income には「合計所得金額」を渡すこと。事業所得だけの人なら
// 売上 − 経費 − 青色申告特別控除 (控除 **後**) の金額。
// 控除前の金額で判定すると階層が 1 つ上にずれ、控除額が最大 20 万円少なくなる。
export function calculateBasicDeduction(income: number, year?: number): number {
  const y = year ?? new Date().getFullYear();
  // 高所得側の逓減は各年共通
  if (income > 25000000) return 0;
  if (income > 24500000) return 160000;
  if (income > 24000000) return 320000;
  if (y <= 2024) return 480000;
  if (income > 23500000) return 480000;

  if (y === 2025) {
    if (income <= 1320000) return 950000;
    if (income <= 3360000) return 880000;
    if (income <= 4890000) return 680000;
    if (income <= 6550000) return 630000;
    return 580000;
  }
  if (y === 2026 || y === 2027) {
    if (income <= 4890000) return 1040000;
    if (income <= 6550000) return 670000;
    return 620000;
  }
  // 令和10年分 (2028) 以後
  if (income <= 1320000) return 990000;
  return 620000;
}

/**
 * 給与所得 (給与所得控除後の給与等の金額)。国税庁タックスアンサー No.1410 (令和8年4月1日現在法令等)。
 *
 * revenue は給与等の収入金額 (源泉徴収票の支払金額。2 か所以上から受けていれば、その合計)。
 * 660 万円未満は所得税法別表第五 (年末調整等のための給与所得控除後の給与等の金額の表) で求める決まりで、
 * 表の値は、収入金額 ÷ 4 の千円未満を切り捨てた額 (A) を使う次の式と同じになる。
 *
 *   給与所得控除の最低額   令和2〜6年分 55 万円 / 令和7年分 65 万円 /
 *                          令和8・9年分 74 万円 (69 万円 + 特例 5 万円) / 令和10年分以後 69 万円
 *
 * 最低額が効く範囲の終わりの行 (令和2〜6年分の 1,619,000〜1,627,999 円、令和8・9年分の
 * 2,191,000〜2,199,999 円) は、表の行の下限で決まる値なので、表のとおりに書く。
 * 令和10年分以後は、その境目の行がまだ公表されていないので「最低額を引いた額」と「式」の小さい方にする
 * (表が公表されたら確かめる)。令和元年分以前は扱わない (令和2年分の表で計算する)。
 */
export function calculateSalaryIncome(revenue: number, year: number): number {
  const x = Math.max(0, Math.floor(revenue || 0));
  if (x >= 8_500_000) return x - 1_950_000;
  // 6,600,000 円以上は式。0.9 を浮動小数で掛けない (端数が 1 円ずれる)
  if (x >= 6_600_000) return Math.floor((x * 9) / 10) - 1_100_000;

  const a = Math.floor(x / 4000) * 1000;
  const byFormula = (): number => {
    if (x >= 3_600_000) return (a * 32) / 10 - 440_000;
    if (x >= 1_800_000) return (a * 28) / 10 - 80_000;
    return (a * 24) / 10 + 100_000; // 1,628,000〜1,799,999 円 (令和2〜6年分だけが使う)
  };

  if (year <= 2024) {
    if (x < 551_000) return 0;
    if (x < 1_619_000) return x - 550_000;
    if (x < 1_620_000) return 1_069_000;
    if (x < 1_622_000) return 1_070_000;
    if (x < 1_624_000) return 1_072_000;
    if (x < 1_628_000) return 1_074_000;
    return byFormula();
  }
  if (year === 2025) {
    if (x < 651_000) return 0;
    if (x < 1_900_000) return x - 650_000;
    return byFormula();
  }
  if (year === 2026 || year === 2027) {
    if (x < 741_000) return 0;
    if (x < 2_191_000) return x - 740_000;
    if (x < 2_193_000) return 1_451_000;
    if (x < 2_196_000) return 1_453_000;
    if (x < 2_200_000) return 1_456_000;
    return byFormula();
  }
  // 令和10年分以後
  if (x < 691_000) return 0;
  if (x < 1_800_000) return x - 690_000;
  return Math.min(x - 690_000, byFormula());
}

/** 給与所得控除の額 (給与の収入 − 給与所得) */
export function salaryDeductionOf(revenue: number, year: number): number {
  const x = Math.max(0, Math.floor(revenue || 0));
  return x - calculateSalaryIncome(x, year);
}

/**
 * 青色申告特別控除の額。事業の所得 (売上 − 経費) を超えては引けない
 * (赤字や少額の黒字の年に、所得をマイナスにする控除はできない)。
 */
export function capBlueDeduction(maxDeduction: number, businessProfit: number): number {
  return Math.max(0, Math.min(maxDeduction, businessProfit));
}

// 青色申告特別控除
export function getBlueReturnDeduction(isBlue: boolean, isEtax: boolean): number {
  if (!isBlue) return 0;
  return isEtax ? 650000 : 550000;
}

// 課税所得の計算
export function calculateTaxableIncome(
  revenue: number,
  expenses: number,
  deductions: {
    basic: number;
    social_insurance: number;
    life_insurance: number;
    earthquake_insurance: number;
    spouse: number;
    dependents: number;
    medical: number;
    small_business: number;
    blue_special: number;
  }
): number {
  // 防御的に負値をゼロへ正規化する（不正入力対策）
  const safeRevenue = Math.max(0, revenue || 0);
  const safeExpenses = Math.max(0, expenses || 0);
  const income = safeRevenue - safeExpenses;
  const totalDeductions = Object.values(deductions)
    .map((v) => Math.max(0, v || 0))
    .reduce((s, v) => s + v, 0);
  const taxableIncome = income - totalDeductions;
  // 1000円未満切り捨て
  return Math.max(0, Math.floor(taxableIncome / 1000) * 1000);
}

// 納付税額の計算
// 国税通則法第119条に基づき、差引納付税額を最後に 100円未満切り捨てする。
// 還付（負の場合）は切り捨てない。
export function calculateTaxDue(
  incomeTax: number,
  reconstructionTax: number,
  withholdingTotal: number
): number {
  const totalTax = incomeTax + reconstructionTax;
  const netTax = totalTax - withholdingTotal;
  if (netTax >= 0) {
    // 納付: 100円未満切り捨て
    return Math.floor(netTax / 100) * 100;
  }
  // 還付: 円単位のまま
  return netTax;
}

// 生命保険料控除の計算
export function calculateLifeInsuranceDeduction(premium: number): number {
  if (premium <= 20000) return premium;
  if (premium <= 40000) return Math.floor(premium / 2) + 10000;
  if (premium <= 80000) return Math.floor(premium / 4) + 20000;
  return 40000;
}

// 地震保険料控除の計算
export function calculateEarthquakeInsuranceDeduction(premium: number): number {
  return Math.min(premium, 50000);
}

// 医療費控除の計算
export function calculateMedicalDeduction(medicalExpenses: number, income: number): number {
  if (medicalExpenses <= 0 || income <= 0) return 0;
  const threshold = Math.min(Math.floor(income * 0.05), 100000);
  return Math.max(0, Math.min(medicalExpenses - threshold, 2000000));
}

// 消費税の計算は src/lib/consumption-tax.ts (税率ごと・国税と地方税を分けて、申告書と同じ端数処理で計算する)。

// 所得税率の説明を取得
export function getTaxBracketInfo(taxableIncome: number): {
  rate: number;
  bracket: string;
} {
  for (const bracket of INCOME_TAX_BRACKETS) {
    if (taxableIncome <= bracket.limit) {
      return {
        rate: bracket.rate * 100,
        bracket: bracket.limit === Infinity
          ? "4,000万円超"
          : `${(bracket.limit / 10000).toLocaleString()}万円以下`,
      };
    }
  }
  return { rate: 45, bracket: "4,000万円超" };
}
