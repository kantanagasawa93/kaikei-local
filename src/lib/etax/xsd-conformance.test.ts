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
import { buildKOA210Part, type BlueReturnData } from "./koa210";
import { buildShotokuShinkokuXtx } from "./rko0010";
import { buildConsumptionTaxStandardXtx } from "./rsh0010";
import { buildConsumptionTaxSimplifiedXtx } from "./rsh0030";
import {
  aggregateBalanceSheet,
  aggregateBlueReturnData,
  consumptionResultToSimplifiedData,
  consumptionResultToStandardData,
  fixedAssetsToDepreciationItems,
  taxReturnToIncomeReturnData,
  withholdingSlipsToIncomeDetails,
} from "./mapping";
import { SIMPLIFIED_BUSINESS_TYPES, computeConsumptionTax } from "@/lib/consumption-tax";
import type { EtaxContext } from "./types";
import type { XmlNode } from "./xml-builder";
import {
  APP_ASSET,
  APP_DEPRECIATION,
  APP_JOURNALS,
  APP_SLIP,
  APP_TAX_RETURN,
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
      blue.bs = aggregateBalanceSheet(taxReturn.year, APP_JOURNALS);
      blue.depreciation = fixedAssetsToDepreciationItems([APP_ASSET], [APP_DEPRECIATION], taxReturn.year);
      return buildShotokuShinkokuXtx(fixtureContext(), { income, blue });
    };

    it.each([
      ["予定納税なし", 0],
      ["予定納税あり (納める税金が残る)", 100_000],
      ["予定納税が申告納税額と同じ (納める税金 0 円)", 204_100],
      ["予定納税の方が多い (還付される税金)", 300_000],
    ])("所得税: %s", (label, yotei) => {
      const xtx = shotokuFromApp(yotei);
      expect(validate(xtx.xml, "RKO0010", `RKO0010-app-${label}`)).toEqual([]);
    });

    it("所得税: 源泉徴収税額の方が多い (申告納税額がマイナス)", () => {
      const xtx = shotokuFromApp(0, { ...APP_TAX_RETURN, withholding_total: 300_000, tax_due: -75_891 });
      expect(validate(xtx.xml, "RKO0010", "RKO0010-app-refund")).toEqual([]);
    });

    it("所得税: 赤字の年", () => {
      const loss: typeof APP_TAX_RETURN = {
        ...APP_TAX_RETURN,
        revenue_total: 8_000_000,
        expense_total: 9_000_000,
        income_total: -1_000_000,
        taxable_income: 0,
        income_tax: 0,
        reconstruction_tax: 0,
        tax_due: -20_000,
      };
      const xtx = shotokuFromApp(0, loss);
      expect(validate(xtx.xml, "RKO0010", "RKO0010-app-loss")).toEqual([]);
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
        expect(validate(xtx.xml, "RSH0030", `RSH0030-app-${type.value}`)).toEqual([]);
      }
    });
  });
});
