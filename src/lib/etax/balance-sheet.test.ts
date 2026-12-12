import { describe, it, expect } from "vitest";
import {
  aggregateBlueReturnData,
  buildBalanceSheet,
  type JournalLike,
} from "@/lib/etax/mapping";
import { computeBlueProfitLoss, type BlueReturnData } from "@/lib/etax/koa210";
import { crossCheckShotoku } from "@/lib/etax/cross-check";
import { DEFAULT_ACCOUNT_DIRECTORY, type AccountDirectory } from "@/lib/accounts";
import type { IncomeReturnData } from "@/lib/etax/koa020";
import type { TaxReturn } from "@/types";

/** 借方・貸方の組で仕訳を書く */
function j(id: string, date: string, ...lines: Array<[string, number, number]>): JournalLike {
  return {
    id,
    date,
    lines: lines.map(([account_code, debit_amount, credit_amount]) => ({ account_code, debit_amount, credit_amount })),
  };
}

/** 期末の貸借が合っていること (資産 + 事業主貸 = 負債 + 事業主借 + 元入金 + 控除前の所得) */
function expectBalanced(bs: ReturnType<typeof buildBalanceSheet>["bs"]) {
  expect(bs.shisan_goukei_kimatsu ?? 0).toBe(bs.fusai_goukei_kimatsu ?? 0);
  expect(bs.shisan_goukei_kishu ?? 0).toBe(bs.fusai_goukei_kishu ?? 0);
}

// 2025 年に始めた事業 (1 月 1 日に開始残高を入力) と、その次の年
const BOOKS: JournalLike[] = [
  j("open-2025", "2025-01-01", ["110", 1_000_000, 0], ["300", 0, 1_000_000]),
  j("sale-2025", "2025-06-10", ["110", 2_000_000, 0], ["400", 0, 2_000_000]),
  j("cost-2025", "2025-07-10", ["610", 300_000, 0], ["110", 0, 300_000]),
  j("draw-2025", "2025-08-10", ["190", 200_000, 0], ["110", 0, 200_000]),
  j("invest-2025", "2025-09-10", ["100", 50_000, 0], ["290", 0, 50_000]),
  j("sale-2026", "2026-03-10", ["120", 500_000, 0], ["400", 0, 500_000]),
  j("card-2026", "2026-03-20", ["605", 100_000, 0], ["210", 0, 100_000]),
  j("settle-2026", "2026-04-27", ["210", 100_000, 0], ["110", 0, 100_000]),
  j("draw-2026", "2026-05-10", ["190", 30_000, 0], ["110", 0, 30_000]),
  // 次の年の仕訳は入れない
  j("next-year", "2027-01-05", ["610", 9_999, 0], ["110", 0, 9_999]),
];

describe("貸借対照表 — 資産と負債・資本の合計が合う", () => {
  it("開始残高を入れた最初の年: 元入金は開始残高、事業主貸・借と所得は期末だけ", () => {
    const r = buildBalanceSheet(2025, BOOKS);
    const bs = r.bs;
    expect(r.openingJournalIds).toEqual(["open-2025"]);
    // 期首 = 1 月 1 日の開始残高
    expect(bs.sonota_yokin_kishu).toBe(1_000_000);
    expect(bs.motoire_kishu).toBe(1_000_000);
    expect(bs.motoire_kimatsu).toBe(1_000_000);
    // 期末
    expect(bs.sonota_yokin_kimatsu).toBe(2_500_000);
    expect(bs.genkin_kimatsu).toBe(50_000);
    expect(bs.jigyonushi_kashi_kimatsu).toBe(200_000);
    expect(bs.jigyonushi_kari_kimatsu).toBe(50_000);
    expect(bs.aoiro_mae_shotoku_kimatsu).toBe(1_700_000);
    expect(r.ledgerProfit).toBe(1_700_000);
    expect(bs.shisan_goukei_kimatsu).toBe(2_750_000);
    expectBalanced(bs);
  });

  it("次の年: 前の年の所得・事業主貸・事業主借は元入金に入り、期首は前の年の期末と同じ", () => {
    const r = buildBalanceSheet(2026, BOOKS);
    const bs = r.bs;
    expect(r.openingJournalIds).toEqual([]);
    // 元入金 = 1,000,000 + 所得 1,700,000 + 事業主借 50,000 − 事業主貸 200,000
    expect(bs.motoire_kishu).toBe(2_550_000);
    expect(bs.motoire_kimatsu).toBe(2_550_000);
    expect(bs.sonota_yokin_kishu).toBe(2_500_000);
    expect(bs.genkin_kishu).toBe(50_000);
    expect(bs.jigyonushi_kashi_kimatsu).toBe(30_000);
    expect(bs.jigyonushi_kari_kimatsu).toBeUndefined();
    expect(bs.urikake_kimatsu).toBe(500_000);
    expect(bs.miharaikin_kimatsu).toBeUndefined(); // カードの利用と引き落としで 0
    expect(bs.sonota_yokin_kimatsu).toBe(2_370_000); // 2027 年の仕訳は入らない
    expect(bs.aoiro_mae_shotoku_kimatsu).toBe(400_000);
    expect(bs.shisan_goukei_kimatsu).toBe(2_950_000);
    expectBalanced(bs);
  });

  it("仕訳を始める前の年 (何も無い) は、日付だけ", () => {
    const r = buildBalanceSheet(2024, BOOKS);
    expect(r.bs).toEqual({ kimatsu_date: "2024-12-31" });
  });

  it("損益計算書の所得を渡すと、その額を書く (帳簿の損益と違えば合わない)", () => {
    const same = buildBalanceSheet(2026, BOOKS, { aoiroMae: 400_000 });
    expectBalanced(same.bs);
    const differ = buildBalanceSheet(2026, BOOKS, { aoiroMae: 350_000 });
    expect(differ.bs.aoiro_mae_shotoku_kimatsu).toBe(350_000);
    expect(differ.ledgerProfit).toBe(400_000);
    expect((differ.bs.shisan_goukei_kimatsu ?? 0) - (differ.bs.fusai_goukei_kimatsu ?? 0)).toBe(50_000);
  });

  it("領収書だけを現金払いで付けた帳簿: 現金がマイナスになり、所得もマイナス (合計は合う)", () => {
    const r = buildBalanceSheet(2026, [
      j("r1", "2026-02-01", ["610", 3_300, 0], ["100", 0, 3_300]),
      j("r2", "2026-02-02", ["604", 1_200, 0], ["100", 0, 1_200]),
    ]);
    expect(r.bs.genkin_kimatsu).toBe(-4_500);
    expect(r.bs.aoiro_mae_shotoku_kimatsu).toBe(-4_500);
    expectBalanced(r.bs);
    expect(r.negatives).toEqual([{ code: "100", name: "現金", when: "kimatsu", amount: -4_500 }]);
  });
});

describe("貸借対照表 — 元入金を動かす仕訳", () => {
  it("その年の 1 月 1 日の開始残高 (資産・負債と元入金だけの仕訳) は期首に入れる", () => {
    const r = buildBalanceSheet(2026, [
      j("open", "2026-01-01", ["110", 800_000, 0], ["162", 2_000_000, 0], ["241", 0, 1_500_000], ["300", 0, 1_300_000]),
      j("sale", "2026-01-01", ["110", 10_000, 0], ["400", 0, 10_000]), // 同じ日の売上は期首に入れない
    ]);
    expect(r.openingJournalIds).toEqual(["open"]);
    expect(r.bs.sonota_yokin_kishu).toBe(800_000);
    expect(r.bs.sonota_yokin_kimatsu).toBe(810_000);
    expect(r.bs.sharyo_kishu).toBe(2_000_000);
    expect(r.bs.kariirekin_kishu).toBe(1_500_000);
    expect(r.bs.motoire_kishu).toBe(1_300_000);
    expect(r.bs.aoiro_mae_shotoku_kimatsu).toBe(10_000);
    expectBalanced(r.bs);
  });

  it("年の途中で元入金を動かした分は、事業主借・事業主貸として書く", () => {
    const r = buildBalanceSheet(2026, [
      j("in", "2026-05-01", ["110", 300_000, 0], ["300", 0, 300_000]),
      j("out", "2026-09-01", ["300", 50_000, 0], ["110", 0, 50_000]),
    ]);
    expect(r.capitalMovedInYear).toBe(250_000);
    expect(r.bs.jigyonushi_kari_kimatsu).toBe(250_000);
    expect(r.bs.jigyonushi_kashi_kimatsu).toBeUndefined();
    expect(r.bs.motoire_kishu).toBeUndefined();
    expectBalanced(r.bs);
  });
});

describe("貸借対照表 — 専用の欄が無い科目は追加科目の行に", () => {
  it("仮払金・ソフトウェア・未払消費税・DB の科目を、科目名で書く", () => {
    const accounts: AccountDirectory = new Map([
      ...DEFAULT_ACCOUNT_DIRECTORY,
      ["A901", { name: "敷金", category: "asset" as const }],
    ]);
    const r = buildBalanceSheet(
      2026,
      [
        j("a", "2025-12-01", ["A901", 200_000, 0], ["110", 0, 200_000]),
        j("b", "2026-02-01", ["150", 30_000, 0], ["165", 120_000, 0], ["100", 0, 150_000]),
        j("c", "2026-12-31", ["601", 0, 0], ["212", 0, 45_000], ["601", 45_000, 0]),
      ],
      { accounts },
    );
    expect(r.bs.extra_assets).toEqual([
      { name: "仮払金", kimatsu: 30_000 },
      { name: "ソフトウェア", kimatsu: 120_000 },
      { name: "敷金", kishu: 200_000, kimatsu: 200_000 },
    ]);
    expect(r.bs.extra_liabilities).toEqual([{ name: "未払消費税", kimatsu: 45_000 }]);
    expectBalanced(r.bs);
  });

  it("8 科目以上ある時は、7 行目を「その他」にまとめる", () => {
    const codes = ["A1", "A2", "A3", "A4", "A5", "A6", "A7", "A8", "A9"];
    const accounts: AccountDirectory = new Map([
      ...DEFAULT_ACCOUNT_DIRECTORY,
      ...codes.map((c, i) => [c, { name: `資産${i + 1}`, category: "asset" as const }] as const),
    ]);
    const r = buildBalanceSheet(
      2026,
      codes.map((c, i) => j(c, "2026-03-01", [c, (i + 1) * 1000, 0], ["290", 0, (i + 1) * 1000])),
      { accounts },
    );
    expect(r.bs.extra_assets).toHaveLength(7);
    expect(r.bs.extra_assets?.[6]).toEqual({ name: "その他", kimatsu: 7000 + 8000 + 9000 });
    expect(r.mergedExtra).toEqual(["資産7", "資産8", "資産9"]);
    expectBalanced(r.bs);
  });

  it("科目表に無い科目 (999) は入れられず、合計が合わない", () => {
    const r = buildBalanceSheet(2026, [j("x", "2026-03-01", ["999", 5_000, 0], ["110", 0, 5_000])]);
    expect(r.unplaced).toEqual([{ code: "999", kishu: 0, kimatsu: 5_000 }]);
    expect((r.bs.fusai_goukei_kimatsu ?? 0) - (r.bs.shisan_goukei_kimatsu ?? 0)).toBe(5_000);
  });
});

describe("青色申告決算書 — 商品の棚卸高", () => {
  const tr = { year: 2026, blue_special_deduction: 650_000 } as TaxReturn;
  it("期首・期末の商品棚卸高は別の欄に書き、仕入金額・月別の仕入に混ぜない", () => {
    const journals = [
      j("open-inv", "2026-01-01", ["500", 120_000, 0], ["140", 0, 120_000]),
      j("buy", "2026-04-15", ["501", 900_000, 0], ["110", 0, 900_000]),
      j("sell", "2026-05-15", ["110", 1_500_000, 0], ["400", 0, 1_500_000]),
      j("close-inv", "2026-12-31", ["140", 150_000, 0], ["502", 0, 150_000]),
    ];
    const blue = aggregateBlueReturnData(tr, journals);
    expect(blue.kishu_tanaoroshi).toBe(120_000);
    expect(blue.shiire).toBe(900_000);
    expect(blue.kimatsu_tanaoroshi).toBe(150_000);
    expect(blue.monthly?.[3]?.cost).toBe(900_000);
    expect(blue.monthly?.[0]?.cost).toBe(0);
    expect(blue.monthly?.[11]?.cost).toBe(0);
    const pl = computeBlueProfitLoss(blue);
    expect(pl.sashihiki_genka).toBe(870_000);
    expect(pl.aoiro_mae).toBe(630_000);
    // 帳簿の損益と同じ (貸借対照表が合う)
    const r = buildBalanceSheet(2026, journals, { aoiroMae: pl.aoiro_mae });
    expect(r.ledgerProfit).toBe(630_000);
    expectBalanced(r.bs);
  });
});

describe("e-Tax の辻褄 — 貸借対照表と減価償却", () => {
  const income: IncomeReturnData = { eigyo_income: 0, eigyo_shotoku: 0 } as IncomeReturnData;
  const blueOf = (extra: Partial<BlueReturnData> = {}): BlueReturnData =>
    ({ uriage: 0, aoiro_tokubetsu_kojo: 0, ...extra }) as BlueReturnData;

  it("合っている時は何も言わない", () => {
    const journals = [j("s", "2026-03-01", ["110", 0, 0])];
    const agg = buildBalanceSheet(2026, journals, { aoiroMae: 0 });
    expect(crossCheckShotoku(income, blueOf({ bs: agg.bs }), { balanceSheet: agg })).toEqual([]);
  });

  it("合わない時は差額と原因 (科目表に無い科目) を出す", () => {
    const agg = buildBalanceSheet(2026, [j("x", "2026-03-01", ["999", 5_000, 0], ["110", 0, 5_000])], {
      aoiroMae: 0,
    });
    const issues = crossCheckShotoku(income, blueOf({ bs: agg.bs }), { balanceSheet: agg });
    expect(issues.some((m) => m.includes("5,000 円 合いません") && m.includes("999"))).toBe(true);
  });

  it("現金・未払金のマイナスには、支払元を見直す案内を出す", () => {
    const agg = buildBalanceSheet(
      2026,
      [
        j("r", "2026-02-01", ["610", 3_300, 0], ["100", 0, 3_300]),
        j("settle", "2026-02-27", ["210", 8_000, 0], ["110", 0, 8_000]),
      ],
      { aoiroMae: -3_300 },
    );
    const issues = crossCheckShotoku(income, blueOf({ bs: agg.bs }), { balanceSheet: agg });
    expect(issues.find((m) => m.includes("期末の現金"))).toContain("帳簿の見直し → 支払元");
    expect(issues.find((m) => m.includes("期末の未払金"))).toContain("未払金");
    expect(issues.find((m) => m.includes("普通預金"))).toBeDefined();
  });

  it("減価償却費の計算の合計と、損益計算書の減価償却費が違えば知らせる", () => {
    const item = { name: "PC", expense_amount: 100_000 } as NonNullable<BlueReturnData["depreciation"]>[number];
    const withLoss = { ...income, eigyo_shotoku: -100_000 };
    expect(crossCheckShotoku(withLoss, blueOf({ depreciation: [item], genka_shokyaku: 100_000 }))).toEqual([]);
    const issues = crossCheckShotoku(income, blueOf({ depreciation: [item] }));
    expect(issues[0]).toContain("減価償却費の計算");
  });
});

describe("貸借対照表 — XML の追加科目", () => {
  it("科目名は 10 文字までに切り、7 行までを決算書の空欄に書く", async () => {
    const { buildKOA210Part } = await import("@/lib/etax/koa210");
    const { renderNode } = await import("@/lib/etax/xml-builder");
    const { fixtureContext } = await import("@/lib/etax/xsd-fixtures");
    const rows = Array.from({ length: 8 }, (_, i) => ({ name: `${i + 1}番目のとても長い科目の名前`, kimatsu: (i + 1) * 100 }));
    const xml = renderNode(
      buildKOA210Part(fixtureContext(), {
        uriage: 0,
        bs: { kimatsu_date: "2026-12-31", extra_assets: rows, extra_liabilities: rows.slice(0, 2) },
      } as BlueReturnData),
    );
    expect(xml.match(/<AMG00025>/g)).toHaveLength(7);
    expect(xml).toContain("<AMG00030>1番目のとても長い科</AMG00030>");
    expect(xml).not.toContain("8番目");
    expect(xml.match(/<AMG00465>/g)).toHaveLength(2);
    // 負債の追加科目は「科目」(AMG00460) の中、資産の追加科目は期首・期末の前
    expect(xml.indexOf("<AMG00460>")).toBeLessThan(xml.indexOf("<AMG00465>"));
    expect(xml.indexOf("<AMG00025>")).toBeLessThan(xml.indexOf("<AMG00240>"));
  });
});
