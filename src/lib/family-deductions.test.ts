import { describe, it, expect } from "vitest";
import {
  EMPTY_FAMILY,
  ageAtYearEnd,
  computeFamilyDeductions,
  dependentDeductionOf,
  dependentIncomeLimit,
  disabilityDeductionOf,
  incomeAdjustmentEligible,
  isEmptyFamily,
  parseFamilyInfo,
  specificRelativeDeductionOf,
  spouseDeductionOf,
  type FamilyDependent,
  type FamilyInfo,
  type FamilySpouse,
} from "@/lib/family-deductions";

const spouse = (p: Partial<FamilySpouse> = {}): FamilySpouse => ({
  name: "山田花子",
  birthday: "1985-04-02",
  income: 0,
  disability: "none",
  livesTogether: true,
  ...p,
});

const dependent = (p: Partial<FamilyDependent> = {}): FamilyDependent => ({
  name: "山田一郎",
  relation: "子",
  birthday: "2010-05-01",
  income: 0,
  disability: "none",
  livesTogether: true,
  ...p,
});

const family = (p: Partial<FamilyInfo> = {}): FamilyInfo => ({ ...EMPTY_FAMILY, ...p });

describe("年分で変わる要件・年齢", () => {
  it("配偶者・扶養親族の合計所得金額の要件: 38 万 → 48 万 (2020) → 58 万 (2025) → 62 万 (2026)", () => {
    expect([2019, 2020, 2024, 2025, 2026, 2027].map(dependentIncomeLimit)).toEqual([
      380_000, 480_000, 480_000, 580_000, 620_000, 620_000,
    ]);
  });

  it("年齢はその年の 12 月 31 日。1 月 1 日生まれは、前の日 (12 月 31 日) に 1 つ増えている", () => {
    expect(ageAtYearEnd("2010-01-02", 2026)).toBe(16);
    expect(ageAtYearEnd("2011-01-02", 2026)).toBe(15);
    expect(ageAtYearEnd("2011-01-01", 2026)).toBe(16);
    expect(ageAtYearEnd("1956-01-01", 2025)).toBe(70);
    expect(ageAtYearEnd("1956-01-02", 2025)).toBe(69);
    expect(ageAtYearEnd("2026-12-31", 2026)).toBe(0);
    // 読めない日付・その年より後に生まれた人
    expect(ageAtYearEnd("", 2026)).toBeNull();
    expect(ageAtYearEnd("2026/01/01", 2026)).toBeNull();
    expect(ageAtYearEnd("2027-03-01", 2026)).toBeNull();
    expect(ageAtYearEnd(null, 2026)).toBeNull();
  });
});

describe("配偶者控除・配偶者特別控除 (国税庁 No.1191・No.1195)", () => {
  it("配偶者の所得が要件以下なら配偶者控除。本人の合計所得金額 900 万 / 950 万 / 1,000 万円で額が変わる", () => {
    expect(spouseDeductionOf(2026, 5_000_000, 620_000, 40)).toEqual({ kind: "spouse", amount: 380_000, elderly: false });
    expect(spouseDeductionOf(2026, 9_000_000, 0, 40).amount).toBe(380_000);
    expect(spouseDeductionOf(2026, 9_000_001, 0, 40).amount).toBe(260_000);
    expect(spouseDeductionOf(2026, 9_500_000, 0, 40).amount).toBe(260_000);
    expect(spouseDeductionOf(2026, 9_500_001, 0, 40).amount).toBe(130_000);
    expect(spouseDeductionOf(2026, 10_000_000, 0, 40).amount).toBe(130_000);
    expect(spouseDeductionOf(2026, 10_000_001, 0, 40)).toEqual({ kind: null, amount: 0, elderly: false });
  });

  it("70 歳以上の配偶者 (老人控除対象配偶者) は 48 万 / 32 万 / 16 万円", () => {
    expect(spouseDeductionOf(2026, 5_000_000, 0, 70)).toEqual({ kind: "spouse", amount: 480_000, elderly: true });
    expect(spouseDeductionOf(2026, 9_200_000, 0, 75).amount).toBe(320_000);
    expect(spouseDeductionOf(2026, 9_800_000, 0, 75).amount).toBe(160_000);
    expect(spouseDeductionOf(2026, 5_000_000, 0, 69).amount).toBe(380_000);
    // 年齢が分からない時は、一般の額
    expect(spouseDeductionOf(2026, 5_000_000, 0, null).amount).toBe(380_000);
  });

  it("配偶者の所得が要件を超え 133 万円以下なら配偶者特別控除 (所得が増えるほど減る)", () => {
    const own = 5_000_000;
    expect(spouseDeductionOf(2026, own, 620_001, 40)).toEqual({ kind: "special", amount: 380_000, elderly: false });
    expect(spouseDeductionOf(2026, own, 950_000, 40).amount).toBe(380_000);
    expect(spouseDeductionOf(2026, own, 950_001, 40).amount).toBe(360_000);
    expect(spouseDeductionOf(2026, own, 1_000_001, 40).amount).toBe(310_000);
    expect(spouseDeductionOf(2026, own, 1_050_001, 40).amount).toBe(260_000);
    expect(spouseDeductionOf(2026, own, 1_100_001, 40).amount).toBe(210_000);
    expect(spouseDeductionOf(2026, own, 1_150_001, 40).amount).toBe(160_000);
    expect(spouseDeductionOf(2026, own, 1_200_001, 40).amount).toBe(110_000);
    expect(spouseDeductionOf(2026, own, 1_250_001, 40).amount).toBe(60_000);
    expect(spouseDeductionOf(2026, own, 1_300_001, 40).amount).toBe(30_000);
    expect(spouseDeductionOf(2026, own, 1_330_000, 40).amount).toBe(30_000);
    expect(spouseDeductionOf(2026, own, 1_330_001, 40)).toEqual({ kind: null, amount: 0, elderly: false });
    // 本人の所得の区分
    expect(spouseDeductionOf(2026, 9_200_000, 1_100_000, 40).amount).toBe(180_000);
    expect(spouseDeductionOf(2026, 9_800_000, 1_100_000, 40).amount).toBe(90_000);
    // 70 歳以上でも、配偶者特別控除の額は同じ
    expect(spouseDeductionOf(2026, own, 1_000_000, 75)).toEqual({ kind: "special", amount: 360_000, elderly: false });
  });

  it("年分ごとの境目: 2024 年分は 48 万円・2025 年分は 58 万円まで配偶者控除。2019 年分は表が 10 万円低い", () => {
    expect(spouseDeductionOf(2024, 5_000_000, 480_000, 40).kind).toBe("spouse");
    expect(spouseDeductionOf(2024, 5_000_000, 480_001, 40).kind).toBe("special");
    expect(spouseDeductionOf(2025, 5_000_000, 580_000, 40).kind).toBe("spouse");
    expect(spouseDeductionOf(2025, 5_000_000, 580_001, 40).kind).toBe("special");
    expect(spouseDeductionOf(2019, 5_000_000, 850_000, 40)).toMatchObject({ kind: "special", amount: 380_000 });
    expect(spouseDeductionOf(2019, 5_000_000, 850_001, 40).amount).toBe(360_000);
    expect(spouseDeductionOf(2019, 5_000_000, 1_230_000, 40).amount).toBe(30_000);
    expect(spouseDeductionOf(2019, 5_000_000, 1_230_001, 40).kind).toBeNull();
  });
});

describe("扶養控除・特定親族特別控除・障害者控除 (No.1180・No.1177・No.1160)", () => {
  it("扶養控除は年齢で決まる: 16 歳未満 0 / 一般 38 万 / 特定 (19〜22 歳) 63 万 / 老人 48 万 / 同居老親等 58 万", () => {
    expect(dependentDeductionOf(15, false)).toEqual({ kind: "under16", amount: 0 });
    expect(dependentDeductionOf(16, false)).toEqual({ kind: "general", amount: 380_000 });
    expect(dependentDeductionOf(18, false).amount).toBe(380_000);
    expect(dependentDeductionOf(19, false)).toEqual({ kind: "specific", amount: 630_000 });
    expect(dependentDeductionOf(22, false).amount).toBe(630_000);
    expect(dependentDeductionOf(23, false)).toEqual({ kind: "general", amount: 380_000 });
    expect(dependentDeductionOf(69, true).amount).toBe(380_000);
    expect(dependentDeductionOf(70, false)).toEqual({ kind: "elderly", amount: 480_000 });
    expect(dependentDeductionOf(70, true)).toEqual({ kind: "elderly_cohabiting", amount: 580_000 });
  });

  it("特定親族特別控除 (2025 年分から): 19〜22 歳で、所得が要件を超え 123 万円以下", () => {
    expect(specificRelativeDeductionOf(2025, 20, 580_000)).toBe(0); // 扶養親族 (63 万円の扶養控除)
    expect(specificRelativeDeductionOf(2025, 20, 580_001)).toBe(630_000);
    expect(specificRelativeDeductionOf(2025, 20, 850_000)).toBe(630_000);
    expect(specificRelativeDeductionOf(2025, 20, 850_001)).toBe(610_000);
    expect(specificRelativeDeductionOf(2025, 20, 900_001)).toBe(510_000);
    expect(specificRelativeDeductionOf(2025, 20, 950_001)).toBe(410_000);
    expect(specificRelativeDeductionOf(2025, 20, 1_000_001)).toBe(310_000);
    expect(specificRelativeDeductionOf(2025, 20, 1_050_001)).toBe(210_000);
    expect(specificRelativeDeductionOf(2025, 20, 1_100_001)).toBe(110_000);
    expect(specificRelativeDeductionOf(2025, 20, 1_150_001)).toBe(60_000);
    expect(specificRelativeDeductionOf(2025, 20, 1_200_001)).toBe(30_000);
    expect(specificRelativeDeductionOf(2025, 20, 1_230_000)).toBe(30_000);
    expect(specificRelativeDeductionOf(2025, 20, 1_230_001)).toBe(0);
    // 2026 年分は、要件が 62 万円
    expect(specificRelativeDeductionOf(2026, 20, 620_000)).toBe(0);
    expect(specificRelativeDeductionOf(2026, 20, 620_001)).toBe(630_000);
    // 年齢・年分の外
    expect(specificRelativeDeductionOf(2025, 18, 900_000)).toBe(0);
    expect(specificRelativeDeductionOf(2025, 23, 900_000)).toBe(0);
    expect(specificRelativeDeductionOf(2025, null, 900_000)).toBe(0);
    expect(specificRelativeDeductionOf(2024, 20, 900_000)).toBe(0);
  });

  it("障害者控除: 27 万 / 特別障害者 40 万 / 同居特別障害者 75 万円", () => {
    expect(disabilityDeductionOf("none", true)).toBe(0);
    expect(disabilityDeductionOf("general", true)).toBe(270_000);
    expect(disabilityDeductionOf("special", false)).toBe(400_000);
    expect(disabilityDeductionOf("special", true)).toBe(750_000);
  });
});

describe("computeFamilyDeductions: 家族の情報から控除をまとめて求める", () => {
  it("配偶者 + 子 (16 歳・20 歳・14 歳) + 同居の母 + 別居の義父", () => {
    const r = computeFamilyDeductions(
      family({
        spouse: spouse(),
        dependents: [
          dependent({ name: "一郎", birthday: "2010-05-01" }), // 16 歳
          dependent({ name: "二郎", birthday: "2006-04-02" }), // 20 歳
          dependent({ name: "三郎", birthday: "2012-06-01" }), // 14 歳
          dependent({ name: "母", relation: "母", birthday: "1950-03-03", linealAscendant: true }),
          dependent({ name: "義父", relation: "父", birthday: "1948-03-03", linealAscendant: true, livesTogether: false }),
        ],
      }),
      2026,
      5_000_000,
    );
    expect(r).toMatchObject({ spouseKind: "spouse", spouse: 380_000, spouseSameLivelihood: true });
    expect(r.dependentResults.map((d) => [d.kind, d.age, d.deduction])).toEqual([
      ["general", 16, 380_000],
      ["specific", 20, 630_000],
      ["under16", 14, 0],
      ["elderly_cohabiting", 76, 580_000],
      ["elderly", 78, 480_000],
    ]);
    expect(r.dependents).toBe(2_070_000);
    expect(r.specificRelative).toBe(0);
    expect(r.disability).toBe(0);
    expect(r.incomeAdjustmentEligible).toBe(true);
    expect(r.notes).toEqual([]);
  });

  it("アルバイトの所得が要件を超えた 20 歳の子は、扶養控除の代わりに特定親族特別控除 (2025 年分から)", () => {
    const child = dependent({ name: "二郎", birthday: "2006-04-02", income: 1_000_000 });
    const r2026 = computeFamilyDeductions(family({ dependents: [child] }), 2026, 5_000_000);
    expect(r2026.dependentResults[0]).toMatchObject({ kind: "specific_relative", deduction: 0, specificRelative: 410_000 });
    expect(r2026).toMatchObject({ dependents: 0, specificRelative: 410_000 });
    // 特定親族は扶養親族ではないので、所得金額調整控除・ひとり親の判定には数えない
    expect(r2026.incomeAdjustmentEligible).toBe(false);
    // 2024 年分は制度が無い
    const r2024 = computeFamilyDeductions(family({ dependents: [{ ...child, birthday: "2004-04-02" }] }), 2024, 5_000_000);
    expect(r2024.dependentResults[0]).toMatchObject({ kind: null, specificRelative: 0 });
    expect(r2024.notes.some((n) => n.includes("扶養控除は受けられません"))).toBe(true);
    // 所得が 123 万円を超えると、どちらも無い
    const over = computeFamilyDeductions(family({ dependents: [{ ...child, income: 1_230_001 }] }), 2026, 5_000_000);
    expect(over).toMatchObject({ dependents: 0, specificRelative: 0 });
    expect(over.notes.some((n) => n.includes("特定親族特別控除"))).toBe(true);
  });

  it("障害者控除: 本人・同居の配偶者 (特別障害者)・16 歳未満の子も数える", () => {
    const r = computeFamilyDeductions(
      family({
        self: { disability: "special", status: "none" },
        spouse: spouse({ disability: "special" }),
        dependents: [
          dependent({ birthday: "2015-05-01", disability: "general" }),
          dependent({ name: "母", relation: "母", birthday: "1950-03-03", linealAscendant: true, livesTogether: false, disability: "special" }),
        ],
      }),
      2026,
      5_000_000,
    );
    expect(r.disabilityDetail).toEqual({ self: 400_000, spouse: 750_000, dependents: 270_000 + 400_000 });
    expect(r.disability).toBe(1_820_000);
    expect(r.incomeAdjustmentEligible).toBe(true);
  });

  it("本人の所得が 1,000 万円を超えると配偶者控除は無いが、同一生計配偶者の障害者控除は受けられる", () => {
    const r = computeFamilyDeductions(family({ spouse: spouse({ disability: "general" }) }), 2026, 12_000_000);
    expect(r).toMatchObject({ spouseKind: null, spouse: 0, spouseSameLivelihood: true, disability: 270_000 });
    expect(r.notes.some((n) => n.includes("1,000 万円を超える"))).toBe(true);
    // 配偶者の所得が要件を超える時は、障害者控除も無い
    const over = computeFamilyDeductions(family({ spouse: spouse({ disability: "general", income: 1_000_000 }) }), 2026, 5_000_000);
    expect(over).toMatchObject({ spouseKind: "special", spouse: 360_000, spouseSameLivelihood: false, disability: 0 });
    expect(over.notes.some((n) => n.includes("配偶者の障害者控除は受けられません"))).toBe(true);
  });

  it("事業専従者 (専従者給与を払っている家族) は、控除の対象にならない", () => {
    const r = computeFamilyDeductions(
      family({ spouse: spouse({ businessEmployee: true }), dependents: [dependent({ birthday: "2000-01-01", businessEmployee: true })] }),
      2026,
      5_000_000,
    );
    expect(r).toMatchObject({ spouse: 0, dependents: 0, spouseSameLivelihood: false });
    expect(r.notes).toHaveLength(2);
  });

  it("生年月日が無い親族は計算せずに知らせる。配偶者は一般の額で計算して、入れるように促す", () => {
    const r = computeFamilyDeductions(
      family({ spouse: spouse({ birthday: "" }), dependents: [dependent({ birthday: "" })] }),
      2026,
      5_000_000,
    );
    expect(r).toMatchObject({ spouse: 380_000, dependents: 0 });
    // 入力が足りないことは problems に (決まりどおりで控除が無いこと = notes とは分ける)
    expect(r.problems.some((n) => n.includes("配偶者の生年月日"))).toBe(true);
    expect(r.problems.some((n) => n.includes("扶養控除を計算していません"))).toBe(true);
    expect(r.notes).toEqual([]);
  });

  describe("寡婦控除・ひとり親控除 (No.1170・No.1171)", () => {
    const widow = (cause: 1 | 2 | 3 | 4, dependents: FamilyDependent[] = []) =>
      family({ self: { disability: "none", status: "widow", widowCause: cause }, dependents });
    const mother = dependent({ name: "母", relation: "母", birthday: "1950-03-03", linealAscendant: true });

    it("死別・生死不明は、扶養親族がいなくても寡婦控除 27 万円。離婚は扶養親族がいる時だけ", () => {
      expect(computeFamilyDeductions(widow(1), 2026, 3_000_000)).toMatchObject({ widowKind: "widow", widow: 270_000 });
      expect(computeFamilyDeductions(widow(3), 2026, 3_000_000).widow).toBe(270_000);
      const divorced = computeFamilyDeductions(widow(2), 2026, 3_000_000);
      expect(divorced).toMatchObject({ widowKind: null, widow: 0 });
      expect(divorced.notes.some((n) => n.includes("離婚"))).toBe(true);
      expect(divorced.problems).toEqual([]);
      expect(computeFamilyDeductions(widow(2, [mother]), 2026, 3_000_000).widow).toBe(270_000);
    });

    it("本人の合計所得金額が 500 万円を超える年・配偶者がいる年は受けられない", () => {
      expect(computeFamilyDeductions(widow(1), 2026, 5_000_000).widow).toBe(270_000);
      const over = computeFamilyDeductions(widow(1), 2026, 5_000_001);
      expect(over.widow).toBe(0);
      expect(over.notes.some((n) => n.includes("500 万円を超える"))).toBe(true);
      expect(over.problems).toEqual([]);
      const married = computeFamilyDeductions({ ...widow(1), spouse: spouse() }, 2026, 3_000_000);
      expect(married.widow).toBe(0);
      // 配偶者と本人の区分が食い違っている (どちらかを直す)
      expect(married.problems.some((n) => n.includes("配偶者を登録している年"))).toBe(true);
    });

    it("ひとり親控除 35 万円は、生計を一にする子 (所得が要件以下) がいる時だけ", () => {
      const single = (dependents: FamilyDependent[]) =>
        family({ self: { disability: "none", status: "single_parent" }, dependents });
      expect(computeFamilyDeductions(single([dependent()]), 2026, 3_000_000)).toMatchObject({
        widowKind: "single_parent",
        widow: 350_000,
      });
      // 16 歳未満の子でもよい
      expect(computeFamilyDeductions(single([dependent({ birthday: "2020-01-01" })]), 2026, 3_000_000).widow).toBe(350_000);
      // 親だけ・所得が要件を超える子だけ・誰もいない
      for (const deps of [[mother], [dependent({ birthday: "2000-01-01", income: 2_000_000 })], []]) {
        const r = computeFamilyDeductions(single(deps), 2026, 3_000_000);
        expect(r.widow).toBe(0);
        expect(r.problems.some((n) => n.includes("ひとり親控除は"))).toBe(true);
      }
    });

    it("寡婦を選んでいて、子の扶養親族がいる時は、ひとり親かもしれないと知らせる (決めつけない)", () => {
      const r = computeFamilyDeductions(widow(1, [dependent()]), 2026, 3_000_000);
      expect(r.widow).toBe(270_000);
      expect(r.problems.some((n) => n.includes("ひとり親控除 (35 万円)"))).toBe(true);
      // 親だけなら出さない
      const onlyMother = computeFamilyDeductions(widow(1, [mother]), 2026, 3_000_000);
      expect(onlyMother.notes).toEqual([]);
      expect(onlyMother.problems).toEqual([]);
    });
  });

  it("所得金額調整控除 (子ども・特別障害者等) の要件: 23 歳未満の扶養親族・特別障害者", () => {
    expect(incomeAdjustmentEligible(null, 2026)).toBe(false);
    expect(incomeAdjustmentEligible(family({ spouse: spouse() }), 2026)).toBe(false);
    expect(incomeAdjustmentEligible(family({ dependents: [dependent({ birthday: "2004-01-02" })] }), 2026)).toBe(true); // 22 歳
    expect(incomeAdjustmentEligible(family({ dependents: [dependent({ birthday: "2003-12-31" })] }), 2026)).toBe(false); // 23 歳
    expect(incomeAdjustmentEligible(family({ self: { disability: "special", status: "none" } }), 2026)).toBe(true);
    expect(incomeAdjustmentEligible(family({ spouse: spouse({ disability: "special" }) }), 2026)).toBe(true);
    expect(incomeAdjustmentEligible(family({ spouse: spouse({ disability: "general" }) }), 2026)).toBe(false);
  });
});

describe("保存した家族の情報を読む", () => {
  it("空の家族", () => {
    expect(isEmptyFamily(null)).toBe(true);
    expect(isEmptyFamily(EMPTY_FAMILY)).toBe(true);
    expect(isEmptyFamily(family({ spouse: spouse() }))).toBe(false);
    expect(isEmptyFamily(family({ self: { disability: "general", status: "none" } }))).toBe(false);
  });

  it("壊れた値・足りない欄は、空の値で補う", () => {
    expect(parseFamilyInfo(null)).toBeNull();
    expect(parseFamilyInfo("x")).toBeNull();
    expect(parseFamilyInfo({})).toEqual(EMPTY_FAMILY);
    const parsed = parseFamilyInfo({
      self: { disability: "severe", status: "widow", widowCause: 9 },
      spouse: { name: 5, birthday: "1985/04/02", income: "-3", disability: "special" },
      dependents: [null, { name: "一郎", relation: "子", birthday: "2010-05-01", income: 100_000.4, livesTogether: false, linealAscendant: 1 }],
    });
    expect(parsed).toEqual({
      self: { disability: "none", status: "widow" },
      spouse: { name: "5", birthday: "", income: 0, disability: "special", livesTogether: true, businessEmployee: false },
      dependents: [
        {
          name: "一郎",
          relation: "子",
          birthday: "2010-05-01",
          income: 100_000,
          disability: "none",
          livesTogether: false,
          businessEmployee: false,
          linealAscendant: true,
        },
      ],
    });
    // 往復しても同じ
    const f = family({ self: { disability: "general", status: "widow", widowCause: 2 }, spouse: spouse(), dependents: [dependent()] });
    expect(parseFamilyInfo(JSON.parse(JSON.stringify(f)))).toMatchObject(f);
  });
});
