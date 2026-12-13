import { describe, it, expect } from "vitest";
import {
  combineWithTransfer,
  computeIncomeTaxReturn,
  computeTransferIncome,
  parseTransferDetail,
  taxReturnColumns,
  transferIncomeForReturn,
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
    // 申告書の「総合譲渡・一時」は 短期 + 長期 × 1/2
    expect(transferIncomeForReturn(t)).toBe(50_000);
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

  it("事業の赤字は譲渡益と通算する。土地・建物は分離課税なので注意だけ", () => {
    const r = computeIncomeTaxReturn(
      input({
        revenue: 1_000_000,
        expense: 1_800_000,
        transfers: [part("short", 1_500_000, 500_000)],
        separateTransfers: ["資材置き場 (架空)"],
      }),
    );
    // 事業 −80 万 + 短期 (100 万 − 50 万) = −30 万
    expect(r.grossIncome).toBe(-300_000);
    expect(r.totalIncome).toBe(0);
    expect(r.notes.some((n) => n.includes("分離課税"))).toBe(true);
  });
});
