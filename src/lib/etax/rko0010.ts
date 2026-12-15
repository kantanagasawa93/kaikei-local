/**
 * 所得税及び復興特別所得税申告 (RKO0010) - 令和7年分 (v25.0.0) の XTX 全体を生成。
 *
 * スキーマ: specs/etax/e-tax19/19XMLスキーマ/shotoku/RKO0010-250.xsd
 *
 * この手続 ID の中に KOA020 (申告書)、KOA210 (青色申告決算書) 等が
 * 帳票個別部分として兄弟要素で格納される。
 *
 * XTX 構造:
 *   <DATA id="DATA">
 *     <RKO0010 VR="25.0.0" id="RKO0010">
 *       <CATALOG>...</CATALOG>
 *       <CONTENTS>
 *         <IT>...</IT>
 *         <KOA020 VR="23.0" ...>...</KOA020>  ← 申告書 (必須)
 *         <KOA210 VR="11.0" ...>...</KOA210>  ← 青色決算書 (任意)
 *         <KOB210 VR="3.0" ...>...</KOB210>   ← 国庫補助金等の明細書 (補助金ごと・任意)
 *         <KOC020 VR="8.0" ...>...</KOC020>   ← 譲渡所得の内訳書【総合譲渡用】 (譲渡した資産ごと・任意)
 *       </CONTENTS>
 *     </RKO0010>
 *   </DATA>
 */

import type { EtaxContext, XtxDocument } from "./types";
import {
  PROCEDURE_CODES,
  FORM_VERSIONS,
  NAMESPACES,
  buildXtxFileName,
} from "./codes";
import { wrapInEnvelope } from "./envelope";
import { buildItSection } from "./it-section";
import {
  type IncomeReturnData,
  buildKOA020Part,
  incomeReturnHasRefund,
} from "./koa020";
import {
  type BlueReturnData,
  buildKOA210Part,
} from "./koa210";
import { type SubsidyStatement, buildKOB210Part } from "./kob210";
import { type GeneralTransferStatement, buildKOC020Part } from "./koc020";

/**
 * 所得税申告 (確定申告) データ。青色申告決算書 (blue) は任意 (任意で組み込める)。
 */
export interface ShotokuShinkokuData {
  /** 確定申告書 (必須) */
  income: IncomeReturnData;
  /** 青色申告決算書 (青色申告者のみ) */
  blue?: BlueReturnData;
  /** 国庫補助金等の総収入金額不算入に関する明細書 (補助金 1 件ごとに 1 枚。白色でも付ける) */
  subsidies?: SubsidyStatement[];
  /** 譲渡所得の内訳書【総合譲渡用】 (車・機械などを売った年。譲渡した資産 1 つごとに 1 枚) */
  transfers?: GeneralTransferStatement[];
}

/**
 * 所得税申告 XTX を組み立てる。
 */
export function buildShotokuShinkokuXtx(
  ctx: EtaxContext,
  data: ShotokuShinkokuData
): XtxDocument {
  const procedureCode = PROCEDURE_CODES.SHOTOKU_SHINKOKU;
  const version = FORM_VERSIONS[procedureCode];

  // 還付先の口座は、税金が戻る申告の時だけ IT 部に出す (第一表の「還付される税金の受取場所」から指す)
  const itSection = buildItSection(ctx, { procedureCode, refundAccount: incomeReturnHasRefund(data.income) });

  const formParts = [buildKOA020Part(ctx, data.income)];
  if (data.blue) {
    formParts.push(buildKOA210Part(ctx, data.blue));
  }
  // 手続きの XSD が決めている順番: KOA020 → … → KOA210 → … → KOB210 → … → KOC020
  (data.subsidies ?? []).forEach((s, i) => formParts.push(buildKOB210Part(ctx, s, i + 1)));
  (data.transfers ?? []).forEach((s, i) => formParts.push(buildKOC020Part(ctx, s, i + 1)));

  const xml = wrapInEnvelope({
    procedureCode,
    version,
    namespace: NAMESPACES.shotoku,
    ctx,
    itSection,
    formParts,
  });

  return {
    procedureCode,
    version,
    suggestedFileName: buildXtxFileName(procedureCode, ctx.fiscalYear, ctx.sakuseiDay),
    xml,
  };
}
