/**
 * e-Tax モジュール公開API。
 *
 * 呼び出し側は `@/lib/etax` から関数・型を import する。
 */

export * from "./types";
export * from "./codes";
export {
  escapeXml,
  renderDocument,
  renderNode,
  el,
  elc,
  ref,
  empty,
  type XmlNode,
  type Attrs,
} from "./xml-builder";
export { buildCatalog, buildProcedureRoot, buildXtx, wrapInEnvelope } from "./envelope";
export { buildItSection, itRef, itTaxpayerIds, type ItFiling } from "./it-section";
export {
  validateTaxpayer,
  splitErrors,
  toFieldMap,
  normalizePostal,
  normalizePhone,
  normalizeRiyoshaId,
} from "./validator";
export {
  loadTaxpayerInfo,
  saveTaxpayerInfo,
  emptyTaxpayerInfo,
  loadYoteiNouzei,
  saveYoteiNouzei,
  normalizeYoteiNouzei,
  yoteiNouzeiSettingId,
  EMPTY_YOTEI_NOUZEI,
  type YoteiNouzei,
} from "./storage";
export { buildEtaxConfirmationPdf, type EtaxPdfInput } from "./pdf";
export {
  crossCheckCarriedLosses,
  crossCheckSeparateTransfers,
  crossCheckShotoku,
  crossCheckFixedAssets,
} from "./cross-check";
export { buildKOB210Part, type SubsidyStatement } from "./kob210";
export { buildKOC020Part, transferStatements, type GeneralTransferStatement } from "./koc020";
export {
  buildKOZ090Part,
  buildLossCarrybackClaimXtx,
  lossCarrybackClaimNotes,
  lossCarrybackClaimProblems,
  type LossCarrybackClaimData,
} from "./koz090";
export {
  BANK_KIND_LABELS,
  BRANCH_KIND_LABELS,
  DEPOSIT_KIND_LABELS,
  hasRefundAccount,
  hasRefundAccountInput,
  normalizeRefundAccount,
  refundAccountProblems,
  refundAccountSummary,
  type BankKind,
  type BranchKind,
  type DepositKind,
} from "./refund-account";
export {
  taxReturnToIncomeReturnData,
  aggregateBlueReturnData,
  consumptionResultToStandardData,
  consumptionResultToSimplifiedData,
  consumptionResultToSpecialData,
  withholdingSlipsToIncomeDetails,
  applyWithholdingSlips,
  INCOME_DETAIL_KIND,
  slipsMissingPayer,
  fixedAssetsToDepreciationItems,
  fixedAssetsToSubsidyStatements,
  taxReturnToTransferStatements,
  separateToReturnData,
  aggregateBalanceSheet,
  buildBalanceSheet,
  type BalanceSheetAggregate,
  type JournalLike,
  type JournalLineLike,
  type ShohiMappingContext,
} from "./mapping";

// 所得税申告 (RKO0010) - 申告書 + 青色決算書を含む
export {
  type ShotokuShinkokuData,
  buildShotokuShinkokuXtx,
} from "./rko0010";

// サブ帳票の型定義も公開する
export {
  type IncomeReturnData,
  type IncomeBreakdownItem,
  type ShakaiHokenMeisai,
  type HaigushaInfo,
  type FuyoShinzokuInfo,
  type SenjushaInfo,
  type LossReturnData,
  type CarriedLossRow,
  type SeparateArticle,
  type SeparateReturnData,
  type SeparateReturnTerm,
  bracketedAmount,
  buildKOA020Part,
  incomeReturnHasRefund,
  needsLossForm,
  separateArticleText,
  separateTaxTotal,
  settleThirdPeriod,
} from "./koa020";
export {
  type BlueReturnData,
  type MonthlyAmount,
  type BalanceSheetData,
  type BalanceSheetExtraRow,
  BS_EXTRA_ROWS_MAX,
  type DepreciationItem,
  type BlueProfitLoss,
  buildKOA210Part,
  computeBlueProfitLoss,
} from "./koa210";

// 消費税申告 (独立した XTX)
export {
  type ConsumptionTaxStandardData,
  buildConsumptionTaxStandardXtx,
  buildSHA010Part,
} from "./rsh0010";
export {
  type ConsumptionTaxSimplifiedData,
  type MinashiJigyoKubun,
  buildConsumptionTaxSimplifiedXtx,
  buildSHA020Part,
} from "./rsh0030";
export { type ShohiCommonData, type ShohiRateAmounts, shohiHasRefund } from "./shohi-common";
export { etaxText, findUnsupportedChars, splitPhone } from "./parts";
