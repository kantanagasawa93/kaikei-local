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
import { bracketedAmount, buildKOA020Part, separateArticleText, type IncomeReturnData } from "./koa020";
import { buildKOA210Part, computeBlueProfitLoss, type BlueReturnData } from "./koa210";
import { crossCheckSeparateTransfers, crossCheckShotoku } from "./cross-check";
import { buildShotokuShinkokuXtx } from "./rko0010";
import { buildKOB210Part } from "./kob210";
import { buildKOC020Part } from "./koc020";
import { buildLossCarrybackClaimXtx, lossCarrybackClaimNotes, lossCarrybackClaimProblems } from "./koz090";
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
  taxReturnToTransferStatements,
  withholdingSlipsToIncomeDetails,
} from "./mapping";
import { computeIncomeTaxReturn, lossCarrybackClaim, type TransferPart } from "@/lib/income-tax-return";
import type { FamilyInfo } from "@/lib/family-deductions";
import type { SeparateTransferPart } from "@/lib/separate-transfer";
import { separateTransferPartsForYear, transferPartsForYear } from "@/lib/fixed-assets";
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
  INCOME_SEPARATE,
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
  PKO0220: "shotoku/PKO0220-231.xsd",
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
  ["土地・建物を売った年 (第三表。短期と長期の通算・特別控除・条文 3 つ・長い所在地)", INCOME_SEPARATE],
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

  describe("KOC020 譲渡所得の内訳書【総合譲渡用】 (shotoku/KOC020-008.xsd)", () => {
    it("短期 (全部の欄)・長期の損・長い名前と使えない文字・読めない日付", () => {
      const ctx = fixtureContext(TAXPAYER_MINIMAL);
      const xml = shotokuDocument(ctx, [
        buildKOC020Part(ctx, {
          name: "前の車 (架空)",
          assetKind: "車両運搬具",
          usage: "事業用・家事用",
          buyer: "架空モータース株式会社 東京営業所",
          disposedAt: "2025-06-15",
          acquiredAt: "2022-01-10",
          term: "short",
          revenue: 2_000_000,
          acquisitionCost: 1_800_000,
          cost: 997_200,
          expense: 30_000,
          specialDeduction: 500_000,
        }),
        buildKOC020Part(
          ctx,
          {
            name: "ｲﾝｻﾂｷ とても長い名前の業務用印刷機 (架空)".repeat(4),
            assetKind: "工具器具備品 (とても長い種類の名前)",
            buyer: "架空リサイクル😀".repeat(8),
            disposedAt: "2025-13-40",
            acquiredAt: "1988-12-31",
            term: "long",
            revenue: 100_000,
            cost: 400_000,
            expense: 0,
            specialDeduction: 0,
          },
          2,
        ),
      ]);
      expect(validate(xml, "RKO0010", "KOC020-short-long")).toEqual([]);
    });

    it("屋号・職業・電話番号のある納税者 (IT 部の参照)", () => {
      const ctx = fixtureContext();
      const xml = shotokuDocument(ctx, [
        buildKOC020Part(ctx, { name: "機械 (架空)", term: "long", revenue: 300_000, cost: 1, expense: 0, specialDeduction: 299_999 }),
      ]);
      expect(xml).toContain('<EBB00080 IDREF="SHOKUGYO"/>');
      expect(validate(xml, "RKO0010", "KOC020-full-taxpayer")).toEqual([]);
    });
  });

  describe("還付金の受取口座 (general/General.xsd の account)", () => {
    const ACCOUNT_XML =
      '<KANPU_KINYUKIKAN ID="KANPU_KINYUKIKAN"><gen:kinyukikan_NM kinyukikan_KB="1">サンプル</gen:kinyukikan_NM>' +
      '<gen:shiten_NM shiten_KB="2">千代田</gen:shiten_NM><gen:yokin>1</gen:yokin><gen:koza>1234567</gen:koza></KANPU_KINYUKIKAN>';

    it("所得税: 還付になる申告書だけに口座を入れる (第一表の「還付される税金の受取場所」から指す)", () => {
      const refund = buildShotokuShinkokuXtx(fixtureContext(), { income: INCOME_REFUND });
      expect(refund.xml).toContain(ACCOUNT_XML);
      expect(refund.xml).toContain('<ABB00940><ABB00950 IDREF="KANPU_KINYUKIKAN"/></ABB00940>');
      expect(validate(refund.xml, "RKO0010", "RKO0010-refund-account")).toEqual([]);

      // 納める申告書には、口座を入れない
      const due = buildShotokuShinkokuXtx(fixtureContext(), { income: INCOME_FULL, blue: BLUE_FULL });
      expect(due.xml).not.toContain("KANPU_KINYUKIKAN");
      expect(due.xml).not.toContain("<ABB00940>");
    });

    it("所得税: 口座を登録していない人・途中まで入れた人の還付の申告書は、口座の欄ごと出さない", () => {
      const none = buildShotokuShinkokuXtx(fixtureContext(TAXPAYER_MINIMAL), { income: INCOME_REFUND });
      expect(none.xml).not.toContain("KANPU_KINYUKIKAN");
      expect(none.xml).not.toContain("<ABB00940>");
      expect(validate(none.xml, "RKO0010", "RKO0010-refund-no-account")).toEqual([]);

      const partial = buildShotokuShinkokuXtx(
        fixtureContext({ ...TAXPAYER_FULL, refund_account: { kind: "bank", bank_name: "サンプル銀行", account_number: "1234567" } }),
        { income: INCOME_REFUND },
      );
      expect(partial.xml).not.toContain("KANPU_KINYUKIKAN");
      expect(validate(partial.xml, "RKO0010", "RKO0010-refund-partial-account")).toEqual([]);
    });

    it("所得税: ゆうちょ銀行の記号番号・信用金庫の本店", () => {
      const yucho = buildShotokuShinkokuXtx(
        fixtureContext({ ...TAXPAYER_FULL, refund_account: { kind: "yucho", yucho_kigo: "12345", yucho_bango: "12345671" } }),
        { income: INCOME_REFUND },
      );
      expect(yucho.xml).toContain(
        '<KANPU_KINYUKIKAN ID="KANPU_KINYUKIKAN"><gen:kigobango1>12345</gen:kigobango1><gen:kigobango2>12345671</gen:kigobango2></KANPU_KINYUKIKAN>',
      );
      expect(validate(yucho.xml, "RKO0010", "RKO0010-refund-yucho")).toEqual([]);

      const shinkin = buildShotokuShinkokuXtx(
        fixtureContext({
          ...TAXPAYER_FULL,
          refund_account: {
            kind: "bank",
            bank_name: "とても長い名前のサンプル信用金庫😀",
            bank_kind: "2",
            branch_name: "本店",
            branch_kind: "1",
            deposit_kind: "6",
            account_number: "0000012345",
          },
        }),
        { income: INCOME_REFUND },
      );
      expect(validate(shinkin.xml, "RKO0010", "RKO0010-refund-shinkin")).toEqual([]);
    });

    it("消費税 (一般用・簡易課税用): 還付になる申告書だけに口座を入れる", () => {
      const refund = buildConsumptionTaxStandardXtx(fixtureContext(), SHOHI_STANDARD_REFUND);
      expect(refund.xml).toContain(ACCOUNT_XML);
      expect(refund.xml).toContain('<AAI00190 IDREF="KANPU_KINYUKIKAN"/>');
      expect(validate(refund.xml, "RSH0010", "RSH0010-refund-account")).toEqual([]);
      const due = buildConsumptionTaxStandardXtx(fixtureContext(), SHOHI_STANDARD_FULL);
      expect(due.xml).not.toContain("KANPU_KINYUKIKAN");

      // 簡易課税で還付になるのは、中間納付の方が多かった時
      const simplifiedRefund = buildConsumptionTaxSimplifiedXtx(fixtureContext(), { ...SHOHI_SIMPLIFIED_FULL, total_nofu: -12_300 });
      expect(simplifiedRefund.xml).toContain('<ABH00190 IDREF="KANPU_KINYUKIKAN"/>');
      expect(validate(simplifiedRefund.xml, "RSH0030", "RSH0030-refund-account")).toEqual([]);
      expect(buildConsumptionTaxSimplifiedXtx(fixtureContext(), SHOHI_SIMPLIFIED_FULL).xml).not.toContain("KANPU_KINYUKIKAN");
    });
  });

  describe("PKO0220 純損失の金額の繰戻しによる所得税の還付請求 (XTX まるごと・shotoku/PKO0220-231.xsd)", () => {
    // 令和 7 年分の純損失 2,000,000 円のうち 1,000,000 円を、令和 6 年分 (課税される所得金額 4,000,000 円) に繰り戻す:
    //   ⑩ 4,000,000 × 20% − 427,500 = 372,500 / ⑮ 3,000,000 / ⑱ 3,000,000 × 10% − 97,500 = 202,500 / ㉒ 170,000
    const data = { lossYear: 2025, netLoss: 2_000_000, claim: lossCarrybackClaim(4_000_000, 372_500, 1_000_000) };

    it("請求書 (口座・職業・電話番号のある納税者)", () => {
      const ctx = fixtureContext();
      const xtx = buildLossCarrybackClaimXtx(ctx, data);
      expect(xtx.procedureCode).toBe("PKO0220");
      expect(xtx.suggestedFileName).toBe("PKO0220_令和7年分の純損失_20260220.xtx");
      expect(xtx.xml).toContain('<PKO0220 xmlns="http://xml.e-tax.nta.go.jp/XSD/shotoku"');
      expect(xtx.xml).toContain('VR="23.1.0" id="PKO0220"');
      // 請求書には、年分 (NENBUN)・申告の種類 (SHINKOKU_KBN) の IT 部の要素は無い
      expect(xtx.xml).not.toContain("<NENBUN");
      expect(xtx.xml).not.toContain("<SHINKOKU_KBN");
      expect(xtx.xml).toContain("<procedure_CD>PKO0220</procedure_CD>");
      // 純損失の生じた年分 = 令和 7 年・繰り戻す年分 = 令和 6 年
      expect(xtx.xml).toContain("<FJE00000><gen:era>5</gen:era><gen:yy>7</gen:yy></FJE00000>");
      expect(xtx.xml).toContain("<FJF00000><gen:era>5</gen:era><gen:yy>6</gen:yy></FJF00000>");
      expect(xtx.xml).toContain("<FJD00000>170000</FJD00000>");
      expect(xtx.xml).toContain("<FJH00000><kubun_CD>2</kubun_CD></FJH00000>");
      expect(xtx.xml).toContain("<FJI00030><FJI00040><FJI00060>2000000</FJI00060></FJI00040></FJI00030>");
      expect(xtx.xml).toContain("<FJI00100><FJI00110><FJI00130>1000000</FJI00130></FJI00110></FJI00100>");
      expect(xtx.xml).toContain(
        "<FJI00180><FJI00190><FJI00200>4000000</FJI00200></FJI00190>" +
          "<FJI00240><FJI00250>372500</FJI00250><FJI00290>372500</FJI00290></FJI00240><FJI00320>372500</FJI00320></FJI00180>",
      );
      expect(xtx.xml).toContain(
        "<FJI00330><FJI00340><FJI00350>3000000</FJI00350></FJI00340>" +
          "<FJI00390><FJI00400>202500</FJI00400><FJI00440>202500</FJI00440></FJI00390><FJI00470>170000</FJI00470></FJI00330>",
      );
      expect(xtx.xml).toContain('<FJJ00000 IDREF="KANPU_KINYUKIKAN"/>');
      expect(xtx.xml).toContain('<KANPU_KINYUKIKAN ID="KANPU_KINYUKIKAN">');
      expect(validate(xtx.xml, "PKO0220", "PKO0220-full")).toEqual([]);
      // 口座がある時は、口座の案内を出さない
      expect(lossCarrybackClaimNotes(ctx, data).some((n) => n.includes("受取口座が入っていません"))).toBe(false);
      // 繰り戻す年が 2024 年分 (定額減税のあった年) の時だけ、定額減税を計算していないことを知らせる
      expect(lossCarrybackClaimNotes(ctx, data).some((n) => n.includes("定額減税"))).toBe(true);
      expect(lossCarrybackClaimNotes(ctx, { ...data, lossYear: 2026 }).some((n) => n.includes("定額減税"))).toBe(false);
    });

    it("必須の項目だけの納税者 (口座・職業が無い) でも通る。口座が無いことを案内する", () => {
      const ctx = fixtureContext(TAXPAYER_MINIMAL);
      const xtx = buildLossCarrybackClaimXtx(ctx, data);
      expect(xtx.xml).not.toContain("KANPU_KINYUKIKAN");
      expect(xtx.xml).not.toContain("FJC00050");
      expect(validate(xtx.xml, "PKO0220", "PKO0220-minimal")).toEqual([]);
      expect(lossCarrybackClaimNotes(ctx, data).some((n) => n.includes("受取口座が入っていません"))).toBe(true);
    });

    it("作れない内容の時は、ファイルを作らずに理由を返す", () => {
      const ctx = fixtureContext();
      const noUse = { lossYear: 2025, netLoss: 2_000_000, claim: lossCarrybackClaim(0, 0, 1_000_000) };
      expect(lossCarrybackClaimProblems(noUse)).toEqual([
        "前の年に繰り戻す額がありません (前の年の課税される所得金額が 0 円です)。",
      ]);
      expect(() => buildLossCarrybackClaimXtx(ctx, noUse)).toThrow("前の年に繰り戻す額がありません");
      // 前の年の税額が税額控除で 0 円だった時
      const noTax = { lossYear: 2025, netLoss: 2_000_000, claim: lossCarrybackClaim(4_000_000, 0, 1_000_000) };
      expect(lossCarrybackClaimProblems(noTax)).toEqual([
        "還付される金額が 0 円です (前の年に、源泉徴収税額を差し引く前の所得税額がありません)。",
      ]);
      expect(lossCarrybackClaimProblems({ ...data, netLoss: 500_000 })).toEqual([
        "繰り戻す額が、この年の純損失より多くなっています。確定申告ページで計算し直してください。",
      ]);
      expect(lossCarrybackClaimProblems(data)).toEqual([]);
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

      // 譲渡所得の内訳書【総合譲渡用】: 資産ごとに 1 枚。特別控除 50 万円は短期 (前の車) に割り当てる
      const transfers = taxReturnToTransferStatements(taxReturn);
      expect(transfers.map((s) => [s.name, s.term, s.revenue, s.cost, s.specialDeduction])).toEqual([
        ["前の車 (架空)", "short", 2_000_000, 997_200, 500_000],
        ["印刷機 (架空)", "long", 300_000, 1, 0],
      ]);
      const xtx = buildShotokuShinkokuXtx(fixtureContext(), { income, blue, transfers });
      expect(xtx.xml).toContain("<ABX00250>譲渡（短期）</ABX00250>");
      // 第二表の譲渡所得の内訳 (ABX) は、所得の内訳 (ABD) の後ろ・事業専従者 (ABE) の前
      expect(xtx.xml.indexOf("<ABX00000>")).toBeGreaterThan(xtx.xml.indexOf("<ABD00000>"));
      // 内訳書 (KOC020) は、青色申告決算書 (KOA210) の後ろに 2 枚。CATALOG からも id で指す
      expect(xtx.xml.indexOf("<KOC020 ")).toBeGreaterThan(xtx.xml.indexOf("<KOA210 "));
      expect(xtx.xml).toContain('id="KOC020-2"');
      expect(xtx.xml).toContain('about="#KOC020-2"');
      // 内訳書の譲渡所得金額: 短期 1,002,800 − 500,000 = 502,800 / 長期 299,999 (1/2 にする前)
      expect(xtx.xml).toContain("<EBG00160>502800</EBG00160>");
      expect(xtx.xml).toContain("<EBG00350>299999</EBG00350>");
      expect(validate(xtx.xml, "RKO0010", "RKO0010-app-transfer")).toEqual([]);

      // 内訳書を付けた時は、アプリが書かない欄を案内する。付けない時 (内訳が保存されていない) は、計算し直すよう案内する
      const withStatements = crossCheckShotoku(income, undefined, { transfers });
      expect(withStatements.some((m) => m.includes("譲渡所得の内訳書") && m.includes("2 枚付けました"))).toBe(true);
      expect(withStatements.some((m) => m.includes("売った相手が入っていない資産"))).toBe(true);
      expect(crossCheckShotoku(income).some((m) => m.includes("譲渡所得の内訳書") && m.includes("入っていません"))).toBe(true);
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

    // 土地・建物の譲渡 (分離課税)。架空の土地と建物
    const separatePart = (
      id: string,
      term: "short" | "long",
      revenue: number,
      cost: number,
      expense: number,
      land = true,
    ): SeparateTransferPart => ({
      id,
      name: `架空の${land ? "土地" : "建物"} ${id}`,
      assetKind: land ? "土地" : "建物",
      land,
      term,
      acquiredAt: term === "long" ? "2012-04-01" : "2022-04-01",
      disposedAt: "2025-06-30",
      revenue,
      cost,
      expense,
      gain: revenue - cost - expense,
    });

    it("所得税: 土地を売った年 (第三表。国税庁「譲渡所得の申告のしかた」の記載例と同じ数字)", () => {
      // 記載例: 第一表 ⑫ 4,930,000・㉚ 680,000 / 長期 (一般) の収入 50,124,000・必要経費 4,308,700・差引金額 45,815,300 /
      // (78) 4,250,000 → (86) 422,500 / (80) 45,815,000 → (88) 6,872,250 / (94) 7,294,750。
      // 必要経費の内訳・所得控除の内訳・所在地は、ここで仮に置いた
      const input = {
        ...APP_RETURN_INPUT,
        slips: [],
        revenue: 5_580_000,
        expense: 0,
        extraSocialInsurance: 680_000,
        separateTransfers: [separatePart("a", "long", 50_124_000, 2_506_200, 1_802_500)],
        separateChoices: { a: { location: "東京都千代田区千代田2-2" } },
      };
      const taxReturn = appTaxReturn(input);
      expect(taxReturn).toMatchObject({ taxable_income: 4_250_000, income_tax: 7_294_750, separate_tax: 6_872_250, total_income: 50_745_300 });
      const income = taxReturnToIncomeReturnData(taxReturn);
      expect(income.bunri).toEqual({
        short: undefined,
        long: {
          income: 50_124_000,
          expense: 4_308_700,
          gross: 45_815_300,
          net: 45_815_300,
          special: 0,
          kazei: 45_815_000,
          zei: 6_872_250,
          place: "東京都千代田区千代田2-2",
        },
        kazei_sogo: 4_250_000,
        zei_sogo: 422_500,
        articles: [],
      });
      const xtx = buildShotokuShinkokuXtx(fixtureContext(), { income });
      const xml = xtx.xml;
      // 第一表: ⑫ はそのまま・㉛ (課税される所得金額) は空欄・㉜ (税額) は第三表の (94)
      expect(xml).toContain("<ABB00410>4930000</ABB00410>");
      expect(xml).not.toContain("<ABB00580>");
      expect(xml).toContain("<ABB00590>7294750</ABB00590>");
      // 第三表: 収入金額 (セ)・所得金額 (69)
      expect(xml).toContain("<ABL00010><ABL00020><ABL00060><ABL00070>50124000</ABL00070></ABL00060></ABL00020></ABL00010>");
      expect(xml).toContain("<ABL00190><ABL00200><ABL00240><ABL00250>45815300</ABL00250></ABL00240></ABL00200></ABL00190>");
      // 税金の計算: ⑫・㉚・(78)・(80) / (86)・(88) / (94)
      expect(xml).toContain(
        "<ABL00430><ABL00440>4930000</ABL00440><ABL00450>680000</ABL00450>" +
          "<ABL00460><ABL00470>4250000</ABL00470><ABL00490>45815000</ABL00490></ABL00460>" +
          "<ABL00540><ABL00550>422500</ABL00550><ABL00570>6872250</ABL00570></ABL00540>" +
          "<ABL00620>7294750</ABL00620></ABL00430>"
      );
      // 分離課税の短期・長期譲渡所得に関する事項: 区分・所得の生ずる場所・必要経費・差引金額 / (100)。特別控除は無い
      expect(xml).toContain(
        "<ABL00720><ABL00730><ABL00740>長期・一般</ABL00740><ABL00750>東京都千代田区千代田2-2</ABL00750>" +
          "<ABL00780>4308700</ABL00780><ABL00790>45815300</ABL00790></ABL00730><ABL00860>45815300</ABL00860></ABL00720>"
      );
      expect(xml).not.toContain("<ABL00640>");
      expect(xml).not.toContain("<ABL00863>");
      expect(xml).toContain("<KOA020-3");
      expect(xml).not.toContain("<KOA020-4");
      const issues = crossCheckShotoku(income);
      expect(issues.some((m) => m.includes("第三表") && m.includes("【土地・建物用】"))).toBe(true);
      expect(issues.some((m) => m.includes("所在地"))).toBe(false);
      expect(validate(xml, "RKO0010", "RKO0010-app-separate-guide")).toEqual([]);
    });

    it("所得税: 建物の損を土地の益と通算する年 (第三表の差引金額は通算した後・下の段に通算する前の額)・特別控除と条文", () => {
      // 事業 4,350,000 + 給与所得 550,000 = ⑫ 4,900,000
      // 長期 (土地): 30,000,000 − 10,000,000 − 1,000,000 = 19,000,000 / 短期 (建物): 5,000,000 − 6,000,000 = −1,000,000
      // 通算: 長期 18,000,000・短期 0 / 特別控除 (34 条の 2・1,500 万円) → 長期の所得 3,000,000
      // 合計所得金額 22,900,000 → 基礎控除 580,000 + 社会保険料 600,000 = ㉚ 1,180,000
      // (78) 3,720,000 → 316,500 / (80) 3,000,000 × 15% = 450,000 / (94) 766,500
      // 復興 766,500 × 2.1% = 16,096 / 782,596 − 源泉 20,000 = 762,596 → 762,500
      const input = {
        ...APP_RETURN_INPUT,
        separateTransfers: [
          separatePart("land", "long", 30_000_000, 10_000_000, 1_000_000),
          separatePart("shop", "short", 5_000_000, 6_000_000, 0, false),
        ],
        separateChoices: { land: { special: "s34_2" as const }, shop: { location: "東京都千代田区千代田1-1-1" } },
      };
      const taxReturn = appTaxReturn(input);
      expect(taxReturn).toMatchObject({
        total_income: 22_900_000,
        basic_deduction: 580_000,
        taxable_income: 3_720_000,
        income_tax: 766_500,
        separate_tax: 450_000,
        reconstruction_tax: 16_096,
        tax_due: 762_500,
      });
      const income = taxReturnToIncomeReturnData(taxReturn);
      applyWithholdingSlips(income, input.slips);
      const xtx = buildShotokuShinkokuXtx(fixtureContext(), { income });
      const xml = xtx.xml;
      expect(xml).not.toContain("<ABB00580>");
      expect(xml).toContain("<ABB00590>766500</ABB00590>");
      // 収入金額: 短期 (シ)・長期 (セ) / 所得金額: 短期 0・長期 3,000,000
      expect(xml).toContain("<ABL00030><ABL00040>5000000</ABL00040></ABL00030><ABL00060><ABL00070>30000000</ABL00070></ABL00060>");
      expect(xml).toContain("<ABL00210><ABL00220>0</ABL00220></ABL00210><ABL00240><ABL00250>3000000</ABL00250></ABL00240>");
      expect(xml).toContain(
        "<ABL00430><ABL00440>4900000</ABL00440><ABL00450>1180000</ABL00450>" +
          "<ABL00460><ABL00470>3720000</ABL00470><ABL00480>0</ABL00480><ABL00490>3000000</ABL00490></ABL00460>" +
          "<ABL00540><ABL00550>316500</ABL00550><ABL00560>0</ABL00560><ABL00570>450000</ABL00570></ABL00540>" +
          "<ABL00620>766500</ABL00620></ABL00430>"
      );
      // 特例適用条文: 措法 (2) 34 条の 2 第 1 項
      expect(xml).toContain(
        "<ABL00640><ABL00650><ABL00660><kubun_CD>2</kubun_CD></ABL00660><ABL00670>34</ABL00670><ABL00680>2</ABL00680><ABL00700>1</ABL00700></ABL00650></ABL00640>"
      );
      // 短期の行: 差引金額は通算した後 (0)・下の段に通算する前の額 / 長期の行: 通算した後 18,000,000・特別控除 15,000,000
      expect(xml).toContain(
        "<ABL00730><ABL00740>短期・一般</ABL00740><ABL00750>東京都千代田区千代田1-1-1</ABL00750>" +
          "<ABL00780>6000000</ABL00780><ABL00790>0</ABL00790><ABL00800>(△1,000,000)</ABL00800></ABL00730>"
      );
      expect(xml).toContain(
        "<ABL00730><ABL00740>長期・一般</ABL00740><ABL00780>11000000</ABL00780><ABL00790>18000000</ABL00790>" +
          "<ABL00800>(19,000,000)</ABL00800><ABL00850>15000000</ABL00850></ABL00730>"
      );
      expect(xml).toContain("<ABL00860>18000000</ABL00860><ABL00863>15000000</ABL00863></ABL00720>");
      const issues = crossCheckShotoku(income);
      // 所在地を入れていない区分 (長期)・通算したこと・特別控除の書類を案内する
      expect(issues.some((m) => m.includes("所在地") && m.includes("長期") && !m.includes("短期・"))).toBe(true);
      expect(issues.some((m) => m.includes("通算"))).toBe(true);
      expect(issues.some((m) => m.includes("特別控除を受ける時"))).toBe(true);
      expect(validate(xml, "RKO0010", "RKO0010-app-separate-netting")).toEqual([]);
    });

    it("所得税: 事業が赤字の年に土地を売った (第四表を付ける年は第三表を出さず、第四表 (一) の分離譲渡の行に書く)", () => {
      // 事業 −3,000,000 + 給与所得 550,000 = −2,450,000 (純損失。土地の譲渡の益とは通算しない)
      // 長期 (土地): 20,000,000 − 8,000,000 − 500,000 = 11,500,000 / 特別控除 (35 条・3,000 万円) は益まで → 11,500,000
      // 合計所得金額 11,500,000 → 基礎控除 580,000 + 社会保険料 600,000 = 1,180,000 は、引ける所得が無い
      const input = {
        ...APP_RETURN_INPUT,
        expense: 11_000_000,
        separateTransfers: [separatePart("home", "long", 20_000_000, 8_000_000, 500_000)],
        separateChoices: { home: { special: "s35" as const, location: "東京都千代田区千代田2-2" } },
      };
      const taxReturn = appTaxReturn(input);
      expect(taxReturn).toMatchObject({ net_loss: 2_450_000, total_income: 11_500_000, taxable_income: 0, income_tax: 0, separate_tax: 0 });
      const income = taxReturnToIncomeReturnData(taxReturn);
      applyWithholdingSlips(income, input.slips);
      expect(income.bunri?.long).toMatchObject({ net: 11_500_000, special: 11_500_000, kazei: 0, zei: 0 });
      const xtx = buildShotokuShinkokuXtx(fixtureContext(), { income });
      const xml = xtx.xml;
      expect(xml).not.toContain("<KOA020-3");
      expect(xml).toContain("<KOA020-4");
      expect(xml).not.toContain("<ABB00580>");
      expect(xml).toContain("<ABB00590>0</ABB00590>");
      // 第四表 (一): 経常所得の後に、長期の分離譲渡 (一般分) の行。損失額又は所得金額は、特別控除を差し引く前
      expect(xml).toContain(
        "<ABN00040><ABN00050><ABN00220><ABN00230><ABN00242><ABN00244><kubun_CD>1</kubun_CD></ABN00244></ABN00242>" +
          "<ABN00250>東京都千代田区千代田2-2</ABN00250><ABN00260>20000000</ABN00260><ABN00275>8500000</ABN00275>" +
          "<ABN00280>11500000</ABN00280><ABN00300>11500000</ABN00300></ABN00230></ABN00220></ABN00050></ABN00040>"
      );
      // 特別控除額の合計額・特例適用条文
      expect(xml).toContain("<ABN00693>11500000</ABN00693><ABN00700>措法35条第1項</ABN00700>");
      // 純損失は、土地の譲渡の益から差し引かない (第四表の合計 = 第一表の ⑫ = −2,450,000)
      expect(xml).toContain("<ABN01520>-2450000</ABN01520>");
      expect(xml).toContain("<ABB00410>-2450000</ABB00410>");
      // 第四表 (二): 翌年以後に繰り越す損失額と、医療費控除などの計算で使う所得金額の合計額
      // (第一表の合計は赤字なので 0 + 長期の分離譲渡 11,500,000。特別控除の前)
      expect(xml).toContain(
        "<ABP00010><ABP00020>2450000</ABP00020></ABP00010><ABP00310><ABP01200><ABP01445>11500000</ABP01445></ABP01200></ABP00310>"
      );
      const issues = crossCheckShotoku(income);
      expect(issues.some((m) => m.includes("第四表 (一)") && m.includes("分離譲渡"))).toBe(true);
      expect(issues.some((m) => m.includes("合計") && m.includes("違います"))).toBe(false);
      expect(validate(xml, "RKO0010", "RKO0010-app-separate-with-loss-form")).toEqual([]);
    });

    it("所得税: 土地・建物の譲渡が全体で損の年は、申告書に入れない。台帳を変えた後で計算し直していない時は知らせる", () => {
      const transfers = [separatePart("land", "long", 5_000_000, 8_000_000, 0)];
      const lossReturn = appTaxReturn({ ...APP_RETURN_INPUT, separateTransfers: transfers });
      const income = taxReturnToIncomeReturnData(lossReturn);
      expect(income.bunri).toBeUndefined();
      const xtx = buildShotokuShinkokuXtx(fixtureContext(), { income });
      expect(xtx.xml).not.toContain("<KOA020-3");
      expect(xtx.xml).toContain(`<ABB00580>${lossReturn.taxable_income}</ABB00580>`);

      // 台帳 (固定資産) から求めた内容と、保存した計算の内容を比べる
      const land: FixedAsset = {
        ...APP_ASSET,
        id: "land",
        name: "架空の土地",
        asset_account_code: "164",
        acquisition_date: "2012-04-01",
        acquisition_cost: 8_000_000,
        useful_life_years: null,
        depreciation_method: "none",
        business_ratio: 100,
        status: "sold",
        disposed_at: "2025-06-30",
        disposal_kind: "sale",
        disposal_price: 5_000_000,
      };
      const saved = appTaxReturn({ ...APP_RETURN_INPUT, separateTransfers: separateTransferPartsForYear([land], 2025) });
      expect(crossCheckSeparateTransfers(saved, [land])).toEqual([]);
      // 計算した後で、売った代金を直した
      expect(crossCheckSeparateTransfers(saved, [{ ...land, disposal_price: 9_000_000 }])).toHaveLength(1);
      // 土地・建物の譲渡を計算に入れていない申告 (この機能の前に計算した行)
      const before = crossCheckSeparateTransfers(APP_TAX_RETURN, [land]);
      expect(before).toHaveLength(1);
      expect(before[0]).toContain("まだ計算に入っていません");
      // 土地・建物を手放していない年は、何も言わない
      expect(crossCheckSeparateTransfers(APP_TAX_RETURN, [APP_ASSET])).toEqual([]);
    });

    it("第四表の特例適用条文・通算する前の額の括弧書きは、e-Tax で使える文字だけで書く", () => {
      expect(bracketedAmount(-1_000_000)).toBe("(△1,000,000)");
      expect(bracketedAmount(19_000_000)).toBe("(19,000,000)");
      expect(bracketedAmount(-9_999_999_999_999).length).toBeLessThanOrEqual(20);
      expect(separateArticleText({ jo: 35, no: 2, ko: 1 })).toBe("措法35条の2第1項");
      expect(separateArticleText({ jo: 35, ko: 1 })).toBe("措法35条第1項");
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
