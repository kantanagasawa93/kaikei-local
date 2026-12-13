/**
 * ビルダーの出力を、国税庁の XML スキーマ (XSD) に xmllint で通す。
 *
 * XSD は specs/etax/ (git 管理外・この Mac にだけある) に置く。無い環境 (CI) では、この検査は skip になる
 * (通ったことにはしない)。
 *
 * 様式を単体で通す方法:
 *   様式の XSD (KOA020-023.xsd など) は group を定義するだけで、ルート要素を持たない。ルート要素 (DATA) と、
 *   IT 部が必要とする型 (TETSUZUKItype など) を定義しているのは、手続きの XSD (RKO0010-250.xsd など) だけ。
 *   そこで「IT 部 + その様式だけ」を入れた文書を作り、手続きの XSD に通す (様式はどれも省略できるので、
 *   1 つだけでも文書として成り立つ)。IT 部への参照 (IDREF) も、本物の IT 部に対して確かめられる。
 *
 * 通ることの意味:
 *   XSD に通るのは必要条件で、e-Tax が受け付けることの証明ではない (金額どうしの検算や、様式の組み合わせは
 *   XSD では確かめられない)。e-Tax での読み込みは、利用者が実際に試して確かめる。
 *
 * 調べる時: ETAX_XSD_DUMP=<フォルダ> を付けて実行すると、検査した XML をそのフォルダに書き出す。
 */

import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { NAMESPACES, PROCEDURE_CODES, FORM_VERSIONS } from "./codes";
import { wrapInEnvelope } from "./envelope";
import { buildItSection } from "./it-section";
import { buildKOA020Part, type IncomeReturnData } from "./koa020";
import { buildKOA210Part, computeBlueProfitLoss, type BlueReturnData } from "./koa210";
import { crossCheckShotoku } from "./cross-check";
import { buildShotokuShinkokuXtx } from "./rko0010";
import { buildKOB210Part } from "./kob210";
import { buildConsumptionTaxStandardXtx } from "./rsh0010";
import { buildConsumptionTaxSimplifiedXtx } from "./rsh0030";
import {
  aggregateBalanceSheet,
  aggregateBlueReturnData,
  consumptionResultToSimplifiedData,
  consumptionResultToSpecialData,
  consumptionResultToStandardData,
  fixedAssetsToDepreciationItems,
  fixedAssetsToSubsidyStatements,
  applyWithholdingSlips,
  taxReturnToIncomeReturnData,
  withholdingSlipsToIncomeDetails,
} from "./mapping";
import { computeIncomeTaxReturn } from "@/lib/income-tax-return";
import { transferPartsForYear } from "@/lib/fixed-assets";
import type { FixedAsset, FixedAssetDepreciation } from "@/types";
import { SIMPLIFIED_BUSINESS_TYPES, computeConsumptionTax } from "@/lib/consumption-tax";
import type { EtaxContext } from "./types";
import type { XmlNode } from "./xml-builder";
import {
  APP_ASSET,
  APP_DEPRECIATION,
  APP_JOURNALS,
  APP_RETURN_INPUT,
  APP_SLIP,
  APP_TAX_RETURN,
  appTaxReturn,
  BLUE_FULL,
  BLUE_LOSS,
  BLUE_MANY_ASSETS,
  BLUE_MINIMAL,
  INCOME_FULL,
  INCOME_MANY_ROWS,
  INCOME_MINIMAL,
  INCOME_REFUND,
  SHOHI_SIMPLIFIED,
  SHOHI_SIMPLIFIED_FULL,
  SHOHI_STANDARD,
  SHOHI_STANDARD_FULL,
  SHOHI_STANDARD_REFUND,
  TAXPAYER_FULL,
  TAXPAYER_MINIMAL,
  fixtureContext,
} from "./xsd-fixtures";

const SCHEMA_ROOT = path.resolve(__dirname, "../../../specs/etax/e-tax19/19XMLスキーマ");
const XMLLINT = "/usr/bin/xmllint";
const SCHEMAS = {
  RKO0010: "shotoku/RKO0010-250.xsd",
  RSH0010: "shohi/RSH0010-232.xsd",
  RSH0030: "shohi/RSH0030-232.xsd",
} as const;

const missing = [
  ...Object.values(SCHEMAS)
    .map((rel) => path.join(SCHEMA_ROOT, rel))
    .filter((p) => !fs.existsSync(p)),
  ...(fs.existsSync(XMLLINT) ? [] : [XMLLINT]),
];
const canValidate = missing.length === 0;
if (!canValidate) {
  console.warn(
    `[etax] XSD 適合の検査を skip します (見つからないもの: ${missing.join(", ")})。` +
      "e-Tax の仕様書 (XML スキーマ) を specs/etax/ に置くと実行されます。"
  );
}

const DUMP_DIR = process.env.ETAX_XSD_DUMP;

/** XML を XSD に通し、xmllint が出したエラーの行を返す (通れば空) */
function validate(xml: string, schema: keyof typeof SCHEMAS, label: string): string[] {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "etax-xsd-"));
  const file = path.join(dir, "doc.xml");
  try {
    fs.writeFileSync(file, xml, "utf-8");
    if (DUMP_DIR) {
      fs.mkdirSync(DUMP_DIR, { recursive: true });
      fs.writeFileSync(path.join(DUMP_DIR, `${label.replace(/[\s/\\:()・]+/g, "_")}.xml`), xml, "utf-8");
    }
    const r = spawnSync(XMLLINT, ["--noout", "--schema", path.join(SCHEMA_ROOT, SCHEMAS[schema]), file], {
      encoding: "utf-8",
    });
    if (r.error) throw r.error;
    if (r.status === 0) return [];
    const lines = (r.stderr || "")
      .split("\n")
      .map((l) => l.replace(`${file}:`, "").trim())
      .filter((l) => l && !l.endsWith("fails to validate"));
    // 終了コードが 0 でないのにエラーの行が無い時も、通ったことにしない
    return lines.length > 0 ? lines : [`xmllint が終了コード ${r.status} で終わりました`];
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** IT 部 + 渡した様式だけを入れた、所得税の手続き (RKO0010) の文書 */
function shotokuDocument(ctx: EtaxContext, formParts: XmlNode[]): string {
  return wrapInEnvelope({
    procedureCode: PROCEDURE_CODES.SHOTOKU_SHINKOKU,
    version: FORM_VERSIONS[PROCEDURE_CODES.SHOTOKU_SHINKOKU],
    namespace: NAMESPACES.shotoku,
    ctx,
    itSection: buildItSection(ctx, { procedureCode: PROCEDURE_CODES.SHOTOKU_SHINKOKU }),
    formParts,
  });
}

const incomeCases: Array<[string, IncomeReturnData]> = [
  ["最小 (画面が作る範囲)", INCOME_MINIMAL],
  ["全部の欄", INCOME_FULL],
  ["還付", INCOME_REFUND],
  ["行が多い (次葉)・長い文字・使えない文字", INCOME_MANY_ROWS],
];
const blueCases: Array<[string, BlueReturnData]> = [
  ["最小 (画面が作る範囲)", BLUE_MINIMAL],
  ["全部の欄", BLUE_FULL],
  ["減価償却が 9 行 (次葉)・範囲の外の値", BLUE_MANY_ASSETS],
  ["赤字の年 (青色申告特別控除を引けない)", BLUE_LOSS],
];

describe.skipIf(!canValidate)("e-Tax XSD 適合 (xmllint)", () => {
  describe("IT 部 (general/ITdefinition.xsd)", () => {
    it.each([
      ["必須の項目だけ", TAXPAYER_MINIMAL],
      ["任意の項目も全部", TAXPAYER_FULL],
    ])("%s", (label, taxpayer) => {
      const xml = shotokuDocument(fixtureContext(taxpayer), []);
      expect(validate(xml, "RKO0010", `IT-${label}`)).toEqual([]);
    });
  });

  describe("KOA020 申告書 (shotoku/KOA020-023.xsd)", () => {
    it.each(incomeCases)("%s", (label, income) => {
      const ctx = fixtureContext();
      const xml = shotokuDocument(ctx, [buildKOA020Part(ctx, income)]);
      expect(validate(xml, "RKO0010", `KOA020-${label}`)).toEqual([]);
    });

    it("屋号・職業の無い納税者でも通る (IT 部に無い項目を参照しない)", () => {
      const ctx = fixtureContext(TAXPAYER_MINIMAL);
      const xml = shotokuDocument(ctx, [buildKOA020Part(ctx, INCOME_FULL)]);
      expect(validate(xml, "RKO0010", "KOA020-minimal-taxpayer")).toEqual([]);
    });
  });

  describe("KOA210 青色申告決算書 (shotoku/KOA210-011.xsd)", () => {
    it.each(blueCases)("%s", (label, blue) => {
      const ctx = fixtureContext();
      const xml = shotokuDocument(ctx, [buildKOA210Part(ctx, blue)]);
      expect(validate(xml, "RKO0010", `KOA210-${label}`)).toEqual([]);
    });

    it("屋号・職業の無い納税者でも通る (IT 部に無い項目を参照しない)", () => {
      const ctx = fixtureContext(TAXPAYER_MINIMAL);
      const xml = shotokuDocument(ctx, [buildKOA210Part(ctx, BLUE_FULL)]);
      expect(validate(xml, "RKO0010", "KOA210-minimal-taxpayer")).toEqual([]);
    });
  });

  describe("RKO0010 所得税の申告 (XTX まるごと・shotoku/RKO0010-250.xsd)", () => {
    it("申告書だけ (白色)", () => {
      const xtx = buildShotokuShinkokuXtx(fixtureContext(), {
        income: { ...INCOME_MINIMAL, shinkoku_shurui: "白色", aoiro_tokubetsu_kojo: undefined },
      });
      expect(validate(xtx.xml, "RKO0010", "RKO0010-white")).toEqual([]);
    });

    it("申告書 + 青色申告決算書 (最小)", () => {
      const xtx = buildShotokuShinkokuXtx(fixtureContext(TAXPAYER_MINIMAL), {
        income: INCOME_MINIMAL,
        blue: BLUE_MINIMAL,
      });
      expect(validate(xtx.xml, "RKO0010", "RKO0010-minimal")).toEqual([]);
    });

    it("申告書 + 青色申告決算書 (全部の欄)", () => {
      const xtx = buildShotokuShinkokuXtx(fixtureContext(), { income: INCOME_FULL, blue: BLUE_FULL });
      expect(validate(xtx.xml, "RKO0010", "RKO0010-full")).toEqual([]);
    });

    it("申告書 + 青色申告決算書 + 国庫補助金等の明細書 2 枚 (KOB210 は KOA210 の後ろ)", () => {
      const xtx = buildShotokuShinkokuXtx(fixtureContext(), {
        income: INCOME_FULL,
        blue: BLUE_FULL,
        subsidies: [
          {
            name: "架空の次世代自動車導入補助金",
            grantor: "架空の自動車振興センター",
            purpose: "普通自動車の取得",
            amount: 650_000,
            excluded: 650_000,
            receivedOn: "2025-10-01",
            assetKind: "車両運搬具",
            assetDetail: "普通自動車",
            note: "架空のデータ",
          },
          { name: "架空の市の補助金", amount: 100_000, excluded: 80_000 },
        ],
      });
      expect(xtx.xml.indexOf("<KOB210")).toBeGreaterThan(xtx.xml.indexOf("<KOA210"));
      expect(xtx.xml).toContain('id="KOB210-2"');
      expect(validate(xtx.xml, "RKO0010", "RKO0010-subsidy")).toEqual([]);
    });
  });

  describe("KOB210 国庫補助金等の総収入金額不算入に関する明細書 (shotoku/KOB210-003.xsd)", () => {
    it("長い名前・使えない文字・日付の無い補助金", () => {
      const ctx = fixtureContext(TAXPAYER_MINIMAL);
      const xml = shotokuDocument(ctx, [
        buildKOB210Part(ctx, {
          name: "ｸﾘｰﾝｴﾈﾙｷﾞｰ自動車導入促進補助金".repeat(3),
          grantor: "一般社団法人 架空の自動車振興センター 東京事務所",
          amount: 1_000_000,
          excluded: 1_000_000,
          receivedOn: "2025-13-40",
          assetKind: "車両運搬具",
          assetDetail: "とても長い名前の普通自動車 (事業と家事の共用)",
        }),
      ]);
      expect(validate(xml, "RKO0010", "KOB210-long")).toEqual([]);
    });

    it("交付した者の区分 (BUM00000) と、返還を要しないことが確定した日 (BUJ00020)", () => {
      const ctx = fixtureContext(TAXPAYER_MINIMAL);
      const xml = shotokuDocument(ctx, [
        buildKOB210Part(ctx, {
          name: "架空の次世代自動車導入補助金",
          grantor: "架空の自動車振興センター",
          grantorKind: 3,
          amount: 650_000,
          excluded: 650_000,
          receivedOn: "2025-10-01",
          fixedOn: "2025-12-01",
          assetKind: "車両運搬具",
          assetDetail: "普通自動車",
        }),
      ]);
      expect(xml).toContain("<BUM00000><kubun_CD>3</kubun_CD></BUM00000>");
      // BUM00000 は BUC00000 (補助金等の名称) の後ろ、BUD00000 (交付した者) の前
      expect(xml.indexOf("<BUM00000>")).toBeGreaterThan(xml.indexOf("<BUC00000"));
      expect(xml.indexOf("<BUM00000>")).toBeLessThan(xml.indexOf("<BUD00000"));
      expect(xml).toContain("<BUJ00020>");
      expect(validate(xml, "RKO0010", "KOB210-kind-fixed")).toEqual([]);
    });
  });

  describe("RSH0010 消費税の申告・一般用 (XTX まるごと・shohi/RSH0010-232.xsd)", () => {
    it.each([
      ["第一表の欄だけ", SHOHI_STANDARD],
      ["全部の欄", SHOHI_STANDARD_FULL],
      ["還付", SHOHI_STANDARD_REFUND],
    ])("%s", (label, data) => {
      const xtx = buildConsumptionTaxStandardXtx(fixtureContext(), data);
      expect(validate(xtx.xml, "RSH0010", `RSH0010-${label}`)).toEqual([]);
    });

    it("必須の項目だけの納税者", () => {
      const xtx = buildConsumptionTaxStandardXtx(fixtureContext(TAXPAYER_MINIMAL), SHOHI_STANDARD);
      expect(validate(xtx.xml, "RSH0010", "RSH0010-minimal-taxpayer")).toEqual([]);
    });
  });

  describe("RSH0030 消費税の申告・簡易課税用 (XTX まるごと・shohi/RSH0030-232.xsd)", () => {
    it.each([
      ["第一表の欄だけ", SHOHI_SIMPLIFIED],
      ["全部の欄", SHOHI_SIMPLIFIED_FULL],
    ])("%s", (label, data) => {
      const xtx = buildConsumptionTaxSimplifiedXtx(fixtureContext(), data);
      expect(validate(xtx.xml, "RSH0030", `RSH0030-${label}`)).toEqual([]);
    });

    it("必須の項目だけの納税者", () => {
      const xtx = buildConsumptionTaxSimplifiedXtx(fixtureContext(TAXPAYER_MINIMAL), SHOHI_SIMPLIFIED);
      expect(validate(xtx.xml, "RSH0030", "RSH0030-minimal-taxpayer")).toEqual([]);
    });

    it("事業区分 第 1 種〜第 6 種", () => {
      for (const jigyo_kubun of [1, 2, 3, 4, 5, 6] as const) {
        const xtx = buildConsumptionTaxSimplifiedXtx(fixtureContext(), { ...SHOHI_SIMPLIFIED, jigyo_kubun });
        expect(validate(xtx.xml, "RSH0030", `RSH0030-kubun${jigyo_kubun}`)).toEqual([]);
      }
    });
  });
  // 画面 (etax/page.tsx) と同じ関数を通して作ったものを検査する。上の「全部の欄」は型を手で埋めた値なので、
  // 集計・計算の結果がそのまま入る時の形 (0 円・負の数・省かれる欄) は、こちらでしか確かめられない
  describe("画面と同じ経路で作った XTX", () => {
    const shotokuFromApp = (yoteiNouzei: number, taxReturn = APP_TAX_RETURN) => {
      const income = taxReturnToIncomeReturnData(taxReturn, { yoteiNouzei });
      income.income_details = withholdingSlipsToIncomeDetails([APP_SLIP]);
      const blue = aggregateBlueReturnData(taxReturn, APP_JOURNALS);
      blue.bs = aggregateBalanceSheet(taxReturn.year, APP_JOURNALS, { aoiroMae: computeBlueProfitLoss(blue).aoiro_mae });
      blue.depreciation = fixedAssetsToDepreciationItems([APP_ASSET], [APP_DEPRECIATION], taxReturn.year);
      return buildShotokuShinkokuXtx(fixtureContext(), { income, blue });
    };

    it("所得税: 補助金を受けて買った車 (減価償却の明細は補助金を差し引いた額・明細書を付ける)", () => {
      const taxReturn = APP_TAX_RETURN;
      const car = {
        ...APP_ASSET,
        subsidy_amount: 650_000,
        subsidy_name: "架空の次世代自動車導入補助金",
        subsidy_grantor: "架空の自動車振興センター",
        subsidy_received_on: `${taxReturn.year}-10-01`,
      };
      const income = taxReturnToIncomeReturnData(taxReturn, { yoteiNouzei: 0 });
      const blue = aggregateBlueReturnData(taxReturn, APP_JOURNALS);
      blue.depreciation = fixedAssetsToDepreciationItems([car], [APP_DEPRECIATION], taxReturn.year);
      expect(blue.depreciation[0]).toMatchObject({ acquired_price: 5_350_000, note: "補助金650,000円控除" });
      const subsidies = fixedAssetsToSubsidyStatements([car, { ...APP_ASSET, id: "no-subsidy" }], taxReturn.year);
      expect(subsidies).toEqual([
        {
          name: "架空の次世代自動車導入補助金",
          grantor: "架空の自動車振興センター",
          purpose: "普通自動車の取得",
          amount: 650_000,
          excluded: 650_000,
          receivedOn: `${taxReturn.year}-10-01`,
          assetKind: "車両運搬具",
          assetDetail: "普通自動車",
        },
      ]);
      // 補助金を受けた年の明細書にだけ入る
      expect(fixedAssetsToSubsidyStatements([car], taxReturn.year + 1)).toEqual([]);
      const xtx = buildShotokuShinkokuXtx(fixtureContext(), { income, blue, subsidies });
      expect(xtx.xml).toContain("<BUO00000>650000</BUO00000>");
      expect(validate(xtx.xml, "RKO0010", "RKO0010-app-subsidy")).toEqual([]);
    });

    it.each([
      ["予定納税なし", 0],
      ["予定納税あり (納める税金が残る)", 100_000],
      ["予定納税が申告納税額と同じ (納める税金 0 円)", 292_900],
      ["予定納税の方が多い (還付される税金)", 300_000],
    ])("所得税: %s", (label, yotei) => {
      const xtx = shotokuFromApp(yotei);
      expect(validate(xtx.xml, "RKO0010", `RKO0010-app-${label}`)).toEqual([]);
    });

    it("所得税: 車などを手放した年 (総合譲渡の欄・第二表の譲渡所得の内訳・減価償却の明細の摘要)", () => {
      // 2022-01-10 に買った車を 2025-06-15 に下取りに出した (短期) / 2019-04-01 に買った機械を売った (長期)
      const tradedCar: FixedAsset = {
        ...APP_ASSET,
        id: "fa-old-car",
        name: "前の車 (架空)",
        acquisition_date: "2022-01-10",
        acquisition_cost: 3_000_000,
        status: "sold",
        disposed_at: "2025-06-15",
        disposal_kind: "trade_in",
        disposal_price: 2_500_000,
      };
      const machine: FixedAsset = {
        ...APP_ASSET,
        id: "fa-machine",
        name: "印刷機 (架空)",
        asset_account_code: "163",
        acquisition_date: "2019-04-01",
        acquisition_cost: 1_000_000,
        useful_life_years: 5,
        business_ratio: 100,
        status: "sold",
        disposed_at: "2025-09-01",
        disposal_kind: "sale",
        disposal_price: 300_000,
      };
      const lumpSum: FixedAsset = {
        ...APP_ASSET,
        id: "fa-pc",
        name: "パソコン (架空)",
        asset_account_code: "163",
        acquisition_date: "2025-05-01",
        acquisition_cost: 180_000,
        useful_life_years: null,
        business_ratio: 100,
        expense_rule: "lump_sum",
      };
      const { parts } = transferPartsForYear([tradedCar, machine, APP_ASSET], 2025);
      expect(parts.map((p) => [p.name, p.term, p.revenue, p.cost])).toEqual([
        ["前の車 (架空)", "short", 2_000_000, 997_200],
        ["印刷機 (架空)", "long", 300_000, 1],
      ]);
      const input = { ...APP_RETURN_INPUT, transfers: parts };
      const taxReturn = appTaxReturn(input);
      // 短期 1,002,800 − 特別控除 500,000 = 502,800 / 長期 299,999 × 1/2 = 149,999
      expect(taxReturn.transfer_income).toBe(652_799);

      const income = taxReturnToIncomeReturnData(taxReturn, { yoteiNouzei: 0 });
      expect(income.soku_jouto_ichiji).toBe(652_799);
      expect(income.jouto_ichiji).toEqual([
        { kind: "譲渡（短期）", income: 2_000_000, expense: 997_200 },
        { kind: "譲渡（長期）", income: 300_000, expense: 1 },
      ]);
      const blue = aggregateBlueReturnData(taxReturn, APP_JOURNALS);
      blue.bs = aggregateBalanceSheet(taxReturn.year, APP_JOURNALS, { aoiroMae: computeBlueProfitLoss(blue).aoiro_mae });
      // 仕訳化した償却 (手放した車は手放した月まで・一括償却資産は 1/3)。印刷機は前の年までに償却し終えている
      const records: FixedAssetDepreciation[] = [
        APP_DEPRECIATION,
        { ...APP_DEPRECIATION, id: "d-old-car", fixed_asset_id: "fa-old-car", depreciation_amount: 250_500, book_value_after: 1_246_500 },
        { ...APP_DEPRECIATION, id: "d-pc", fixed_asset_id: "fa-pc", depreciation_amount: 60_000, book_value_after: 120_000 },
      ];
      blue.depreciation = fixedAssetsToDepreciationItems([APP_ASSET, tradedCar, machine, lumpSum], records, 2025);
      expect(
        blue.depreciation.map((d) => [d.name, d.note ?? null, d.months, d.useful_years, d.method, d.book_value_kimatsu]),
      ).toEqual([
        ["普通自動車", null, 7, 6, "定額", 5_415_500],
        ["前の車 (架空)", "6月下取り", 6, 6, "定額", 0],
        ["パソコン (架空)", "一括償却資産", 0, 0, "", 120_000],
      ]);

      const xtx = buildShotokuShinkokuXtx(fixtureContext(), { income, blue });
      expect(xtx.xml).toContain("<ABX00250>譲渡（短期）</ABX00250>");
      // 第二表の譲渡所得の内訳 (ABX) は、所得の内訳 (ABD) の後ろ・事業専従者 (ABE) の前
      expect(xtx.xml.indexOf("<ABX00000>")).toBeGreaterThan(xtx.xml.indexOf("<ABD00000>"));
      expect(validate(xtx.xml, "RKO0010", "RKO0010-app-transfer")).toEqual([]);

      // 前の年の赤字を差し引く年は第四表を付ける。第四表の譲渡の欄は作っていないので、e-Tax の画面で直すよう案内する
      expect(crossCheckShotoku(income).some((m) => m.includes("第四表"))).toBe(false);
      const withLoss = taxReturnToIncomeReturnData(
        appTaxReturn({ ...input, carriedLosses: [{ year: 2024, available: 100_000 }] }),
        { yoteiNouzei: 0 },
      );
      expect(crossCheckShotoku(withLoss).some((m) => m.includes("第四表の「総合譲渡」の欄"))).toBe(true);
      const lossXtx = buildShotokuShinkokuXtx(fixtureContext(), { income: withLoss });
      expect(lossXtx.xml).toContain("<KOA020-4");
      expect(validate(lossXtx.xml, "RKO0010", "RKO0010-app-transfer-loss")).toEqual([]);
    });

    it("所得税: 源泉徴収税額の方が多い (申告納税額がマイナス)", () => {
      const refund = appTaxReturn({ ...APP_RETURN_INPUT, extraWithholding: 380_000 });
      expect(refund.tax_due).toBe(-87_064);
      const xtx = shotokuFromApp(0, refund);
      expect(validate(xtx.xml, "RKO0010", "RKO0010-app-refund")).toEqual([]);
    });

    it("所得税: 事業が赤字の年 (給与所得と損益通算して、合計がマイナス)", () => {
      const loss = appTaxReturn({ ...APP_RETURN_INPUT, expense: 9_000_000 });
      expect(loss.income_total).toBe(-1_000_000);
      expect(loss.tax_due).toBe(-20_000);
      const xtx = shotokuFromApp(0, loss);
      expect(xtx.xml).toContain("<ABB00410>-450000</ABB00410>");
      // 純損失 450,000 円を翌年以後へ繰り越す: 第四表 (一)・(二) を付ける
      expect(loss.net_loss).toBe(450_000);
      expect(xtx.xml).toContain("<ABN00030>-450000</ABN00030>");
      expect(xtx.xml).toContain("<ABN01520>-450000</ABN01520>");
      expect(xtx.xml).toContain("<ABP00010><ABP00020>450000</ABP00020></ABP00010>");
      expect(xtx.xml).not.toContain("<ABP00310>");
      expect(validate(xtx.xml, "RKO0010", "RKO0010-app-loss")).toEqual([]);
    });

    it("所得税: 前の年の損失を差し引く年 (第四表 (二) の繰越損失の計算)", () => {
      const input = {
        ...APP_RETURN_INPUT,
        carriedLosses: [
          { year: 2022, available: 300_000 },
          { year: 2024, available: 5_000_000 },
        ],
      };
      const taxReturn = appTaxReturn(input);
      expect(taxReturn).toMatchObject({ total_income: 4_900_000, loss_carryforward_used: 4_900_000, taxable_income: 0 });
      const income = taxReturnToIncomeReturnData(taxReturn);
      applyWithholdingSlips(income, input.slips);
      expect(income.kurikoshi_sonshitsu).toBe(4_900_000);
      expect(income.sonshitsu).toMatchObject({ keijo_shotoku: 4_900_000, income_after_carryforward: 0 });
      const xtx = buildShotokuShinkokuXtx(fixtureContext(), { income });
      const xml = xtx.xml;
      expect(xml).toContain("<ABB00830>4900000</ABB00830>");
      expect(xml).not.toContain("<ABP00010>"); // この年に新しい損失は無い
      // 3 年前 (令和 4 年) 300,000 を全部、前年 (令和 6 年) 5,000,000 から 4,600,000 を差し引き、400,000 を繰り越す
      expect(xml).toContain("<ABP00320><gen:era>5</gen:era><gen:yy>4</gen:yy></ABP00320>");
      expect(xml).toContain("<ABP00470><ABP00480><ABP00490><ABP00500>300000</ABP00500>");
      expect(xml).toContain("<ABP00840><ABP00850><ABP00860><ABP00870>300000</ABP00870>");
      expect(xml).toContain("<ABP00710><ABP00720><ABP00730><ABP00740>5000000</ABP00740>");
      expect(xml).toContain("<ABP01080><ABP01090><ABP01100><ABP01110>4600000</ABP01110>");
      expect(xml).toContain("<ABP01330><ABP01340><ABP01350><ABP01360>400000</ABP01360>");
      expect(xml).toContain("<ABP01445>0</ABP01445>");
      expect(xml).not.toContain("<ABP00360>"); // 2 年前 (令和 5 年) は損失なし
      expect(validate(xml, "RKO0010", "RKO0010-app-carryforward")).toEqual([]);
    });

    it("所得税: 公的年金等・所得金額調整控除・住宅借入金等特別控除", () => {
      const pensionSlip = {
        ...APP_SLIP,
        id: "ws-3",
        income_kind: "pension" as const,
        payer_name: "架空年金機構",
        payment_amount: 2_500_000,
        withholding_tax: 30_000,
        social_insurance: 50_000,
        pension_over_65: 1,
      };
      const input = { ...APP_RETURN_INPUT, slips: [APP_SLIP, pensionSlip], housingLoanCredit: 100_050 };
      const result = computeIncomeTaxReturn(input);
      // 年金 2,500,000 − 1,100,000 = 1,400,000 (65 歳以上・年金以外の所得 1,000 万円以下)
      // 給与と年金の両方 → 所得金額調整控除 min(550,000, 10 万) + min(1,400,000, 10 万) − 10 万 = 100,000
      expect(result).toMatchObject({ pensionIncome: 1_400_000, incomeAdjustment: { pension: 100_000 }, salaryIncome: 450_000 });
      const taxReturn = appTaxReturn(input);
      const income = taxReturnToIncomeReturnData(taxReturn);
      applyWithholdingSlips(income, input.slips);
      expect(income).toMatchObject({
        koteki_nenkin: 2_500_000,
        koteki_nenkin_shotoku: 1_400_000,
        zatsu_shotoku: 1_400_000,
        kyuyo_shotoku: 450_000,
        goukei_shotoku: 6_200_000,
        koteki_igai_goukei: 4_900_000,
        zatsu_gensen: 30_000,
        jutaku_kojo: 100_000,
        gensen_choshu: 50_000,
        shotoku_kingaku_chosei: 100_000,
      });
      expect(income.sashihiki_shotokuzei).toBe(taxReturn.income_tax - 100_000);
      expect(income.shotokuzei_no_gaku).toBe(taxReturn.income_tax - 100_000 + taxReturn.reconstruction_tax);
      expect(income.income_details?.map((r) => r.kind)).toEqual(["給与", "雑（公的年金等）"]);
      const issues = crossCheckShotoku(income);
      expect(issues.some((m) => m.includes("所得金額調整控除"))).toBe(true);
      expect(issues.some((m) => m.includes("住宅借入金等特別控除額の計算明細書"))).toBe(true);
      expect(issues.some((m) => m.includes("公的年金等の源泉徴収票"))).toBe(false);
      const xtx = buildShotokuShinkokuXtx(fixtureContext(), { income });
      for (const tag of [
        "<ABB00100>2500000</ABB00100>",
        "<ABB01050><ABB01060>1400000</ABB01060><ABB01130>1400000</ABB01130></ABB01050>",
        "<ABB00775>4900000</ABB00775>",
        "<ABB00810>30000</ABB00810>",
        "<ABB00650>100000</ABB00650>",
        "<ABD00020>雑（公的年金等）</ABD00020>",
      ]) {
        expect(xtx.xml).toContain(tag);
      }
      expect(xtx.xml).not.toContain("<KOA020-4");
      expect(validate(xtx.xml, "RKO0010", "RKO0010-app-pension")).toEqual([]);
    });

    it("所得税: 給与の欄と、報酬の支払調書 (所得の内訳の「営業等」)", () => {
      const businessSlip = { ...APP_SLIP, id: "ws-2", income_kind: "business" as const, payment_amount: 300_000, withholding_tax: 30_630 };
      const input = { ...APP_RETURN_INPUT, slips: [APP_SLIP, businessSlip] };
      const taxReturn = appTaxReturn(input);
      const income = taxReturnToIncomeReturnData(taxReturn);
      income.income_details = withholdingSlipsToIncomeDetails(input.slips);
      expect(income.kyuyo_income).toBe(1_200_000);
      expect(income.kyuyo_shotoku).toBe(550_000);
      expect(income.goukei_shotoku).toBe(4_900_000);
      expect(income.gensen_choshu).toBe(50_630);
      expect(income.income_details.map((r) => [r.kind, r.shumoku])).toEqual([
        ["給与", "給料・賞与"],
        ["営業等", "報酬"],
      ]);
      expect(crossCheckShotoku(income)).toEqual([]);
      const xtx = buildShotokuShinkokuXtx(fixtureContext(), { income });
      expect(xtx.xml).toContain("<ABB00080>1200000</ABB00080>");
      expect(xtx.xml).toContain("<ABB00370>550000</ABB00370>");
      expect(validate(xtx.xml, "RKO0010", "RKO0010-app-salary")).toEqual([]);
    });

    const SALES = { standard: 8_800_000, reduced: 1_080_000 };
    const PURCHASES = { standard: 3_300_000, reduced: 540_000 };

    it.each([
      ["納付 (標準税率 + 軽減税率)", { taxableSales: SALES, taxablePurchases: PURCHASES }],
      ["還付 (仕入の方が多い)", { taxableSales: { standard: 1_100_000, reduced: 0 }, taxablePurchases: PURCHASES }],
      [
        "一括比例配分 (非課税の売上が多い) + 免税売上",
        { taxableSales: SALES, taxablePurchases: PURCHASES, exemptSales: 9_000_000, exportSales: 500_000 },
      ],
      ["売上なし", { taxableSales: { standard: 0, reduced: 0 }, taxablePurchases: { standard: 0, reduced: 0 } }],
    ])("消費税 一般用: %s", (label, input) => {
      const result = computeConsumptionTax("standard", { year: 2025, ...input });
      const data = consumptionResultToStandardData(result, {
        year: 2025,
        exportSales: "exportSales" in input ? input.exportSales : 0,
        exemptSales: "exemptSales" in input ? input.exemptSales : 0,
      });
      const xtx = buildConsumptionTaxStandardXtx(fixtureContext(), data);
      expect(validate(xtx.xml, "RSH0010", `RSH0010-app-${label}`)).toEqual([]);
    });

    it("消費税 簡易課税用: 事業区分ごと", () => {
      for (const type of SIMPLIFIED_BUSINESS_TYPES) {
        const result = computeConsumptionTax("simplified", {
          year: 2025,
          taxableSales: SALES,
          taxablePurchases: PURCHASES,
          businessType: type.value,
        });
        const data = consumptionResultToSimplifiedData(result, { year: 2025, jigyoKubun: type.kubun });
        const xtx = buildConsumptionTaxSimplifiedXtx(fixtureContext(), data);
        // 付表 4-3・付表 5-3 が、第一表・第二表の後に入る
        expect(xtx.xml.indexOf("<SHB047")).toBeGreaterThan(xtx.xml.indexOf("</SHA020>"));
        expect(xtx.xml.indexOf("<SHB067")).toBeGreaterThan(xtx.xml.indexOf("</SHB047>"));
        expect(xtx.xml).toContain(`<DVC00010><kubun_CD>${type.kubun}</kubun_CD></DVC00010>`);
        expect(validate(xtx.xml, "RSH0030", `RSH0030-app-${type.value}`)).toEqual([]);
      }
    });

    it("消費税 一般用: 付表 1-3・付表 2-3 の金額が、第一表と同じ計算結果から入る", () => {
      const result = computeConsumptionTax("standard", { year: 2025, taxableSales: SALES, taxablePurchases: PURCHASES });
      const data = consumptionResultToStandardData(result, { year: 2025 });
      const xtx = buildConsumptionTaxStandardXtx(fixtureContext(), data);
      // 付表 1-3 ④ = 付表 2-3 ㉖ = 第一表 ④ (全額控除)
      expect(xtx.xml).toContain(
        `<DSF00010><DSF00020>${result.credit.reduced}</DSF00020><DSF00030>${result.credit.standard}</DSF00030><DSF00040>${result.credit.total}</DSF00040></DSF00010>`,
      );
      expect(xtx.xml).toContain(`<AAJ00050>${result.credit.total}</AAJ00050>`);
      expect(xtx.xml).toContain("<DTD00000>100</DTD00000>");
      expect(xtx.xml).toContain("<DTF00000>");
      expect(xtx.xml).not.toContain("<DTG00000>");
      expect(xtx.xml).not.toContain("<DTE00270>");
      expect(xtx.xml).toContain("<AAM00020><kubun_CD>3</kubun_CD></AAM00020>");
    });

    it("消費税 一般用: インボイスの無い仕入 (経過措置 80%・70%) と中間納付", () => {
      const result = computeConsumptionTax("standard", {
        year: 2026,
        taxableSales: SALES,
        taxablePurchases: PURCHASES,
        noInvoicePurchases: [
          { percent: 80, amounts: { standard: 110_000, reduced: 10_800 } },
          { percent: 70, amounts: { standard: 220_000, reduced: 0 } },
        ],
        interim: { national: 100_000, local: 28_200 },
      });
      // ⑫ 経過措置で課税仕入れに係る消費税額とみなされる額 = 110,000×7.8/110×80% + 220,000×7.8/110×70% / 10,800×6.24/108×80%
      expect(result.transitional.tax).toEqual({ standard: 6_240 + 10_920, reduced: 499, total: 17_659 });
      const data = consumptionResultToStandardData(result, { year: 2026 });
      const xtx = buildConsumptionTaxStandardXtx(fixtureContext(), data);
      expect(xtx.xml).toContain(
        "<DTE00270><DTE00280>10800</DTE00280><DTE00290>330000</DTE00290><DTE00300>340800</DTE00300></DTE00270>",
      );
      expect(xtx.xml).toContain(
        "<DTE00310><DTE00320>499</DTE00320><DTE00330>17160</DTE00330><DTE00340>17659</DTE00340></DTE00310>",
      );
      expect(xtx.xml).toContain("<AAJ00110>100000</AAJ00110>");
      expect(xtx.xml).toContain(`<AAJ00120>${result.nationalDue - 100_000}</AAJ00120>`);
      expect(xtx.xml).toContain("<AAK00070>28200</AAK00070>");
      expect(validate(xtx.xml, "RSH0010", "RSH0010-app-transitional-interim")).toEqual([]);
    });

    it("消費税 一般用: 中間納付の方が多い (中間納付還付税額)", () => {
      const result = computeConsumptionTax("standard", {
        year: 2025,
        taxableSales: { standard: 1_100_000, reduced: 0 },
        taxablePurchases: { standard: 550_000, reduced: 0 },
        interim: { national: 100_000, local: 28_200 },
      });
      expect(result.nationalDue).toBe(39_000);
      expect(result.nationalPayable).toBe(0);
      expect(result.nationalInterimRefund).toBe(61_000);
      const data = consumptionResultToStandardData(result, { year: 2025 });
      const xtx = buildConsumptionTaxStandardXtx(fixtureContext(), data);
      expect(xtx.xml).toContain("<AAJ00130>61000</AAJ00130>");
      expect(xtx.xml).toContain(`<AAK00090>${28_200 - result.localDue}</AAK00090>`);
      expect(xtx.xml).toContain(`<AAK00130>${result.total}</AAK00130>`);
      expect(result.total).toBeLessThan(0);
      expect(validate(xtx.xml, "RSH0010", "RSH0010-app-interim-refund")).toEqual([]);
    });

    it.each([2023, 2025, 2026])("消費税 2 割特例 (%i 年分): 一般用 + 付表 6", (year) => {
      const result = computeConsumptionTax("special", { year, taxableSales: SALES, taxablePurchases: PURCHASES });
      const data = consumptionResultToSpecialData(result, { year });
      const xtx = buildConsumptionTaxStandardXtx(fixtureContext(), data);
      expect(xtx.xml).toContain("<AAM00020><kubun_CD>8</kubun_CD></AAM00020>");
      expect(xtx.xml).toContain("<SHB070 ");
      expect(xtx.xml).not.toContain("<SHB017");
      expect(xtx.xml).not.toContain("<SHB033");
      // 課税売上割合 (第一表 ⑮⑯) は書かない
      expect(xtx.xml).not.toContain("<AAJ00170>");
      // 特別控除税額 = 消費税額の 80%
      expect(xtx.xml).toContain(`<AYC00040>${Math.floor(result.salesTax.reduced * 0.8) + Math.floor(result.salesTax.standard * 0.8)}</AYC00040>`);
      expect(validate(xtx.xml, "RSH0010", `RSH0010-app-niwari-${year}`)).toEqual([]);
    });

    it("消費税 3 割特例 (2027 年分) は、様式が無いので作らない", () => {
      const result = computeConsumptionTax("special", { year: 2027, taxableSales: SALES, taxablePurchases: PURCHASES });
      expect(() => consumptionResultToSpecialData(result, { year: 2027 })).toThrow(/3割特例/);
    });
  });
});
