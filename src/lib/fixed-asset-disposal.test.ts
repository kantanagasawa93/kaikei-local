import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { installTestDb, type TestDb } from "@/test-stubs/test-db";
import {
  bookValueAtDisposal,
  bookValueAtYearEnd,
  monthsInService,
  straightLineYear,
} from "@/lib/depreciation";
import {
  cancelDisposal,
  createFixedAsset,
  disposalProblem,
  disposeFixedAsset,
  fixedAssetInputProblem,
  isLongTermTransfer,
  planDisposal,
  postDepreciation,
  smallBusinessLimit,
  smallBusinessTotal,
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
    expect(plan.transfer).toEqual({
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
