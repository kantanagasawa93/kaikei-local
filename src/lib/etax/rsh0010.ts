/**
 * 消費税及び地方消費税の申告 (一般・個人) RSH0010 (v23.2.0) の XTX を作る。
 *
 * スキーマ: specs/etax/e-tax19/19XMLスキーマ/shohi/RSH0010-232.xsd
 *
 * 入れる帳票:
 *   本則課税: SHA010 (申告書 第一表・第二表・v10.0) + 付表 1-3 (SHB017) + 付表 2-3 (SHB033)
 *   2 割特例: SHA010 + 付表 6 (SHB070)。第一表の参考事項「控除税額の計算方法」を 8 (2 割特例) にする
 *            (2 割特例は、一般用・簡易課税用のどちらの申告書でも申告できる。このアプリは一般用で作る)
 * 金額は第一表の AAJ (消費税)・AAK (地方消費税) と、第二表の AAP〜AAW、付表 (shohi-fuhyo.ts) に入れる。
 *
 * 出していないもの:
 *   - 返還等対価に係る税額 (第一表 ⑤。売上の返品・値引きは、課税売上から差し引いて計算している)・
 *     付記事項 (割賦基準など)・基準期間の課税売上高。アプリが持っていない
 * 還付を受ける口座 (AAI00190) は、税金が戻る申告の時に、納税者情報の口座を指す (登録してある時)。
 */

import type { EtaxContext, XtxDocument } from "./types";
import { EMBEDDED_FORM_VERSIONS, FORM_VERSIONS, NAMESPACES, PROCEDURE_CODES, buildXtxFileName } from "./codes";
import { type XmlNode, elc } from "./xml-builder";
import { wrapInEnvelope } from "./envelope";
import { buildItSection } from "./it-section";
import { formAttrs, group, kubun, yen } from "./parts";
import {
  type ShohiPurchaseTableData,
  type ShohiRateTableData,
  type ShohiSpecialTableData,
  buildSHB017,
  buildSHB033,
  buildSHB070,
} from "./shohi-fuhyo";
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
 * 消費税の申告書 (一般用 = 本則課税) に入れる金額。
 */
export interface ConsumptionTaxStandardData extends ShohiCommonData {
  /** 控除過大調整税額 → 第一表 ③ (AAJ00030) */
  kojo_kadai_chosei?: number;
  /**
   * 控除税額の計算方法 → 参考事項 (AAM00020)。
   * kobetsu = 個別対応方式 (1) / ikkatsu = 一括比例配分方式 (2) / zengaku = 全額控除 (3) /
   * niwari = 税額控除に係る経過措置の適用 (2 割特例) (8)
   */
  kojo_keisan_hoho?: "kobetsu" | "ikkatsu" | "zengaku" | "niwari";
  /** 課税売上割合の分子: 課税資産の譲渡等の対価の額 (税抜の課税売上 + 免税売上) → 第一表 ⑮ (AAJ00180) */
  kazei_shisan_taika?: number;
  /** 課税売上割合の分母: 資産の譲渡等の対価の額 (⑮ + 非課税売上) → 第一表 ⑯ (AAJ00190) */
  shisan_taika?: number;
  /** 付表 1-3 (本則課税の時) */
  fuhyo13?: ShohiRateTableData;
  /** 付表 2-3 (本則課税の時) */
  fuhyo23?: ShohiPurchaseTableData;
  /** 付表 6 (2 割特例の時) */
  fuhyo6?: ShohiSpecialTableData;
}

const TAGS: ShohiTags = {
  header1: "AAI",
  tax: "AAJ",
  local: "AAK",
  header2: "AAN",
  base2: "AAP00000",
  taika: "AAQ",
  tax2: "AAS00000",
  taxByRate: "AAT",
  localBase: "AAW",
};

const KEISAN_HOHO_CODES = { kobetsu: 1, ikkatsu: 2, zengaku: 3, niwari: 8 } as const;

/** SHA010 (申告書 第一表・第二表) */
export function buildSHA010Part(ctx: EtaxContext, d: ConsumptionTaxStandardData): XmlNode {
  const page1: Array<XmlNode | undefined> = [
    buildShohiHeader1(ctx, TAGS, { refund: shohiHasRefund(d) }),
    buildShohiTax(d, TAGS, {
      after2: yen("AAJ00030", d.kojo_kadai_chosei),
      tail: [group("AAJ00170", [yen("AAJ00180", d.kazei_shisan_taika), yen("AAJ00190", d.shisan_taika)])],
    }),
    buildShohiLocal(d, TAGS),
    group("AAM00000", [d.kojo_keisan_hoho ? kubun("AAM00020", KEISAN_HOHO_CODES[d.kojo_keisan_hoho]) : undefined]),
  ];

  return elc(
    "SHA010",
    [
      elc("SHA010-1", page1.filter((n): n is XmlNode => !!n), { page: 1 }),
      elc("SHA010-2", buildShohiPage2(ctx, d, TAGS), { page: 1 }),
    ],
    formAttrs(ctx, EMBEDDED_FORM_VERSIONS.SHA010, "SHA010")
  );
}

/**
 * 消費税の申告 (一般用) の XTX を組み立てる。
 */
export function buildConsumptionTaxStandardXtx(ctx: EtaxContext, data: ConsumptionTaxStandardData): XtxDocument {
  const procedureCode = PROCEDURE_CODES.SHOHI_KOJIN_IPPAN;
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
    // RSH0010 の帳票の並び: SHA010 → SHB017 (付表 1-3) → SHB033 (付表 2-3) → SHB070 (付表 6)
    formParts: [
      buildSHA010Part(ctx, data),
      ...(data.fuhyo13 ? [buildSHB017(data.fuhyo13, formAttrs(ctx, EMBEDDED_FORM_VERSIONS.SHB017, "SHB017"))] : []),
      ...(data.fuhyo23 ? [buildSHB033(data.fuhyo23, formAttrs(ctx, EMBEDDED_FORM_VERSIONS.SHB033, "SHB033"))] : []),
      ...(data.fuhyo6 ? [buildSHB070(data.fuhyo6, formAttrs(ctx, EMBEDDED_FORM_VERSIONS.SHB070, "SHB070"))] : []),
    ],
  });

  return {
    procedureCode,
    version,
    suggestedFileName: buildXtxFileName(procedureCode, ctx.fiscalYear, ctx.sakuseiDay),
    xml,
  };
}
