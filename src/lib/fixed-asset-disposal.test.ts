import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { installTestDb, type TestDb } from "@/test-stubs/test-db";
import {
  bookValueAtDisposal,
  bookValueAtYearEnd,
  elapsedYearsForTransfer,
  monthsInService,
  nonBusinessDepreciation,
  oldStraightLineRateMilli,
  straightLineYear,
} from "@/lib/depreciation";
import {
  cancelDisposal,
  createFixedAsset,
  disposalProblem,
  disposeFixedAsset,
  fixedAssetInputProblem,
  isLongTermRealEstate,
  isLongTermTransfer,
  loadLoanBalance,
  planDisposal,
  postDepreciation,
  returnPriceOf,
  separateTransferPartsForYear,
  smallBusinessLimit,
  smallBusinessTotal,
  taxableSaleOf,
  transferPartsForYear,
  type FixedAssetInput,
} from "@/lib/fixed-assets";
import { sharedVehicles, vehicleRatioOf } from "@/lib/allocations";
import type { FixedAsset, FixedAssetDepreciation } from "@/types";

/** 2024-01-10 に 300 万円で買った車 (耐用年数 6 年 = 償却率 0.167・年 501,000 円)・事業で使う割合 80% (架空) */
const car = (over: Partial<FixedAsset> = {}): FixedAsset => ({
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
  status: "active",
  disposed_at: null,
  notes: null,
  created_at: "2024-01-10",
  ...over,
});

const sold = (over: Partial<FixedAsset> = {}) =>
  car({ status: "sold", disposed_at: "2026-06-30", disposal_kind: "sale", disposal_price: 2_000_000, ...over });

describe("手放した年の償却 (手放した月まで)", () => {
  it("手放した年は、手放した月までの月数で月割り。その後の年は 0", () => {
    expect(monthsInService(sold(), 2026)).toBe(6);
    expect(monthsInService(sold(), 2027)).toBe(0);
    expect(straightLineYear(sold(), 2025)).toBe(501_000);
    expect(straightLineYear(sold(), 2026)).toBe(250_500);
    expect(straightLineYear(sold(), 2027)).toBe(0);
  });

  it("手放した時の帳簿価額 = 前の年末の帳簿価額 − 手放した年の償却。年末の残高は手放した年から 0", () => {
    expect(bookValueAtYearEnd(sold(), 2025)).toBe(1_998_000);
    expect(bookValueAtDisposal(sold())).toBe(1_747_500);
    expect(bookValueAtYearEnd(sold(), 2026)).toBe(0);
    expect(bookValueAtDisposal(car())).toBeNull();
  });

  it("手放した日の無い古い記録は、これまでどおり持っている扱い", () => {
    expect(straightLineYear(car({ status: "sold", disposed_at: null }), 2026)).toBe(501_000);
  });
});

describe("一括償却資産・少額減価償却資産の特例", () => {
  it("一括償却資産: 3 年で均等 (月割りしない・端数は 3 年目)。手放しても続ける", () => {
    const a = car({ acquisition_date: "2026-08-01", acquisition_cost: 100_000, useful_life_years: null, expense_rule: "lump_sum" });
    expect([2026, 2027, 2028, 2029].map((y) => straightLineYear(a, y))).toEqual([33_333, 33_333, 33_334, 0]);
    expect(bookValueAtYearEnd(a, 2026)).toBe(66_667);
    const soldLump = { ...a, status: "sold" as const, disposed_at: "2026-10-01", disposal_kind: "sale" as const };
    expect(straightLineYear(soldLump, 2027)).toBe(33_333);
    expect(bookValueAtDisposal(soldLump)).toBeNull();
  });

  it("少額減価償却資産の特例: 取得した年に全額 (補助金を差し引いた後の額)", () => {
    const a = car({
      acquisition_date: "2026-05-01",
      acquisition_cost: 350_000,
      subsidy_amount: 50_000,
      useful_life_years: null,
      expense_rule: "small_business",
    });
    expect(straightLineYear(a, 2026)).toBe(300_000);
    expect(bookValueAtYearEnd(a, 2026)).toBe(0);
    expect(straightLineYear(a, 2027)).toBe(0);
  });

  it("入力の確かめ: 一括償却は 20 万円未満・少額特例は 30 万円未満 (2026-04 からは 40 万円未満)。判定は補助金を引いた後", () => {
    const input = (over: Partial<FixedAssetInput>): FixedAssetInput => ({
      name: "パソコン (架空)",
      asset_account_code: "163",
      acquisition_date: "2026-05-01",
      acquisition_cost: 199_999,
      useful_life_years: null,
      depreciation_method: "straight_line",
      business_ratio: 100,
      expense_rule: "lump_sum",
      ...over,
    });
    expect(fixedAssetInputProblem(input({}))).toBeNull();
    expect(fixedAssetInputProblem(input({ acquisition_cost: 200_000 }))).toMatch(/200,000 円未満/);
    expect(fixedAssetInputProblem(input({ acquisition_cost: 200_000, subsidy_amount: 1 }))).toBeNull();

    expect(smallBusinessLimit("2026-03-31")).toBe(300_000);
    expect(smallBusinessLimit("2026-04-01")).toBe(400_000);
    const small = (date: string, cost: number) =>
      fixedAssetInputProblem(input({ expense_rule: "small_business", acquisition_date: date, acquisition_cost: cost }));
    expect(small("2026-03-31", 299_999)).toBeNull();
    expect(small("2026-03-31", 300_000)).toMatch(/300,000 円未満/);
    expect(small("2026-04-01", 399_999)).toBeNull();
    expect(small("2026-04-01", 400_000)).toMatch(/400,000 円未満/);

    expect(fixedAssetInputProblem(input({ asset_account_code: "164" }))).toMatch(/土地/);
    // 特例を選ばない時は、耐用年数が要る
    expect(fixedAssetInputProblem(input({ expense_rule: null }))).toMatch(/耐用年数/);
    expect(
      fixedAssetInputProblem(input({ subsidy_amount: 10_000, subsidy_fixed_on: "2026/05/01" })),
    ).toMatch(/返還が要らないと決まった日/);
  });

  it("少額特例の年 300 万円の上限: その年に取得した分だけを、補助金を引いた額で足す", () => {
    const item = (i: number, over: Partial<FixedAsset> = {}) =>
      car({
        id: `pc${i}`,
        asset_account_code: "163",
        acquisition_date: "2026-05-01",
        acquisition_cost: 390_000,
        useful_life_years: null,
        expense_rule: "small_business",
        ...over,
      });
    const assets = [
      ...Array.from({ length: 8 }, (_, i) => item(i)),
      item(8, { acquisition_date: "2025-05-01" }),
      item(9, { expense_rule: "lump_sum", acquisition_cost: 150_000 }),
    ];
    expect(smallBusinessTotal(assets, 2026)).toEqual({ total: 3_120_000, over: 120_000 });
    expect(smallBusinessTotal([...assets.slice(0, 7), item(7, { subsidy_amount: 120_000 })], 2026)).toEqual({
      total: 3_000_000,
      over: 0,
    });
  });
});

describe("手放した時の仕訳と譲渡所得 (純関数)", () => {
  it("5 年を超えて持っていたら長期 (取得した日の 5 年後の同じ日から)", () => {
    expect(isLongTermTransfer("2021-06-17", "2026-06-16")).toBe(false);
    expect(isLongTermTransfer("2021-06-17", "2026-06-17")).toBe(true);
    expect(isLongTermTransfer("2024-01-10", "2026-06-30")).toBe(false);
  });

  it("売った (益): 借方 普通預金 / 貸方 車両運搬具 (帳簿価額) + 事業主借 (差額)。譲渡所得と課税売上は事業の割合の分", () => {
    const plan = planDisposal(car(), { kind: "sale", date: "2026-06-30", price: 2_000_000 });
    expect(plan.depreciation.depreciation).toBe(250_500);
    expect(plan.bookValue).toBe(1_747_500);
    expect(plan.difference).toBe(252_500);
    expect(plan.lines.map((l) => [l.account_code, l.debit_amount, l.credit_amount, l.tax_code])).toEqual([
      ["110", 2_000_000, 0, "OUT"],
      ["162", 0, 1_747_500, "OUT"],
      ["290", 0, 252_500, "OUT"],
    ]);
    expect(plan.transfer).toMatchObject({
      name: "乗用車 (架空)",
      term: "short",
      revenue: 1_600_000,
      cost: 1_398_000,
      disposedAt: "2026-06-30",
    });
    expect(plan.taxableSale).toBe(1_600_000);
    expect(plan.after).toMatchObject({ status: "sold", disposed_at: "2026-06-30", disposal_kind: "sale", disposal_price: 2_000_000 });
  });

  it("下取り (損): 借方 未収入金 + 事業主貸 (差額) / 貸方 車両運搬具", () => {
    const plan = planDisposal(car(), { kind: "trade_in", date: "2026-06-30", price: 1_000_000 });
    expect(plan.lines.map((l) => [l.account_code, l.debit_amount, l.credit_amount])).toEqual([
      ["122", 1_000_000, 0],
      ["190", 747_500, 0],
      ["162", 0, 1_747_500],
    ]);
    expect(plan.transfer).toMatchObject({ revenue: 800_000, cost: 1_398_000 });
    expect(plan.taxableSale).toBe(800_000);
  });

  it("廃車 (除却): 事業の割合の分は固定資産除却損、家事の分は事業主貸。譲渡所得・課税売上にはならない", () => {
    const plan = planDisposal(car(), { kind: "scrap", date: "2026-06-30", price: 0 });
    expect(plan.disposalLoss).toBe(1_398_000);
    expect(plan.lines.map((l) => [l.account_code, l.debit_amount, l.credit_amount])).toEqual([
      ["625", 1_398_000, 0],
      ["190", 349_500, 0],
      ["162", 0, 1_747_500],
    ]);
    expect(plan.transfer).toBeNull();
    expect(plan.taxableSale).toBe(0);
    expect(plan.after.status).toBe("disposed");
  });

  it("その年の譲渡所得: 土地・建物は分離課税なので名前だけ。廃車・別の年は入れない", () => {
    const assets = [
      sold(),
      sold({ id: "land", name: "資材置き場 (架空)", asset_account_code: "164", useful_life_years: null, depreciation_method: "none" }),
      sold({ id: "scrap", disposal_kind: "scrap", status: "disposed", disposal_price: 0 }),
      sold({ id: "old", disposed_at: "2025-03-01" }),
    ];
    const { parts, separate } = transferPartsForYear(assets, 2026);
    expect(parts.map((p) => p.name)).toEqual(["乗用車 (架空)"]);
    expect(separate).toEqual(["資材置き場 (架空)"]);
  });

  it("手放せない時: 一括償却資産・手放し済み・取得日より前", () => {
    const input = { kind: "sale" as const, date: "2026-06-30", price: 1 };
    expect(disposalProblem(car({ expense_rule: "lump_sum" }), input)).toMatch(/一括償却資産/);
    expect(disposalProblem(sold(), input)).toMatch(/手放し済み/);
    expect(disposalProblem(car(), { ...input, date: "2023-12-31" })).toMatch(/取得日より前/);
    expect(disposalProblem(car(), { ...input, price: -1 })).toMatch(/0 以上の整数/);
    expect(disposalProblem(car(), input)).toBeNull();
  });
});

describe("譲渡費用・家事で使っていた割合の分・ローンの返済 (純関数)", () => {
  const lines = (plan: ReturnType<typeof planDisposal>) =>
    plan.lines.map((l) => [l.account_code, l.debit_amount, l.credit_amount]);
  const balanced = (plan: ReturnType<typeof planDisposal>) =>
    plan.lines.reduce((a, l) => a + l.debit_amount - l.credit_amount, 0) === 0;

  it("代金から差し引かれた譲渡費用: 受け取った額を口座に、費用は事業主貸 (事業の経費にしない)。譲渡所得からは事業の割合の分を引く", () => {
    const plan = planDisposal(car(), { kind: "sale", date: "2026-06-30", price: 2_000_000, cost: 55_000 });
    expect(lines(plan)).toEqual([
      ["110", 1_945_000, 0],
      ["190", 55_000, 0],
      ["162", 0, 1_747_500],
      ["290", 0, 252_500],
    ]);
    expect(balanced(plan)).toBe(true);
    expect(plan.cost).toBe(55_000);
    expect(plan.transfer).toMatchObject({ revenue: 1_600_000, cost: 1_398_000, expense: 44_000 });
    // 消費税の課税売上は、費用を差し引く前の代金
    expect(plan.taxableSale).toBe(1_600_000);
    expect(plan.after).toMatchObject({ disposal_cost: 55_000, disposal_private_taxable: 0, disposal_buyer: null });
    // どの行も消費税は対象外 (課税売上は台帳から数える)
    expect(plan.lines.every((l) => l.tax_code === "OUT")).toBe(true);
  });

  it("譲渡費用を事業用の口座・現金から別に払った時は、払った所の貸方に出す。個人のお金で払った時は帳簿に出さない", () => {
    const base = { kind: "sale" as const, date: "2026-06-30", price: 2_000_000, cost: 55_000 };
    const fromBank = planDisposal(car(), { ...base, costPaidFrom: "110" });
    expect(lines(fromBank)).toEqual([
      ["110", 2_000_000, 0],
      ["190", 55_000, 0],
      ["162", 0, 1_747_500],
      ["290", 0, 252_500],
      ["110", 0, 55_000],
    ]);
    const fromCash = planDisposal(car(), { ...base, costPaidFrom: "100", receiveTo: "190" });
    expect(lines(fromCash)).toEqual([
      ["190", 2_055_000, 0],
      ["162", 0, 1_747_500],
      ["290", 0, 252_500],
      ["100", 0, 55_000],
    ]);
    const personal = planDisposal(car(), { ...base, costPaidFrom: "personal" });
    expect(lines(personal)).toEqual([
      ["110", 2_000_000, 0],
      ["162", 0, 1_747_500],
      ["290", 0, 252_500],
    ]);
    for (const plan of [fromBank, fromCash, personal]) {
      expect(balanced(plan)).toBe(true);
      // 払い方が違っても、譲渡所得から差し引く費用は同じ
      expect(plan.transfer).toMatchObject({ expense: 44_000 });
    }
  });

  it("下取り (損) で費用を差し引かれた時: 未収入金は差し引かれた後の額。損と費用はどちらも事業主貸", () => {
    const plan = planDisposal(car(), { kind: "trade_in", date: "2026-06-30", price: 1_000_000, cost: 30_000 });
    expect(lines(plan)).toEqual([
      ["122", 970_000, 0],
      ["190", 777_500, 0],
      ["162", 0, 1_747_500],
    ]);
    expect(balanced(plan)).toBe(true);
    expect(plan.transfer).toMatchObject({ revenue: 800_000, cost: 1_398_000, expense: 24_000 });
  });

  it("売った代金をローンの残りの返済に充てた時は、長期借入金を減らす", () => {
    const plan = planDisposal(car(), { kind: "sale", date: "2026-06-30", price: 2_000_000, receiveTo: "241" });
    expect(lines(plan)).toEqual([
      ["241", 2_000_000, 0],
      ["162", 0, 1_747_500],
      ["290", 0, 252_500],
    ]);
    expect(balanced(plan)).toBe(true);
  });

  it("廃車は、譲渡費用・家事の分・売った相手を使わない", () => {
    const plan = planDisposal(car(), { kind: "scrap", date: "2026-06-30", price: 0, cost: 10_000, privateTaxable: true, buyer: "架空モータース" });
    expect(plan.cost).toBe(0);
    expect(plan.privateTransfer).toBeNull();
    expect(plan.after).toMatchObject({ disposal_cost: 0, disposal_private_taxable: 0, disposal_buyer: null });
  });

  it("家事の分も譲渡所得に入れる: 取得費は、耐用年数の 1.5 倍の年数の旧定額法で減価した後の額", () => {
    const plan = planDisposal(car(), {
      kind: "sale",
      date: "2026-06-30",
      price: 2_000_000,
      cost: 55_000,
      privateTaxable: true,
      buyer: " 架空モータース ",
    });
    // 家事の分 (20%): 収入 40 万 / 取得価額 60 万 / 減価の額 = 60 万 × 0.9 × 0.111 (6 年 × 1.5 = 9 年) × 2 年 (2 年 5 か月) = 119,880
    expect(plan.privateTransfer).toEqual({
      name: "乗用車 (架空) (家事の分)",
      term: "short",
      revenue: 400_000,
      cost: 480_120,
      privateUse: true,
      disposedAt: "2026-06-30",
      acquiredAt: "2024-01-10",
      acquisitionCost: 600_000,
      assetKind: "車両運搬具",
      expense: 11_000,
      buyer: "架空モータース",
    });
    // 事業の分と家事の分で、収入・費用を二重にも取りこぼしにもしない
    expect((plan.transfer?.revenue ?? 0) + (plan.privateTransfer?.revenue ?? 0)).toBe(2_000_000);
    expect((plan.transfer?.expense ?? 0) + (plan.privateTransfer?.expense ?? 0)).toBe(55_000);
    expect(plan.transfer).toMatchObject({ buyer: "架空モータース", acquisitionCost: 2_400_000 });
    expect(plan.after).toMatchObject({ disposal_private_taxable: 1, disposal_buyer: "架空モータース" });
    // 仕訳は、家事の分を入れても変わらない (帳簿の外の計算)
    expect(lines(plan)).toEqual(lines(planDisposal(car(), { kind: "sale", date: "2026-06-30", price: 2_000_000, cost: 55_000 })));
  });

  it("事業専用 (100%) の資産・入れることにしていない資産は、家事の分を作らない", () => {
    const input = { kind: "sale" as const, date: "2026-06-30", price: 2_000_000 };
    expect(planDisposal(car({ business_ratio: 100 }), { ...input, privateTaxable: true }).privateTransfer).toBeNull();
    expect(planDisposal(car(), input).privateTransfer).toBeNull();
  });

  it("その年の譲渡所得には、事業の分と家事の分を別の 1 件として入れる", () => {
    const asset = sold({ disposal_cost: 55_000, disposal_private_taxable: 1 });
    const { parts } = transferPartsForYear([asset], 2026);
    expect(parts.map((p) => [p.name, Boolean(p.privateUse), p.revenue, p.cost, p.expense])).toEqual([
      ["乗用車 (架空)", false, 1_600_000, 1_398_000, 44_000],
      ["乗用車 (架空) (家事の分)", true, 400_000, 480_120, 11_000],
    ]);
    // DB から読んだ真偽値 (0 / 1) でも同じ
    expect(transferPartsForYear([sold({ disposal_private_taxable: 0 })], 2026).parts).toHaveLength(1);
  });

  it("入力の確かめ: 費用が代金より多い・下取りをローンの返済に充てる・マイナスの費用", () => {
    const input = { kind: "sale" as const, date: "2026-06-30", price: 100_000 };
    expect(disposalProblem(car(), { ...input, cost: 100_001 })).toMatch(/差し引かれる前の額/);
    expect(disposalProblem(car(), { ...input, cost: 100_000 })).toBeNull();
    // 別に払った費用は、代金より多くてもよい (売るのに費用の方がかかった)
    expect(disposalProblem(car(), { ...input, cost: 150_000, costPaidFrom: "110" })).toBeNull();
    expect(disposalProblem(car(), { ...input, cost: -1 })).toMatch(/費用を 0 以上の整数/);
    expect(disposalProblem(car(), { ...input, cost: 1.5 })).toMatch(/費用を 0 以上の整数/);
    expect(disposalProblem(car(), { ...input, kind: "trade_in", receiveTo: "241" })).toMatch(/ローンの返済には充てられません/);
    // 廃車は費用を見ない
    expect(disposalProblem(car(), { kind: "scrap", date: "2026-06-30", price: 0, cost: -5 })).toBeNull();
  });
});

describe("残価設定ローンで買った車を返した (純関数)", () => {
  const lines = (plan: ReturnType<typeof planDisposal>) => plan.lines.map((l) => [l.account_code, l.debit_amount, l.credit_amount]);
  const balanced = (plan: ReturnType<typeof planDisposal>) =>
    plan.lines.reduce((a, l) => a + l.debit_amount, 0) === plan.lines.reduce((a, l) => a + l.credit_amount, 0);

  it("譲渡価額 = 据え置いた額 − 精算金", () => {
    expect(returnPriceOf({ residual: 1_500_000, settlement: 80_000 })).toBe(1_420_000);
    expect(returnPriceOf({ residual: 1_500_000 })).toBe(1_500_000);
    expect(returnPriceOf({ residual: 100, settlement: 500 })).toBe(0);
  });

  it("精算金なし (益): 長期借入金を据え置いた額だけ減らし、帳簿価額との差は事業主借", () => {
    const plan = planDisposal(car(), { kind: "return", date: "2026-06-30", price: 0, residual: 2_000_000 });
    expect(plan.bookValue).toBe(1_747_500);
    expect(lines(plan)).toEqual([
      ["241", 2_000_000, 0],
      ["162", 0, 1_747_500],
      ["290", 0, 252_500],
    ]);
    expect(balanced(plan)).toBe(true);
    expect(plan.after).toMatchObject({ status: "sold", disposal_kind: "return", disposal_price: 2_000_000 });
    // 売った時と同じに、事業で使う割合の分が譲渡所得と課税売上になる
    expect(plan.transfer).toMatchObject({ term: "short", revenue: 1_600_000, cost: 1_398_000 });
    expect(plan.taxableSale).toBe(1_600_000);
  });

  it("精算金を口座から払った (損): 精算金の分だけ安く譲渡した。長期借入金は据え置いた額の全部が無くなる", () => {
    const plan = planDisposal(car(), {
      kind: "return",
      date: "2026-06-30",
      price: 0,
      residual: 1_500_000,
      settlement: 80_000,
      settlementPaidFrom: "110",
    });
    expect(plan.residual).toBe(1_500_000);
    expect(plan.settlement).toBe(80_000);
    expect(plan.after.disposal_price).toBe(1_420_000);
    expect(plan.difference).toBe(-327_500);
    expect(lines(plan)).toEqual([
      ["241", 1_500_000, 0],
      ["190", 327_500, 0],
      ["162", 0, 1_747_500],
      ["110", 0, 80_000],
    ]);
    expect(balanced(plan)).toBe(true);
    expect(plan.transfer).toMatchObject({ revenue: 1_136_000, cost: 1_398_000 });
    expect(plan.taxableSale).toBe(1_136_000);
  });

  it("精算金を個人のお金で払った時は事業主借。返すための費用 (現金) は事業主貸にして、譲渡所得から差し引く", () => {
    const plan = planDisposal(car(), {
      kind: "return",
      date: "2026-06-30",
      price: 0,
      residual: 1_500_000,
      settlement: 80_000,
      settlementPaidFrom: "personal",
      cost: 11_000,
      costPaidFrom: "100",
    });
    expect(lines(plan)).toEqual([
      ["241", 1_500_000, 0],
      ["190", 338_500, 0],
      ["162", 0, 1_747_500],
      ["290", 0, 80_000],
      ["100", 0, 11_000],
    ]);
    expect(balanced(plan)).toBe(true);
    expect(plan.transfer).toMatchObject({ revenue: 1_136_000, cost: 1_398_000, expense: 8_800 });
  });

  it("入力の確かめ: 据え置いた額が無い・精算金が据え置いた額より多い・費用を「代金から差し引かれた」にしている", () => {
    const input = { kind: "return" as const, date: "2026-06-30", price: 0 };
    expect(disposalProblem(car(), { ...input, residual: NaN })).toMatch(/据え置いた額/);
    expect(disposalProblem(car(), { ...input, residual: 0 })).toMatch(/据え置いた額/);
    expect(disposalProblem(car(), { ...input, residual: 1_000_000, settlement: 1_000_001 })).toMatch(/精算金が/);
    expect(disposalProblem(car(), { ...input, residual: 1_000_000, settlement: -1 })).toMatch(/精算金/);
    expect(disposalProblem(car(), { ...input, residual: 1_000_000, cost: 5_000 })).toMatch(/差し引かれた/);
    expect(disposalProblem(car(), { ...input, residual: 1_000_000, cost: 5_000, costPaidFrom: "110" })).toBeNull();
    expect(disposalProblem(car(), { ...input, residual: 1_000_000, settlement: 1_000_000 })).toBeNull();
  });

  it("返した資産も、その年の譲渡所得と課税売上に入る (廃車は入らない)", () => {
    const returned = sold({ disposal_kind: "return", disposal_price: 1_420_000 });
    expect(transferPartsForYear([returned], 2026).parts.map((p) => [p.name, p.revenue])).toEqual([["乗用車 (架空)", 1_136_000]]);
    expect(taxableSaleOf(returned)).toBe(1_136_000);
    expect(taxableSaleOf(sold({ disposal_kind: "scrap", status: "disposed", disposal_price: 0 }))).toBe(0);
  });
});

describe("土地・建物を手放した時の内訳 (分離課税。計算には入れない)", () => {
  it("長期・短期は、譲渡した年の 1 月 1 日で 5 年を超えているか (2025 年の譲渡は、2019 年までの取得が長期)", () => {
    expect(isLongTermRealEstate("2019-12-31", "2025-06-01")).toBe(true);
    expect(isLongTermRealEstate("2020-01-01", "2025-06-01")).toBe(false);
    expect(isLongTermRealEstate("2020-01-01", "2026-01-01")).toBe(true);
    // 車など (総合課税) は、取得した日から 5 年。同じ日付でも数え方が違う
    expect(isLongTermTransfer("2020-01-01", "2025-06-01")).toBe(true);
  });

  it("土地: 取得費は取得価額のまま (償却しない)。事業で使う割合では分けない", () => {
    const land = sold({
      id: "land",
      name: "資材置き場 (架空)",
      asset_account_code: "164",
      useful_life_years: null,
      depreciation_method: "none",
      acquisition_date: "2019-12-31",
      disposal_price: 2_000_000,
      disposal_cost: 100_000,
      disposal_buyer: "架空不動産 (東京都千代田区)",
    });
    expect(separateTransferPartsForYear([land, sold()], 2026)).toEqual([
      {
        id: "land",
        name: "資材置き場 (架空)",
        assetKind: "土地",
        land: true,
        term: "long",
        acquiredAt: "2019-12-31",
        disposedAt: "2026-06-30",
        revenue: 2_000_000,
        cost: 3_000_000,
        expense: 100_000,
        gain: -1_100_000,
        buyer: "架空不動産 (東京都千代田区)",
      },
    ]);
    expect(separateTransferPartsForYear([land], 2025)).toEqual([]);
  });

  // 木造の店舗 (耐用年数 22 年・償却率 0.046): 2020-04 に 1,000 万円で取得、2026-06 に 900 万円で譲渡 (架空)
  const shop = (over: Partial<FixedAsset> = {}) =>
    sold({
      id: "shop",
      name: "店舗 (架空)",
      asset_account_code: "160",
      acquisition_date: "2020-04-01",
      acquisition_cost: 10_000_000,
      useful_life_years: 22,
      business_ratio: 100,
      disposal_price: 9_000_000,
      ...over,
    });

  it("建物 (全部を事業で使っていた): 取得費は手放した時の帳簿価額", () => {
    // 償却: 2020 年 9 か月 345,000 + 2021〜2025 年 460,000 × 5 + 2026 年 6 か月 230,000 = 2,875,000
    expect(bookValueAtDisposal(shop())).toBe(7_125_000);
    expect(separateTransferPartsForYear([shop()], 2026)[0]).toMatchObject({
      id: "shop",
      assetKind: "建物",
      land: false,
      term: "long",
      revenue: 9_000_000,
      cost: 7_125_000,
      expense: 0,
      gain: 1_875_000,
    });
    expect(separateTransferPartsForYear([shop({ acquisition_date: "2021-01-01" })], 2026)[0].term).toBe("short");
  });

  it("建物 (家事でも使っていた): 家事の分の取得費は、耐用年数の 1.5 倍 (33 年・0.031) の旧定額法で減った分を引く", () => {
    // 事業の分: 7,125,000 × 50% = 3,562,500
    // 家事の分: 5,000,000 − 5,000,000 × 0.9 × 0.031 × 6 年 (6 年 3 か月 → 6 年) = 5,000,000 − 837,000 = 4,163,000
    expect(separateTransferPartsForYear([shop({ business_ratio: 50 })], 2026)[0]).toMatchObject({
      cost: 7_725_500,
      gain: 1_274_500,
    });
  });

  it("家事の分の減った額を求められない時 (耐用年数 47 年 × 1.5 = 70 年は表に無い) は、取得費を出さない", () => {
    const part = separateTransferPartsForYear([shop({ useful_life_years: 47, business_ratio: 50 })], 2026)[0];
    expect(part.cost).toBeNull();
    expect(part.gain).toBeNull();
    expect(part.revenue).toBe(9_000_000);
  });
});

describe("事業に使っていない資産の減価の額 (取得費の計算。国税庁 No.3261)", () => {
  it("旧定額法の償却率 (耐用年数 × 1.5 の年数で引く)", () => {
    expect([2, 3, 6, 9, 10, 15, 33, 50].map(oldStraightLineRateMilli)).toEqual([500, 333, 166, 111, 100, 66, 31, 20]);
    expect(oldStraightLineRateMilli(1)).toBeNull();
    expect(oldStraightLineRateMilli(51)).toBeNull();
    expect(oldStraightLineRateMilli(9.5)).toBeNull();
  });

  it("経過年数: 6 か月以上の端数は 1 年、6 か月未満は切り捨て", () => {
    expect(elapsedYearsForTransfer("2021-06-17", "2025-12-16")).toBe(4); // 4 年 5 か月
    expect(elapsedYearsForTransfer("2021-06-17", "2025-12-17")).toBe(5); // 4 年 6 か月
    expect(elapsedYearsForTransfer("2021-06-17", "2026-06-16")).toBe(5); // 4 年 11 か月
    expect(elapsedYearsForTransfer("2021-06-17", "2026-06-17")).toBe(5);
    expect(elapsedYearsForTransfer("2024-01-10", "2024-07-09")).toBe(0); // 5 か月
    expect(elapsedYearsForTransfer("2024-01-10", "2024-07-10")).toBe(1); // 6 か月
    expect(elapsedYearsForTransfer("2024-01-10", "2024-01-10")).toBe(0);
    expect(elapsedYearsForTransfer("2024-01-10", "2023-01-10")).toBe(0);
    expect(elapsedYearsForTransfer("", "2024-01-10")).toBe(0);
  });

  it("減価の額 = 取得価額 × 0.9 × 償却率 × 経過年数。取得価額の 95% まで", () => {
    // 耐用年数 6 年の車: 6 × 1.5 = 9 年 → 0.111。4 年 6 か月 → 5 年
    expect(nonBusinessDepreciation(3_000_000, 6, "2021-06-17", "2025-12-17")).toBe(1_498_500);
    // 10 年持つと 0.9 × 0.111 × 10 = 99.9% で 95% を超える → 95%
    expect(nonBusinessDepreciation(3_000_000, 6, "2014-01-10", "2024-01-10")).toBe(2_850_000);
    // 耐用年数 4 年のパソコン: 4 × 1.5 = 6 年 → 0.166
    expect(nonBusinessDepreciation(200_000, 4, "2024-01-10", "2026-01-10")).toBe(59_760);
    // 耐用年数 5 年: 5 × 1.5 = 7.5 → 1 年未満を切り捨てて 7 年 → 0.142
    expect(nonBusinessDepreciation(1_000_000, 5, "2024-01-10", "2025-01-10")).toBe(127_800);
    // 買ってすぐ (6 か月未満) は減価なし
    expect(nonBusinessDepreciation(3_000_000, 6, "2024-01-10", "2024-03-01")).toBe(0);
  });

  it("償却しない資産は 0。耐用年数 × 1.5 が表に無い (50 年超) 時は計算できない", () => {
    expect(nonBusinessDepreciation(3_000_000, null, "2021-06-17", "2025-12-17")).toBe(0);
    expect(nonBusinessDepreciation(3_000_000, 0, "2021-06-17", "2025-12-17")).toBe(0);
    expect(nonBusinessDepreciation(0, 6, "2021-06-17", "2025-12-17")).toBe(0);
    expect(nonBusinessDepreciation(3_000_000, 34, "2021-06-17", "2025-12-17")).toBeNull();
    // 33 年 × 1.5 = 49.5 → 49 年 → 0.021。3,000,000 × 0.9 × 0.021 × 5 年
    expect(nonBusinessDepreciation(3_000_000, 33, "2021-06-17", "2025-12-17")).toBe(283_500);
  });
});

describe("手放す・取り消す (DB)", () => {
  let t: TestDb;
  beforeEach(() => {
    t = installTestDb();
  });
  afterEach(() => t.close());

  const base: FixedAssetInput = {
    name: "乗用車 (架空)",
    asset_account_code: "162",
    acquisition_date: "2024-01-10",
    acquisition_cost: 3_000_000,
    useful_life_years: 6,
    depreciation_method: "straight_line",
    business_ratio: 80,
  };
  const loadAsset = (id: string) => t.all<FixedAsset>("SELECT * FROM fixed_assets WHERE id = ?", id)[0];
  const records = () =>
    t.all<FixedAssetDepreciation>("SELECT * FROM fixed_asset_depreciations ORDER BY fiscal_year");
  const journalOf = (id: string) => t.all<{ date: string; description: string }>("SELECT date, description FROM journals WHERE id = ?", id)[0];

  it("売った: 帳簿から外す仕訳・台帳の状態・手放した月までの償却 (手放した日付)。取り消すと全部戻る", async () => {
    const id = await createFixedAsset(base);
    await postDepreciation(2024, [loadAsset(id)]);
    await postDepreciation(2025, [loadAsset(id)]);

    const plan = await disposeFixedAsset(id, { kind: "sale", date: "2026-06-30", price: 2_000_000, receiveTo: "110" });
    const a = loadAsset(id);
    expect(a).toMatchObject({ status: "sold", disposed_at: "2026-06-30", disposal_kind: "sale", disposal_price: 2_000_000 });
    expect(a.disposal_journal_id).toBe(plan.after.disposal_journal_id);
    expect(journalOf(a.disposal_journal_id as string)).toEqual({ date: "2026-06-30", description: "売却 乗用車 (架空)" });

    const recs = records();
    expect(recs.map((r) => [r.fiscal_year, r.depreciation_amount, r.book_value_after])).toEqual([
      [2024, 501_000, 2_499_000],
      [2025, 501_000, 1_998_000],
      [2026, 250_500, 1_747_500],
    ]);
    expect(journalOf(recs[2].posted_journal_id as string).date).toBe("2026-06-30");
    // 帳簿の車両運搬具の残高は 0 (買った時の仕訳は無いので、償却と売却の貸方の合計 = 取得価額)
    expect(
      t.scalar<number>("SELECT SUM(credit_amount) - SUM(debit_amount) FROM journal_lines WHERE account_code = '162'"),
    ).toBe(3_000_000);
    // 売った後の年は、年末の「仕訳化」でも作らない
    expect(await postDepreciation(2026, [loadAsset(id)])).toEqual([]);
    expect(await postDepreciation(2027, [loadAsset(id)])).toEqual([]);

    await cancelDisposal(id);
    expect(loadAsset(id)).toMatchObject({ status: "active", disposed_at: null, disposal_kind: null, disposal_journal_id: null });
    expect(records().map((r) => r.fiscal_year)).toEqual([2024, 2025]);
    expect(t.all("SELECT id FROM journals WHERE id = ?", a.disposal_journal_id)).toEqual([]);
    expect(t.all("SELECT id FROM journals WHERE id = ?", recs[2].posted_journal_id)).toEqual([]);
  });

  it("返した (残価設定ローン): 長期借入金を減らす仕訳・台帳は「返却」。取り消すと借入金の残高も戻る", async () => {
    const id = await createFixedAsset(base);
    // 買った時: 頭金 60 万円 + ローン 240 万円 (架空)
    t.raw.exec(`
      INSERT INTO journals (id, date, description) VALUES ('buy', '2024-01-10', '乗用車 (架空)');
      INSERT INTO journal_lines (id, journal_id, account_code, account_name, debit_amount, credit_amount, tax_code) VALUES
        ('b1', 'buy', '162', '車両運搬具', 3000000, 0, 'P10'),
        ('b2', 'buy', '110', '普通預金', 0, 600000, 'OUT'),
        ('b3', 'buy', '241', '長期借入金', 0, 2400000, 'OUT');
    `);
    expect(await loadLoanBalance()).toBe(2_400_000);
    expect(await loadLoanBalance("2024-01-09")).toBe(0);

    await disposeFixedAsset(id, {
      kind: "return",
      date: "2026-06-30",
      price: 0,
      residual: 1_500_000,
      settlement: 80_000,
      settlementPaidFrom: "110",
      buyer: "架空オートローン (東京都千代田区)",
    });
    const a = loadAsset(id);
    expect(a).toMatchObject({
      status: "sold",
      disposed_at: "2026-06-30",
      disposal_kind: "return",
      disposal_price: 1_420_000,
      disposal_buyer: "架空オートローン (東京都千代田区)",
    });
    expect(journalOf(a.disposal_journal_id as string)).toEqual({ date: "2026-06-30", description: "返却 乗用車 (架空)" });
    expect(
      t.all<{ account_code: string; debit_amount: number; credit_amount: number }>(
        "SELECT account_code, debit_amount, credit_amount FROM journal_lines WHERE journal_id = ? ORDER BY rowid",
        a.disposal_journal_id,
      ),
    ).toEqual([
      { account_code: "241", debit_amount: 1_500_000, credit_amount: 0 },
      { account_code: "190", debit_amount: 327_500, credit_amount: 0 },
      { account_code: "162", debit_amount: 0, credit_amount: 1_747_500 },
      { account_code: "110", debit_amount: 0, credit_amount: 80_000 },
    ]);
    expect(await loadLoanBalance()).toBe(900_000);

    await cancelDisposal(id);
    expect(loadAsset(id)).toMatchObject({ status: "active", disposed_at: null, disposal_kind: null, disposal_price: 0 });
    expect(await loadLoanBalance()).toBe(2_400_000);
  });

  it("譲渡費用・家事の分・売った相手を台帳に保存し、取り消すと空に戻る。仕訳は貸借が合う", async () => {
    const id = await createFixedAsset(base);
    await disposeFixedAsset(id, {
      kind: "sale",
      date: "2026-06-30",
      price: 2_000_000,
      receiveTo: "241",
      cost: 55_000,
      costPaidFrom: "110",
      privateTaxable: true,
      buyer: "架空モータース",
    });
    const a = loadAsset(id);
    expect(a).toMatchObject({
      status: "sold",
      disposal_price: 2_000_000,
      disposal_cost: 55_000,
      disposal_private_taxable: 1,
      disposal_buyer: "架空モータース",
    });
    const journalLines = t.all<{ account_code: string; debit_amount: number; credit_amount: number; tax_code: string }>(
      "SELECT account_code, debit_amount, credit_amount, tax_code FROM journal_lines WHERE journal_id = ? ORDER BY account_code",
      a.disposal_journal_id,
    );
    // 帳簿価額は台帳の計算 (1,747,500)。売った額との差 (益 252,500) は事業主借
    expect(journalLines.map((l) => [l.account_code, l.debit_amount, l.credit_amount])).toEqual([
      ["110", 0, 55_000],
      ["162", 0, 1_747_500],
      ["190", 55_000, 0],
      ["241", 2_000_000, 0],
      ["290", 0, 252_500],
    ]);
    expect(journalLines.reduce((s, l) => s + l.debit_amount - l.credit_amount, 0)).toBe(0);
    expect(journalLines.every((l) => l.tax_code === "OUT")).toBe(true);
    // DB から読んだ行でも、家事の分の譲渡所得が出る
    const { parts } = transferPartsForYear([a], 2026);
    expect(parts.map((p) => [Boolean(p.privateUse), p.revenue, p.expense, p.buyer])).toEqual([
      [false, 1_600_000, 44_000, "架空モータース"],
      [true, 400_000, 11_000, "架空モータース"],
    ]);

    await cancelDisposal(id);
    expect(loadAsset(id)).toMatchObject({
      status: "active",
      disposed_at: null,
      disposal_price: 0,
      disposal_cost: 0,
      disposal_private_taxable: 0,
      disposal_buyer: null,
    });
    // 手放した時の仕訳も、手放した月までの償却の仕訳も消える
    expect(t.scalar<number>("SELECT COUNT(*) FROM journals")).toBe(0);
  });

  it("手放した年の償却を年末に仕訳化していたら、手放した月までの額で作り直す", async () => {
    const id = await createFixedAsset(base);
    await postDepreciation(2026, [loadAsset(id)]);
    expect(records().map((r) => r.depreciation_amount)).toEqual([501_000]);
    await disposeFixedAsset(id, { kind: "trade_in", date: "2026-06-30", price: 1_000_000 });
    const recs = records();
    expect(recs.map((r) => [r.fiscal_year, r.depreciation_amount])).toEqual([[2026, 250_500]]);
    expect(journalOf(recs[0].posted_journal_id as string).date).toBe("2026-06-30");
  });

  it("手放した後の年の償却を仕訳化していたら、手放さない (先に消してもらう)", async () => {
    const id = await createFixedAsset(base);
    await postDepreciation(2026, [loadAsset(id)]);
    await expect(disposeFixedAsset(id, { kind: "scrap", date: "2025-12-01", price: 0 })).rejects.toThrow(/2026年分/);
    expect(loadAsset(id).status).toBe("active");
    expect(t.scalar<number>("SELECT COUNT(*) FROM journals")).toBe(1);
  });
});

describe("家事でも使う車 (家事按分の案内)", () => {
  it("その年に持っていた、事業で使う割合が 100% 未満の車両運搬具", () => {
    const assets = [
      car({ id: "a", name: "車 A" }),
      car({ id: "b", name: "車 B", status: "sold", disposed_at: "2025-05-01", disposal_kind: "sale" }),
      car({ id: "c", name: "車 C", business_ratio: 100 }),
      car({ id: "d", name: "パソコン", asset_account_code: "163" }),
      car({ id: "e", name: "車 E", status: "sold", disposed_at: null }),
      car({ id: "f", name: "車 F", acquisition_date: "2027-01-05" }),
    ];
    expect(sharedVehicles(assets, 2026)).toEqual([{ name: "車 A", businessRatio: 80 }]);
    expect(sharedVehicles(assets, 2025).map((v) => v.name)).toEqual(["車 A", "車 B"]);
    expect(vehicleRatioOf([{ name: "A", businessRatio: 80 }])).toBe(80);
    expect(vehicleRatioOf([{ name: "A", businessRatio: 80 }, { name: "B", businessRatio: 60 }])).toBeNull();
    expect(vehicleRatioOf([])).toBeNull();
  });
});
