import { describe, expect, it } from "vitest";
import { buildKOC020Part, transferStatements } from "./koc020";
import { renderNode } from "./xml-builder";
import { TAXPAYER_MINIMAL, fixtureContext } from "./xsd-fixtures";
import { computeTransferIncome, type TransferPart } from "@/lib/income-tax-return";

const part = (over: Partial<TransferPart> & Pick<TransferPart, "name" | "term" | "revenue" | "cost">): TransferPart => ({
  disposedAt: "2025-06-15",
  acquiredAt: "2022-01-10",
  ...over,
});

describe("transferStatements (譲渡所得の計算 → 資産ごとの内訳書)", () => {
  it("譲渡が無ければ空", () => {
    expect(transferStatements(null)).toEqual([]);
    expect(transferStatements(computeTransferIncome([]))).toEqual([]);
  });

  it("特別控除 50 万円は、短期の益から先に割り当てる", () => {
    const t = computeTransferIncome([
      part({ name: "前の車 (架空)", term: "short", revenue: 2_000_000, cost: 997_200, acquisitionCost: 1_800_000, assetKind: "車両運搬具", buyer: "架空モータース" }),
      part({ name: "印刷機 (架空)", term: "long", revenue: 300_000, cost: 1, acquiredAt: "2019-04-01", disposedAt: "2025-09-01" }),
    ]);
    expect(t).toMatchObject({ shortDeduction: 500_000, longDeduction: 0, short: 502_800, long: 299_999 });
    expect(transferStatements(t)).toEqual([
      {
        name: "前の車 (架空)",
        term: "short",
        revenue: 2_000_000,
        cost: 997_200,
        expense: 0,
        specialDeduction: 500_000,
        usage: "事業用",
        assetKind: "車両運搬具",
        disposedAt: "2025-06-15",
        acquiredAt: "2022-01-10",
        buyer: "架空モータース",
        acquisitionCost: 1_800_000,
      },
      {
        name: "印刷機 (架空)",
        term: "long",
        revenue: 300_000,
        cost: 1,
        expense: 0,
        specialDeduction: 0,
        usage: "事業用",
        disposedAt: "2025-09-01",
        acquiredAt: "2019-04-01",
      },
    ]);
  });

  it("短期の益が 50 万円に満たない時は、残りを長期の益に割り当てる", () => {
    const t = computeTransferIncome([
      part({ name: "機械 A (架空)", term: "short", revenue: 500_000, cost: 300_000 }),
      part({ name: "機械 B (架空)", term: "long", revenue: 1_200_000, cost: 200_000, acquiredAt: "2018-04-01" }),
    ]);
    const s = transferStatements(t);
    // 短期 200,000 / 長期 300,000 (合計 500,000)
    expect(s.map((x) => [x.name, x.specialDeduction])).toEqual([
      ["機械 A (架空)", 200_000],
      ["機械 B (架空)", 300_000],
    ]);
  });

  it("同じ区分に益と損がある時は、差し引いた後の控除額を、益のある資産に割り当てる", () => {
    const t = computeTransferIncome([
      part({ name: "機械 C (架空)", term: "short", revenue: 100_000, cost: 600_000 }), // 損 500,000
      part({ name: "機械 D (架空)", term: "short", revenue: 1_000_000, cost: 200_000 }), // 益 800,000
    ]);
    // 短期の差引 300,000 → 特別控除 300,000 → 所得 0
    expect(t).toMatchObject({ shortNet: 300_000, shortDeduction: 300_000, short: 0 });
    const s = transferStatements(t);
    expect(s.map((x) => [x.name, x.specialDeduction])).toEqual([
      ["機械 C (架空)", 0],
      ["機械 D (架空)", 300_000],
    ]);
    // 内訳書の譲渡所得金額 (差引金額 − 特別控除額) の合計 = 申告書の短期の所得
    expect(s.reduce((a, x) => a + (x.revenue - x.cost - x.expense - x.specialDeduction), 0)).toBe(0);
  });

  it("同じ資産の事業の分と家事の分は 1 枚にまとめる (名前の印を外す・金額を足す)", () => {
    const t = computeTransferIncome([
      part({ name: "共用の車 (架空)", term: "short", revenue: 1_200_000, cost: 600_000, expense: 30_000, acquisitionCost: 1_800_000, buyer: "架空モータース" }),
      part({ name: "共用の車 (架空) (家事の分)", term: "short", revenue: 800_000, cost: 500_000, expense: 20_000, acquisitionCost: 1_200_000, privateUse: true }),
    ]);
    const s = transferStatements(t);
    expect(s).toHaveLength(1);
    expect(s[0]).toMatchObject({
      name: "共用の車 (架空)",
      usage: "事業用・家事用",
      revenue: 2_000_000,
      cost: 1_100_000,
      expense: 50_000,
      acquisitionCost: 3_000_000,
      buyer: "架空モータース",
      // 差引 850,000 → 特別控除 500,000
      specialDeduction: 500_000,
    });
  });

  it("購入価額が片方の分にしか無い時は、購入価額を書かない", () => {
    const t = computeTransferIncome([
      part({ name: "共用の車 (架空)", term: "long", revenue: 600_000, cost: 100_000, acquisitionCost: 1_800_000 }),
      part({ name: "共用の車 (架空) (家事の分)", term: "long", revenue: 400_000, cost: 90_000, privateUse: true }),
    ]);
    expect(transferStatements(t)[0].acquisitionCost).toBeUndefined();
  });
});

describe("buildKOC020Part (譲渡所得の内訳書【総合譲渡用】)", () => {
  const ctx = fixtureContext(TAXPAYER_MINIMAL);

  it("短期: ① 譲渡価額・② 取得費 (購入価額 − 償却費相当額)・③ 譲渡費用・A〜E を書く", () => {
    const xml = renderNode(
      buildKOC020Part(ctx, {
        name: "前の車 (架空)",
        assetKind: "車両運搬具",
        usage: "事業用",
        buyer: "架空モータース",
        disposedAt: "2025-06-15",
        acquiredAt: "2022-01-10",
        term: "short",
        revenue: 2_000_000,
        acquisitionCost: 1_800_000,
        cost: 997_200,
        expense: 30_000,
        specialDeduction: 500_000,
      }),
    );
    expect(xml).toContain('<KOC020 VR="8.0" id="KOC020-1"');
    expect(xml).toContain('<KOC020-1 page="1">');
    expect(xml).toContain("<EBD00020>前の車 (架空)</EBD00020><EBD00030>車両運搬具</EBD00030><EBD00040>事業用</EBD00040>");
    // 引き渡した日 2025-06-15 = 令和 7 年 / 取得した日 2022-01-10 = 令和 4 年
    expect(xml).toContain("<EBD00150><gen:era>5</gen:era><gen:yy>7</gen:yy><gen:mm>6</gen:mm><gen:dd>15</gen:dd></EBD00150>");
    expect(xml).toContain("<EBE00060><gen:era>5</gen:era><gen:yy>4</gen:yy><gen:mm>1</gen:mm><gen:dd>10</gen:dd></EBE00060>");
    expect(xml).toContain("<EBD00400>2000000</EBD00400>");
    // 償却費相当額 = 1,800,000 − 997,200 = 802,800
    expect(xml).toContain("<EBE00210>1800000</EBE00210><EBE00220>802800</EBE00220><EBE00230><EBE00250>997200</EBE00250></EBE00230>");
    expect(xml).toContain("<EBF00080>30000</EBF00080>");
    // A 2,000,000 / B 997,200 + 30,000 = 1,027,200 / C 972,800 / D 500,000 / E 472,800
    expect(xml).toContain(
      "<EBG00010><EBG00090><EBG00100>2000000</EBG00100><EBG00110><EBG00130>1027200</EBG00130></EBG00110>" +
        "<EBG00140>972800</EBG00140><EBG00150>500000</EBG00150><EBG00160>472800</EBG00160></EBG00090></EBG00010>",
    );
    expect(xml).not.toContain("<EBG00200>");
  });

  it("長期の損: 差引金額はマイナスのまま・特別控除は書かない・譲渡費用が無ければ ③ の欄を出さない", () => {
    const xml = renderNode(
      buildKOC020Part(
        ctx,
        { name: "印刷機 (架空)", term: "long", revenue: 100_000, cost: 400_000, expense: 0, specialDeduction: 500_000 },
        2,
      ),
    );
    expect(xml).toContain('id="KOC020-2"');
    expect(xml).not.toContain("<EBF00000>");
    expect(xml).not.toContain("<EBE00210>");
    expect(xml).toContain(
      "<EBG00200><EBG00280><EBG00290>100000</EBG00290><EBG00300><EBG00320>400000</EBG00320></EBG00300>" +
        "<EBG00330>-300000</EBG00330><EBG00350>-300000</EBG00350></EBG00280></EBG00200>",
    );
    expect(xml).not.toContain("<EBG00010>");
  });

  it("購入価額が取得費より小さい時は、購入価額と償却費相当額を書かない (マイナスの償却費を書かない)", () => {
    const xml = renderNode(
      buildKOC020Part(ctx, {
        name: "機械 (架空)",
        term: "short",
        revenue: 500_000,
        acquisitionCost: 100_000,
        cost: 300_000,
        expense: 0,
        specialDeduction: 0,
      }),
    );
    expect(xml).not.toContain("<EBE00210>");
    expect(xml).not.toContain("<EBE00220>");
    expect(xml).toContain("<EBE00250>300000</EBE00250>");
  });
});
