/**
 * 消費税及び地方消費税の申告 (簡易課税・個人) RSH0030 (v23.2.0) の XTX を作る。
 *
 * スキーマ: specs/etax/e-tax19/19XMLスキーマ/shohi/RSH0030-232.xsd
 *
 * 入れる帳票は SHA020 (簡易課税用の申告書 第一表・第二表・v9.0) だけ。
 * (一般用の SHA010 は、この手続きには入れられない。以前は SHA010 を入れていて不適合だった)
 *
 * 出していないもの:
 *   - 付表 4-3・付表 5-3 (SHB043 / SHB047)。みなし仕入率の計算は付表 5-3 に書くもの。e-Tax で読み込んだ後に、
 *     付表が無いことを指摘されないかは利用者が確かめる
 *   - 事業区分ごとの課税売上高 (参考事項・千円単位)。端数の扱いが手元の仕様書に無いので、売上割合だけを出す
 *   - 貸倒回収に係る消費税額 (第一表 ③)・返還等対価・貸倒れ (⑤⑥)・基準期間の課税売上高 (⑯)・付記事項・還付口座
 */

import type { EtaxContext, XtxDocument } from "./types";
import { EMBEDDED_FORM_VERSIONS, FORM_VERSIONS, NAMESPACES, PROCEDURE_CODES, buildXtxFileName } from "./codes";
import { type XmlNode, el, elc } from "./xml-builder";
import { wrapInEnvelope } from "./envelope";
import { buildItSection } from "./it-section";
import { formAttrs, yen } from "./parts";
import {
  type ShohiCommonData,
  type ShohiTags,
  buildShohiHeader1,
  buildShohiLocal,
  buildShohiPage2,
  buildShohiTax,
} from "./shohi-common";

/**
 * みなし仕入率の事業区分 (第 1 種〜第 6 種)
 *   1: 卸売業 90% / 2: 小売業 80% / 3: 製造業等 70% / 4: その他 60% / 5: サービス業等 50% / 6: 不動産業 40%
 */
export type MinashiJigyoKubun = 1 | 2 | 3 | 4 | 5 | 6;

/**
 * 消費税の申告書 (簡易課税用) に入れる金額。
 */
export interface ConsumptionTaxSimplifiedData extends ShohiCommonData {
  /** 事業区分 (1 種類の事業だけを営んでいる前提) → 参考事項の「売上割合」を 100% にする */
  jigyo_kubun: MinashiJigyoKubun;
  /** この課税期間の課税売上高 (税抜) → 第一表 ⑮ (ABI00170) */
  kazei_uriage?: number;
}

const TAGS: ShohiTags = {
  header1: "ABH",
  tax: "ABI",
  local: "ABJ",
  header2: "ABM",
  base2: "ABO00000",
  taika: "ABP",
  tax2: "ABR00000",
  taxByRate: "ABS",
  localBase: "ABV",
};

/** 参考事項「事業区分」の、区分ごとの入れ物と売上割合のタグ (ABL00030〜ABL00200) */
const JIGYO_KUBUN_TAGS: Record<MinashiJigyoKubun, { group: string; ratio: string }> = {
  1: { group: "ABL00030", ratio: "ABL00050" },
  2: { group: "ABL00060", ratio: "ABL00080" },
  3: { group: "ABL00090", ratio: "ABL00110" },
  4: { group: "ABL00120", ratio: "ABL00140" },
  5: { group: "ABL00150", ratio: "ABL00170" },
  6: { group: "ABL00180", ratio: "ABL00200" },
};

/** SHA020 (簡易課税用の申告書 第一表・第二表) */
export function buildSHA020Part(ctx: EtaxContext, d: ConsumptionTaxSimplifiedData): XmlNode {
  const kubunTags = JIGYO_KUBUN_TAGS[d.jigyo_kubun];
  const page1: XmlNode[] = [
    buildShohiHeader1(ctx, TAGS),
    buildShohiTax(d, TAGS, { tail: [yen("ABI00170", d.kazei_uriage)] }),
    buildShohiLocal(d, TAGS),
    // 参考事項: 事業が 1 種類なので、その区分の売上割合が 100.0% (書式は ZZZ.Z)
    elc("ABL00000", [elc("ABL00020", [elc(kubunTags.group, [el(kubunTags.ratio, "100.0")])])]),
  ];

  return elc(
    "SHA020",
    [elc("SHA020-1", page1, { page: 1 }), elc("SHA020-2", buildShohiPage2(ctx, d, TAGS), { page: 1 })],
    formAttrs(ctx, EMBEDDED_FORM_VERSIONS.SHA020, "SHA020")
  );
}

/**
 * 消費税の申告 (簡易課税用) の XTX を組み立てる。
 */
export function buildConsumptionTaxSimplifiedXtx(ctx: EtaxContext, data: ConsumptionTaxSimplifiedData): XtxDocument {
  const procedureCode = PROCEDURE_CODES.SHOHI_KOJIN_KANI;
  const version = FORM_VERSIONS[procedureCode];

  const xml = wrapInEnvelope({
    procedureCode,
    version,
    namespace: NAMESPACES.shohi,
    ctx,
    itSection: buildItSection(ctx, {
      procedureCode,
      kazeiKikan: { from: data.kazei_from, to: data.kazei_to },
    }),
    formParts: [buildSHA020Part(ctx, data)],
  });

  return {
    procedureCode,
    version,
    suggestedFileName: buildXtxFileName(procedureCode, ctx.fiscalYear, ctx.sakuseiDay),
    xml,
  };
}
