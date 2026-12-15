/**
 * 消費税及び地方消費税の申告 (簡易課税・個人) RSH0030 (v23.2.0) の XTX を作る。
 *
 * スキーマ: specs/etax/e-tax19/19XMLスキーマ/shohi/RSH0030-232.xsd
 *
 * 入れる帳票は SHA020 (簡易課税用の申告書 第一表・第二表・v9.0) + 付表 4-3 (SHB047) + 付表 5-3 (SHB067)。
 * (一般用の SHA010 は、この手続きには入れられない。以前は SHA010 を入れていて不適合だった)
 *
 * 参考事項の「事業区分」: 区分ごとの課税売上高は千円単位で、千円未満を四捨五入する
 * (帳票間チェック: 付表 5-3 ⑦C〜⑫C の「千円未満四捨五入後の千円単位の値」と照合される)。売上割合は付表 5-3 と同じ値。
 *
 * 出していないもの:
 *   - 貸倒回収に係る消費税額 (第一表 ③)・返還等対価に係る税額 (⑤)・基準期間の課税売上高 (⑯)・付記事項
 */

import type { EtaxContext, XtxDocument } from "./types";
import { EMBEDDED_FORM_VERSIONS, FORM_VERSIONS, NAMESPACES, PROCEDURE_CODES, buildXtxFileName } from "./codes";
import { type XmlNode, el, elc } from "./xml-builder";
import { wrapInEnvelope } from "./envelope";
import { buildItSection } from "./it-section";
import { formAttrs, kubun, yen } from "./parts";
import { type ShohiDeemedTableData, type ShohiRateTableData, buildSHB047, buildSHB067 } from "./shohi-fuhyo";
import {
  type ShohiCommonData,
  type ShohiTags,
  buildShohiHeader1,
  shohiHasRefund,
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
  /** 事業区分 (1 種類の事業の時)。jigyo_uriage を渡さなければ、この区分の売上割合を 100% にする */
  jigyo_kubun: MinashiJigyoKubun;
  /**
   * 参考事項「事業区分」の行 (売上のある区分だけ)。
   * sales = 課税売上高 (税抜・免税売上を除く・円)。千円未満を四捨五入して千円単位で書く / ratio = 売上割合 (%・"75.3")
   */
  jigyo_uriage?: { kubun: MinashiJigyoKubun; sales: number; ratio: string }[];
  /** 特例計算適用 (令 57 ③) の有無 → 参考事項 (ABL00210)。2 種類以上の事業の時だけ渡す */
  tokurei_keisan?: boolean;
  /** この課税期間の課税売上高 (税抜) → 第一表 ⑮ (ABI00170) */
  kazei_uriage?: number;
  /** 付表 4-3 */
  fuhyo43?: ShohiRateTableData;
  /** 付表 5-3 (1 種類の事業の専業者・2 種類以上の事業) */
  fuhyo53?: Omit<ShohiDeemedTableData, "jigyoKubun">;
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

/** 参考事項「事業区分」の、区分ごとの入れ物・課税売上高 (千円)・売上割合のタグ (ABL00030〜ABL00200) */
const JIGYO_KUBUN_TAGS: Record<MinashiJigyoKubun, { group: string; sales: string; ratio: string }> = {
  1: { group: "ABL00030", sales: "ABL00040", ratio: "ABL00050" },
  2: { group: "ABL00060", sales: "ABL00070", ratio: "ABL00080" },
  3: { group: "ABL00090", sales: "ABL00100", ratio: "ABL00110" },
  4: { group: "ABL00120", sales: "ABL00130", ratio: "ABL00140" },
  5: { group: "ABL00150", sales: "ABL00160", ratio: "ABL00170" },
  6: { group: "ABL00180", sales: "ABL00190", ratio: "ABL00200" },
};

/** 円 → 千円 (千円未満を四捨五入) */
export function toThousandYen(amount: number): number {
  return Math.floor((Math.max(0, Math.round(amount)) + 500) / 1000);
}

/** SHA020 (簡易課税用の申告書 第一表・第二表) */
export function buildSHA020Part(ctx: EtaxContext, d: ConsumptionTaxSimplifiedData): XmlNode {
  // 参考事項「事業区分」: 渡された行を区分の番号順に書く。無ければ、1 種類の事業として売上割合 100.0% (書式は ZZZ.Z)
  const rows: { kubun: MinashiJigyoKubun; sales?: number; ratio: string }[] =
    d.jigyo_uriage && d.jigyo_uriage.length > 0
      ? [...d.jigyo_uriage].sort((a, b) => a.kubun - b.kubun)
      : [{ kubun: d.jigyo_kubun, ratio: "100.0" }];
  const page1: XmlNode[] = [
    buildShohiHeader1(ctx, TAGS, { refund: shohiHasRefund(d) }),
    buildShohiTax(d, TAGS, { tail: [yen("ABI00170", d.kazei_uriage)] }),
    buildShohiLocal(d, TAGS),
    elc("ABL00000", [
      elc(
        "ABL00020",
        rows.map((r) => {
          const t = JIGYO_KUBUN_TAGS[r.kubun];
          return elc(t.group, [
            ...(r.sales !== undefined ? [yen(t.sales, toThousandYen(r.sales))!] : []),
            el(t.ratio, r.ratio),
          ]);
        }),
      ),
      // 特例計算適用 (令 57 ③): 1 = 有 / 2 = 無
      ...(d.tokurei_keisan !== undefined ? [kubun("ABL00210", d.tokurei_keisan ? 1 : 2)] : []),
    ]),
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
      // 還付先の口座は、税金が戻る申告の時だけ出す
      refundAccount: shohiHasRefund(data),
    }),
    // RSH0030 の帳票の並び: SHA020 → SHB047 (付表 4-3) → SHB067 (付表 5-3)
    formParts: [
      buildSHA020Part(ctx, data),
      ...(data.fuhyo43 ? [buildSHB047(data.fuhyo43, formAttrs(ctx, EMBEDDED_FORM_VERSIONS.SHB047, "SHB047"))] : []),
      ...(data.fuhyo53
        ? [
            buildSHB067(
              { ...data.fuhyo53, jigyoKubun: data.jigyo_kubun },
              formAttrs(ctx, EMBEDDED_FORM_VERSIONS.SHB067, "SHB067"),
            ),
          ]
        : []),
    ],
  });

  return {
    procedureCode,
    version,
    suggestedFileName: buildXtxFileName(procedureCode, ctx.fiscalYear, ctx.sakuseiDay),
    xml,
  };
}
