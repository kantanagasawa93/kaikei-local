import { describe, it, expect } from "vitest";
import {
  combineWithTransfer,
  computeIncomeTaxReturn,
  computeTransferIncome,
  parseTransferDetail,
  taxReturnColumns,
  transferForReturn,
  type IncomeTaxReturnInput,
  type TransferPart,
} from "@/lib/income-tax-return";

const part = (term: "short" | "long", revenue: number, cost: number, name = "車 (架空)"): TransferPart => ({
  name,
  term,
  revenue,
  cost,
  disposedAt: "2026-06-30",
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

describe("総合課税の譲渡所得 (所得税法 33 条)", () => {
  it("手放した資産が無い・収入も取得費も 0 なら null", () => {
    expect(computeTransferIncome([])).toBeNull();
    expect(computeTransferIncome([part("short", 0, 0)])).toBeNull();
  });

  it("特別控除 50 万円は譲渡益の範囲で、短期から先に差し引く", () => {
    expect(computeTransferIncome([part("short", 1_600_000, 1_398_000)])).toMatchObject({
      specialDeduction: 202_000,
      short: 0,
      long: 0,
    });
    const t = computeTransferIncome([part("short", 1_000_000, 700_000), part("long", 2_000_000, 1_000_000)]);
    expect(t).toMatchObject({ shortRevenue: 1_000_000, longRevenue: 2_000_000, specialDeduction: 500_000, short: 0, long: 800_000 });
  });

  it("短期と長期の間で、損を益から先に差し引く (特別控除はその後)", () => {
    const t = computeTransferIncome([part("short", 500_000, 900_000), part("long", 2_000_000, 1_000_000)]);
    // 短期 −40 万 を長期 +100 万 から差し引いて 長期 60 万 → 特別控除 50 万 → 長期 10 万
    expect(t).toMatchObject({ short: 0, long: 100_000, specialDeduction: 500_000 });
    expect(t).toMatchObject({
      shortNet: -400_000,
      longNet: 1_000_000,
      shortAfterOffset: 0,
      longAfterOffset: 600_000,
      shortDeduction: 0,
      longDeduction: 500_000,
    });
    // 申告書の「総合譲渡・一時」は 短期 + 長期 × 1/2
    expect(transferForReturn(3_000_000, t)).toEqual({ short: 0, long: 100_000, income: 50_000 });
  });

  it("譲渡費用 (売るためにかかった費用) は、取得費と同じく収入から差し引く", () => {
    const t = computeTransferIncome([{ ...part("short", 1_600_000, 1_000_000), expense: 50_000 }]);
    expect(t).toMatchObject({ shortExpense: 50_000, shortNet: 550_000, specialDeduction: 500_000, short: 50_000 });
    // 収入も取得費も無く、費用だけがある資産 (廃車の手数料など) も数える
    expect(computeTransferIncome([{ ...part("long", 0, 0), expense: 30_000 }])).toMatchObject({ longNet: -30_000, long: -30_000 });
  });

  describe("家事で使っていた割合の分 (生活に通常必要でない資産。所得税法 69 条 2 項)", () => {
    const privatePart = (term: "short" | "long", revenue: number, cost: number): TransferPart => ({
      ...part(term, revenue, cost, "車 (架空) (家事の分)"),
      privateUse: true,
    });

    it("家事の分の益は、そのまま譲渡所得に入る", () => {
      const t = computeTransferIncome([part("long", 1_000_000, 700_000), privatePart("long", 600_000, 200_000)]);
      expect(t).toMatchObject({ longNet: 700_000, longDisallowed: 0, specialDeduction: 500_000, long: 200_000 });
    });

    it("家事の分の損は、ほかの譲渡の益からは差し引ける", () => {
      const t = computeTransferIncome([part("long", 1_000_000, 700_000), privatePart("long", 400_000, 500_000)]);
      // 事業の分 +30 万・家事の分 −10 万 → 20 万 → 特別控除で 0
      expect(t).toMatchObject({ longNet: 200_000, longDisallowed: 0, specialDeduction: 200_000, long: 0 });
    });

    it("益から引き切れない家事の分の損は、無かったものとする (事業や給与の所得からは差し引けない)", () => {
      const t = computeTransferIncome([part("long", 1_000_000, 700_000), privatePart("long", 400_000, 900_000)]);
      // 事業の分 +30 万・家事の分 −50 万 → 引き切れない 20 万は無かったもの
      expect(t).toMatchObject({ longDisallowed: 200_000, longNet: 0, long: 0, specialDeduction: 0 });
      expect(combineWithTransfer(1_000_000, t).total).toBe(1_000_000);
    });

    it("事業の分にも損がある時は、事業の分の損だけを経常所得から差し引く", () => {
      const t = computeTransferIncome([part("short", 500_000, 550_000), privatePart("short", 100_000, 400_000)]);
      expect(t).toMatchObject({ shortDisallowed: 300_000, shortNet: -50_000, short: -50_000 });
      expect(combineWithTransfer(1_000_000, t).total).toBe(950_000);
    });

    it("家事の分の損が短期・益が長期にある時も、認められる損は事業の分だけ", () => {
      const t = computeTransferIncome([
        part("short", 500_000, 550_000),
        privatePart("short", 100_000, 400_000),
        privatePart("long", 300_000, 200_000),
      ]);
      // 事業 −5 万 / 家事 短期 −30 万・長期 +10 万 (合わせて −20 万) → 無かったものにするのは 20 万
      expect(t).toMatchObject({ shortDisallowed: 200_000, shortNet: -150_000, longNet: 100_000, short: -50_000, long: 0 });
    });
  });

  it("申告書第一表の総合譲渡の欄 (国税庁「損益の通算の計算書」の転記)", () => {
    expect(transferForReturn(1_000_000, null)).toEqual({ short: 0, long: 0, income: 0 });
    // 譲渡も経常所得も黒字: そのまま (長期は 1/2)
    expect(transferForReturn(1_000_000, { short: 200_000, long: 400_000 })).toEqual({
      short: 200_000,
      long: 400_000,
      income: 400_000,
    });
    // 経常所得が赤字: 短期 → 長期の順に差し引いた後の額を書く
    expect(transferForReturn(-300_000, { short: 200_000, long: 400_000 })).toEqual({
      short: 0,
      long: 300_000,
      income: 150_000,
    });
    // 譲渡が全体で赤字: 経常所得と通算する前の額のまま (1/2 にしない)
    expect(transferForReturn(1_000_000, { short: -400_000, long: 0 })).toEqual({
      short: -400_000,
      long: 0,
      income: -400_000,
    });
    expect(transferForReturn(-500_000, { short: 0, long: -100_000 })).toEqual({ short: 0, long: -100_000, income: -100_000 });
  });

  it("損益通算: 経常所得の赤字は短期 → 長期の順に。譲渡の赤字は経常所得から。長期は通算の後に 1/2", () => {
    expect(combineWithTransfer(-300_000, { short: 200_000, long: 400_000 })).toEqual({
      total: 150_000,
      ordinary: 0,
      short: 0,
      long: 300_000,
    });
    expect(combineWithTransfer(1_000_000, { short: -400_000, long: 0 })).toEqual({
      total: 600_000,
      ordinary: 600_000,
      short: 0,
      long: 0,
    });
    expect(combineWithTransfer(1_000_000, null)).toEqual({ total: 1_000_000, ordinary: 1_000_000, short: 0, long: 0 });
    expect(combineWithTransfer(-500_000, { short: 0, long: -100_000 })).toMatchObject({ total: -600_000 });
  });

  it("保存した明細を読む (壊れた値は null)", () => {
    const t = computeTransferIncome([part("long", 2_000_000, 1_000_000)]);
    expect(parseTransferDetail(JSON.stringify(t))).toEqual(t);
    expect(parseTransferDetail("{")).toBeNull();
    expect(parseTransferDetail(null)).toBeNull();
  });

  it("譲渡費用の欄が無かった頃に保存した明細は、内訳から計算し直す", () => {
    const parts = [part("short", 500_000, 900_000), part("long", 2_000_000, 1_000_000)];
    const old = JSON.stringify({
      parts,
      shortRevenue: 500_000,
      shortCost: 900_000,
      longRevenue: 2_000_000,
      longCost: 1_000_000,
      specialDeduction: 500_000,
      short: 0,
      long: 100_000,
    });
    expect(parseTransferDetail(old)).toEqual(computeTransferIncome(parts));
    // 内訳が無くても、保存された収入・取得費から同じ額になる
    const withoutParts = JSON.stringify({ ...JSON.parse(old), parts: [] });
    expect(parseTransferDetail(withoutParts)).toMatchObject({
      shortNet: -400_000,
      longAfterOffset: 600_000,
      longDeduction: 500_000,
      short: 0,
      long: 100_000,
    });
  });
});

describe("確定申告の計算に入れる", () => {
  it("事業所得 + 総合譲渡 (長期は 1/2) で合計所得・基礎控除・税額を決め、保存する列にも入れる", () => {
    const base = input({ revenue: 5_000_000, expense: 2_000_000 });
    const without = computeIncomeTaxReturn(base);
    const withTransfer = computeIncomeTaxReturn({
      ...base,
      transfers: [part("long", 2_500_000, 1_000_000)],
    });
    // 長期 150 万 − 特別控除 50 万 = 100 万 → 総所得には 50 万
    expect(withTransfer.transfer).toMatchObject({ long: 1_000_000, specialDeduction: 500_000 });
    expect(withTransfer.transferIncome).toBe(500_000);
    expect(withTransfer.grossIncome).toBe(without.grossIncome + 500_000);
    expect(withTransfer.totalIncome).toBe(without.totalIncome + 500_000);
    expect(withTransfer.taxableIncome).toBe(without.taxableIncome + 500_000);
    expect(withTransfer.info.some((s) => s.includes("譲渡所得"))).toBe(true);

    const cols = taxReturnColumns(base, withTransfer);
    expect(cols.transfer_income).toBe(500_000);
    expect(parseTransferDetail(cols.transfer_detail)).toMatchObject({ long: 1_000_000 });
    expect(taxReturnColumns(base, without)).toMatchObject({ transfer_income: 0, transfer_detail: null });
  });

  it("事業の赤字は譲渡益 (総合課税) と通算する。土地・建物 (分離課税) の益とは通算しない", () => {
    const r = computeIncomeTaxReturn(
      input({
        revenue: 1_000_000,
        expense: 1_800_000,
        transfers: [part("short", 1_500_000, 500_000)],
        separateTransfers: [
          {
            id: "land-1",
            name: "資材置き場 (架空)",
            assetKind: "土地",
            land: true,
            term: "long",
            acquiredAt: "2015-04-01",
            disposedAt: "2026-06-30",
            revenue: 3_000_000,
            cost: 2_400_000,
            expense: 100_000,
            gain: 500_000,
          },
        ],
      }),
    );
    // 事業 −80 万 + 短期 (100 万 − 50 万) = −30 万
    expect(r.grossIncome).toBe(-300_000);
    // 合計所得金額 = 総合課税 0 (赤字は土地の益から引けない) + 土地の益 50 万
    expect(r.totalIncome).toBe(500_000);
    expect(r.netLoss).toBe(300_000);
    // 申告書の「総合譲渡・一時」(⑪) は、事業の赤字を差し引いた後 (0)
    expect(r.transferIncome).toBe(0);
    // 土地の益 50 万は、所得控除 (基礎控除 104 万) で 0 になる
    expect(r.separateTax).toMatchObject({ deductionLong: 500_000, longTaxable: 0, tax: 0 });
    expect(r.incomeTax).toBe(0);
    expect(r.info.some((s) => s.includes("分離課税"))).toBe(true);
    expect(r.info.some((s) => s.includes("損益通算"))).toBe(true);
  });

  it("譲渡費用と家事の分を入れた時の説明", () => {
    const r = computeIncomeTaxReturn(
      input({
        revenue: 5_000_000,
        expense: 2_000_000,
        transfers: [
          { ...part("long", 1_000_000, 700_000), expense: 40_000 },
          { ...part("long", 400_000, 900_000, "車 (架空) (家事の分)"), privateUse: true, expense: 10_000 },
        ],
      }),
    );
    // 事業の分 +26 万・家事の分 −51 万 → 引き切れない 25 万は無かったもの → 譲渡所得は 0
    expect(r.transfer).toMatchObject({ longExpense: 50_000, longDisallowed: 250_000, long: 0 });
    expect(r.transferIncome).toBe(0);
    const text = r.info.join("\n");
    expect(text).toContain("譲渡費用");
    expect(text).toContain("無かったもの");
  });
});
