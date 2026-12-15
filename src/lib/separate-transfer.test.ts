import { describe, it, expect } from "vitest";
import {
  SEPARATE_SPECIALS,
  SEPARATE_SPECIAL_ORDER,
  computeSeparateTransfer,
  heldOverTenYears,
  parseSeparateDetail,
  separateSpecialArticleText,
  separateSpecialUnavailable,
  separateTax,
  type SeparateTransferPart,
} from "@/lib/separate-transfer";
import {
  carrybackClaimFromReturns,
  computeIncomeTaxReturn,
  taxReturnColumns,
  type IncomeTaxReturnInput,
} from "@/lib/income-tax-return";

// 架空の土地・建物だけを使う
const part = (
  id: string,
  term: "short" | "long",
  revenue: number,
  cost: number | null,
  expense = 0,
  extra: Partial<SeparateTransferPart> = {},
): SeparateTransferPart => ({
  id,
  name: `架空の資産 ${id}`,
  assetKind: "土地",
  land: true,
  term,
  acquiredAt: term === "long" ? "2012-04-01" : "2023-04-01",
  disposedAt: "2026-06-30",
  revenue,
  cost,
  expense,
  gain: cost === null ? null : revenue - cost - expense,
  ...extra,
});

const input = (p: Partial<IncomeTaxReturnInput>): IncomeTaxReturnInput => ({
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
});

describe("土地・建物の譲渡所得 (分離課税): 損益の通算と特別控除", () => {
  it("手放した土地・建物が無ければ null", () => {
    expect(computeSeparateTransfer([])).toBeNull();
  });

  it("短期・長期ごとに、収入 − 取得費 − 譲渡費用", () => {
    const r = computeSeparateTransfer([
      part("a", "short", 8_000_000, 5_000_000, 300_000),
      part("b", "long", 30_000_000, 19_500_000, 500_000),
      part("c", "long", 5_000_000, 4_000_000),
    ])!;
    expect(r.short).toMatchObject({ revenue: 8_000_000, cost: 5_000_000, expense: 300_000, gross: 2_700_000, net: 2_700_000, special: 0, income: 2_700_000 });
    expect(r.long).toMatchObject({ revenue: 35_000_000, cost: 23_500_000, expense: 500_000, gross: 11_000_000, net: 11_000_000, income: 11_000_000 });
    expect(r).toMatchObject({ net: 13_700_000, ignoredLoss: 0, specialTotal: 0, income: 13_700_000, uncomputed: [], problems: [] });
  });

  it("損は、同じ区分の益 → もう一方の区分の益から差し引く。特別控除を受けない益から先に (措令 20 条 7 項)", () => {
    const r = computeSeparateTransfer(
      [
        part("s1", "short", 3_000_000, 3_900_000, 100_000), // △100 万
        part("l1", "long", 5_000_000, 4_300_000, 100_000), // +60 万 (特別控除なし)
        part("l2", "long", 60_000_000, 19_000_000, 1_000_000), // +4,000 万 (居住用)
      ],
      { l2: { special: "s35" } },
    )!;
    // 短期の損 100 万 → 長期の特別控除を受けない益 60 万 → 残り 40 万を居住用の益から。居住用の益は 3,960 万
    expect(r.short).toMatchObject({ gross: -1_000_000, net: 0, special: 0, income: 0 });
    expect(r.long).toMatchObject({ gross: 40_600_000, net: 39_600_000, special: 30_000_000, income: 9_600_000 });
    // 第三表の (100) 差引金額の合計額 = 短期 △100 万 + 長期 4,060 万
    expect(r.net).toBe(39_600_000);
    expect(r.short.gross + r.long.gross).toBe(r.net);
    expect(r.specials).toEqual([{ kind: "s35", amount: 30_000_000 }]);
    expect(r.ignoredLoss).toBe(0);
  });

  it("益より損が多い時は、引き切れなかった損は無かったものになる (所得は 0)", () => {
    const r = computeSeparateTransfer([
      part("s1", "short", 2_000_000, 1_500_000), // +50 万
      part("l1", "long", 10_000_000, 13_000_000), // △300 万
    ])!;
    expect(r.short).toMatchObject({ gross: 500_000, net: 0, income: 0 });
    expect(r.long).toMatchObject({ gross: -3_000_000, net: 0, income: 0 });
    expect(r).toMatchObject({ net: 0, income: 0, ignoredLoss: 2_500_000 });
  });

  it("特別控除は、益の額まで。特例ごとの上限と、年に合わせて 5,000 万円の上限 (収用 → 居住用 → … の順)", () => {
    // 益が上限より少ない
    expect(
      computeSeparateTransfer([part("a", "long", 30_000_000, 10_000_000)], { a: { special: "s35" } }),
    ).toMatchObject({ specialTotal: 20_000_000, income: 0, net: 20_000_000 });

    // 収用 4,500 万 + 居住用 2,000 万 → 収用 4,500 万・居住用は残りの 500 万だけ
    const r = computeSeparateTransfer(
      [part("a", "long", 60_000_000, 15_000_000), part("b", "long", 40_000_000, 20_000_000)],
      { a: { special: "s33_4" }, b: { special: "s35" } },
    )!;
    expect(r.specials).toEqual([
      { kind: "s33_4", amount: 45_000_000 },
      { kind: "s35", amount: 5_000_000 },
    ]);
    expect(r.long).toMatchObject({ net: 65_000_000, special: 50_000_000, income: 15_000_000 });

    // 同じ特例の益が短期にもある時は、短期から先に差し引く (措法 35 条 1 項)
    const withShort = computeSeparateTransfer(
      [
        part("a", "long", 60_000_000, 15_000_000),
        part("b", "long", 40_000_000, 20_000_000),
        part("c", "short", 8_000_000, 5_000_000),
      ],
      { a: { special: "s33_4" }, b: { special: "s35" }, c: { special: "s35" } },
    )!;
    expect(withShort.short).toMatchObject({ net: 3_000_000, special: 3_000_000, income: 0 });
    expect(withShort.long).toMatchObject({ special: 47_000_000, income: 18_000_000 });
    expect(withShort.specialTotal).toBe(50_000_000);
  });

  it("上限を使う順は 措令 24 条のとおり。条文の名前", () => {
    expect(SEPARATE_SPECIAL_ORDER).toEqual(["s33_4", "s35", "s34", "s34_2", "s35_2", "s34_3", "s35_3"]);
    expect(SEPARATE_SPECIAL_ORDER.map((k) => SEPARATE_SPECIALS[k].limit)).toEqual([
      50_000_000, 30_000_000, 20_000_000, 15_000_000, 10_000_000, 8_000_000, 1_000_000,
    ]);
    expect(separateSpecialArticleText("s35")).toBe("措法 35 条第 1 項");
    expect(separateSpecialArticleText("s33_4")).toBe("措法 33 条の 4 第 1 項");
  });

  it("長期だけ・土地だけの特別控除を、短期の資産や建物に選んだ時は、差し引かずに知らせる", () => {
    const r = computeSeparateTransfer(
      [
        part("a", "short", 8_000_000, 5_000_000),
        part("b", "long", 9_000_000, 5_000_000, 0, { assetKind: "建物", land: false }),
        part("c", "long", 9_000_000, 5_000_000, 0, { acquiredAt: "2010-06-01" }),
      ],
      { a: { special: "s35_3" }, b: { special: "s35_2" }, c: { special: "s35_2" } },
    )!;
    expect(r.problems).toHaveLength(2);
    expect(r.problems[0]).toContain("架空の資産 a");
    expect(r.problems[0]).toContain("長期");
    expect(r.problems[1]).toContain("架空の資産 b");
    expect(r.problems[1]).toContain("土地だけ");
    expect(r.specials).toEqual([{ kind: "s35_2", amount: 4_000_000 }]);
    expect(r.parts.map((p) => p.special)).toEqual([null, null, "s35_2"]);
  });

  it("建物の譲渡に使えるのは、収用 (33 条の 4) と居住用 (35 条) だけ。ほかの特例は、条文が土地等の譲渡に限っている", () => {
    const forBuildings = SEPARATE_SPECIAL_ORDER.filter((k) => !SEPARATE_SPECIALS[k].landOnly);
    expect(forBuildings).toEqual(["s33_4", "s35"]);
    // 長期の譲渡だけ: 平成 21・22 年に取得した土地 (35 条の 2)・低未利用土地等 (35 条の 3)
    expect(SEPARATE_SPECIAL_ORDER.filter((k) => SEPARATE_SPECIALS[k].longOnly)).toEqual(["s35_2", "s35_3"]);
    const r = computeSeparateTransfer(
      [part("b", "long", 9_000_000, 5_000_000, 0, { assetKind: "建物", land: false })],
      { b: { special: "s34_2" } },
    )!;
    expect(r.problems).toHaveLength(1);
    expect(r.specialTotal).toBe(0);
  });

  it("条文に書いてある時期・金額に合わない資産には、その特別控除を使わない (35 条の 2 の取得の時期・35 条の 3 の譲渡の時期と価額)", () => {
    const land = (extra: Partial<SeparateTransferPart>) => part("x", "long", 4_000_000, 2_000_000, 0, extra);
    // 35 条の 2: 2009-01-01 〜 2010-12-31 に取得した土地だけ
    expect(separateSpecialUnavailable(land({ acquiredAt: "2008-12-31" }), "s35_2")).toContain("平成 21 年・22 年");
    expect(separateSpecialUnavailable(land({ acquiredAt: "2009-01-01" }), "s35_2")).toBeNull();
    expect(separateSpecialUnavailable(land({ acquiredAt: "2010-12-31" }), "s35_2")).toBeNull();
    expect(separateSpecialUnavailable(land({ acquiredAt: "2011-01-01" }), "s35_2")).toContain("平成 21 年・22 年");
    // 35 条の 3: 2020-07-01 〜 2028-12-31 の譲渡・譲渡価額が 800 万円まで (500 万円を超える時は区域しだい → ここでは決めない)
    expect(separateSpecialUnavailable(land({ disposedAt: "2020-06-30" }), "s35_3")).toContain("2020 年 7 月 1 日");
    expect(separateSpecialUnavailable(land({ disposedAt: "2020-07-01" }), "s35_3")).toBeNull();
    expect(separateSpecialUnavailable(land({ disposedAt: "2028-12-31" }), "s35_3")).toBeNull();
    expect(separateSpecialUnavailable(land({ disposedAt: "2029-01-01" }), "s35_3")).toContain("2028 年 12 月 31 日");
    expect(separateSpecialUnavailable(land({ revenue: 8_000_000 }), "s35_3")).toBeNull();
    expect(separateSpecialUnavailable(land({ revenue: 8_000_001 }), "s35_3")).toContain("800 万円");
    // 期間や金額の条件が無い特例は、種類と長期・短期だけで決まる
    expect(separateSpecialUnavailable(land({ acquiredAt: "1990-01-01", revenue: 900_000_000 }), "s34_2")).toBeNull();
    expect(separateSpecialUnavailable(land({ land: false }), "s35")).toBeNull();

    const r = computeSeparateTransfer(
      [
        part("a", "long", 9_000_000, 5_000_000), // 2012 年に取得 → 35 条の 2 は使えない
        part("b", "long", 9_000_000, 5_000_000), // 900 万円 → 35 条の 3 は使えない
        part("c", "long", 4_000_000, 2_000_000), // 400 万円 → 35 条の 3 を使える
      ],
      { a: { special: "s35_2" }, b: { special: "s35_3" }, c: { special: "s35_3" } },
    )!;
    expect(r.problems).toHaveLength(2);
    expect(r.problems[0]).toContain("架空の資産 a");
    expect(r.problems[0]).toContain("平成 21 年・22 年");
    expect(r.problems[0]).toContain("差し引いていません");
    expect(r.problems[1]).toContain("架空の資産 b");
    expect(r.problems[1]).toContain("800 万円");
    expect(r.specials).toEqual([{ kind: "s35_3", amount: 1_000_000 }]);
    expect(r.long).toMatchObject({ net: 10_000_000, special: 1_000_000, income: 9_000_000 });
  });

  it("損の資産に選んだ特別控除は、黙って外す。取得費を求められない資産は計算に入れない", () => {
    const r = computeSeparateTransfer(
      [part("a", "long", 5_000_000, 6_000_000), part("b", "long", 9_000_000, null), part("c", "long", 9_000_000, 5_000_000)],
      { a: { special: "s35" } },
    )!;
    expect(r.problems).toEqual([]);
    expect(r.uncomputed).toEqual(["架空の資産 b"]);
    expect(r.parts.map((p) => p.id)).toEqual(["a", "c"]);
    expect(r.long).toMatchObject({ revenue: 14_000_000, gross: 3_000_000, net: 3_000_000, special: 0 });
  });

  it("所在地は区分ごと。複数ある時は「… ほか」", () => {
    const r = computeSeparateTransfer(
      [part("a", "long", 9_000_000, 5_000_000), part("b", "long", 9_000_000, 5_000_000), part("c", "short", 9_000_000, 5_000_000)],
      { a: { location: " 東京都千代田区千代田1-1 " }, b: { location: "東京都千代田区千代田2-2" } },
    )!;
    expect(r.long.location).toBe("東京都千代田区千代田1-1 ほか");
    expect(r.short.location).toBe("");
    expect(r.parts[0].location).toBe("東京都千代田区千代田1-1");
  });

  it("所有期間が 10 年を超えるか (譲渡した年の 1 月 1 日で数える)", () => {
    expect(heldOverTenYears("2015-12-31", "2026-03-01")).toBe(true);
    expect(heldOverTenYears("2016-01-01", "2026-12-31")).toBe(false);
  });
});

describe("分離課税の税額", () => {
  const result = (shortIncome: number, longIncome: number) =>
    ({ short: { income: shortIncome }, long: { income: longIncome } }) as Parameters<typeof separateTax>[0];

  it("区分ごとに千円未満を切り捨てて、短期 30%・長期 15%", () => {
    expect(separateTax(result(500_999, 3_000_500), 0)).toEqual({
      deductionShort: 0,
      deductionLong: 0,
      shortTaxable: 500_000,
      longTaxable: 3_000_000,
      shortTax: 150_000,
      longTax: 450_000,
      tax: 600_000,
    });
  });

  it("引き切れなかった所得控除は、短期 → 長期の順に差し引く", () => {
    expect(separateTax(result(500_000, 3_000_500), 800_000)).toEqual({
      deductionShort: 500_000,
      deductionLong: 300_000,
      shortTaxable: 0,
      longTaxable: 2_700_000, // 3,000,500 − 300,000 = 2,700,500 → 千円未満切捨て
      shortTax: 0,
      longTax: 405_000,
      tax: 405_000,
    });
    // 所得より多くは差し引かない
    expect(separateTax(result(0, 400_000), 9_000_000)).toMatchObject({ deductionLong: 400_000, longTaxable: 0, tax: 0 });
  });
});

describe("確定申告の計算に入れる (computeIncomeTaxReturn)", () => {
  it("国税庁「譲渡所得の申告のしかた」(令和 7 年分) の記載例と同じ数字になる", () => {
    // 記載例の数字: 第一表 ⑫ 4,930,000 / 長期 (一般) の収入 50,124,000 − 必要経費 4,308,700 = 差引金額 45,815,300 /
    // 合計所得金額 50,745,300 / (78) 4,250,000 → 税額 422,500 / (80) 45,815,000 → 税額 6,872,250。
    // 必要経費の内訳 (取得費と譲渡費用)・所得控除の内訳 (⑫ − (78) = 680,000) は記載例に無いので、ここで仮に置いた
    const r = computeIncomeTaxReturn(
      input({
        year: 2025,
        revenue: 5_580_000, // − 青色申告特別控除 65 万円 = 4,930,000
        extraSocialInsurance: 680_000,
        separateTransfers: [part("a", "long", 50_124_000, 2_506_200, 1_802_500)],
      }),
    );
    expect(r.grossIncome).toBe(4_930_000);
    expect(r.separate?.long).toMatchObject({ revenue: 50_124_000, gross: 45_815_300, income: 45_815_300 });
    // 合計所得金額 = 第一表 ⑫ + 第三表 (100)
    expect(r.totalIncome).toBe(50_745_300);
    // 合計所得金額が 2,500 万円を超えるので、基礎控除は無い (㉚ は社会保険料控除だけ)
    expect(r.basicDeduction).toBe(0);
    expect(r.deductionTotal).toBe(680_000);
    // (78) 4,250,000 → (86) 422,500 / (80) 45,815,000 → (88) 6,872,250 / (94) 7,294,750
    expect(r.taxableIncome).toBe(4_250_000);
    expect(r.generalIncomeTax).toBe(422_500);
    expect(r.separateTax).toMatchObject({ shortTaxable: 0, longTaxable: 45_815_000, longTax: 6_872_250, tax: 6_872_250 });
    expect(r.incomeTax).toBe(7_294_750);
    // 復興特別所得税 = 7,294,750 × 2.1% = 153,189.75 → 153,189 / 納める税金 = 7,447,939 → 百円未満切捨て
    expect(r.reconstructionTax).toBe(153_189);
    expect(r.taxDue).toBe(7_447_900);
    expect(r.notes).toEqual([]);
    expect(r.info.some((s) => s.includes("分離課税") && s.includes("第三表"))).toBe(true);
  });

  it("事業の赤字は、土地・建物の益から差し引けない (純損失のまま)。所得控除は益から差し引く", () => {
    const r = computeIncomeTaxReturn(
      input({
        revenue: 1_000_000,
        expense: 3_000_000,
        extraSocialInsurance: 300_000,
        separateTransfers: [part("a", "long", 30_000_000, 19_500_000, 500_000)],
      }),
    );
    expect(r.grossIncome).toBe(-2_000_000);
    expect(r.netLoss).toBe(2_000_000);
    // 合計所得金額 = 0 + 1,000 万 → 基礎控除 62 万円 (2026 年分・655 万円超)
    expect(r.totalIncome).toBe(10_000_000);
    expect(r.basicDeduction).toBe(620_000);
    expect(r.taxableIncome).toBe(0);
    expect(r.generalIncomeTax).toBe(0);
    // 所得控除 92 万円は、総合課税の所得が 0 なので、長期の所得から: 1,000 万 − 92 万 = 908 万 → 15% = 136.2 万
    expect(r.separateTax).toEqual({
      deductionShort: 0,
      deductionLong: 920_000,
      shortTaxable: 0,
      longTaxable: 9_080_000,
      shortTax: 0,
      longTax: 1_362_000,
      tax: 1_362_000,
    });
    expect(r.incomeTax).toBe(1_362_000);
    expect(r.reconstructionTax).toBe(28_602);
    expect(r.taxDue).toBe(1_390_600);
    expect(r.info.some((s) => s.includes("純損失") && s.includes("差し引けません"))).toBe(true);
  });

  it("繰り越した損失は総合課税の所得からだけ差し引く。基礎控除は、益を足した合計所得金額で決まる", () => {
    const base = input({
      revenue: 6_000_000,
      expense: 2_000_000,
      carriedLosses: [{ year: 2025, available: 1_000_000 }],
    });
    const without = computeIncomeTaxReturn(base);
    expect(without).toMatchObject({ totalIncome: 3_350_000, basicDeduction: 1_040_000, lossCarryforwardUsed: 1_000_000 });

    const r = computeIncomeTaxReturn({ ...base, separateTransfers: [part("a", "short", 8_000_000, 5_700_000, 300_000)] });
    // 事業 335 万 + 短期 200 万 = 535 万 → 基礎控除 67 万円 (489 万円超 655 万円以下)
    expect(r.totalIncome).toBe(5_350_000);
    expect(r.basicDeduction).toBe(670_000);
    expect(r.lossCarryforwardUsed).toBe(1_000_000);
    expect(r.incomeAfterCarryforward).toBe(2_350_000);
    expect(r.incomeBaseForDeductions).toBe(4_350_000);
    // 総合課税: 235 万 − 67 万 = 168 万 → 5% = 84,000 / 短期: 200 万 × 30% = 60 万
    expect(r.taxableIncome).toBe(1_680_000);
    expect(r.generalIncomeTax).toBe(84_000);
    expect(r.separateTax).toMatchObject({ shortTaxable: 2_000_000, shortTax: 600_000, deductionShort: 0 });
    expect(r.incomeTax).toBe(684_000);
  });

  it("寄附金控除の 40% の基準に、土地・建物の益 (特別控除の前) が入る", () => {
    const base = input({
      revenue: 1_650_000, // − 65 万 = 100 万
      donations: [{ name: "架空の団体", amount: 5_000_000, furusato: false }],
    });
    expect(computeIncomeTaxReturn(base).donationDeduction).toBe(398_000); // 100 万 × 40% − 2,000
    const r = computeIncomeTaxReturn({
      ...base,
      separateTransfers: [part("a", "long", 20_000_000, 11_000_000)],
      separateChoices: { a: { special: "s34_3" } }, // 800 万円の特別控除 (基準は控除の前の 900 万)
    });
    expect(r.incomeBaseForDeductions).toBe(10_000_000);
    expect(r.donationDeduction).toBe(3_998_000);
    expect(r.separate).toMatchObject({ net: 9_000_000, specialTotal: 8_000_000, income: 1_000_000 });
  });

  it("全体で損の年は、申告書に入れない (税額・合計所得金額は変わらない)", () => {
    const base = input({ revenue: 5_000_000, expense: 1_000_000 });
    const without = computeIncomeTaxReturn(base);
    const r = computeIncomeTaxReturn({ ...base, separateTransfers: [part("a", "long", 10_000_000, 13_000_000)] });
    expect(r.separateTax).toBeNull();
    expect(r.separate).toMatchObject({ net: 0, ignoredLoss: 3_000_000 });
    expect(r).toMatchObject({
      totalIncome: without.totalIncome,
      taxableIncome: without.taxableIncome,
      incomeTax: without.incomeTax,
      taxDue: without.taxDue,
    });
    expect(r.info.some((s) => s.includes("3,000,000") && s.includes("損") && s.includes("申告書には入れていません"))).toBe(true);
    expect(taxReturnColumns(base, without)).toMatchObject({ separate_detail: null, separate_tax: 0 });
  });

  it("特別控除で所得が 0 になっても、第三表は付ける (益は合計所得金額に入る)", () => {
    const r = computeIncomeTaxReturn(
      input({
        revenue: 3_000_000,
        separateTransfers: [part("a", "long", 30_000_000, 10_000_000)],
        separateChoices: { a: { special: "s35", location: "東京都千代田区千代田1-1" } },
      }),
    );
    expect(r.separate).toMatchObject({ net: 20_000_000, specialTotal: 20_000_000, income: 0 });
    expect(r.separateTax).toMatchObject({ longTaxable: 0, tax: 0 });
    expect(r.totalIncome).toBe(22_350_000);
    expect(r.info.some((s) => s.includes("措法 35 条第 1 項"))).toBe(true);
    // 2012 年に取得 → 10 年を超えているが、課税される所得が無いので、軽減税率の案内は出さない
    expect(r.info.some((s) => s.includes("31 条の 3"))).toBe(false);
  });

  it("10 年を超えて持っていた居住用財産に税額が出る時は、軽減税率の特例を知らせる", () => {
    const r = computeIncomeTaxReturn(
      input({
        separateTransfers: [part("a", "long", 80_000_000, 20_000_000)],
        separateChoices: { a: { special: "s35" } },
      }),
    );
    expect(r.separate?.income).toBe(30_000_000);
    expect(r.info.some((s) => s.includes("31 条の 3"))).toBe(true);
  });

  it("居住用の特別控除と住宅借入金等特別控除を、同じ年に入れた時は知らせる", () => {
    const r = computeIncomeTaxReturn(
      input({
        revenue: 8_000_000,
        housingLoanCredit: 200_000,
        separateTransfers: [part("a", "long", 30_000_000, 10_000_000)],
        separateChoices: { a: { special: "s35" } },
      }),
    );
    expect(r.notes.some((n) => n.includes("3,000 万円") && n.includes("住宅借入金等特別控除"))).toBe(true);
  });

  it("取得費を求められない資産・選べない特別控除は、確かめてほしいことに出す", () => {
    const r = computeIncomeTaxReturn(
      input({
        revenue: 3_000_000,
        separateTransfers: [part("a", "long", 9_000_000, null), part("b", "short", 9_000_000, 5_000_000)],
        separateChoices: { b: { special: "s35_3" } },
      }),
    );
    expect(r.notes.some((n) => n.includes("架空の資産 a") && n.includes("取得費を求められない"))).toBe(true);
    expect(r.notes.some((n) => n.includes("架空の資産 b") && n.includes("長期"))).toBe(true);
  });

  it("保存する列: 選択と結果を JSON に、分離課税の税額を separate_tax に。読み戻せる", () => {
    const inp = input({
      revenue: 3_000_000,
      separateTransfers: [part("a", "long", 30_000_000, 19_500_000, 500_000)],
      separateChoices: {
        a: { location: "東京都千代田区千代田1-1" },
        gone: { special: "s35" }, // 台帳で取り消した資産の選択は持ち越さない
      },
    });
    const r = computeIncomeTaxReturn(inp);
    const cols = taxReturnColumns(inp, r);
    expect(cols.separate_tax).toBe(r.separateTax!.tax);
    expect(cols.income_tax).toBe(r.generalIncomeTax + r.separateTax!.tax);
    expect(cols.taxable_income).toBe(r.taxableIncome);
    const detail = parseSeparateDetail(cols.separate_detail);
    expect(detail.choices).toEqual({ a: { location: "東京都千代田区千代田1-1" } });
    expect(detail.result?.long).toMatchObject({ revenue: 30_000_000, gross: 10_000_000, location: "東京都千代田区千代田1-1" });
    expect(detail.result?.parts[0]).toMatchObject({ id: "a", term: "long", special: null });
    expect(detail.tax).toEqual(r.separateTax);
  });

  it("壊れた値・古い行 (列が無い) は空として読む", () => {
    for (const bad of [null, undefined, "", "{", "[]", "1", '{"result":"x"}']) {
      expect(parseSeparateDetail(bad)).toMatchObject({ result: null, tax: null });
    }
    expect(parseSeparateDetail('{"choices":{"a":{"special":"nope","location":" x "}}}').choices).toEqual({ a: { location: "x" } });
  });
});

describe("繰戻し還付の上限 (前の年に土地・建物の譲渡があった時)", () => {
  it("分離課税の税額は、上限 (⑭) に入れない", () => {
    const prev = { return_type: "blue" as const, taxable_income: 4_000_000, income_tax: 372_500 + 1_500_000, housing_loan_credit: 0 };
    // 列が無い古い行 (分離課税を計算していない) は、これまでどおり
    expect(carrybackClaimFromReturns({ ...prev, income_tax: 372_500 }, 1_000_000)?.refund).toBe(170_000);
    const claim = carrybackClaimFromReturns({ ...prev, separate_tax: 1_500_000 }, 4_000_000);
    // ⑬ 372,500 − ㉑ 0 = 372,500。上限は総合課税の税額 372,500 (分離課税の 150 万円は入らない)
    expect(claim).toMatchObject({ prevTaxBeforeWithholding: 372_500, refund: 372_500 });
    // 住宅借入金等特別控除は、総合課税の税額から先に差し引く
    expect(
      carrybackClaimFromReturns({ ...prev, separate_tax: 1_500_000, housing_loan_credit: 400_000 }, 4_000_000),
    ).toMatchObject({ prevTaxBeforeWithholding: 0, refund: 0 });
  });
});
