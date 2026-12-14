import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { installTestDb, type TestDb } from "@/test-stubs/test-db";
import { DEFAULT_CATEGORY_MAP } from "@/lib/accounts";
import {
  SIMPLIFIED_BUSINESS_TYPES,
  addAssetSales,
  aggregateConsumption,
  aggregateLines,
  aggregateNotes,
  businessTypeOf,
  computeConsumptionTax,
  computeSimplifiedCredit,
  excludeTax,
  inputFromAggregate,
  interimLocalOf,
  loadConsumptionChoice,
  loadConsumptionInterim,
  methodOfChoice,
  nationalTaxInPurchases,
  nationalTaxOnBase,
  noInvoiceCreditPercent,
  saveConsumptionChoice,
  saveConsumptionInterim,
  salesByKubunOf,
  scaleSalesByKubun,
  simplifiedOptionLabel,
  specialRuleFor,
  taxBaseOf,
  transitionalCredit,
  type ConsumptionInput,
} from "@/lib/consumption-tax";
import type { FixedAsset } from "@/types";

const input = (over: Partial<ConsumptionInput> = {}): ConsumptionInput => ({
  year: 2026,
  taxableSales: { standard: 0, reduced: 0 },
  taxablePurchases: { standard: 0, reduced: 0 },
  ...over,
});

describe("税率ごとの計算の部品", () => {
  it("税込 → 税抜: 10% は 100/110、軽減 8% は 100/108 (1 円未満切捨て)", () => {
    expect(excludeTax({ standard: 5_500_000, reduced: 1_080_000 })).toEqual({ standard: 5_000_000, reduced: 1_000_000 });
    expect(excludeTax({ standard: 1_000, reduced: 1_000 })).toEqual({ standard: 909, reduced: 925 });
  });

  it("課税標準額は、税率ごとに千円未満切捨て", () => {
    expect(taxBaseOf({ standard: 5_000_999, reduced: 999 })).toEqual({ standard: 5_000_000, reduced: 0 });
  });

  it("国税は 7.8% と 6.24% (軽減)", () => {
    expect(nationalTaxOnBase({ standard: 5_000_000, reduced: 1_000_000 })).toEqual({ standard: 390_000, reduced: 62_400 });
    // 軽減は千円あたり 62.4 円なので、端数が出る (1 円未満切捨て)
    expect(nationalTaxOnBase({ standard: 0, reduced: 3_000 })).toEqual({ standard: 0, reduced: 187 });
  });

  it("仕入に含まれる国税は、税込 × 7.8/110・軽減は 6.24/108", () => {
    expect(nationalTaxInPurchases({ standard: 2_200_000, reduced: 1_080_000 })).toEqual({ standard: 156_000, reduced: 62_400 });
    expect(nationalTaxInPurchases({ standard: 1_000, reduced: 1_000 })).toEqual({ standard: 70, reduced: 57 });
  });

  it("負の金額は 0 として扱う", () => {
    expect(excludeTax({ standard: -1_100, reduced: -1_080 })).toEqual({ standard: 0, reduced: 0 });
    expect(nationalTaxInPurchases({ standard: -1_100, reduced: 0 })).toEqual({ standard: 0, reduced: 0 });
  });
});

describe("特例が使える年", () => {
  it("2 割特例は 2023〜2026 年分、3 割特例は 2027・2028 年分、それ以外は無し", () => {
    expect(specialRuleFor(2022)).toBeNull();
    for (const y of [2023, 2024, 2025, 2026]) {
      expect(specialRuleFor(y)).toEqual({ name: "2割特例", payPercent: 20, creditPercent: 80 });
    }
    for (const y of [2027, 2028]) {
      expect(specialRuleFor(y)).toEqual({ name: "3割特例", payPercent: 30, creditPercent: 70 });
    }
    expect(specialRuleFor(2029)).toBeNull();
  });
});

describe("computeConsumptionTax: 本則課税", () => {
  it("10% だけ: 売上 550 万・仕入 220 万 (税込) → 国税 234,000 + 地方 66,000 = 300,000", () => {
    const r = computeConsumptionTax(
      "standard",
      input({ taxableSales: { standard: 5_500_000, reduced: 0 }, taxablePurchases: { standard: 2_200_000, reduced: 0 } }),
    );
    expect(r.taxBase).toEqual({ standard: 5_000_000, reduced: 0, total: 5_000_000 });
    expect(r.salesTax.total).toBe(390_000);
    expect(r.credit.total).toBe(156_000);
    expect(r.creditBasis).toBeNull();
    expect(r.nationalDue).toBe(234_000);
    expect(r.localDue).toBe(66_000);
    expect(r.total).toBe(300_000);
    expect(r.methodName).toBe("本則課税");
    expect(r.notes).toEqual([]);
  });

  it("軽減税率 8% は、6.24% と 6.24/108 で計算する (10% として計算しない)", () => {
    const r = computeConsumptionTax(
      "standard",
      input({ taxableSales: { standard: 0, reduced: 1_080_000 }, taxablePurchases: { standard: 0, reduced: 540_000 } }),
    );
    expect(r.taxBase.reduced).toBe(1_000_000);
    expect(r.salesTax.reduced).toBe(62_400);
    expect(r.credit.reduced).toBe(31_200);
    expect(r.nationalDue).toBe(31_200);
    expect(r.localDue).toBe(8_800);
    // 税抜 100 万 − 50 万 = 50 万の 8% = 40,000
    expect(r.total).toBe(40_000);
  });

  it("10% と 8% が混ざる時は、税率ごとに課税標準額を切り捨ててから合計する", () => {
    const r = computeConsumptionTax(
      "standard",
      input({ taxableSales: { standard: 1_100_999, reduced: 1_080_999 }, taxablePurchases: { standard: 0, reduced: 0 } }),
    );
    // 税抜 1,000,908 → 1,000,000 / 税抜 1,000,925 → 1,000,000
    expect(r.salesExcluded).toEqual({ standard: 1_000_908, reduced: 1_000_925, total: 2_001_833 });
    expect(r.taxBase).toEqual({ standard: 1_000_000, reduced: 1_000_000, total: 2_000_000 });
    expect(r.salesTax).toEqual({ standard: 78_000, reduced: 62_400, total: 140_400 });
    expect(r.nationalDue).toBe(140_400);
    expect(r.localDue).toBe(39_600);
  });

  it("差引税額は百円未満切捨て、地方消費税は国税 × 22/78 を百円未満切捨て", () => {
    const r = computeConsumptionTax(
      "standard",
      input({ taxableSales: { standard: 1_234_567, reduced: 0 }, taxablePurchases: { standard: 345_678, reduced: 0 } }),
    );
    // 税抜 1,122,333 → 課税標準 1,122,000 → 87,516 / 仕入 345,678 × 78/1100 = 24,511.7 → 24,511
    expect(r.salesTax.total).toBe(87_516);
    expect(r.credit.total).toBe(24_511);
    expect(r.nationalDue).toBe(63_000);
    // 63,000 × 22/78 = 17,769.2 → 17,700
    expect(r.localDue).toBe(17_700);
    expect(r.total).toBe(80_700);
  });

  it("仕入の方が多い年は還付 (国税の差額そのまま + 地方は 22/78)", () => {
    const r = computeConsumptionTax(
      "standard",
      input({ taxableSales: { standard: 1_100_000, reduced: 0 }, taxablePurchases: { standard: 3_300_000, reduced: 0 } }),
    );
    expect(r.salesTax.total).toBe(78_000);
    expect(r.credit.total).toBe(234_000);
    expect(r.nationalDue).toBe(0);
    expect(r.nationalRefund).toBe(156_000);
    expect(r.localDue).toBe(0);
    expect(r.localRefund).toBe(44_000);
    expect(r.total).toBe(-200_000);
  });

  it("売上が無くても、仕入があれば還付になる (開業の年など)", () => {
    const r = computeConsumptionTax("standard", input({ taxablePurchases: { standard: 1_100_000, reduced: 0 } }));
    expect(r.taxableSalesRatio).toBe(1);
    expect(r.total).toBe(-100_000);
  });

  it("輸出免税の売上は課税標準額に入れないが、課税売上割合には入る", () => {
    const r = computeConsumptionTax(
      "standard",
      input({
        taxableSales: { standard: 1_100_000, reduced: 0 },
        taxablePurchases: { standard: 550_000, reduced: 0 },
        exportSales: 9_000_000,
      }),
    );
    expect(r.taxBase.total).toBe(1_000_000);
    expect(r.taxableSalesRatio).toBe(1);
    expect(r.credit.total).toBe(39_000);
  });

  it("非課税の売上が多く課税売上割合が 95% 未満なら、一括比例配分で控除を減らして注意を出す", () => {
    const r = computeConsumptionTax(
      "standard",
      input({
        taxableSales: { standard: 6_600_000, reduced: 0 },
        taxablePurchases: { standard: 2_200_000, reduced: 0 },
        exemptSales: 4_000_000,
      }),
    );
    // 課税売上割合 = 600 万 ÷ 1,000 万 = 60%
    expect(r.taxableSalesRatio).toBeCloseTo(0.6, 10);
    expect(r.credit.total).toBe(Math.floor((156_000 * 6_000_000) / 10_000_000));
    expect(r.creditBasis).toBe("課税売上割合 60.00% (一括比例配分方式)");
    expect(r.notes.map((n) => n.level)).toEqual(["warn"]);
    expect(r.notes[0].text).toContain("95% 未満");
  });

  it("課税売上割合がちょうど 95% なら全額を控除する", () => {
    const r = computeConsumptionTax(
      "standard",
      input({
        taxableSales: { standard: 10_450_000, reduced: 0 },
        taxablePurchases: { standard: 1_100_000, reduced: 0 },
        exemptSales: 500_000,
      }),
    );
    expect(r.taxableSalesRatio).toBeCloseTo(0.95, 10);
    expect(r.credit.total).toBe(78_000);
    expect(r.notes).toEqual([]);
  });
});

describe("computeConsumptionTax: 簡易課税", () => {
  it("第五種 (みなし仕入率 50%): 売上 550 万 → 250,000。仕入の金額は使わない", () => {
    const r = computeConsumptionTax(
      "simplified",
      input({
        taxableSales: { standard: 5_500_000, reduced: 0 },
        taxablePurchases: { standard: 9_900_000, reduced: 0 },
        businessType: "service",
      }),
    );
    expect(r.credit.total).toBe(195_000);
    expect(r.creditBasis).toBe("みなし仕入率 50% (第五種 (サービス業・運輸通信業・金融保険業))");
    expect(r.nationalDue).toBe(195_000);
    expect(r.localDue).toBe(55_000);
    expect(r.total).toBe(250_000);
  });

  it("事業区分ごとのみなし仕入率 (90 / 80 / 70 / 60 / 50 / 40)", () => {
    const totals = SIMPLIFIED_BUSINESS_TYPES.map(
      (b) =>
        computeConsumptionTax("simplified", input({ taxableSales: { standard: 11_000_000, reduced: 0 }, businessType: b.value }))
          .total,
    );
    // 税抜 1,000 万の 10% = 100 万 × (1 − みなし仕入率)
    expect(totals).toEqual([100_000, 200_000, 300_000, 400_000, 500_000, 600_000]);
    expect(SIMPLIFIED_BUSINESS_TYPES.map((b) => b.kubun)).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it("知らない事業区分は第五種として扱う", () => {
    expect(businessTypeOf("unknown").value).toBe("service");
    expect(businessTypeOf(null).deemedRate).toBe(50);
  });

  it("みなし仕入も、税率ごとに計算して 1 円未満を切り捨てる", () => {
    const r = computeConsumptionTax(
      "simplified",
      input({ taxableSales: { standard: 0, reduced: 3_240 }, businessType: "manufacturing" }),
    );
    // 税抜 3,000 → 6.24% = 187 → 70% = 130.9 → 130
    expect(r.salesTax.reduced).toBe(187);
    expect(r.credit.reduced).toBe(130);
    expect(r.nationalDue).toBe(0); // 57 円 → 百円未満切捨て
    expect(r.total).toBe(0);
  });
});

describe("computeConsumptionTax: 2 割特例・3 割特例", () => {
  it("2 割特例 (2026 年分まで): 売上の消費税額の 2 割を納める", () => {
    const r = computeConsumptionTax(
      "special",
      input({ year: 2026, taxableSales: { standard: 5_500_000, reduced: 0 }, taxablePurchases: { standard: 4_400_000, reduced: 0 } }),
    );
    expect(r.methodName).toBe("2割特例");
    expect(r.credit.total).toBe(312_000);
    expect(r.creditBasis).toBe("売上の消費税額の 80% (2割特例)");
    expect(r.nationalDue).toBe(78_000);
    expect(r.localDue).toBe(22_000);
    expect(r.total).toBe(100_000);
    expect(r.unavailable).toBe(false);
  });

  it("2 割特例は、本則課税で計算しない (以前は仕入を引いて計算していた)", () => {
    const sales = { standard: 5_500_000, reduced: 0 };
    const purchases = { standard: 550_000, reduced: 0 };
    const special = computeConsumptionTax("special", input({ taxableSales: sales, taxablePurchases: purchases }));
    const standard = computeConsumptionTax("standard", input({ taxableSales: sales, taxablePurchases: purchases }));
    expect(special.total).toBe(100_000);
    expect(standard.total).toBe(450_000);
  });

  it("3 割特例 (2027・2028 年分): 売上の消費税額の 3 割を納める", () => {
    const r = computeConsumptionTax("special", input({ year: 2027, taxableSales: { standard: 5_500_000, reduced: 0 } }));
    expect(r.methodName).toBe("3割特例");
    expect(r.credit.total).toBe(273_000);
    expect(r.total).toBe(150_000);
  });

  it("軽減税率が混ざっても、税率ごとに 8 割を引く", () => {
    const r = computeConsumptionTax(
      "special",
      input({ year: 2025, taxableSales: { standard: 1_100_000, reduced: 1_080_000 } }),
    );
    expect(r.salesTax).toEqual({ standard: 78_000, reduced: 62_400, total: 140_400 });
    expect(r.credit).toEqual({ standard: 62_400, reduced: 49_920, total: 112_320 });
    expect(r.nationalDue).toBe(28_000);
    expect(r.localDue).toBe(7_800);
  });

  it("特例の期間の外 (2029 年分〜・2022 年分以前) は使えない", () => {
    const r = computeConsumptionTax("special", input({ year: 2029, taxableSales: { standard: 5_500_000, reduced: 0 } }));
    expect(r.unavailable).toBe(true);
    expect(r.total).toBe(0);
    expect(r.notes[0].text).toContain("使えません");
    expect(computeConsumptionTax("special", input({ year: 2022 })).unavailable).toBe(true);
  });
});

describe("aggregateLines: 税区分ごとの集計", () => {
  const line = (account_code: string, debit: number, credit: number, tax_code: string | null) => ({
    account_code,
    debit_amount: debit,
    credit_amount: credit,
    tax_code,
  });

  it("課税売上・課税仕入を、税率ごとに集計する", () => {
    const agg = aggregateLines(
      2026,
      [
        line("400", 0, 5_500_000, "S10"),
        line("400", 0, 1_080_000, "S08R"),
        line("400", 110_000, 0, "S10"), // 返品 (借方) は売上から引く
        line("610", 220_000, 0, "P10"),
        line("610", 0, 22_000, "P10"), // 仕入の返品 (貸方) は仕入から引く
        line("607", 54_000, 0, "P08R"),
        line("100", 0, 252_000, "OUT"),
      ],
      DEFAULT_CATEGORY_MAP,
      3,
    );
    expect(agg.taxableSales).toEqual({ standard: 5_390_000, reduced: 1_080_000 });
    expect(agg.taxablePurchases).toEqual({ standard: 198_000, reduced: 54_000 });
    expect(agg.byCode.map((t) => [t.code, t.sales, t.purchases])).toEqual([
      ["S10", 5_390_000, 0],
      ["S08R", 1_080_000, 0],
      ["P10", 0, 198_000],
      ["P08R", 0, 54_000],
    ]);
    expect(agg.journalCount).toBe(3);
    expect(aggregateNotes(agg)).toEqual([]);
  });

  it("課税仕入にならない経費 (租税公課・保険料・減価償却費・給料) は、課税仕入に入れない", () => {
    const agg = aggregateLines(
      2026,
      [
        line("601", 100_000, 0, "OUT"), // 租税公課
        line("608", 50_000, 0, "EXM"), // 損害保険料
        line("611", 300_000, 0, "OUT"), // 減価償却費
        line("613", 2_000_000, 0, "OUT"), // 給料賃金
        line("610", 110_000, 0, "P10"),
      ],
      DEFAULT_CATEGORY_MAP,
    );
    expect(agg.taxablePurchases).toEqual({ standard: 110_000, reduced: 0 });
    expect(agg.exemptSales).toBe(0);
  });

  it("固定資産の購入 (資産の科目に付いた課対仕入) は課税仕入に入る", () => {
    const agg = aggregateLines(2026, [line("162", 1_100_000, 0, "P10")], DEFAULT_CATEGORY_MAP);
    expect(agg.taxablePurchases.standard).toBe(1_100_000);
  });

  it("輸出免税は課税売上に入れず、別に持つ", () => {
    const agg = aggregateLines(2026, [line("400", 0, 900_000, "EXP"), line("400", 0, 110_000, "S10")], DEFAULT_CATEGORY_MAP);
    expect(agg.taxableSales.standard).toBe(110_000);
    expect(agg.exportSales).toBe(900_000);
  });

  it("非課税は、収益の科目に付いたものだけを非課税売上として数える", () => {
    const agg = aggregateLines(
      2026,
      [line("420", 0, 1_000, "EXM"), line("608", 50_000, 0, "EXM"), line("100", 1_000, 0, "EXM")],
      DEFAULT_CATEGORY_MAP,
    );
    expect(agg.exemptSales).toBe(1_000);
    expect(agg.byCode).toEqual([{ code: "EXM", name: "非課税", sales: 1_000, purchases: 50_000, sortOrder: 30 }]);
  });

  it("旧税率 8% の税区分は軽減 8% に含め、注意を出す", () => {
    const agg = aggregateLines(2026, [line("400", 0, 108_000, "S08"), line("610", 10_800, 0, "P08")], DEFAULT_CATEGORY_MAP, 1);
    expect(agg.taxableSales).toEqual({ standard: 0, reduced: 108_000 });
    expect(agg.taxablePurchases).toEqual({ standard: 0, reduced: 10_800 });
    expect(agg.legacy8).toEqual({ sales: 108_000, purchases: 10_800 });
    expect(aggregateNotes(agg).find((n) => n.text.includes("旧税率"))?.text).toContain("「課税売上8%」「課対仕入8%」");
  });

  it("仕入についての注意は、仕入の金額を使わない方式 (簡易課税・特例) では出さない", () => {
    const agg = aggregateLines(
      2026,
      [line("400", 0, 110_000, "S10"), line("610", 10_800, 0, "P08"), line("610", 0, 99_000, "P10")],
      DEFAULT_CATEGORY_MAP,
      2,
    );
    const texts = (method?: "standard" | "simplified" | "special" | null) => aggregateNotes(agg, method).map((n) => n.text);
    expect(texts("standard").some((t) => t.includes("「課対仕入8%」"))).toBe(true);
    expect(texts("standard").some((t) => t.includes("課税仕入の合計がマイナス"))).toBe(true);
    expect(texts(null).some((t) => t.includes("「課対仕入8%」"))).toBe(true);
    expect(texts("special")).toEqual([]);
    expect(texts("simplified")).toEqual([]);
  });

  it("旧税率の売上についての注意は、どの方式でも出す", () => {
    const agg = aggregateLines(2026, [line("400", 0, 108_000, "S08")], DEFAULT_CATEGORY_MAP, 1);
    for (const method of ["standard", "simplified", "special"] as const) {
      expect(aggregateNotes(agg, method)[0].text).toContain("「課税売上8%」 (2019 年 9 月までの旧税率)");
    }
  });

  it("税区分が空の明細は対象外、一覧に無い税区分は数えて知らせる", () => {
    const agg = aggregateLines(2026, [line("610", 1_100, 0, null), line("610", 1_100, 0, "ZZZ")], DEFAULT_CATEGORY_MAP, 1);
    expect(agg.taxablePurchases.standard).toBe(0);
    expect(agg.unknownTaxCodeLines).toBe(1);
    expect(aggregateNotes(agg).some((n) => n.text.includes("一覧に無い"))).toBe(true);
  });

  it("仕訳はあるのに課税売上が無い年は、知らせる", () => {
    const agg = aggregateLines(2026, [line("610", 1_100, 0, "P10")], DEFAULT_CATEGORY_MAP, 1);
    const notes = aggregateNotes(agg);
    expect(notes[0]).toEqual({ level: "warn", text: expect.stringContaining("課税売上がありません") });
    // 仕訳が 1 件も無い年は、何も言わない
    expect(aggregateNotes(aggregateLines(2026, [], DEFAULT_CATEGORY_MAP, 0))).toEqual([]);
  });

  it("売上以外の科目に付いた課税売上は、含めたうえで知らせる", () => {
    const agg = aggregateLines(2026, [line("162", 0, 550_000, "S10"), line("400", 0, 110_000, "S10")], DEFAULT_CATEGORY_MAP, 2);
    expect(agg.taxableSales.standard).toBe(660_000);
    expect(agg.salesOnNonRevenueLines).toBe(1);
    expect(aggregateNotes(agg).some((n) => n.text.includes("売上以外の科目"))).toBe(true);
  });

  it("家事按分を反映した科目は、事業で使う分だけを課税仕入にする (科目ごと・税率ごとに 1 回だけ切捨て)", () => {
    const agg = aggregateLines(
      2026,
      [
        line("603", 33_001, 0, "P10"), // 水道光熱費 (按分 50%)
        line("603", 33_000, 0, "P10"),
        line("603", 1_081, 0, "P08R"),
        line("610", 110_000, 0, "P10"), // 消耗品費 (按分なし)
        line("190", 33_541, 0, "OUT"), // 按分の仕訳 (対象外で振り替える)
        line("603", 0, 33_541, "OUT"),
      ],
      DEFAULT_CATEGORY_MAP,
      4,
      new Map([["603", 50]]),
    );
    // 水道光熱費の 10%: 66,001 → 事業 33,000 (切捨て)・家事 33,001 / 軽減 8%: 1,081 → 事業 540・家事 541
    expect(agg.privateUseExcluded).toEqual({ standard: 33_001, reduced: 541 });
    expect(agg.taxablePurchases).toEqual({ standard: 33_000 + 110_000, reduced: 540 });
    // 税区分ごとの表は、帳簿の金額のまま
    expect(agg.byCode.find((t) => t.code === "P10")?.purchases).toBe(176_001);
    const notes = aggregateNotes(agg, "standard");
    expect(notes.find((n) => n.text.includes("家事按分"))).toEqual({
      level: "info",
      text: "家事按分を帳簿に反映した経費は、家事で使う分 (税込 33,542 円) を課税仕入から除いています。",
    });
    // 仕入を使わない方式では、何も言わない
    expect(aggregateNotes(agg, "special").some((n) => n.text.includes("家事按分"))).toBe(false);
  });

  it("事業の割合が 100% / 0% の科目・返品だけの科目", () => {
    const lines = [line("603", 11_000, 0, "P10"), line("605", 22_000, 0, "P10"), line("616", 0, 5_500, "P10")];
    const agg = aggregateLines(
      2026,
      lines,
      DEFAULT_CATEGORY_MAP,
      3,
      new Map([
        ["603", 100],
        ["605", 0],
        ["616", 50],
      ]),
    );
    // 603 は全額が事業・605 は全額が家事・616 (マイナス) は按分しない
    expect(agg.privateUseExcluded).toEqual({ standard: 22_000, reduced: 0 });
    expect(agg.taxablePurchases).toEqual({ standard: 11_000 - 5_500, reduced: 0 });
  });

  it("仮払消費税・仮受消費税が使われている (税抜経理) 時は、知らせる", () => {
    const agg = aggregateLines(
      2026,
      [
        line("110", 110_000, 0, "OUT"),
        line("400", 0, 100_000, "S10"),
        line("251", 0, 10_000, "OUT"), // 仮受消費税
        line("610", 10_000, 0, "P10"),
        line("151", 1_000, 0, "OUT"), // 仮払消費税
        line("100", 0, 11_000, "OUT"),
      ],
      DEFAULT_CATEGORY_MAP,
      2,
    );
    expect(agg.taxExcludedLines).toBe(2);
    for (const method of ["standard", "simplified", "special", null] as const) {
      const note = aggregateNotes(agg, method).find((n) => n.text.includes("税抜"));
      expect(note?.level).toBe("warn");
    }
    // 使っていなければ、何も言わない
    const clean = aggregateLines(2026, [line("400", 0, 110_000, "S10")], DEFAULT_CATEGORY_MAP, 1);
    expect(clean.taxExcludedLines).toBe(0);
    expect(aggregateNotes(clean, "standard")).toEqual([]);
  });

  it("集計から計算の入力を作る", () => {
    const agg = aggregateLines(
      2026,
      [line("400", 0, 5_500_000, "S10"), line("610", 2_200_000, 0, "P10"), line("420", 0, 1_000, "EXM")],
      DEFAULT_CATEGORY_MAP,
    );
    const r = computeConsumptionTax("standard", inputFromAggregate(agg, "retail"));
    expect(r.total).toBe(300_000);
    expect(inputFromAggregate(agg, "retail")).toMatchObject({ year: 2026, exemptSales: 1_000, businessType: "retail" });
  });
});

describe("aggregateConsumption: DB から集計する", () => {
  let t: TestDb;
  beforeEach(() => {
    t = installTestDb();
  });
  afterEach(() => t.close());

  function journal(id: string, date: string, lines: [string, number, number, string][]) {
    t.raw.prepare("INSERT INTO journals (id, date, description) VALUES (?, ?, ?)").run(id, date, `架空の取引 ${id}`);
    const stmt = t.raw.prepare(
      "INSERT INTO journal_lines (id, journal_id, account_code, account_name, debit_amount, credit_amount, tax_code) VALUES (?, ?, ?, ?, ?, ?, ?)",
    );
    lines.forEach(([code, debit, credit, tax], i) => stmt.run(`${id}-${i}`, id, code, code, debit, credit, tax));
  }

  it("その年の仕訳だけを集計する", async () => {
    journal("a", "2026-01-01", [["110", 5_500_000, 0, "OUT"], ["400", 0, 5_500_000, "S10"]]);
    journal("b", "2026-12-31", [["610", 2_200_000, 0, "P10"], ["100", 0, 2_200_000, "OUT"]]);
    journal("c", "2025-12-31", [["110", 990_000, 0, "OUT"], ["400", 0, 990_000, "S10"]]);
    journal("d", "2027-01-01", [["610", 110_000, 0, "P10"], ["100", 0, 110_000, "OUT"]]);

    const agg = await aggregateConsumption(2026);
    expect(agg.journalCount).toBe(2);
    expect(agg.taxableSales).toEqual({ standard: 5_500_000, reduced: 0 });
    expect(agg.taxablePurchases).toEqual({ standard: 2_200_000, reduced: 0 });
    expect(computeConsumptionTax("standard", inputFromAggregate(agg)).total).toBe(300_000);
  });

  it("家事按分は、帳簿に反映済み (按分の仕訳がある) の科目だけを除く", async () => {
    journal("a", "2026-03-01", [["603", 110_000, 0, "P10"], ["100", 0, 110_000, "OUT"]]);
    journal("b", "2026-03-02", [["605", 220_000, 0, "P10"], ["100", 0, 220_000, "OUT"]]);
    journal("alloc", "2026-12-31", [["190", 44_000, 0, "OUT"], ["603", 0, 44_000, "OUT"]]);
    const alloc = t.raw.prepare(
      "INSERT INTO biz_allocations (id, account_code, account_name, business_ratio, fiscal_year, generated_journal_id) VALUES (?, ?, ?, ?, ?, ?)",
    );
    alloc.run("al1", "603", "水道光熱費", 60, 2026, "alloc"); // 反映済み
    alloc.run("al2", "605", "通信費", 50, 2026, null); // 未反映 → 除かない
    alloc.run("al3", "603", "水道光熱費", 10, 2025, null); // 別の年

    const agg = await aggregateConsumption(2026);
    expect(agg.privateUseExcluded).toEqual({ standard: 44_000, reduced: 0 });
    expect(agg.taxablePurchases).toEqual({ standard: 66_000 + 220_000, reduced: 0 });
  });

  it("摘要の文字で絞った家事按分は、その文字を含む明細だけを事業の割合にする (家事按分の計算と同じ決め方)", async () => {
    const withText = (id: string, date: string, description: string, amount: number) => {
      journal(id, date, [["603", amount, 0, "P10"], ["100", 0, amount, "OUT"]]);
      t.raw.prepare("UPDATE journals SET description = ? WHERE id = ?").run(description, id);
    };
    withText("a", "2026-03-01", "電気代 (自宅兼事務所)", 110_000);
    withText("b", "2026-03-02", "ガス代 (店舗)", 220_000);
    withText("c", "2026-03-03", "水道代 (自宅兼事務所)", 55_000);
    journal("alloc", "2026-12-31", [["190", 44_000, 0, "OUT"], ["603", 0, 44_000, "OUT"]]);
    const alloc = t.raw.prepare(
      "INSERT INTO biz_allocations (id, account_code, account_name, business_ratio, fiscal_year, generated_journal_id, match_text, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    );
    alloc.run("al1", "603", "水道光熱費", 60, 2026, "alloc", "電気代", "2026-01-01"); // 反映済み
    alloc.run("al2", "603", "水道光熱費", 50, 2026, null, "水道代", "2026-01-02"); // 未反映 → 除かない
    alloc.run("al3", "603", "水道光熱費", 90, 2026, null, null, "2026-01-03"); // 科目の全部 (未反映)

    let agg = await aggregateConsumption(2026);
    // 電気代だけ: 110,000 − floor(110,000 × 60%) = 44,000
    expect(agg.privateUseExcluded).toEqual({ standard: 44_000, reduced: 0 });
    expect(agg.taxablePurchases).toEqual({ standard: 66_000 + 220_000 + 55_000, reduced: 0 });

    // 科目の全部の按分を反映すると、文字のある按分に当たらない明細 (ガス代) だけが、その割合になる。
    // 水道代は、未反映の「水道代」の按分に当たるので、まだ除かない
    journal("alloc3", "2026-12-31", [["190", 22_000, 0, "OUT"], ["603", 0, 22_000, "OUT"]]);
    t.raw.exec("UPDATE biz_allocations SET generated_journal_id = 'alloc3' WHERE id = 'al3'");
    agg = await aggregateConsumption(2026);
    expect(agg.privateUseExcluded).toEqual({ standard: 44_000 + 22_000, reduced: 0 });
    expect(agg.taxablePurchases).toEqual({ standard: 66_000 + 198_000 + 55_000, reduced: 0 });
  });

  it("この年に取得した、事業専用割合が 100% でない固定資産を知らせる", async () => {
    journal("a", "2026-05-01", [["162", 3_300_000, 0, "P10"], ["110", 0, 3_300_000, "OUT"]]);
    const asset = t.raw.prepare(
      "INSERT INTO fixed_assets (id, name, asset_account_code, acquisition_date, acquisition_cost, useful_life_years, business_ratio) VALUES (?, ?, ?, ?, ?, ?, ?)",
    );
    asset.run("fa1", "架空の車両", "162", "2026-05-01", 3_300_000, 6, 80);
    asset.run("fa2", "架空のパソコン", "163", "2026-06-01", 220_000, 4, 100); // 全部が事業用
    asset.run("fa3", "架空の旧車両", "162", "2024-05-01", 1_100_000, 6, 50); // 別の年に取得

    const agg = await aggregateConsumption(2026);
    expect(agg.partialUseAssets).toEqual([
      { name: "架空の車両", businessRatio: 80, cost: 3_300_000, linked: false, excluded: 0 },
    ]);
    // 金額は変えない (購入の仕訳と台帳が結び付いていないので、どの明細かを決められない)
    expect(agg.taxablePurchases.standard).toBe(3_300_000);
    const note = aggregateNotes(agg, "standard").find((n) => n.text.includes("固定資産"));
    expect(note?.level).toBe("warn");
    expect(note?.text).toContain("「架空の車両」(事業専用割合 80%)");
    expect(aggregateNotes(agg, "simplified").some((n) => n.text.includes("固定資産"))).toBe(false);
  });

  it("買った時の仕訳と結び付いた家事共用の資産は、事業で使う割合の分だけを課税仕入に数える", async () => {
    journal("buy", "2026-05-01", [["162", 3_300_000, 0, "P10"], ["110", 0, 3_300_000, "OUT"]]);
    journal("pc", "2026-06-01", [["163", 220_000, 0, "P10"], ["110", 0, 220_000, "OUT"]]);
    // 前の年に買った資産の仕訳 (この年の集計には入らない)
    journal("old", "2025-05-01", [["162", 1_100_000, 0, "P10"], ["110", 0, 1_100_000, "OUT"]]);
    const asset = t.raw.prepare(
      "INSERT INTO fixed_assets (id, name, asset_account_code, acquisition_date, acquisition_cost, useful_life_years, business_ratio, purchase_journal_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    );
    asset.run("fa1", "架空の車両", "162", "2026-05-01", 3_300_000, 6, 80, "buy");
    asset.run("fa2", "架空のパソコン", "163", "2026-06-01", 220_000, 4, 100, "pc");
    asset.run("fa3", "架空の旧車両", "162", "2025-05-01", 1_100_000, 6, 50, "old");

    const agg = await aggregateConsumption(2026);
    // 3,300,000 のうち家事の 20% = 660,000 を除く
    expect(agg.taxablePurchases.standard).toBe(2_640_000 + 220_000);
    expect(agg.privateUseExcluded.standard).toBe(660_000);
    expect(agg.partialUseAssets).toEqual([
      { name: "架空の車両", businessRatio: 80, cost: 3_300_000, linked: true, excluded: 660_000 },
    ]);
    const notes = aggregateNotes(agg, "standard");
    expect(notes.find((n) => n.text.includes("架空の車両"))).toMatchObject({ level: "info" });
    expect(notes.find((n) => n.text.includes("架空の車両"))?.text).toContain("家事の分 660,000 円");
    // 家事按分をしていない年に、固定資産の家事の分を「家事按分の分」として出さない
    expect(notes.some((n) => n.text.includes("家事按分を帳簿に反映した経費"))).toBe(false);

    // 家事按分もある年は、按分の分と固定資産の分を分けて出す (足した額を、按分の分として出さない)
    journal("fuel", "2026-07-01", [["623", 11_000, 0, "P10"], ["100", 0, 11_000, "OUT"]]);
    journal("alloc", "2026-12-31", [["190", 2_200, 0, "OUT"], ["623", 0, 2_200, "OUT"]]);
    t.raw
      .prepare(
        "INSERT INTO biz_allocations (id, account_code, account_name, business_ratio, fiscal_year, generated_journal_id) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run("al-fuel", "623", "車両費", 80, 2026, "alloc");
    const both = await aggregateConsumption(2026);
    expect(both.privateUseExcluded.standard).toBe(660_000 + 2_200);
    const bothNotes = aggregateNotes(both, "standard");
    expect(bothNotes.find((n) => n.text.includes("家事按分を帳簿に反映した経費"))?.text).toContain("税込 2,200 円");
    expect(bothNotes.find((n) => n.text.includes("架空の車両"))?.text).toContain("家事の分 660,000 円");
    // 2 割特例・簡易課税では仕入を使わないので、何も言わない
    expect(aggregateNotes(agg, "special").some((n) => n.text.includes("架空の車両"))).toBe(false);
  });

  it("仕訳が無い年は 0", async () => {
    const agg = await aggregateConsumption(2026);
    expect(agg.journalCount).toBe(0);
    expect(agg.byCode).toEqual([]);
    expect(computeConsumptionTax("standard", inputFromAggregate(agg)).total).toBe(0);
  });

  it("仕訳が 1,000 件を超えても集計できる (IN 句を分けて読む)", async () => {
    t.raw.exec("BEGIN");
    for (let i = 0; i < 1_050; i++) {
      journal(`s${i}`, "2026-06-01", [["100", 1_100, 0, "OUT"], ["400", 0, 1_100, "S10"]]);
    }
    t.raw.exec("COMMIT");
    const agg = await aggregateConsumption(2026);
    expect(agg.journalCount).toBe(1_050);
    expect(agg.taxableSales.standard).toBe(1_155_000);
  });
});

describe("課税方式の選択を年ごとに覚える", () => {
  let t: TestDb;
  beforeEach(() => {
    t = installTestDb();
  });
  afterEach(() => t.close());

  const stored = () =>
    (t.raw.prepare("SELECT value FROM app_settings WHERE id = 'consumption_tax_choices'").get() as { value: string } | undefined)
      ?.value;
  const taxReturn = (year: number, type: string) =>
    t.raw.prepare("INSERT INTO tax_returns (id, year, consumption_tax_type) VALUES (?, ?, ?)").run(`tr-${year}`, year, type);
  const legacyType = (year: number) =>
    (t.raw.prepare("SELECT consumption_tax_type AS v FROM tax_returns WHERE year = ?").get(year) as { v: string }).v;

  it("何も選んでいない時は「まだ選んでいない」", async () => {
    expect(await loadConsumptionChoice(2026)).toEqual({ type: null, businessType: "service", source: "none" });
  });

  it("選んだ方式と事業区分を、その年分として覚える", async () => {
    await saveConsumptionChoice(2026, { type: "simplified", businessType: "retail" });
    expect(await loadConsumptionChoice(2026)).toEqual({ type: "simplified", businessType: "retail", source: "saved" });
    expect(JSON.parse(stored()!)).toEqual({ "2026": { type: "simplified", businessType: "retail" } });
  });

  it("ほかの年分の選択を消さない", async () => {
    await saveConsumptionChoice(2025, { type: "special" });
    await saveConsumptionChoice(2026, { type: "standard" });
    await saveConsumptionChoice(2026, { type: "exempt" });
    expect((await loadConsumptionChoice(2025)).type).toBe("special");
    expect((await loadConsumptionChoice(2026)).type).toBe("exempt");
  });

  it("選んでいない年分は、前の年分の選択を引き継ぐ (いちばん近い年)", async () => {
    await saveConsumptionChoice(2023, { type: "standard" });
    await saveConsumptionChoice(2025, { type: "simplified", businessType: "wholesale" });
    expect(await loadConsumptionChoice(2026)).toEqual({
      type: "simplified",
      businessType: "wholesale",
      source: "carried",
      carriedFrom: 2025,
    });
    expect((await loadConsumptionChoice(2024)).carriedFrom).toBe(2023);
    // 後の年分の選択は、前の年分へは引き継がない
    expect((await loadConsumptionChoice(2022)).type).toBeNull();
  });

  it("2 割特例は 3 割特例の年分へ引き継ぐが、特例の無い年分 (2029 年分〜) へは引き継がない", async () => {
    await saveConsumptionChoice(2026, { type: "special" });
    expect(await loadConsumptionChoice(2027)).toMatchObject({ type: "special", source: "carried", carriedFrom: 2026 });
    expect(await loadConsumptionChoice(2029)).toEqual({ type: null, businessType: "service", source: "none" });
  });

  it("以前の版で確定申告データに保存していた方式を読む (invoice = 特例)", async () => {
    taxReturn(2025, "invoice");
    taxReturn(2024, "simplified");
    expect(await loadConsumptionChoice(2025)).toEqual({ type: "special", businessType: "service", source: "tax_return" });
    expect((await loadConsumptionChoice(2024)).type).toBe("simplified");
  });

  it("確定申告データの既定値 (exempt) は、選んだものとして扱わない", async () => {
    taxReturn(2026, "exempt");
    expect((await loadConsumptionChoice(2026)).source).toBe("none");
  });

  it("保存すると、確定申告データの欄も揃える (その年分だけ)", async () => {
    taxReturn(2025, "standard");
    taxReturn(2026, "exempt");
    await saveConsumptionChoice(2026, { type: "special" });
    expect(legacyType(2026)).toBe("invoice");
    expect(legacyType(2025)).toBe("standard");
    await saveConsumptionChoice(2026, { type: "exempt" });
    expect(legacyType(2026)).toBe("exempt");
    // この年分として選んだものが、確定申告データより優先
    expect(await loadConsumptionChoice(2026)).toMatchObject({ type: "exempt", source: "saved" });
  });

  it("確定申告データが無い年分でも保存できる", async () => {
    await expect(saveConsumptionChoice(2030, { type: "standard" })).resolves.toBeUndefined();
    expect((await loadConsumptionChoice(2030)).type).toBe("standard");
  });

  it("壊れた設定・知らない値は無視する", async () => {
    t.raw
      .prepare("INSERT INTO app_settings (id, value) VALUES ('consumption_tax_choices', ?)")
      .run(JSON.stringify({ "2025": { type: "unknown" }, "2026": { type: "simplified", businessType: "zzz" }, abc: { type: "standard" } }));
    expect((await loadConsumptionChoice(2025)).type).toBeNull();
    expect(await loadConsumptionChoice(2026)).toEqual({ type: "simplified", businessType: "service", source: "saved" });

    t.raw.prepare("UPDATE app_settings SET value = '{broken' WHERE id = 'consumption_tax_choices'").run();
    expect((await loadConsumptionChoice(2026)).type).toBeNull();
  });

  it("利用者が選ぶ方式 → 計算の方式", () => {
    expect(methodOfChoice(null)).toBeNull();
    expect(methodOfChoice("exempt")).toBeNull();
    expect(methodOfChoice("special")).toBe("special");
    expect(methodOfChoice("simplified")).toBe("simplified");
    expect(methodOfChoice("standard")).toBe("standard");
  });
});

describe("インボイスの無い仕入 (経過措置)", () => {
  it("控除できる割合は仕入をした日で決まる", () => {
    expect(noInvoiceCreditPercent("2023-09-30")).toBe(100);
    expect(noInvoiceCreditPercent("2023-10-01")).toBe(80);
    expect(noInvoiceCreditPercent("2026-09-30")).toBe(80);
    expect(noInvoiceCreditPercent("2026-10-01")).toBe(70);
    expect(noInvoiceCreditPercent("2028-09-30")).toBe(70);
    expect(noInvoiceCreditPercent("2028-10-01")).toBe(50);
    expect(noInvoiceCreditPercent("2030-10-01")).toBe(30);
    expect(noInvoiceCreditPercent("2031-10-01")).toBe(0);
  });

  it("経過措置で控除できる税額: 税込 × 7.8/110 (軽減は 6.24/108) × 割合。割合ごとに切り捨て", () => {
    const r = transitionalCredit([
      { percent: 80, amounts: { standard: 110_000, reduced: 108_000 } },
      { percent: 70, amounts: { standard: 11_000, reduced: 0 } },
    ]);
    expect(r.included).toEqual({ standard: 121_000, reduced: 108_000 });
    // 110,000 × 7.8/110 × 80% = 6,240 / 108,000 × 6.24/108 × 80% = 4,992 / 11,000 × 7.8/110 × 70% = 546
    expect(r.tax).toEqual({ standard: 6_786, reduced: 4_992 });
  });

  it("集計: インボイスなしの税区分は日付ごとの割合に分け、家事按分の家事分はその割合の中から除く", () => {
    const agg = aggregateLines(
      2026,
      [
        { journal_id: "j1", date: "2026-05-10", account_code: "612", debit_amount: 110_000, credit_amount: 0, tax_code: "P10N" },
        { journal_id: "j2", date: "2026-10-01", account_code: "612", debit_amount: 55_000, credit_amount: 0, tax_code: "P10N" },
        { journal_id: "j3", date: "2026-11-01", account_code: "605", debit_amount: 22_000, credit_amount: 0, tax_code: "P10N" },
        { journal_id: "j4", date: "2026-11-02", account_code: "610", debit_amount: 33_000, credit_amount: 0, tax_code: "P10" },
      ],
      DEFAULT_CATEGORY_MAP,
      4,
      new Map([["605", 50]]),
    );
    expect(agg.taxablePurchases).toEqual({ standard: 33_000, reduced: 0 });
    expect(agg.noInvoicePurchases).toEqual([
      { percent: 80, amounts: { standard: 110_000, reduced: 0 } },
      { percent: 70, amounts: { standard: 66_000, reduced: 0 } },
    ]);
    expect(agg.privateUseExcluded.standard).toBe(11_000);

    // 本則課税の控除 = インボイスありの全額 + 経過措置の分
    const r = computeConsumptionTax(
      "standard",
      inputFromAggregate({ ...agg, taxableSales: { standard: 1_100_000, reduced: 0 } }),
    );
    expect(r.purchases.tax.total).toBe(2_340);
    expect(r.transitional.tax.total).toBe(6_240 + 3_276);
    expect(r.credit.total).toBe(2_340 + 6_240 + 3_276);
  });
});

describe("中間納付", () => {
  it("差引税額から中間納付を差し引く。多く納めていたら中間納付還付税額", () => {
    const sales = { standard: 11_000_000, reduced: 0 };
    const due = computeConsumptionTax("simplified", input({ taxableSales: sales, interim: { national: 100_000, local: 28_200 } }));
    expect(due.nationalDue).toBe(390_000);
    expect(due.nationalPayable).toBe(290_000);
    expect(due.localDue).toBe(110_000);
    expect(due.localPayable).toBe(81_800);
    expect(due.total).toBe(290_000 + 81_800);

    const refund = computeConsumptionTax("simplified", input({ taxableSales: sales, interim: { national: 500_000, local: 141_000 } }));
    expect(refund.nationalPayable).toBe(0);
    expect(refund.nationalInterimRefund).toBe(110_000);
    expect(refund.localInterimRefund).toBe(31_000);
    expect(refund.total).toBe(-(110_000 + 31_000));
  });

  it("地方消費税の中間納付の目安は 国税 × 22/78 (百円未満切捨て)", () => {
    expect(interimLocalOf(100_000)).toBe(28_200);
    expect(interimLocalOf(0)).toBe(0);
    expect(interimLocalOf(-5)).toBe(0);
  });

  describe("年分ごとに覚える (DB)", () => {
    let t: TestDb;
    beforeEach(() => {
      t = installTestDb();
    });
    afterEach(() => t.close());

    it("入れていない年は 0 円。両方 0 円にすると消す", async () => {
      expect(await loadConsumptionInterim(2026)).toEqual({ national: 0, local: 0 });
      await saveConsumptionInterim(2026, { national: 100_000, local: 28_200 });
      await saveConsumptionInterim(2025, { national: 50_000, local: 14_100 });
      expect(await loadConsumptionInterim(2026)).toEqual({ national: 100_000, local: 28_200 });
      await saveConsumptionInterim(2026, { national: 0, local: 0 });
      expect(await loadConsumptionInterim(2026)).toEqual({ national: 0, local: 0 });
      expect(await loadConsumptionInterim(2025)).toEqual({ national: 50_000, local: 14_100 });
      expect(t.scalar<string>("SELECT value FROM app_settings WHERE id = 'consumption_tax_interim'")).toBe(
        JSON.stringify({ "2025": { national: 50_000, local: 14_100 } }),
      );
    });
  });
});

describe("固定資産台帳で手放した資産の代金を、課税売上に入れる", () => {
  const asset = (over: Partial<FixedAsset>): FixedAsset => ({
    id: "car",
    user_id: "local",
    name: "乗用車 (架空)",
    asset_account_code: "162",
    acquisition_date: "2024-01-10",
    acquisition_cost: 3_000_000,
    useful_life_years: 6,
    depreciation_method: "straight_line",
    business_ratio: 80,
    residual_value: 0,
    status: "sold",
    disposed_at: "2026-06-30",
    disposal_kind: "sale",
    disposal_price: 2_000_000,
    notes: null,
    created_at: "",
    ...over,
  });

  it("事業で使う割合の分だけ (下取りも)。土地は非課税の売上。廃車・別の年・持っている資産は入れない", () => {
    const agg = aggregateLines(2026, [], DEFAULT_CATEGORY_MAP, 0);
    addAssetSales(agg, [
      asset({}),
      asset({ id: "trade", disposal_kind: "trade_in", disposal_price: 1_000_000, business_ratio: 100 }),
      asset({ id: "land", name: "土地 (架空)", asset_account_code: "164", disposal_price: 5_000_000, business_ratio: 100 }),
      asset({ id: "scrap", disposal_kind: "scrap", status: "disposed", disposal_price: 0 }),
      asset({ id: "old", disposed_at: "2025-06-30" }),
      asset({ id: "active", status: "active", disposed_at: null, disposal_kind: null }),
    ]);
    expect(agg.taxableSales.standard).toBe(1_600_000 + 1_000_000);
    expect(agg.exemptSales).toBe(5_000_000);
    expect(agg.assetSales.map((s) => [s.name, s.amount, s.exempt])).toEqual([
      ["乗用車 (架空)", 1_600_000, false],
      ["乗用車 (架空)", 1_000_000, false],
      ["土地 (架空)", 5_000_000, true],
    ]);
    expect(agg.byCode.map((c) => [c.code, c.sales])).toEqual([
      ["ASSET_SALE", 2_600_000],
      ["ASSET_SALE_EXM", 5_000_000],
    ]);
    expect(aggregateNotes(agg, "simplified").some((n) => n.text.includes("第四種"))).toBe(true);
  });

  it("残価設定ローンで返した車 (据え置いた額の支払いに充てた) も、資産の譲渡。台帳の代金 (据え置いた額 − 精算金) の事業の割合の分", () => {
    const agg = aggregateLines(2026, [], DEFAULT_CATEGORY_MAP, 0);
    addAssetSales(agg, [asset({ id: "returned", disposal_kind: "return", disposal_price: 1_200_000, business_ratio: 80 })]);
    expect(agg.taxableSales.standard).toBe(960_000);
    expect(agg.assetSales).toEqual([{ name: "乗用車 (架空)", price: 1_200_000, businessRatio: 80, amount: 960_000, exempt: false }]);
  });
});

describe("貸倒れに係る税額 (申告書 ⑥)", () => {
  const line = (account_code: string, debit: number, credit: number, tax_code: string | null) => ({
    account_code,
    debit_amount: debit,
    credit_amount: credit,
    tax_code,
  });

  it("本則課税: 税込の貸倒れ額 × 7.8/110 (軽減は 6.24/108) を、控除対象仕入税額とは別に差し引く", () => {
    const r = computeConsumptionTax(
      "standard",
      input({
        taxableSales: { standard: 5_500_000, reduced: 0 },
        taxablePurchases: { standard: 2_200_000, reduced: 0 },
        badDebts: { standard: 110_000, reduced: 108_000 },
      }),
    );
    expect(r.credit.total).toBe(156_000);
    expect(r.badDebtTax).toEqual({ standard: 7_800, reduced: 6_240, total: 14_040 });
    expect(r.creditSubtotal).toEqual({ standard: 163_800, reduced: 6_240, total: 170_040 });
    // 390,000 − 170,040 = 219,960 → 百円未満切捨て 219,900 / 地方 219,900 × 22/78 = 62,023 → 62,000
    expect(r.nationalDue).toBe(219_900);
    expect(r.localDue).toBe(62_000);
    expect(r.total).toBe(281_900);
  });

  it("簡易課税・2 割特例でも差し引く (みなし仕入・特別控除の計算には入れない)", () => {
    const base = input({ taxableSales: { standard: 5_500_000, reduced: 0 }, badDebts: { standard: 110_000, reduced: 0 } });
    const simplified = computeConsumptionTax("simplified", { ...base, businessType: "service" });
    expect(simplified.credit.total).toBe(195_000);
    expect(simplified.creditSubtotal.total).toBe(202_800);
    expect(simplified.total).toBe(187_200 + 52_800);
    const special = computeConsumptionTax("special", base);
    expect(special.credit.total).toBe(312_000);
    expect(special.badDebtTax.total).toBe(7_800);
    expect(special.total).toBe(70_200 + 19_800);
  });

  it("貸倒れが無ければ 0。マイナスの額は 0 として扱う", () => {
    const r = computeConsumptionTax("standard", input({ taxableSales: { standard: 1_100_000, reduced: 0 } }));
    expect(r.badDebtTax.total).toBe(0);
    expect(r.creditSubtotal).toEqual(r.credit);
    const negative = computeConsumptionTax(
      "standard",
      input({ taxableSales: { standard: 1_100_000, reduced: 0 }, badDebts: { standard: -110_000, reduced: 0 } }),
    );
    expect(negative.badDebtTax.total).toBe(0);
  });

  it("集計: 税区分「貸倒れ」の行は、売上にも仕入にも数えず、貸倒れとして持つ", () => {
    const agg = aggregateLines(
      2026,
      [
        line("400", 0, 5_500_000, "S10"),
        line("617", 110_000, 0, "BD10"),
        line("617", 54_000, 0, "BD08R"),
        line("120", 0, 164_000, "OUT"),
      ],
      DEFAULT_CATEGORY_MAP,
      2,
    );
    expect(agg.badDebts).toEqual({ standard: 110_000, reduced: 54_000 });
    expect(agg.taxableSales).toEqual({ standard: 5_500_000, reduced: 0 });
    expect(agg.taxablePurchases).toEqual({ standard: 0, reduced: 0 });
    expect(agg.badDebtUnmarked).toBe(0);
    expect(agg.byCode.map((t) => [t.code, t.sales, t.purchases])).toEqual([
      ["S10", 5_500_000, 0],
      ["BD10", 0, 110_000],
      ["BD08R", 0, 54_000],
    ]);
    expect(inputFromAggregate(agg, "service").badDebts).toEqual({ standard: 110_000, reduced: 54_000 });
    expect(aggregateNotes(agg, "simplified").some((n) => n.level === "info" && n.text.includes("申告書 ⑥"))).toBe(true);
  });

  it("貸倒金に税区分「貸倒れ」が付いていない額は、控除に入れずに知らせる。貸方に入った貸倒れは 0 にして注意を出す", () => {
    const unmarked = aggregateLines(
      2026,
      [line("400", 0, 1_100_000, "S10"), line("617", 220_000, 0, "OUT"), line("617", 30_000, 0, null)],
      DEFAULT_CATEGORY_MAP,
      2,
    );
    expect(unmarked.badDebts).toEqual({ standard: 0, reduced: 0 });
    expect(unmarked.badDebtUnmarked).toBe(250_000);
    expect(aggregateNotes(unmarked, "standard").some((n) => n.text.includes("250,000 円") && n.text.includes("貸倒れ10%"))).toBe(true);

    const reversed = aggregateLines(
      2026,
      [line("400", 0, 1_100_000, "S10"), line("617", 0, 110_000, "BD10")],
      DEFAULT_CATEGORY_MAP,
      2,
    );
    expect(reversed.badDebts.standard).toBe(-110_000);
    expect(computeConsumptionTax("standard", inputFromAggregate(reversed)).badDebtTax.total).toBe(0);
    expect(aggregateNotes(reversed, "standard").some((n) => n.level === "warn" && n.text.includes("マイナス"))).toBe(true);
  });
});

describe("簡易課税: 2 種類以上の事業 (付表 5-3 の 3)", () => {
  const line = (account_code: string, debit: number, credit: number, tax_code: string | null) => ({
    account_code,
    debit_amount: debit,
    credit_amount: credit,
    tax_code,
  });
  const std = (standard: number) => ({ standard, reduced: 0 });

  it("売上のある事業区分が 1 つ以下なら null (1 種類の事業として計算する)", () => {
    expect(computeSimplifiedCredit(std(390_000), {})).toBeNull();
    expect(computeSimplifiedCredit(std(390_000), { 5: std(5_500_000) })).toBeNull();
    expect(computeSimplifiedCredit(std(390_000), { 5: std(5_500_000), 2: std(0) })).toBeNull();
  });

  it("原則計算: 事業区分ごとの消費税額に、それぞれのみなし仕入率を掛ける", () => {
    // 第二種 (80%) 税込 330 万・第五種 (50%) 税込 220 万 → 消費税額 234,000 + 156,000 = 390,000
    const b = computeSimplifiedCredit(std(390_000), { 2: std(3_300_000), 5: std(2_200_000) })!;
    expect(b.rows.map((r) => [r.kubun, r.sales.total, r.ratioTenths, r.tax.total])).toEqual([
      [2, 3_000_000, 600, 234_000],
      [5, 2_000_000, 400, 156_000],
    ]);
    expect(b.salesTotal.total).toBe(5_000_000);
    expect(b.taxTotal.total).toBe(390_000);
    // 390,000 × (234,000 × 80% + 156,000 × 50%) ÷ 390,000 = 265,200
    expect(b.options.find((o) => o.kind === "principle")!.credit.total).toBe(265_200);
    // どちらも 75% 未満なので「1 種類で 75%」は無い。2 種類だけの時、「2 種類で 75%」は原則計算と同じ額
    expect(b.options.some((o) => o.kind === "single")).toBe(false);
    expect(b.options.find((o) => o.kind === "pair")).toMatchObject({ kubuns: [2, 5], credit: { total: 265_200 } });
    expect(b.chosen.kind).toBe("principle");
  });

  it("1 種類の事業が 75% 以上なら、全体にその事業のみなし仕入率を使える (控除が多い方を選ぶ)", () => {
    // 第一種 (90%) 税込 880 万 (80%)・第五種 (50%) 税込 220 万 (20%) → 消費税額 780,000
    const b = computeSimplifiedCredit(std(780_000), { 1: std(8_800_000), 5: std(2_200_000) })!;
    expect(b.options.find((o) => o.kind === "principle")!.credit.total).toBe(639_600);
    expect(b.options.find((o) => o.kind === "single")).toMatchObject({ kubuns: [1], credit: { total: 702_000 } });
    expect(b.chosen).toMatchObject({ kind: "single", kubuns: [1] });
    expect(simplifiedOptionLabel(b.chosen)).toContain("75% 以上");
  });

  it("75% 以上を占めるのが、みなし仕入率の低い事業の時は、原則計算の方が多い", () => {
    // 第五種 (50%) が 80%・第一種 (90%) が 20%
    const b = computeSimplifiedCredit(std(780_000), { 1: std(2_200_000), 5: std(8_800_000) })!;
    // 原則: (156,000 × 90% + 624,000 × 50%) = 452,400 / 特例 (第五種で 75%): 780,000 × 50% = 390,000
    expect(b.options.find((o) => o.kind === "principle")!.credit.total).toBe(452_400);
    expect(b.options.find((o) => o.kind === "single")).toMatchObject({ kubuns: [5], credit: { total: 390_000 } });
    expect(b.chosen.kind).toBe("principle");
  });

  it("2 種類の事業で 75% 以上なら、みなし仕入率の高い方はその率・ほかは低い方の率で計算できる", () => {
    // 第一種 40%・第二種 40%・第五種 20%
    const b = computeSimplifiedCredit(std(780_000), { 1: std(4_400_000), 2: std(4_400_000), 5: std(2_200_000) })!;
    expect(b.options.find((o) => o.kind === "principle")!.credit.total).toBe(608_400);
    // 第一種と第二種で 80%: 312,000 × 90% + (780,000 − 312,000) × 80% = 655,200
    const pairs = b.options.filter((o) => o.kind === "pair");
    expect(pairs.map((o) => [o.kubuns, o.credit.total])).toEqual([[[1, 2], 655_200]]);
    expect(b.chosen).toMatchObject({ kind: "pair", kubuns: [1, 2] });
  });

  it("ちょうど 75% は特例を使える。売上割合は小数第 2 位以下を切り捨てる", () => {
    const exact = computeSimplifiedCredit(std(780_000), { 1: std(8_250_000), 5: std(2_750_000) })!;
    expect(exact.rows.map((r) => r.ratioTenths)).toEqual([750, 250]);
    expect(exact.options.some((o) => o.kind === "single")).toBe(true);
    // 第一種 7,499,999 / 9,999,999 = 74.99…%
    const under = computeSimplifiedCredit(std(779_922), { 1: std(8_249_999), 5: std(2_750_001) })!;
    expect(under.rows.map((r) => [r.sales.total, r.ratioTenths])).toEqual([
      [7_499_999, 749],
      [2_500_000, 250],
    ]);
    expect(under.options.some((o) => o.kind === "single")).toBe(false);
  });

  it("税率 (6.24%・7.8%) ごとに計算して、1 円未満を切り捨てる", () => {
    // 第二種 (食料品の小売・軽減 8%) 税込 216 万・第五種 (10%) 税込 110 万
    const b = computeSimplifiedCredit(
      { standard: 78_000, reduced: 124_800 },
      { 2: { standard: 0, reduced: 2_160_000 }, 5: std(1_100_000) },
    )!;
    expect(b.rows.map((r) => [r.kubun, r.sales, r.tax, r.ratioTenths])).toEqual([
      [2, { standard: 0, reduced: 2_000_000, total: 2_000_000 }, { standard: 0, reduced: 124_800, total: 124_800 }, 666],
      [5, { standard: 1_000_000, reduced: 0, total: 1_000_000 }, { standard: 78_000, reduced: 0, total: 78_000 }, 333],
    ]);
    expect(b.chosen.credit).toEqual({ standard: 39_000, reduced: 99_840, total: 138_840 });
    // 端数: 基礎となる消費税額 1,001 円・第二種 70 円 (80%)・第五種 30 円 (50%) → 1,001 × 7,100 ÷ 10,000 = 710.71 → 710
    const odd = computeSimplifiedCredit(std(1_001), { 2: std(1_000), 5: std(430) })!;
    expect(odd.rows.map((r) => r.tax.standard)).toEqual([70, 30]);
    expect(odd.options[0].credit.standard).toBe(710);
  });

  it("計算に入れる: 控除が一番多い計算を使い、説明に残す", () => {
    const r = computeConsumptionTax(
      "simplified",
      input({
        taxableSales: std(11_000_000),
        businessType: "service",
        salesByKubun: { 1: std(8_800_000), 5: std(2_200_000) },
      }),
    );
    expect(r.salesTax.total).toBe(780_000);
    expect(r.credit.total).toBe(702_000);
    expect(r.simplified?.chosen.kind).toBe("single");
    expect(r.businessKubun).toBeNull();
    expect(r.deemedRate).toBeNull();
    expect(r.nationalDue).toBe(78_000);
    expect(r.total).toBe(100_000);
    expect(r.creditBasis).toContain("特例計算");
    expect(r.notes.some((n) => n.text.includes("付表 5-3") && n.text.includes("639,600"))).toBe(true);
    // 本則課税・2 割特例の計算は変わらない
    const other = input({ taxableSales: std(11_000_000), salesByKubun: { 1: std(8_800_000), 5: std(2_200_000) } });
    expect(computeConsumptionTax("special", other).simplified).toBeNull();
    expect(computeConsumptionTax("standard", other).simplified).toBeNull();
  });

  it("売上のある区分が 1 つだけなら、その区分のみなし仕入率で計算する (選んだ主な区分と違っても)", () => {
    const r = computeConsumptionTax(
      "simplified",
      input({ taxableSales: std(1_100_000), businessType: "service", salesByKubun: { 4: std(1_100_000) } }),
    );
    expect(r.businessKubun).toBe(4);
    expect(r.deemedRate).toBe(60);
    expect(r.credit.total).toBe(46_800);
    // 区分ごとの売上を渡さない時は、主な区分
    const plain = computeConsumptionTax("simplified", input({ taxableSales: std(1_100_000), businessType: "service" }));
    expect(plain.businessKubun).toBe(5);
    expect(plain.credit.total).toBe(39_000);
  });

  it("集計: 売上の科目ごとに事業区分を決める。決めていない科目は主な区分・手放した資産の代金は第四種", () => {
    const agg = aggregateLines(
      2026,
      [
        line("400", 0, 3_300_000, "S10"),
        line("400", 110_000, 0, "S10"), // 返品
        line("410", 0, 2_200_000, "S10"),
        line("410", 0, 216_000, "S08R"),
        line("100", 0, 11_000, "S10"), // 売上以外の科目に付いた課税売上
      ],
      DEFAULT_CATEGORY_MAP,
      4,
    );
    expect(agg.salesByAccount).toEqual([
      { accountCode: "100", amounts: { standard: 11_000, reduced: 0 } },
      { accountCode: "400", amounts: { standard: 3_190_000, reduced: 0 } },
      { accountCode: "410", amounts: { standard: 2_200_000, reduced: 216_000 } },
    ]);
    // 主な区分 = 第五種。雑収入 (410) だけ第二種に
    expect(salesByKubunOf(agg, "service", { "410": 2 })).toEqual({
      5: { standard: 3_201_000, reduced: 0 },
      2: { standard: 2_200_000, reduced: 216_000 },
    });
    // 何も決めていなければ、全部が主な区分
    expect(salesByKubunOf(agg, "retail")).toEqual({ 2: { standard: 5_401_000, reduced: 216_000 } });
    // 1〜6 以外の値は無視する
    expect(salesByKubunOf(agg, "service", { "410": 9 })).toEqual({ 5: { standard: 5_401_000, reduced: 216_000 } });

    addAssetSales(agg, [
      {
        id: "car",
        user_id: "local",
        name: "乗用車 (架空)",
        asset_account_code: "162",
        acquisition_date: "2024-01-10",
        acquisition_cost: 3_000_000,
        useful_life_years: 6,
        depreciation_method: "straight_line",
        business_ratio: 100,
        residual_value: 0,
        status: "sold",
        disposed_at: "2026-06-30",
        disposal_kind: "sale",
        disposal_price: 1_100_000,
        notes: null,
        created_at: "",
      },
    ]);
    const byKubun = salesByKubunOf(agg, "service", { "410": 2 });
    expect(byKubun[4]).toEqual({ standard: 1_100_000, reduced: 0 });
    // 区分ごとの合計は、課税売上の合計と同じ
    const sum = Object.values(byKubun).reduce((t, a) => t + a!.standard + a!.reduced, 0);
    expect(sum).toBe(agg.taxableSales.standard + agg.taxableSales.reduced);
    const r = computeConsumptionTax("simplified", inputFromAggregate(agg, "service", undefined, { "410": 2 }));
    expect(r.simplified?.rows.map((x) => x.kubun)).toEqual([2, 4, 5]);
  });

  describe("科目ごとの事業区分を、年分ごとに覚える (DB)", () => {
    let t: TestDb;
    beforeEach(() => {
      t = installTestDb();
    });
    afterEach(() => t.close());

    it("主な区分と違う科目だけを覚える。前の年分から引き継ぐ", async () => {
      await saveConsumptionChoice(2026, { type: "simplified", businessType: "service", kubunByAccount: { "410": 2, "400": 5, "401": 9 } });
      expect(await loadConsumptionChoice(2026)).toMatchObject({
        type: "simplified",
        businessType: "service",
        kubunByAccount: { "410": 2 },
        source: "saved",
      });
      expect(await loadConsumptionChoice(2027)).toMatchObject({ kubunByAccount: { "410": 2 }, source: "carried" });
      // 全部を主な区分に戻すと、覚えていた分は消える
      await saveConsumptionChoice(2026, { type: "simplified", businessType: "service", kubunByAccount: {} });
      expect((await loadConsumptionChoice(2026)).kubunByAccount).toBeUndefined();
    });
  });
});

describe("試算: 課税売上を変えた時の事業区分ごとの売上 (scaleSalesByKubun)", () => {
  it("帳簿の事業区分ごとの割合のまま、税率ごとに按分する", () => {
    // 10%: 第二種 300・第五種 100 (3 : 1) → 800 を 600 と 200 に / 軽減 8%: 第二種だけ → 50 は全部第二種
    expect(
      scaleSalesByKubun(
        { 2: { standard: 300, reduced: 100 }, 5: { standard: 100, reduced: 0 } },
        { standard: 800, reduced: 50 },
        5,
      ),
    ).toEqual({ 2: { standard: 600, reduced: 50 }, 5: { standard: 200, reduced: 0 } });
  });

  it("1 円未満の端数は、その税率の売上が一番多い事業区分に寄せる (合計は変えない)", () => {
    // 1 : 2 で 100 を分ける → 33 と 66、残りの 1 は第二種へ
    expect(
      scaleSalesByKubun({ 1: { standard: 1, reduced: 0 }, 2: { standard: 2, reduced: 0 } }, { standard: 100, reduced: 0 }, 5),
    ).toEqual({ 1: { standard: 33, reduced: 0 }, 2: { standard: 67, reduced: 0 } });
  });

  it("帳簿にその税率の売上が無い時は、主な事業区分に入れる", () => {
    expect(scaleSalesByKubun({ 2: { standard: 100, reduced: 0 } }, { standard: 100, reduced: 40 }, 5)).toEqual({
      2: { standard: 100, reduced: 0 },
      5: { standard: 0, reduced: 40 },
    });
    expect(scaleSalesByKubun({}, { standard: 70, reduced: 0 }, 3)).toEqual({ 3: { standard: 70, reduced: 0 } });
  });

  it("大きな額でも桁あふれしない・0 円にした時は空", () => {
    expect(
      scaleSalesByKubun(
        { 2: { standard: 3_000_000_000, reduced: 0 }, 5: { standard: 1_000_000_000, reduced: 0 } },
        { standard: 8_000_000_000, reduced: 0 },
        5,
      ),
    ).toEqual({ 2: { standard: 6_000_000_000, reduced: 0 }, 5: { standard: 2_000_000_000, reduced: 0 } });
    expect(scaleSalesByKubun({ 2: { standard: 300, reduced: 0 } }, { standard: 0, reduced: 0 }, 2)).toEqual({});
  });
});
