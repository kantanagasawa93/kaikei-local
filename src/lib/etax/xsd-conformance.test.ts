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
import { computeIncomeTaxReturn, type TransferPart } from "@/lib/income-tax-return";
import type { FamilyInfo } from "@/lib/family-deductions";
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

    it("所得税: 元号が変わる前後に買った資産の取得年月 (2019 年 3 月は平成 31 年。年だけで令和にしない)", () => {
      const taxReturn = APP_TAX_RETURN;
      const heisei = { ...APP_ASSET, id: "fa-h31", name: "倉庫の設備", acquisition_date: "2019-03-15", useful_life_years: 15 };
      const reiwa = { ...APP_ASSET, id: "fa-r1", name: "作業台", acquisition_date: "2019-05-07", useful_life_years: 15 };
      const records = [
        { ...APP_DEPRECIATION, id: "d-h31", fixed_asset_id: "fa-h31" },
        { ...APP_DEPRECIATION, id: "d-r1", fixed_asset_id: "fa-r1" },
      ];
      const income = taxReturnToIncomeReturnData(taxReturn, { yoteiNouzei: 0 });
      const blue = aggregateBlueReturnData(taxReturn, APP_JOURNALS);
      blue.depreciation = fixedAssetsToDepreciationItems([heisei, reiwa], records, taxReturn.year);
      expect(blue.depreciation.map((d) => [d.name, d.acquired])).toEqual([
        ["倉庫の設備", "2019-03"],
        ["作業台", "2019-05"],
      ]);
      const xtx = buildShotokuShinkokuXtx(fixtureContext(), { income, blue });
      // 元号のコード: 4 = 平成 / 5 = 令和
      expect(xtx.xml).toContain("<AMF01630><gen:era>4</gen:era><gen:yy>31</gen:yy><gen:mm>3</gen:mm></AMF01630>");
      expect(xtx.xml).toContain("<AMF01630><gen:era>5</gen:era><gen:yy>1</gen:yy><gen:mm>5</gen:mm></AMF01630>");
      expect(validate(xtx.xml, "RKO0010", "RKO0010-app-era")).toEqual([]);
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

      // 譲渡所得の内訳書は、このファイルに入らないので案内する。第四表は付けない年
      expect(crossCheckShotoku(income).some((m) => m.includes("譲渡所得の内訳書"))).toBe(true);
      expect(crossCheckShotoku(income).some((m) => m.includes("第四表"))).toBe(false);

      // 前の年の赤字を差し引く年は第四表を付ける。総合譲渡の欄 (差引金額 → 特別控除 → 所得) も書く
      const withLoss = taxReturnToIncomeReturnData(
        appTaxReturn({ ...input, carriedLosses: [{ year: 2024, available: 100_000 }] }),
        { yoteiNouzei: 0 },
      );
      expect(crossCheckShotoku(withLoss).some((m) => m.includes("第四表"))).toBe(false);
      const lossXtx = buildShotokuShinkokuXtx(fixtureContext(), { income: withLoss });
      expect(lossXtx.xml).toContain("<KOA020-4");
      // 短期: 差引 1,002,800 − 特別控除 500,000 = 502,800 / 長期: 299,999 (特別控除は短期で使い切り)
      expect(lossXtx.xml).toContain(
        "<ABN00060><ABN00160><ABN00170>1002800</ABN00170><ABN00190>500000</ABN00190><ABN00200>502800</ABN00200></ABN00160></ABN00060>",
      );
      expect(lossXtx.xml).toContain(
        "<ABN00220><ABN00320><ABN00330>299999</ABN00330><ABN00350>0</ABN00350><ABN00360>299999</ABN00360></ABN00320></ABN00220>",
      );
      // 損失額又は所得金額: 経常所得 4,900,000 / 短期 502,800 / 総合譲渡・一時 (長期 × 1/2) 149,999 / 合計 = 第一表の ⑫
      expect(lossXtx.xml).toContain("<ABN01390>4900000</ABN01390>");
      expect(lossXtx.xml).toContain("<ABN01440>502800</ABN01440>");
      expect(lossXtx.xml).toContain("<ABN01470>149999</ABN01470>");
      expect(lossXtx.xml).toContain("<ABN01520>5552799</ABN01520>");
      expect(lossXtx.xml).toContain("<ABB00410>5552799</ABB00410>");
      expect(validate(lossXtx.xml, "RKO0010", "RKO0010-app-transfer-loss")).toEqual([]);
    });

    it("所得税: 事業の赤字と譲渡 (第四表の損益の通算。経常所得の赤字は 短期 → 長期の順に差し引く)", () => {
      const transfers: TransferPart[] = [
        { name: "前の車 (架空)", term: "short", revenue: 1_000_000, cost: 300_000, disposedAt: "2025-06-15" },
        { name: "印刷機 (架空)", term: "long", revenue: 900_000, cost: 100_000, expense: 20_000, disposedAt: "2025-09-01" },
      ];
      // 事業 −3,000,000 + 給与所得 550,000 = 経常所得 −2,450,000
      // 短期 700,000 − 特別控除 500,000 = 200,000 / 長期 780,000 → 経常所得の赤字を差し引いて 0 / 0 → 合計 −1,470,000
      const input = { ...APP_RETURN_INPUT, expense: 11_000_000, transfers };
      const taxReturn = appTaxReturn(input);
      expect(taxReturn).toMatchObject({ income_total: -3_000_000, net_loss: 1_470_000, transfer_income: 0, total_income: 0 });
      const income = taxReturnToIncomeReturnData(taxReturn);
      applyWithholdingSlips(income, input.slips);
      expect(income.goukei_shotoku).toBe(-1_470_000);
      expect(income.sonshitsu).toMatchObject({
        keijo_shotoku: -2_450_000,
        keijo_after: -1_470_000,
        jouto: { short_net: 700_000, long_net: 780_000, short_deduction: 500_000, long_deduction: 0, short: 200_000, long: 780_000, short_after: 0, long_after: 0 },
        aoiro_sonshitsu: 1_470_000,
        junsonshitsu: 1_470_000,
      });
      // 第一表の総合譲渡 (ケ・コ・⑪) は、経常所得の赤字を差し引いた後の額 (0) なので出さない
      expect(income).toMatchObject({ soku_jouto_tanki: undefined, soku_jouto_choki: undefined, soku_jouto_ichiji: 0 });
      expect(crossCheckShotoku(income).some((m) => m.includes("第四表"))).toBe(false);
      const xtx = buildShotokuShinkokuXtx(fixtureContext(), { income });
      const xml = xtx.xml;
      // 通算前 → 第 1 次通算後
      expect(xml).toContain("<ABN00800><ABN00810>-2450000</ABN00810></ABN00800>");
      expect(xml).toContain("<ABN00840><ABN00860>200000</ABN00860></ABN00840><ABN00870><ABN00890>780000</ABN00890></ABN00870>");
      expect(xml).toContain("<ABN00920><ABN00930>-1470000</ABN00930></ABN00920>");
      expect(xml).toContain("<ABN00960><ABN00980>0</ABN00980></ABN00960><ABN00990><ABN01010>0</ABN01010></ABN00990>");
      expect(xml).toContain("<ABN01520>-1470000</ABN01520>");
      expect(xml).toContain("<ABB00410>-1470000</ABB00410>");
      expect(xml).toContain("<ABP00010><ABP00020>1470000</ABP00020></ABP00010>");
      // 第二表の内訳: 必要経費等 = 取得費 + 譲渡費用
      expect(income.jouto_ichiji).toEqual([
        { kind: "譲渡（短期）", income: 1_000_000, expense: 300_000 },
        { kind: "譲渡（長期）", income: 900_000, expense: 120_000 },
      ]);
      expect(validate(xml, "RKO0010", "RKO0010-app-loss-with-transfer")).toEqual([]);
    });

    it("所得税: 譲渡の赤字を事業の所得から差し引く年 (第四表は付けない)・家事の分の損は無かったものとする", () => {
      const transfers: TransferPart[] = [
        { name: "前の車 (架空)", term: "short", revenue: 800_000, cost: 1_300_000, disposedAt: "2025-06-15" },
        { name: "前の車 (架空) (家事の分)", term: "short", revenue: 200_000, cost: 480_000, privateUse: true, disposedAt: "2025-06-15" },
      ];
      const input = { ...APP_RETURN_INPUT, transfers };
      const taxReturn = appTaxReturn(input);
      // 事業の分 −500,000 だけを経常所得 4,900,000 から差し引く (家事の分の損 280,000 は無かったもの)
      expect(taxReturn).toMatchObject({ transfer_income: -500_000, total_income: 4_400_000, net_loss: 0 });
      const income = taxReturnToIncomeReturnData(taxReturn);
      applyWithholdingSlips(income, input.slips);
      expect(income).toMatchObject({ soku_jouto_tanki: -500_000, soku_jouto_ichiji: -500_000, goukei_shotoku: 4_400_000 });
      // 必要経費等は、無かったものとされた損を除いた額 (収入 1,000,000 − 差引金額 −500,000)
      expect(income.jouto_ichiji).toEqual([{ kind: "譲渡（短期）", income: 1_000_000, expense: 1_500_000 }]);
      expect(income.sonshitsu).toBeUndefined();
      const xtx = buildShotokuShinkokuXtx(fixtureContext(), { income });
      expect(xtx.xml).not.toContain("<KOA020-4");
      expect(validate(xtx.xml, "RKO0010", "RKO0010-app-transfer-private-loss")).toEqual([]);
    });

    it("所得税: 純損失の繰戻し還付 (全額を繰り戻す年も第四表を付け、翌年以後に繰り越す損失額は 0)", () => {
      const base = { ...APP_RETURN_INPUT, slips: [], expense: 9_000_000 };
      const all = taxReturnToIncomeReturnData(appTaxReturn({ ...base, lossCarryback: 1_000_000 }));
      expect(all).toMatchObject({ goukei_shotoku: -1_000_000, kurimodoshi: 1_000_000 });
      expect(all.sonshitsu).toMatchObject({ junsonshitsu: 1_000_000, aoiro_sonshitsu: undefined });
      const allXtx = buildShotokuShinkokuXtx(fixtureContext(), { income: all });
      expect(allXtx.xml).toContain("<KOA020-4");
      expect(allXtx.xml).toContain("<ABN01520>-1000000</ABN01520>");
      expect(allXtx.xml).toContain("<ABP00010><ABP00020>0</ABP00020></ABP00010>");
      expect(crossCheckShotoku(all).some((m) => m.includes("還付請求書") && m.includes("1,000,000 円"))).toBe(true);
      expect(validate(allXtx.xml, "RKO0010", "RKO0010-app-carryback-all")).toEqual([]);

      // 一部だけ繰り戻す: 残りを翌年以後に繰り越す
      const part = taxReturnToIncomeReturnData(appTaxReturn({ ...base, lossCarryback: 400_000 }));
      expect(part.sonshitsu).toMatchObject({ junsonshitsu: 1_000_000, aoiro_sonshitsu: 600_000 });
      const partXtx = buildShotokuShinkokuXtx(fixtureContext(), { income: part });
      expect(partXtx.xml).toContain("<ABP00010><ABP00020>600000</ABP00020></ABP00010>");
      expect(validate(partXtx.xml, "RKO0010", "RKO0010-app-carryback-part")).toEqual([]);

      // 繰り戻さない年は、これまでどおり
      const none = taxReturnToIncomeReturnData(appTaxReturn(base));
      expect(none.kurimodoshi).toBeUndefined();
      expect(crossCheckShotoku(none).some((m) => m.includes("還付請求書"))).toBe(false);
    });

    it("所得税: 家族の控除 (配偶者特別控除・扶養・特定親族・障害者)・寄附金控除・ふるさと納税 (第一表の区分と第二表)", () => {
      const family: FamilyInfo = {
        self: { disability: "general", status: "none" },
        // 配偶者: 所得 100 万円 → 配偶者特別控除 36 万円
        spouse: { name: "山田花子", birthday: "1985-04-02", income: 1_000_000, disability: "none", livesTogether: true },
        dependents: [
          // 17 歳: 扶養控除 38 万円
          { name: "山田一郎", relation: "子", birthday: "2008-05-01", income: 0, disability: "none", livesTogether: true },
          // 20 歳・所得 100 万円: 特定親族特別控除 41 万円
          { name: "山田二郎", relation: "子", birthday: "2005-04-02", income: 1_000_000, disability: "none", livesTogether: true },
          // 13 歳・同居の特別障害者: 扶養控除なし・障害者控除 75 万円
          { name: "山田三郎", relation: "子", birthday: "2012-06-01", income: 0, disability: "special", livesTogether: true },
          // 75 歳・同居の母: 58 万円
          { name: "山田ウメ", relation: "母", birthday: "1950-03-03", income: 0, disability: "none", livesTogether: true, linealAscendant: true },
          // 78 歳 (1 月 1 日生まれ)・別居の父: 48 万円。5 人目なので第二表の次葉
          { name: "山田松男", relation: "父", birthday: "1948-01-01", income: 0, disability: "none", livesTogether: false, linealAscendant: true },
        ],
      };
      const donations = [
        { name: "架空市", address: "東京都千代田区千代田1-1-1", amount: 50_000, furusato: true },
        { name: "サンプル町", amount: 30_000, furusato: true },
        { name: "認定NPO法人サンプル", amount: 10_000, furusato: false },
      ];
      const input = { ...APP_RETURN_INPUT, family, donations };
      const taxReturn = appTaxReturn(input);
      expect(taxReturn).toMatchObject({
        total_income: 4_900_000,
        spouse_deduction: 360_000,
        dependents_deduction: 1_440_000,
        specific_relative_deduction: 410_000,
        disability_deduction: 1_020_000,
        single_parent_deduction: 0,
        donation_deduction: 88_000,
      });
      const income = taxReturnToIncomeReturnData(taxReturn);
      applyWithholdingSlips(income, input.slips);
      expect(income).toMatchObject({
        haigu_kojo: 360_000,
        haigu_tokubetsu: true,
        haigusha_shotoku: 1_000_000,
        fuyou_kojo: 1_440_000,
        tokutei_shinzoku_kojo: 410_000,
        tokutei_shinzoku_ninzu: 1,
        kinro_shogai_kojo: 1_020_000,
        kifu_kojo: 88_000,
        furusato_kifu: 80_000,
        kifu: { name: "架空市 ほか2件", address: "東京都千代田区千代田1-1-1", amount: 90_000 },
        honnin: { kafu: false, hitorioya: false, shogaisha: true, tokubetsu_shogaisha: false },
        haigusha: { name: "山田花子", birthday: { era: "昭和", yy: 60, mm: 4, dd: 2 } },
      });
      // 所得控除の合計 (㉚) = 出した控除の合計
      expect(income.kojo_goukei).toBe(
        taxReturn.basic_deduction + 600_000 + 360_000 + 1_440_000 + 410_000 + 1_020_000 + 88_000,
      );
      expect(income.fuyo_shinzoku?.map((f) => [f.name, f.zokugara, f.under16, f.tokubetsu_shogaisha, f.tokutei_shinzoku_man])).toEqual([
        ["山田一郎", "子", false, false, undefined],
        ["山田二郎", "子", false, false, 41],
        ["山田三郎", "子", true, true, undefined],
        ["山田ウメ", "母", false, false, undefined],
        ["山田松男", "父", false, false, undefined],
      ]);
      const issues = crossCheckShotoku(income);
      expect(issues.some((m) => m.includes("マイナンバー"))).toBe(true);
      expect(issues.some((m) => m.includes("寄附金控除") && m.includes("ふるさと納税 80,000 円"))).toBe(true);

      const xtx = buildShotokuShinkokuXtx(fixtureContext(), { income });
      const xml = xtx.xml;
      for (const tag of [
        // 第一表: 寄附金控除・障害者控除・配偶者特別控除の区分と額・扶養控除・特定親族特別控除 (人数と額)・配偶者の合計所得金額
        "<ABB00490>88000</ABB00490>",
        "<ABB00510>1020000</ABB00510>",
        "<ABB00515>1</ABB00515><ABB00520>360000</ABB00520>",
        "<ABB00546>1</ABB00546>",
        "<ABB00548>410000</ABB00548>",
        "<ABB00780>1000000</ABB00780>",
        // 第二表: 寄附金・本人 (障害者)・配偶者・特定親族の額 (万円)・16 歳未満・ふるさと納税
        "<ABH00270><ABH00280>東京都千代田区千代田1-1-1</ABH00280><ABH00290>架空市 ほか2件</ABH00290><ABH00300>90000</ABH00300></ABH00270>",
        "<ABH00320><ABH00610><kubun_CD>1</kubun_CD></ABH00610></ABH00320>",
        "<ABY00020>山田花子</ABY00020>",
        "<ABY00253>41</ABY00253>",
        "<ABY00260><ABY00270><kubun_CD>1</kubun_CD></ABY00270></ABY00260>",
        "<ABY00200><ABY00220><kubun_CD>1</kubun_CD></ABY00220></ABY00200>",
        "<ABI00240>80000</ABI00240>",
      ]) {
        expect(xml).toContain(tag);
      }
      // 配偶者は初葉だけ・親族は 1 枚に 4 人 (5 人目は次葉)
      expect(xml.match(/<KOA020-2 /g)).toHaveLength(2);
      expect(xml.match(/<ABY00010>/g)).toHaveLength(1);
      expect(xml.match(/<ABY00150>/g)).toHaveLength(5);
      expect(xml.indexOf("山田松男")).toBeGreaterThan(xml.lastIndexOf("<KOA020-2 "));
      // 寡婦・ひとり親の欄は出さない
      expect(xml).not.toContain("<ABB00495>");
      expect(xml).not.toContain("<ABH00340>");
      expect(validate(xml, "RKO0010", "RKO0010-app-family")).toEqual([]);
    });

    it("所得税: 寡婦控除 (離婚・扶養親族あり) と ひとり親控除・本人が特別障害者", () => {
      const mother = { name: "山田ウメ", relation: "母", birthday: "1950-03-03", income: 0, disability: "none" as const, livesTogether: true, linealAscendant: true };
      const widow: FamilyInfo = { self: { disability: "special", status: "widow", widowCause: 2 }, spouse: null, dependents: [mother] };
      // 寡婦・ひとり親は合計所得金額 500 万円まで (APP_RETURN_INPUT は 490 万円)
      const widowReturn = appTaxReturn({ ...APP_RETURN_INPUT, family: widow });
      expect(widowReturn).toMatchObject({ single_parent_deduction: 270_000, disability_deduction: 400_000, dependents_deduction: 580_000 });
      const widowIncome = taxReturnToIncomeReturnData(widowReturn);
      expect(widowIncome).toMatchObject({ kafu_hitori_kojo: 270_000, hitorioya: false, honnin: { kafu: true, kafu_genin: 2, tokubetsu_shogaisha: true } });
      const widowXml = buildShotokuShinkokuXtx(fixtureContext(), { income: widowIncome }).xml;
      expect(widowXml).toContain("<ABB00500>270000</ABB00500>");
      expect(widowXml).not.toContain("<ABB00495>");
      expect(widowXml).toContain(
        "<ABH00320><ABH00340><ABH00350><kubun_CD>1</kubun_CD></ABH00350><ABH00360><kubun_CD>2</kubun_CD></ABH00360></ABH00340>" +
          "<ABH00620><kubun_CD>1</kubun_CD></ABH00620></ABH00320>",
      );
      expect(validate(widowXml, "RKO0010", "RKO0010-app-widow")).toEqual([]);

      const child = { name: "山田一郎", relation: "子", birthday: "2015-05-01", income: 0, disability: "none" as const, livesTogether: true };
      const single: FamilyInfo = { self: { disability: "none", status: "single_parent" }, spouse: null, dependents: [child] };
      const singleIncome = taxReturnToIncomeReturnData(appTaxReturn({ ...APP_RETURN_INPUT, family: single }));
      expect(singleIncome).toMatchObject({ kafu_hitori_kojo: 350_000, hitorioya: true, honnin: { kafu: false, hitorioya: true } });
      const singleXml = buildShotokuShinkokuXtx(fixtureContext(), { income: singleIncome }).xml;
      expect(singleXml).toContain("<ABB00495>1</ABB00495><ABB00500>350000</ABB00500>");
      expect(singleXml).toContain("<ABH00320><ABH00365><kubun_CD>1</kubun_CD></ABH00365></ABH00320>");
      expect(validate(singleXml, "RKO0010", "RKO0010-app-single-parent")).toEqual([]);
    });

    it("所得税: 所得金額調整控除の「区分」(子ども・特別障害者等 = 1 / 年金と給与 = 2 / 両方 = 3) と、同一生計配偶者", () => {
      const bigSalary = { ...APP_SLIP, payment_amount: 12_000_000, withholding_tax: 1_500_000, social_insurance: 1_200_000 };
      const pension = { ...APP_SLIP, id: "ws-p", income_kind: "pension" as const, payer_name: "架空年金機構", payment_amount: 1_500_000, withholding_tax: 0, pension_over_65: 1 };
      const family: FamilyInfo = {
        self: { disability: "none", status: "none" },
        // 本人の所得が 1,000 万円を超える年: 配偶者控除は無いが、同一生計配偶者 (障害者) の障害者控除は受けられる
        spouse: { name: "山田花子", birthday: "1985-04-02", income: 0, disability: "general", livesTogether: true },
        dependents: [{ name: "山田一郎", relation: "子", birthday: "2015-05-01", income: 0, disability: "none", livesTogether: true }],
      };
      const kubunOf = (slips: typeof APP_RETURN_INPUT.slips, fam: FamilyInfo | null) => {
        const input = { ...APP_RETURN_INPUT, slips, family: fam };
        const income = taxReturnToIncomeReturnData(appTaxReturn(input));
        applyWithholdingSlips(income, slips);
        return income;
      };
      const child = kubunOf([bigSalary], family);
      expect(child).toMatchObject({ kyuyo_kubun: 1, shotoku_kingaku_chosei: 150_000, haigu_kojo: 0, kinro_shogai_kojo: 270_000 });
      // 控除を受けない配偶者も、住民税の「同一」に印を付けて書く (配偶者の合計所得金額の欄は出さない)
      expect(child.haigusha).toMatchObject({ shogaisha: true, douikyo: true });
      expect(child.haigusha_shotoku).toBeUndefined();
      const childXml = buildShotokuShinkokuXtx(fixtureContext(), { income: child }).xml;
      expect(childXml).toContain("<ABB00075>1</ABB00075>");
      expect(childXml).toContain("<ABY00110><ABY00120><kubun_CD>1</kubun_CD></ABY00120></ABY00110>");
      expect(childXml).not.toContain("<ABB00780>");
      expect(validate(childXml, "RKO0010", "RKO0010-app-adjustment-child")).toEqual([]);
      const childIssues = crossCheckShotoku(child);
      expect(childIssues.some((m) => m.includes("「区分」に 1 を入れました") && m.includes("入っているか確かめてください"))).toBe(true);

      const both = kubunOf([bigSalary, pension], family);
      expect(both.kyuyo_kubun).toBe(3);
      const bothXml = buildShotokuShinkokuXtx(fixtureContext(), { income: both }).xml;
      expect(bothXml).toContain("<ABB00075>3</ABB00075>");
      expect(validate(bothXml, "RKO0010", "RKO0010-app-adjustment-both")).toEqual([]);

      const pensionOnly = kubunOf([APP_SLIP, pension], null);
      expect(pensionOnly.kyuyo_kubun).toBe(2);
      expect(crossCheckShotoku(pensionOnly).some((m) => m.includes("「区分」に 2 を入れました"))).toBe(true);

      // 印を付けただけで家族を登録していない時は、第二表に対象の人がいないことを知らせる
      const checkedOnly = taxReturnToIncomeReturnData(
        appTaxReturn({ ...APP_RETURN_INPUT, slips: [bigSalary], incomeAdjustmentChild: true }),
      );
      applyWithholdingSlips(checkedOnly, [bigSalary]);
      expect(checkedOnly.kyuyo_kubun).toBe(1);
      expect(crossCheckShotoku(checkedOnly).some((m) => m.includes("対象の人 (23 歳未満の扶養親族・特別障害者) が入っていません"))).toBe(true);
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

    it("消費税 一般用: 貸倒れに係る税額 (第一表 ⑥・付表 1-3 ⑥。控除税額小計 ⑦ = ④ + ⑥)", () => {
      const result = computeConsumptionTax("standard", {
        year: 2025,
        taxableSales: SALES,
        taxablePurchases: PURCHASES,
        badDebts: { standard: 110_000, reduced: 108_000 },
      });
      expect(result.badDebtTax).toEqual({ standard: 7_800, reduced: 6_240, total: 14_040 });
      const data = consumptionResultToStandardData(result, { year: 2025 });
      const xtx = buildConsumptionTaxStandardXtx(fixtureContext(), data);
      expect(xtx.xml).toContain(
        `<AAJ00040><AAJ00050>${result.credit.total}</AAJ00050><AAJ00070>14040</AAJ00070><AAJ00080>${result.credit.total + 14_040}</AAJ00080></AAJ00040>`,
      );
      expect(xtx.xml).toContain("<DSF00170><DSF00180>6240</DSF00180><DSF00190>7800</DSF00190><DSF00200>14040</DSF00200></DSF00170>");
      expect(xtx.xml).toContain(`<DSF00240>${result.creditSubtotal.total}</DSF00240>`);
      // 差引税額 = 消費税額 − 控除税額小計 (百円未満切捨て)
      expect(result.nationalDue).toBe(Math.floor((result.salesTax.total - result.creditSubtotal.total) / 100) * 100);
      expect(validate(xtx.xml, "RSH0010", "RSH0010-app-bad-debt")).toEqual([]);
    });

    it("消費税 2 割特例: 貸倒れに係る税額 (付表 6 の 3)", () => {
      const result = computeConsumptionTax("special", {
        year: 2026,
        taxableSales: SALES,
        taxablePurchases: PURCHASES,
        badDebts: { standard: 110_000, reduced: 0 },
      });
      const data = consumptionResultToSpecialData(result, { year: 2026 });
      const xtx = buildConsumptionTaxStandardXtx(fixtureContext(), data);
      expect(xtx.xml).toContain("<AYD00000><AYD00010><AYD00030>7800</AYD00030><AYD00040>7800</AYD00040></AYD00010></AYD00000>");
      expect(xtx.xml).toContain("<AAJ00070>7800</AAJ00070>");
      expect(validate(xtx.xml, "RSH0010", "RSH0010-app-niwari-bad-debt")).toEqual([]);
    });

    it("消費税 簡易課税用: 1 種類の事業は、参考事項に課税売上高 (千円未満四捨五入) と売上割合 100.0 を書く", () => {
      const result = computeConsumptionTax("simplified", {
        year: 2025,
        taxableSales: { standard: 5_500_550, reduced: 0 },
        taxablePurchases: PURCHASES,
        businessType: "service",
        badDebts: { standard: 110_000, reduced: 0 },
      });
      // 税抜 5,000,500 円 → 5,001 千円
      expect(result.salesExcluded.total).toBe(5_000_500);
      const data = consumptionResultToSimplifiedData(result, { year: 2025, jigyoKubun: 5 });
      const xtx = buildConsumptionTaxSimplifiedXtx(fixtureContext(), data);
      expect(xtx.xml).toContain("<ABL00020><ABL00150><ABL00160>5001</ABL00160><ABL00170>100.0</ABL00170></ABL00150></ABL00020>");
      expect(xtx.xml).not.toContain("<ABL00210>");
      expect(xtx.xml).not.toContain("<SHB067-2");
      // 貸倒れ: 第一表 ⑥ と付表 4-3 ⑥
      expect(xtx.xml).toContain("<ABI00070>7800</ABI00070>");
      expect(xtx.xml).toContain("<DUF00090><DUF00110>7800</DUF00110><DUF00120>7800</DUF00120></DUF00090>");
      expect(xtx.xml).toContain(`<DUF00160>${result.credit.total + 7_800}</DUF00160>`);
      expect(validate(xtx.xml, "RSH0030", "RSH0030-app-single-bad-debt")).toEqual([]);
    });

    it("消費税 簡易課税用: 2 種類の事業 (1 種類で 75% 以上の特例計算を選ぶ)。付表 5-3 の 3 と二面・参考事項", () => {
      const result = computeConsumptionTax("simplified", {
        year: 2025,
        taxableSales: { standard: 11_000_000, reduced: 0 },
        taxablePurchases: PURCHASES,
        businessType: "service",
        salesByKubun: { 1: { standard: 8_800_000, reduced: 0 }, 5: { standard: 2_200_000, reduced: 0 } },
      });
      expect(result.credit.total).toBe(702_000);
      const data = consumptionResultToSimplifiedData(result, { year: 2025, jigyoKubun: 5 });
      const xtx = buildConsumptionTaxSimplifiedXtx(fixtureContext(), data);
      // 第一表の参考事項: 区分ごとの課税売上高 (千円)・売上割合・特例計算適用「有」
      expect(xtx.xml).toContain(
        "<ABL00020><ABL00030><ABL00040>8000</ABL00040><ABL00050>80.0</ABL00050></ABL00030>" +
          "<ABL00150><ABL00160>2000</ABL00160><ABL00170>20.0</ABL00170></ABL00150></ABL00020>" +
          "<ABL00210><kubun_CD>1</kubun_CD></ABL00210>",
      );
      // 付表 5-3 (1) 事業区分別の課税売上高 (税抜)
      expect(xtx.xml).toContain(
        "<DVD00010><DVD00020><DVD00040>10000000</DVD00040><DVD00050>10000000</DVD00050></DVD00020>" +
          "<DVD00060><DVD00080>8000000</DVD00080><DVD00090><DVD00100>8000000</DVD00100><DVD00110>80.0</DVD00110></DVD00090></DVD00060>" +
          "<DVD00300><DVD00320>2000000</DVD00320><DVD00330><DVD00340>2000000</DVD00340><DVD00350>20.0</DVD00350></DVD00330></DVD00300></DVD00010>",
      );
      // (2) 消費税額の明細
      expect(xtx.xml).toContain(
        "<DVD00420><DVD00430><DVD00450>780000</DVD00450><DVD00460>780000</DVD00460></DVD00430>" +
          "<DVD00470><DVD00490>624000</DVD00490><DVD00500>624000</DVD00500></DVD00470>" +
          "<DVD00630><DVD00650>156000</DVD00650><DVD00660>156000</DVD00660></DVD00630></DVD00420>",
      );
      // 二面: ⑳ 原則計算・㉑ 1 種類で 75% (区分 1 = 90%)・㉕ 第一種及び第五種・㊲ 選んだ額
      expect(xtx.xml).toContain(
        "<DVE00000><DVE00010><DVE00030>639600</DVE00030><DVE00040>639600</DVE00040></DVE00010>" +
          "<DVE00050><DVE00060><DVE00070><kubun_CD>1</kubun_CD></DVE00070><DVE00090>702000</DVE00090><DVE00100>702000</DVE00100></DVE00060>" +
          "<DVE00110><DVE00240><DVE00260>639600</DVE00260><DVE00270>639600</DVE00270></DVE00240></DVE00110></DVE00050>" +
          "<DVE00720><DVE00740>702000</DVE00740><DVE00750>702000</DVE00750></DVE00720></DVE00000>",
      );
      // 1 種類の事業の専業者の欄 (⑤) は書かない。付表 4-3 ④ は ㊲ と同じ
      expect(xtx.xml).not.toContain("<DVC00000>");
      expect(xtx.xml).toContain("<DUF00010><DUF00030>702000</DUF00030><DUF00040>702000</DUF00040></DUF00010>");
      expect(xtx.xml).toContain("<ABI00050>702000</ABI00050>");
      expect(validate(xtx.xml, "RSH0030", "RSH0030-app-multi-single75")).toEqual([]);
    });

    it("消費税 簡易課税用: 3 種類の事業・軽減税率・2 種類で 75% 以上の特例計算", () => {
      const result = computeConsumptionTax("simplified", {
        year: 2025,
        taxableSales: { standard: 8_800_000, reduced: 2_160_000 },
        taxablePurchases: PURCHASES,
        businessType: "service",
        salesByKubun: {
          1: { standard: 4_400_000, reduced: 0 },
          2: { standard: 2_200_000, reduced: 2_160_000 },
          5: { standard: 2_200_000, reduced: 0 },
        },
        badDebts: { standard: 0, reduced: 108_000 },
      });
      const b = result.simplified!;
      expect(b.rows.map((r) => [r.kubun, r.sales.total, r.ratioTenths])).toEqual([
        [1, 4_000_000, 400],
        [2, 4_000_000, 400],
        [5, 2_000_000, 200],
      ]);
      expect(b.chosen).toMatchObject({ kind: "pair", kubuns: [1, 2] });
      const data = consumptionResultToSimplifiedData(result, { year: 2025, jigyoKubun: 5 });
      const xtx = buildConsumptionTaxSimplifiedXtx(fixtureContext(), data);
      // 第一種及び第二種 = DVE00120。1 種類で 75% 以上の事業は無い
      expect(xtx.xml).toContain("<DVE00110><DVE00120>");
      expect(xtx.xml).not.toContain("<DVE00060>");
      expect(xtx.xml).toContain(
        `<DVE00720><DVE00730>${b.chosen.credit.reduced}</DVE00730><DVE00740>${b.chosen.credit.standard}</DVE00740><DVE00750>${b.chosen.credit.total}</DVE00750></DVE00720>`,
      );
      expect(xtx.xml).toContain("<ABL00210><kubun_CD>1</kubun_CD></ABL00210>");
      expect(xtx.xml).toContain("<ABI00070>6240</ABI00070>");
      expect(validate(xtx.xml, "RSH0030", "RSH0030-app-multi-pair75")).toEqual([]);
    });

    it("消費税 簡易課税用: 6 種類の事業すべて (原則計算。特例計算適用「無」)", () => {
      const each = { standard: 1_100_000, reduced: 0 };
      const result = computeConsumptionTax("simplified", {
        year: 2025,
        taxableSales: { standard: 6_600_000, reduced: 0 },
        taxablePurchases: PURCHASES,
        businessType: "service",
        salesByKubun: { 1: each, 2: each, 3: each, 4: each, 5: each, 6: each },
      });
      expect(result.simplified!.options.map((o) => o.kind)).toEqual(["principle"]);
      // 468,000 × (90 + 80 + 70 + 60 + 50 + 40) / 6 % = 304,200
      expect(result.credit.total).toBe(304_200);
      const data = consumptionResultToSimplifiedData(result, { year: 2025, jigyoKubun: 5 });
      const xtx = buildConsumptionTaxSimplifiedXtx(fixtureContext(), data);
      expect(xtx.xml).toContain("<ABL00210><kubun_CD>2</kubun_CD></ABL00210>");
      expect(xtx.xml).not.toContain("<DVE00050>");
      expect(xtx.xml).toContain("<ABL00180><ABL00190>1000</ABL00190><ABL00200>16.6</ABL00200></ABL00180>");
      expect(validate(xtx.xml, "RSH0030", "RSH0030-app-multi-all")).toEqual([]);
    });

    it("付表 5-3 の「2 種類の事業で 75% 以上」は、組ごとのタグの順に並べる (15 組すべて)", () => {
      const credit = { reduced: 0, standard: 100 };
      const pairs: { kubuns: [1 | 2 | 3 | 4 | 5 | 6, 1 | 2 | 3 | 4 | 5 | 6]; credit: typeof credit }[] = [];
      for (let i = 6; i >= 1; i--) {
        for (let j = 6; j > i; j--) pairs.push({ kubuns: [i as 1, j as 2], credit });
      }
      expect(pairs).toHaveLength(15);
      const result = computeConsumptionTax("simplified", {
        year: 2025,
        taxableSales: SALES,
        taxablePurchases: PURCHASES,
        businessType: "service",
      });
      const data = consumptionResultToSimplifiedData(result, { year: 2025, jigyoKubun: 5 });
      const rows = ([1, 2, 3, 4, 5, 6] as const).map((kubun) => ({
        kubun,
        sales: { reduced: 0, standard: 1_000_000 },
        ratio: "16.6",
        tax: { reduced: 0, standard: 78_000 },
      }));
      const xtx = buildConsumptionTaxSimplifiedXtx(fixtureContext(), {
        ...data,
        fuhyo53: {
          ...data.fuhyo53!,
          multi: {
            salesTotal: { reduced: 0, standard: 6_000_000 },
            taxTotal: { reduced: 0, standard: 468_000 },
            rows,
            principle: credit,
            single: { kubun: 3, credit },
            pairs,
          },
        },
      });
      expect(xtx.xml).toContain("<DVE00680><DVE00700>100</DVE00700><DVE00710>100</DVE00710></DVE00680></DVE00110>");
      expect(validate(xtx.xml, "RSH0030", "RSH0030-app-multi-pairs")).toEqual([]);
    });

    it("消費税 3 割特例 (2027 年分) は、様式が無いので作らない", () => {
      const result = computeConsumptionTax("special", { year: 2027, taxableSales: SALES, taxablePurchases: PURCHASES });
      expect(() => consumptionResultToSpecialData(result, { year: 2027 })).toThrow(/3割特例/);
    });
  });
});
