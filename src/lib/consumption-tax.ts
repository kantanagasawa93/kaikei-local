/**
 * 消費税の集計と計算 (個人事業者・課税期間は暦年)。
 *
 * 以前は消費税のページの中で計算していて、次の不具合があった:
 *   - 申告データがある年は「課税売上 = 売上の合計」「課税仕入 = 経費の合計」として計算していた
 *     (租税公課・保険料・減価償却費・給料のような、課税仕入にならない経費まで控除していた)
 *   - 税率を 10% だけで計算していた (軽減税率 8% の売上・仕入が、10% として計算されていた)
 *   - 2 割特例を選んでも、本則課税で計算していた
 *   - 国税と地方税を分けずに 10% で計算していたので、申告書 (e-Tax) の金額と端数が合わなかった
 *   - 輸出免税の売上を、10% の課税売上として計算していた
 *
 * ここでは、申告書 (第一表 + 付表) と同じ順番・同じ端数処理で計算する:
 *   課税標準額            税率ごとに、税込の課税売上 × 100/110 (軽減は 100/108) → 千円未満切捨て
 *   消費税額 (国税)       課税標準額 × 7.8% (軽減は 6.24%)
 *   控除対象仕入税額      本則: 税率ごとに、税込の課税仕入 × 7.8/110 (軽減は 6.24/108)  [割戻し計算]
 *                               インボイスの無い仕入は、さらに経過措置の割合 (80%・70%…) を掛ける
 *                         簡易: 消費税額 × みなし仕入率 (事業が 2 種類以上ある時は、付表 5-3 の原則計算と
 *                               75% の特例計算のうち、控除が一番多いもの。computeSimplifiedCredit)
 *                         2 割特例: 消費税額 × 80% / 3 割特例: 消費税額 × 70%
 *   貸倒れに係る税額      税区分「貸倒れ」の税込の額 × 7.8/110 (軽減は 6.24/108)。どの方式でも差し引く (申告書 ⑥)
 *   差引税額 (国税)       消費税額 − (控除対象仕入税額 + 貸倒れに係る税額) → 百円未満切捨て (多ければ還付)
 *   地方消費税 (譲渡割額) 差引税額 × 22/78 → 百円未満切捨て
 *
 * 家事按分 (allocations.ts) を帳簿に反映した科目は、家事分を課税仕入から除く
 * (家事で使う分は課税仕入にならない。按分の仕訳は「対象外」で振り替えるので、税区分の集計だけでは除けない)。
 *
 * インボイスの無い仕入 (免税事業者などからの仕入。税区分「課対仕入(インボイスなし)」) は、仕訳の日付で
 * 経過措置の割合を決めて控除する (2023-10〜2026-09 は 80%・2026-10〜2028-09 は 70%・2028-10〜2030-09 は 50%・
 * 2030-10〜2031-09 は 30%。令和 8 年度改正)。付表 2-3 の ⑪⑫ に書く金額。
 *
 * 中間納付をした年は、納付税額から差し引く (多く納めていた分は中間納付還付税額)。
 *
 * 売上の返品・値引き (売上対価の返還等) は、売上と同じ税区分で借方に入れると、課税売上から差し引いて計算する
 * (売上から控除する経理を続けていれば認められる方法。国税庁 No.6359)。申告書 ⑤「返還等対価に係る税額」には書かない。
 *
 * 対応していないもの (画面に注意書きを出す):
 *   - 事業専用割合が 100% でない固定資産の購入のうち、固定資産台帳で買った時の仕訳と結び付けていないもの
 *     (結び付けたものは、事業で使う割合の分だけを課税仕入に数える)
 *   - 貸倒れにした売掛金を後で回収した時 (貸倒回収に係る消費税額)
 *   - 課税売上割合が 95% 未満の時の個別対応方式 (一括比例配分方式で計算する)
 *   - 一の免税事業者などからの仕入が年 1 億円を超える時の、経過措置の上限 (個人は 2027 年分から)
 *
 * 2 割特例は令和 8 年分 (2026 年) まで。令和 9・10 年分 (2027・2028 年) は、個人事業者に限り 3 割特例
 * (納付税額を売上税額の 3 割にできる)。国税庁「インボイス制度に関する令和 8 年度税制改正について」。
 */

import { classifyAccountCode, loadAccountCategoryMap, type AccountCategoryMap } from "@/lib/accounts";
import { getSettingStrict, setSetting } from "@/lib/app-settings";
import { db } from "@/lib/localDb";
import { TAX_CLASSES } from "@/lib/tax-classes";
import { disposalYearMonth, isTransferKind } from "@/lib/depreciation";
import { allocationLineText, allocationMatcher, type AllocationRule } from "@/lib/allocations";
import type { FixedAsset } from "@/types";

/** 税率ごとの金額 (standard = 10% / reduced = 軽減 8%) */
export interface RateAmounts {
  standard: number;
  reduced: number;
}

export type ConsumptionMethod = "standard" | "simplified" | "special";

/** 簡易課税の事業区分 (値は、これまで画面で使っていた名前のまま) */
export const SIMPLIFIED_BUSINESS_TYPES = [
  { value: "wholesale", kubun: 1, label: "第一種 (卸売業)", deemedRate: 90 },
  { value: "retail", kubun: 2, label: "第二種 (小売業・農林漁業の飲食料品)", deemedRate: 80 },
  { value: "manufacturing", kubun: 3, label: "第三種 (製造業・建設業・農林漁業など)", deemedRate: 70 },
  { value: "other", kubun: 4, label: "第四種 (飲食店業・その他)", deemedRate: 60 },
  { value: "service", kubun: 5, label: "第五種 (サービス業・運輸通信業・金融保険業)", deemedRate: 50 },
  { value: "real_estate", kubun: 6, label: "第六種 (不動産業)", deemedRate: 40 },
] as const;

export type SimplifiedBusinessType = (typeof SIMPLIFIED_BUSINESS_TYPES)[number]["value"];

/** 事業区分の番号 (第一種 = 1 … 第六種 = 6)。番号が小さいほど、みなし仕入率が高い */
export type BusinessKubun = 1 | 2 | 3 | 4 | 5 | 6;
export const BUSINESS_KUBUNS: readonly BusinessKubun[] = [1, 2, 3, 4, 5, 6];

/** 事業用の固定資産 (自分で使っていたもの) を売った時の事業区分 = 第四種 (消費税法基本通達 13-2-9) */
export const ASSET_SALE_KUBUN: BusinessKubun = 4;

export function businessKubunOf(kubun: number) {
  return SIMPLIFIED_BUSINESS_TYPES.find((b) => b.kubun === kubun) ?? SIMPLIFIED_BUSINESS_TYPES[4];
}

export const DEFAULT_BUSINESS_TYPE: SimplifiedBusinessType = "service";

export function businessTypeOf(value: string | null | undefined) {
  return SIMPLIFIED_BUSINESS_TYPES.find((b) => b.value === value) ?? SIMPLIFIED_BUSINESS_TYPES[4];
}

/** インボイス登録を機に課税事業者になった人の特例 (2 割特例・3 割特例) */
export interface SpecialRule {
  /** 「2割特例」「3割特例」 */
  name: string;
  /** 納付税額が、売上税額の何 % になるか */
  payPercent: number;
  /** 特別控除税額が、売上税額の何 % か */
  creditPercent: number;
}

/**
 * その年分で使える特例。使えない年は null。
 *   2 割特例: 令和 5 年 10 月 1 日〜令和 8 年 9 月 30 日を含む課税期間 = 個人は 2023〜2026 年分
 *   3 割特例: 個人事業者の令和 9 年分・令和 10 年分 (2027・2028 年分)
 */
export function specialRuleFor(year: number): SpecialRule | null {
  if (year >= 2023 && year <= 2026) return { name: "2割特例", payPercent: 20, creditPercent: 80 };
  if (year === 2027 || year === 2028) return { name: "3割特例", payPercent: 30, creditPercent: 70 };
  return null;
}

/**
 * インボイス (適格請求書) の無い課税仕入を、何 % 控除できるか (経過措置。仕入をした日で決まる)。
 *   〜2023-09-30: 100% (インボイス制度の前。区分記載請求書で全額)
 *   2023-10-01〜2026-09-30: 80% / 2026-10-01〜2028-09-30: 70% / 2028-10-01〜2030-09-30: 50% /
 *   2030-10-01〜2031-09-30: 30% / それ以後: 0% (令和 8 年度改正で 2 年延びた)
 */
export function noInvoiceCreditPercent(date: string): number {
  if (date < "2023-10-01") return 100;
  if (date < "2026-10-01") return 80;
  if (date < "2028-10-01") return 70;
  if (date < "2030-10-01") return 50;
  if (date < "2031-10-01") return 30;
  return 0;
}

/** インボイスの無い課税仕入 (税込)。控除できる割合ごとにまとめたもの */
export interface NoInvoicePurchase {
  /** 控除できる割合 (80・70・50・30・0) */
  percent: number;
  amounts: RateAmounts;
}

export interface ConsumptionInput {
  year: number;
  /** 課税売上 (税込)。値引き・返品を引いた後 */
  taxableSales: RateAmounts;
  /** 課税仕入 (税込)。経費・固定資産の購入を含み、値引き・返品と家事分を引いた後。インボイスの無い仕入は含まない */
  taxablePurchases: RateAmounts;
  /** インボイスの無い課税仕入 (税込・家事分を引いた後)。本則課税で、経過措置の割合だけを控除する */
  noInvoicePurchases?: NoInvoicePurchase[];
  /** 中間納付をした額 (国税の消費税・地方消費税)。納付税額から差し引く */
  interim?: { national: number; local: number };
  /** 輸出免税の売上 (課税売上割合の計算にだけ使う) */
  exportSales?: number;
  /** 非課税の売上 (課税売上割合の計算にだけ使う) */
  exemptSales?: number;
  /** 簡易課税の事業区分 */
  businessType?: string | null;
  /**
   * 簡易課税: 事業区分ごとの課税売上 (税込)。売上のある区分が 2 つ以上の時だけ、付表 5-3 の「2 種類以上の事業」の
   * 計算をする (合計は taxableSales と同じになるように渡す)。省くと、businessType の 1 種類として計算する
   */
  salesByKubun?: Partial<Record<BusinessKubun, RateAmounts>>;
  /** 貸倒れ (回収できなくなった課税売上の売掛金など。税込)。含まれる消費税額を、どの方式でも差し引く */
  badDebts?: RateAmounts;
}

export interface ConsumptionNote {
  level: "info" | "warn";
  text: string;
  /** 画面が同じ内容を表で出す時に、文の方を省くための印 */
  kind?: "simplified-breakdown";
}

export interface ConsumptionTaxResult {
  method: ConsumptionMethod;
  /** 画面に出す方式の名前 (「本則課税」「簡易課税」「2割特例」「3割特例」) */
  methodName: string;
  /** この年分では使えない方式 (特例の期間外)。金額はすべて 0 */
  unavailable: boolean;
  /** 課税資産の譲渡等の対価の額 (税抜) */
  salesExcluded: RateAmounts & { total: number };
  /** 課税標準額 (千円未満切捨て) */
  taxBase: RateAmounts & { total: number };
  /** 課税標準額に対する消費税額 (国税) */
  salesTax: RateAmounts & { total: number };
  /** 控除対象仕入税額 (簡易課税はみなし仕入・特例は特別控除税額) */
  credit: RateAmounts & { total: number };
  /** 控除の計算に使った割合の説明 (「みなし仕入率 50%」など)。本則は null */
  creditBasis: string | null;
  /** 貸倒れに係る税額 (申告書 ⑥)。税込の額 × 7.8/110 (軽減は 6.24/108) */
  badDebtTax: RateAmounts & { total: number };
  /** 控除税額小計 (申告書 ⑦) = 控除対象仕入税額 + 貸倒れに係る税額 */
  creditSubtotal: RateAmounts & { total: number };
  /** 簡易課税で、売上のある事業区分が 2 つ以上ある時の計算 (付表 5-3 の 3)。それ以外は null */
  simplified: SimplifiedBreakdown | null;
  /** 簡易課税で、1 種類の事業として計算した時の事業区分 (付表 5-3 の 2)。それ以外は null */
  businessKubun: BusinessKubun | null;
  /** 課税売上割合 (0〜1)。売上が無い時は 1 */
  taxableSalesRatio: number;
  /** 差引税額 (国税・百円未満切捨て)。控除の方が多い時は 0 */
  nationalDue: number;
  /** 控除不足還付税額 (国税)。控除の方が多い時だけ */
  nationalRefund: number;
  /** 地方消費税の納税額 (譲渡割額・百円未満切捨て) */
  localDue: number;
  /** 地方消費税の還付額 */
  localRefund: number;
  /** 中間納付税額 (国税) */
  interimNational: number;
  /** 中間納付譲渡割額 (地方消費税) */
  interimLocal: number;
  /** 納付税額 (国税) = 差引税額 − 中間納付税額 (0 未満は 0) */
  nationalPayable: number;
  /** 中間納付還付税額 (国税) = 中間納付税額 − 差引税額 (中間納付の方が多い時) */
  nationalInterimRefund: number;
  /** 納付譲渡割額 (地方消費税) */
  localPayable: number;
  /** 中間納付還付譲渡割額 (地方消費税) */
  localInterimRefund: number;
  /** 消費税及び地方消費税の合計 (申告の時に納める額)。納付は正・還付は負。中間納付を差し引いた後 */
  total: number;
  /** 課税仕入 (インボイスのあるもの) の税込の額と、含まれる消費税額 (国税) → 付表 2-3 ⑨⑩ */
  purchases: { included: RateAmounts & { total: number }; tax: RateAmounts & { total: number } };
  /** インボイスの無い仕入の税込の額と、経過措置で控除できる消費税額 → 付表 2-3 ⑪⑫ */
  transitional: { included: RateAmounts & { total: number }; tax: RateAmounts & { total: number } };
  /** 課税仕入れ等の税額の合計額 (課税売上割合を掛ける前) → 付表 2-3 ⑰ */
  purchaseTaxTotal: RateAmounts & { total: number };
  /** 仕入税額を全額控除した (課税売上割合 95% 以上・課税売上高 5 億円以下)。本則課税の時だけ意味がある */
  fullCredit: boolean;
  /** 簡易課税のみなし仕入率 (%)。それ以外は null */
  deemedRate: number | null;
  notes: ConsumptionNote[];
}

const withTotal = (a: RateAmounts): RateAmounts & { total: number } => ({ ...a, total: a.standard + a.reduced });

/** 負の金額 (返品が売上を上回るなど) は 0 として扱う */
const nonNegative = (n: number | null | undefined) => Math.max(0, Math.round(Number(n) || 0));

/** 税込 → 税抜 (1 円未満切捨て)。10% は 100/110、軽減 8% は 100/108 */
export function excludeTax(included: RateAmounts): RateAmounts {
  return {
    standard: Math.floor((nonNegative(included.standard) * 100) / 110),
    reduced: Math.floor((nonNegative(included.reduced) * 100) / 108),
  };
}

/** 課税標準額 (税率ごとに千円未満切捨て) */
export function taxBaseOf(excluded: RateAmounts): RateAmounts {
  return {
    standard: Math.floor(excluded.standard / 1000) * 1000,
    reduced: Math.floor(excluded.reduced / 1000) * 1000,
  };
}

/** 課税標準額に対する消費税額 (国税 7.8% / 軽減 6.24%) */
export function nationalTaxOnBase(base: RateAmounts): RateAmounts {
  return {
    standard: Math.floor((base.standard * 78) / 1000),
    reduced: Math.floor((base.reduced * 624) / 10000),
  };
}

/** 税込の課税仕入に含まれる消費税額 (国税分。割戻し計算: 7.8/110・軽減 6.24/108) */
export function nationalTaxInPurchases(included: RateAmounts): RateAmounts {
  return {
    standard: Math.floor((nonNegative(included.standard) * 78) / 1100),
    reduced: Math.floor((nonNegative(included.reduced) * 624) / 10800),
  };
}

function percentOf(a: RateAmounts, percent: number): RateAmounts {
  return {
    standard: Math.floor((a.standard * percent) / 100),
    reduced: Math.floor((a.reduced * percent) / 100),
  };
}

// ---------------------------------------------------------------------------
// 簡易課税: 2 種類以上の事業 (付表 5-3 の 3)
// ---------------------------------------------------------------------------

/** 事業区分ごとの行 (付表 5-3 ⑦〜⑫・⑭〜⑲) */
export interface SimplifiedKubunRow {
  kubun: BusinessKubun;
  deemedRate: number;
  /** 課税売上高 (税抜) */
  sales: RateAmounts & { total: number };
  /** 売上割合 (%) の 10 倍。小数第 1 位まで・切捨て (例: 753 = 75.3%) */
  ratioTenths: number;
  /** 課税売上高に係る消費税額 */
  tax: RateAmounts & { total: number };
}

/** 控除対象仕入税額の計算のしかた (付表 5-3 ⑳〜㊱) */
export interface SimplifiedOption {
  /** principle = 原則計算 / single = 1 種類の事業で 75% 以上 / pair = 2 種類の事業で 75% 以上 */
  kind: "principle" | "single" | "pair";
  /** single: その事業 / pair: 2 つの事業 (みなし仕入率の高い方が先) */
  kubuns: BusinessKubun[];
  credit: RateAmounts & { total: number };
}

export interface SimplifiedBreakdown {
  /** 売上のある事業区分だけ (番号順) */
  rows: SimplifiedKubunRow[];
  /** ⑥ 事業区分別の合計額 (税抜) */
  salesTotal: RateAmounts & { total: number };
  /** ⑬ 事業区分別の消費税額の合計 */
  taxTotal: RateAmounts & { total: number };
  /** ④ 控除対象仕入税額の計算の基礎となる消費税額 (= 課税標準額に対する消費税額) */
  base: RateAmounts & { total: number };
  /** 使える計算のすべて (原則計算 + 当てはまる特例計算) */
  options: SimplifiedOption[];
  /** ㊲ 選んだ計算 (控除が一番多いもの。同じ額なら原則計算) */
  chosen: SimplifiedOption;
}

/** a × b ÷ c の切捨て (0 以上の整数。途中の積が 2^53 を超えても正しく計算する) */
function mulDivFloor(a: number, b: number, c: number): number {
  if (c <= 0 || a <= 0 || b <= 0) return 0;
  return Number((BigInt(a) * BigInt(b)) / BigInt(c));
}

const RATES: ReadonlyArray<keyof RateAmounts> = ["standard", "reduced"];

/**
 * 簡易課税で 2 種類以上の事業がある時の、控除対象仕入税額 (付表 5-3 の 3。消費税法施行令 57 条)。
 *
 *   事業区分ごとの課税売上高 (税抜) = 税込 × 100/110 (軽減は 100/108)
 *   事業区分ごとの消費税額          = 税込 × 7.8/110 (軽減は 6.24/108)
 *   原則計算   基礎となる消費税額 × (Σ 区分ごとの消費税額 × みなし仕入率) ÷ 消費税額の合計
 *   特例 (1 種類の事業の課税売上高が全体の 75% 以上)   基礎となる消費税額 × その事業のみなし仕入率
 *   特例 (2 種類の事業の課税売上高の合計が 75% 以上)   みなし仕入率の高い方の事業はその率、ほかは低い方の率で、原則計算と同じ式
 * どれも、税率 (6.24%・7.8%) ごとに計算して 1 円未満を切り捨てる。使える計算のうち、控除が一番多いものを選ぶ。
 *
 * @param base 控除対象仕入税額の計算の基礎となる消費税額 (課税標準額に対する消費税額)
 * @returns 売上のある事業区分が 2 つ未満なら null (1 種類の事業の計算をする)
 */
export function computeSimplifiedCredit(
  base: RateAmounts,
  salesByKubun: Partial<Record<BusinessKubun, RateAmounts>>,
): SimplifiedBreakdown | null {
  const rows: SimplifiedKubunRow[] = [];
  for (const kubun of BUSINESS_KUBUNS) {
    const included = salesByKubun[kubun];
    if (!included) continue;
    const sales = excludeTax(included);
    if (sales.standard + sales.reduced <= 0) continue;
    rows.push({
      kubun,
      deemedRate: businessKubunOf(kubun).deemedRate,
      sales: withTotal(sales),
      ratioTenths: 0,
      // その事業の課税売上に係る消費税額 = 税込 × 7.8/110 (軽減は 6.24/108)
      tax: withTotal(nationalTaxInPurchases(included)),
    });
  }
  if (rows.length < 2) return null;

  const sumRows = (pick: (r: SimplifiedKubunRow) => RateAmounts): RateAmounts => ({
    standard: rows.reduce((a, r) => a + pick(r).standard, 0),
    reduced: rows.reduce((a, r) => a + pick(r).reduced, 0),
  });
  const salesTotal = withTotal(sumRows((r) => r.sales));
  const taxTotal = withTotal(sumRows((r) => r.tax));
  // 売上割合 (%) は小数第 2 位以下を切り捨てる (e-Tax の付表 5-3 の計算と同じ)
  for (const r of rows) r.ratioTenths = Math.floor((r.sales.total * 1000) / salesTotal.total);

  /** 区分ごとの率を決めて、原則計算の式で控除額を求める */
  const creditWith = (rateOf: (r: SimplifiedKubunRow) => number): RateAmounts & { total: number } => {
    const out = { standard: 0, reduced: 0 };
    for (const rate of RATES) {
      const weighted = rows.reduce((a, r) => a + r.tax[rate] * rateOf(r), 0);
      out[rate] = mulDivFloor(nonNegative(base[rate]), weighted, taxTotal[rate] * 100);
    }
    return withTotal(out);
  };

  const options: SimplifiedOption[] = [{ kind: "principle", kubuns: [], credit: creditWith((r) => r.deemedRate) }];
  // 75% 以上かどうかは、切り捨てる前の売上高で比べる (売上高 × 4 ≧ 合計 × 3)
  const atLeast75 = (sales: number) => sales * 4 >= salesTotal.total * 3;
  for (const r of rows) {
    if (!atLeast75(r.sales.total)) continue;
    const credit = {
      standard: Math.floor((nonNegative(base.standard) * r.deemedRate) / 100),
      reduced: Math.floor((nonNegative(base.reduced) * r.deemedRate) / 100),
    };
    options.push({ kind: "single", kubuns: [r.kubun], credit: withTotal(credit) });
  }
  for (let i = 0; i < rows.length; i++) {
    for (let j = i + 1; j < rows.length; j++) {
      const high = rows[i]; // 番号が小さい = みなし仕入率が高い
      const low = rows[j];
      if (!atLeast75(high.sales.total + low.sales.total)) continue;
      options.push({
        kind: "pair",
        kubuns: [high.kubun, low.kubun],
        credit: creditWith((r) => (r.kubun === high.kubun ? high.deemedRate : low.deemedRate)),
      });
    }
  }
  // 控除が一番多いもの。同じ額なら、先に並べたもの (原則 → 1 種類 → 2 種類) を選ぶ
  const chosen = options.reduce((best, o) => (o.credit.total > best.credit.total ? o : best), options[0]);
  return { rows, salesTotal, taxTotal, base: withTotal({ standard: nonNegative(base.standard), reduced: nonNegative(base.reduced) }), options, chosen };
}

/** 計算のしかたの名前 (画面・注意書き用) */
export function simplifiedOptionLabel(o: SimplifiedOption): string {
  const name = (k: BusinessKubun) => businessKubunOf(k).label.split(" ")[0];
  if (o.kind === "principle") return "原則計算 (事業区分ごとのみなし仕入率)";
  if (o.kind === "single") {
    return `特例計算 (${name(o.kubuns[0])}が 75% 以上 → 全体に ${businessKubunOf(o.kubuns[0]).deemedRate}%)`;
  }
  return (
    `特例計算 (${name(o.kubuns[0])}と${name(o.kubuns[1])}で 75% 以上 → ${name(o.kubuns[0])}は ` +
    `${businessKubunOf(o.kubuns[0]).deemedRate}%・ほかは ${businessKubunOf(o.kubuns[1]).deemedRate}%)`
  );
}

const METHOD_NAME: Record<Exclude<ConsumptionMethod, "special">, string> = {
  standard: "本則課税",
  simplified: "簡易課税",
};

/**
 * インボイスの無い仕入のうち、経過措置で控除できる消費税額 (国税)。
 * 税率ごとに、税込の額 × 7.8/110 (軽減は 6.24/108) × 控除できる割合。割合ごとに端数を切り捨てて足す
 */
export function transitionalCredit(groups: readonly NoInvoicePurchase[] | undefined): {
  included: RateAmounts;
  tax: RateAmounts;
} {
  const included = { standard: 0, reduced: 0 };
  const tax = { standard: 0, reduced: 0 };
  for (const g of groups ?? []) {
    const pct = Math.min(100, Math.max(0, Math.round(Number(g.percent) || 0)));
    const standard = nonNegative(g.amounts.standard);
    const reduced = nonNegative(g.amounts.reduced);
    included.standard += standard;
    included.reduced += reduced;
    tax.standard += Math.floor((standard * 78 * pct) / 110000);
    tax.reduced += Math.floor((reduced * 624 * pct) / 1080000);
  }
  return { included, tax };
}

/** 納付税額を計算する。 */
export function computeConsumptionTax(method: ConsumptionMethod, input: ConsumptionInput): ConsumptionTaxResult {
  const notes: ConsumptionNote[] = [];
  const special = specialRuleFor(input.year);
  const methodName = method === "special" ? (special?.name ?? "2割特例") : METHOD_NAME[method];

  const salesExcluded = excludeTax(input.taxableSales);
  const taxBase = taxBaseOf(salesExcluded);
  const salesTax = nationalTaxOnBase(taxBase);

  // 仕入の内訳 (付表 2-3)。本則課税の控除に使う。ほかの方式でも画面に出すために計算しておく
  const purchasesIncluded = {
    standard: nonNegative(input.taxablePurchases.standard),
    reduced: nonNegative(input.taxablePurchases.reduced),
  };
  const purchasesTax = nationalTaxInPurchases(purchasesIncluded);
  const transitional = transitionalCredit(input.noInvoicePurchases);
  const purchaseTaxTotal = {
    standard: purchasesTax.standard + transitional.tax.standard,
    reduced: purchasesTax.reduced + transitional.tax.reduced,
  };
  let fullCredit = true;
  let deemedRate: number | null = null;
  let simplified: SimplifiedBreakdown | null = null;
  let businessKubun: BusinessKubun | null = null;
  // 貸倒れに係る税額 (申告書 ⑥)。税込の額に含まれる消費税額 (国税) を、どの方式でも差し引く
  const badDebtTax = nationalTaxInPurchases({
    standard: nonNegative(input.badDebts?.standard),
    reduced: nonNegative(input.badDebts?.reduced),
  });

  // 課税売上割合 = (課税売上 (税抜) + 輸出免税) ÷ (課税売上 (税抜) + 輸出免税 + 非課税売上)
  const exportSales = nonNegative(input.exportSales);
  const exemptSales = nonNegative(input.exemptSales);
  const ratioNumerator = salesExcluded.standard + salesExcluded.reduced + exportSales;
  const ratioDenominator = ratioNumerator + exemptSales;
  const taxableSalesRatio = ratioDenominator > 0 ? ratioNumerator / ratioDenominator : 1;

  const empty = { standard: 0, reduced: 0 };
  let credit: RateAmounts = empty;
  let creditBasis: string | null = null;
  let unavailable = false;

  if (method === "standard") {
    const raw = purchaseTaxTotal;
    // 課税売上高が 5 億円以下で、課税売上割合が 95% 以上なら全額を控除できる。
    // それ以外は一括比例配分方式 (控除する税額 × 課税売上割合)
    fullCredit = taxableSalesRatio >= 0.95 && ratioNumerator <= 500_000_000;
    if (fullCredit) {
      credit = raw;
    } else {
      credit = {
        standard: Math.floor((raw.standard * ratioNumerator) / ratioDenominator),
        reduced: Math.floor((raw.reduced * ratioNumerator) / ratioDenominator),
      };
      creditBasis = `課税売上割合 ${(Math.floor(taxableSalesRatio * 10000) / 100).toFixed(2)}% (一括比例配分方式)`;
      notes.push({
        level: "warn",
        text:
          taxableSalesRatio < 0.95
            ? "非課税の売上が多く、課税売上割合が 95% 未満です。仕入税額は全額を控除できないので、一括比例配分方式 (仕入税額 × 課税売上割合) で計算しました。個別対応方式の方が有利なことがあります。"
            : "課税売上高が 5 億円を超えています。仕入税額は全額を控除できないので、一括比例配分方式で計算しました。",
      });
    }
  } else if (method === "simplified") {
    simplified = input.salesByKubun ? computeSimplifiedCredit(salesTax, input.salesByKubun) : null;
    if (simplified) {
      // 2 種類以上の事業: 原則計算と 75% の特例計算のうち、控除が一番多いもの (付表 5-3 ㊲)
      credit = { standard: simplified.chosen.credit.standard, reduced: simplified.chosen.credit.reduced };
      creditBasis = simplifiedOptionLabel(simplified.chosen);
      const alternatives = simplified.options.filter((o) => o !== simplified!.chosen);
      notes.push({
        level: "info",
        kind: "simplified-breakdown",
        text:
          `売上のある事業区分が ${simplified.rows.length} つあるので、事業区分ごとに計算しました (付表 5-3)。` +
          `${simplifiedOptionLabel(simplified.chosen)} = 控除 ${simplified.chosen.credit.total.toLocaleString("ja-JP")} 円。` +
          (alternatives.length > 0
            ? `ほかに使える計算: ${alternatives
                .map((o) => `${simplifiedOptionLabel(o)} = ${o.credit.total.toLocaleString("ja-JP")} 円`)
                .join(" / ")}。控除が一番多いものを選んでいます。`
            : ""),
      });
    } else {
      // 1 種類の事業: 売上のある区分が 1 つなら、その区分で計算する (選んだ区分と違っていても)
      const only = input.salesByKubun
        ? BUSINESS_KUBUNS.filter((k) => {
            const a = input.salesByKubun?.[k];
            return !!a && nonNegative(a.standard) + nonNegative(a.reduced) > 0;
          })
        : [];
      const type = only.length === 1 ? businessKubunOf(only[0]) : businessTypeOf(input.businessType);
      credit = percentOf(salesTax, type.deemedRate);
      creditBasis = `みなし仕入率 ${type.deemedRate}% (${type.label})`;
      deemedRate = type.deemedRate;
      businessKubun = type.kubun as BusinessKubun;
    }
  } else if (special) {
    credit = percentOf(salesTax, special.creditPercent);
    creditBasis = `売上の消費税額の ${special.creditPercent}% (${special.name})`;
  } else {
    unavailable = true;
    notes.push({
      level: "warn",
      text: `${input.year} 年分は、2 割特例・3 割特例のどちらも使えません (2 割特例は 2026 年分まで・3 割特例は 2027〜2028 年分)。`,
    });
  }

  const breakdown = {
    purchases: { included: withTotal(purchasesIncluded), tax: withTotal(purchasesTax) },
    transitional: { included: withTotal(transitional.included), tax: withTotal(transitional.tax) },
    purchaseTaxTotal: withTotal(purchaseTaxTotal),
    fullCredit,
    deemedRate,
    simplified,
    businessKubun,
  };

  if (unavailable) {
    const zero = { standard: 0, reduced: 0, total: 0 };
    return {
      method,
      methodName,
      unavailable,
      salesExcluded: withTotal(salesExcluded),
      taxBase: withTotal(taxBase),
      salesTax: withTotal(salesTax),
      credit: zero,
      creditBasis: null,
      badDebtTax: zero,
      creditSubtotal: zero,
      taxableSalesRatio,
      nationalDue: 0,
      nationalRefund: 0,
      localDue: 0,
      localRefund: 0,
      interimNational: 0,
      interimLocal: 0,
      nationalPayable: 0,
      nationalInterimRefund: 0,
      localPayable: 0,
      localInterimRefund: 0,
      total: 0,
      ...breakdown,
      notes,
    };
  }

  const salesTaxTotal = salesTax.standard + salesTax.reduced;
  // 控除税額小計 (申告書 ⑦) = 控除対象仕入税額 (④) + 貸倒れに係る税額 (⑥)
  const creditSubtotal = {
    standard: credit.standard + badDebtTax.standard,
    reduced: credit.reduced + badDebtTax.reduced,
  };
  const difference = salesTaxTotal - (creditSubtotal.standard + creditSubtotal.reduced);
  // 差引税額は百円未満切捨て。控除の方が多い時は、その差額が還付される (端数処理なし)
  const nationalDue = difference > 0 ? Math.floor(difference / 100) * 100 : 0;
  const nationalRefund = difference < 0 ? -difference : 0;
  // 地方消費税 = 国税 × 22/78。納税額は百円未満切捨て、還付額は 1 円未満切捨て
  const localDue = Math.floor(Math.floor((nationalDue * 22) / 78) / 100) * 100;
  const localRefund = Math.floor((nationalRefund * 22) / 78);

  // 中間納付: 差引税額から差し引いて納付税額にする。中間納付の方が多ければ、その差額は中間納付還付税額
  const interimNational = nonNegative(input.interim?.national);
  const interimLocal = nonNegative(input.interim?.local);
  const nationalPayable = Math.max(0, nationalDue - interimNational);
  const nationalInterimRefund = Math.max(0, interimNational - nationalDue);
  const localPayable = Math.max(0, localDue - interimLocal);
  const localInterimRefund = Math.max(0, interimLocal - localDue);

  return {
    method,
    methodName,
    unavailable,
    salesExcluded: withTotal(salesExcluded),
    taxBase: withTotal(taxBase),
    salesTax: withTotal(salesTax),
    credit: withTotal(credit),
    creditBasis,
    badDebtTax: withTotal(badDebtTax),
    creditSubtotal: withTotal(creditSubtotal),
    taxableSalesRatio,
    nationalDue,
    nationalRefund,
    localDue,
    localRefund,
    interimNational,
    interimLocal,
    nationalPayable,
    nationalInterimRefund,
    localPayable,
    localInterimRefund,
    // 第一表 ㉖ = (納付税額 + 納付譲渡割額) − (控除不足還付税額 + 中間納付還付税額 + 譲渡割額の還付額 + 中間納付還付譲渡割額)
    total: nationalPayable + localPayable - nationalRefund - nationalInterimRefund - localRefund - localInterimRefund,
    ...breakdown,
    notes,
  };
}

// ---------------------------------------------------------------------------
// 仕訳からの集計
// ---------------------------------------------------------------------------

/** 税区分ごとの集計 (税込) */
export interface TaxCodeTotal {
  code: string;
  name: string;
  /** 売上側 (貸方 − 借方) */
  sales: number;
  /** 仕入・経費側 (借方 − 貸方) */
  purchases: number;
  sortOrder: number;
}

export interface ConsumptionAggregate {
  year: number;
  /** 税区分ごと (金額が 0 でない行だけ)。対象外・不課税は出さない */
  byCode: TaxCodeTotal[];
  /** 課税売上 (税込)。旧税率 8% の税区分は軽減 8% に含める */
  taxableSales: RateAmounts;
  /** 課税仕入 (税込)。インボイスの無い仕入は含まない */
  taxablePurchases: RateAmounts;
  /** インボイスの無い課税仕入 (税込・家事分を引いた後)。控除できる割合ごと */
  noInvoicePurchases: NoInvoicePurchase[];
  /** 課税売上 (税込) を科目ごとに分けたもの (0 でない科目だけ)。簡易課税の事業区分を、科目ごとに決める時に使う */
  salesByAccount: { accountCode: string; amounts: RateAmounts }[];
  /** 貸倒れ (税区分「貸倒れ」の借方 − 貸方。税込) */
  badDebts: RateAmounts;
  /** 貸倒金の科目 (617) のうち、税区分「貸倒れ」が付いていない額 (控除に入れていない) */
  badDebtUnmarked: number;
  /** 輸出免税の売上 */
  exportSales: number;
  /** 非課税の売上 (収益の科目に付いた「非課税」) */
  exemptSales: number;
  /** 旧税率 8% の税区分 (課税売上8%・課対仕入8%) で入っていた金額 (軽減 8% として計算している) */
  legacy8: { sales: number; purchases: number };
  /** 家事按分を反映した科目の家事分 (税込)。taxablePurchases からは除いてある (byCode には入ったまま) */
  privateUseExcluded: RateAmounts;
  /**
   * 事業専用割合が 100% でない固定資産。買った時の仕訳と結び付いているもの (linked) は、家事で使う分を
   * 課税仕入から除いてある (excluded)。結び付いていないものは、購入額の全額が課税仕入に入っているかもしれない
   */
  partialUseAssets: PartialUseAsset[];
  /** 税区分が一覧に無い明細の数 (集計に入れていない) */
  unknownTaxCodeLines: number;
  /** 仮払消費税・仮受消費税の科目に金額がある明細の数 (税抜経理で付けた帳簿。この計算は税込の金額が前提) */
  taxExcludedLines: number;
  /** 課税売上の税区分が付いているのに、収益ではない科目の明細の数 (集計には入れている) */
  salesOnNonRevenueLines: number;
  /** 集計した仕訳の数 */
  journalCount: number;
  /**
   * 固定資産台帳で手放した (売った・下取りに出した) 資産。代金のうち事業で使う割合の分を、課税売上 (標準税率) に
   * 入れてある (土地は非課税の売上に)。手放した時の仕訳は税区分を「対象外」で作るので、仕訳からは数えない
   */
  assetSales: AssetSale[];
}

export interface AssetSale {
  name: string;
  /** 売った額・下取りの額 (税込・家事の分も含む全体) */
  price: number;
  businessRatio: number;
  /** 売上に入れた額 (事業で使う割合の分) */
  amount: number;
  /** 土地 (非課税の売上) */
  exempt: boolean;
}

export interface PartialUseAsset {
  name: string;
  businessRatio: number;
  cost: number;
  /** 買った時の仕訳 (この年の仕訳) と結び付いているか */
  linked: boolean;
  /** 課税仕入から除いた家事で使う分 (税込) */
  excluded: number;
}

/** 買った時の仕訳と結び付いた、事業専用割合が 100% でない固定資産 (仕訳の id → 資産) */
export interface AssetPurchase {
  name: string;
  accountCode: string;
  businessRatio: number;
  cost: number;
}

/** 仮払消費税・仮受消費税。税抜経理 (消費税を本体と分けて記帳する) の時だけ使う科目 */
const TAX_EXCLUDED_ACCOUNT_CODES: ReadonlySet<string> = new Set(["151", "251"]);
/** 貸倒金 */
const BAD_DEBT_ACCOUNT_CODE = "617";

interface AggregateLine {
  journal_id?: string | null;
  /** 仕訳の日付 (インボイスの無い仕入の、経過措置の割合を決める) */
  date?: string | null;
  account_code: string;
  debit_amount: number | null;
  credit_amount: number | null;
  tax_code: string | null;
  /**
   * この明細に当たる家事按分 (帳簿に反映済みのもの) の、事業で使う割合 (0〜100)。
   * 科目の一部だけの按分 (摘要の文字で絞った按分) は明細ごとに決まるので、明細に持たせる。
   * 無い時は businessRatios (科目ごと) を使う
   */
  business_ratio?: number | null;
}

/**
 * 明細を税区分ごとに集計する (純関数)。
 *
 * @param businessRatios 家事按分を帳簿に反映した科目 → 事業で使う割合 (0〜100)。
 *   その科目の課税仕入は、事業の分だけを数える (明細に business_ratio があれば、そちらを使う)
 * @param assetPurchases 固定資産を買った時の仕訳の id → 資産 (事業専用割合が 100% でないもの)。
 *   その仕訳の資産の科目の課税仕入は、事業で使う割合の分だけを数える (家事共用資産。消費税法基本通達 11-1-4)
 */
export function aggregateLines(
  year: number,
  lines: AggregateLine[],
  categories: AccountCategoryMap,
  journalCount = 0,
  businessRatios: ReadonlyMap<string, number> = new Map(),
  assetPurchases: ReadonlyMap<string, AssetPurchase> = new Map(),
): ConsumptionAggregate {
  const totals = new Map<string, TaxCodeTotal>();
  // 課税仕入は「控除できる割合」ごとに分けて持つ (100 = インボイスのある仕入。それ以外はインボイスの無い仕入)
  const purchases = new Map<number, RateAmounts>();
  const purchaseBucket = (percent: number) => {
    let b = purchases.get(percent);
    if (!b) purchases.set(percent, (b = { standard: 0, reduced: 0 }));
    return b;
  };
  /** 家事按分のある明細の課税仕入 (科目と事業の割合ごと・控除できる割合ごと・税率ごと) */
  const shared = new Map<string, Map<number, RateAmounts>>();
  /** shared のキー → 事業で使う割合 */
  const sharedRatio = new Map<string, number>();
  /** 家事でも使う固定資産を買った時の課税仕入 (仕訳ごと・割合ごと・税率ごと) */
  const assetShared = new Map<string, Map<number, RateAmounts>>();
  const addShared = (map: Map<string, Map<number, RateAmounts>>, key: string, percent: number, rate: keyof RateAmounts, net: number) => {
    let byPercent = map.get(key);
    if (!byPercent) map.set(key, (byPercent = new Map()));
    let a = byPercent.get(percent);
    if (!a) byPercent.set(percent, (a = { standard: 0, reduced: 0 }));
    a[rate] += net;
  };
  const agg: ConsumptionAggregate = {
    year,
    byCode: [],
    taxableSales: { standard: 0, reduced: 0 },
    taxablePurchases: { standard: 0, reduced: 0 },
    noInvoicePurchases: [],
    salesByAccount: [],
    badDebts: { standard: 0, reduced: 0 },
    badDebtUnmarked: 0,
    exportSales: 0,
    exemptSales: 0,
    legacy8: { sales: 0, purchases: 0 },
    privateUseExcluded: { standard: 0, reduced: 0 },
    partialUseAssets: [],
    unknownTaxCodeLines: 0,
    taxExcludedLines: 0,
    salesOnNonRevenueLines: 0,
    journalCount,
    assetSales: [],
  };

  const bucket = (code: string, name: string, sortOrder: number) => {
    let t = totals.get(code);
    if (!t) totals.set(code, (t = { code, name, sales: 0, purchases: 0, sortOrder }));
    return t;
  };
  const salesByAccount = new Map<string, RateAmounts>();

  for (const line of lines) {
    const code = line.tax_code || "OUT";
    const tc = TAX_CLASSES.find((t) => t.code === code);
    if (!tc) {
      agg.unknownTaxCodeLines++;
      continue;
    }
    const debit = Number(line.debit_amount) || 0;
    const credit = Number(line.credit_amount) || 0;
    if (TAX_EXCLUDED_ACCOUNT_CODES.has(line.account_code) && (debit !== 0 || credit !== 0)) agg.taxExcludedLines++;
    const rate: keyof RateAmounts = tc.rate === 8 ? "reduced" : "standard";
    if (line.account_code === BAD_DEBT_ACCOUNT_CODE && !tc.bad_debt) agg.badDebtUnmarked += debit - credit;

    if (tc.bad_debt) {
      // 貸倒れ: 貸倒金の行 (借方) に付ける。売上にも仕入にも数えず、含まれる消費税額を控除する
      const net = debit - credit;
      bucket(code, tc.name, tc.sort_order).purchases += net;
      agg.badDebts[rate] += net;
    } else if (tc.kind === "taxable_sales") {
      const net = credit - debit;
      bucket(code, tc.name, tc.sort_order).sales += net;
      agg.taxableSales[rate] += net;
      let byAccount = salesByAccount.get(line.account_code);
      if (!byAccount) salesByAccount.set(line.account_code, (byAccount = { standard: 0, reduced: 0 }));
      byAccount[rate] += net;
      if (tc.rate === 8 && !tc.reduced) agg.legacy8.sales += net;
      if (classifyAccountCode(line.account_code, categories) !== "revenue") agg.salesOnNonRevenueLines++;
    } else if (tc.kind === "export") {
      const net = credit - debit;
      bucket(code, tc.name, tc.sort_order).sales += net;
      agg.exportSales += net;
    } else if (tc.kind === "taxable_purchase") {
      const net = debit - credit;
      bucket(code, tc.name, tc.sort_order).purchases += net;
      // インボイスの無い仕入は、仕訳の日付で控除できる割合が決まる (日付が無い時は、その年の末の割合)
      const percent = tc.no_invoice ? noInvoiceCreditPercent(line.date || `${year}-12-31`) : 100;
      purchaseBucket(percent)[rate] += net;
      if (tc.rate === 8 && !tc.reduced) agg.legacy8.purchases += net;
      const purchase = line.journal_id ? assetPurchases.get(line.journal_id) : undefined;
      if (purchase && purchase.accountCode === line.account_code) {
        addShared(assetShared, line.journal_id as string, percent, rate, net);
      } else {
        const ratio = line.business_ratio ?? businessRatios.get(line.account_code);
        if (ratio !== undefined && ratio !== null) {
          const key = `${line.account_code}\u0000${ratio}`;
          sharedRatio.set(key, Number(ratio));
          addShared(shared, key, percent, rate, net);
        }
      }
    } else if (tc.kind === "exempt") {
      // 非課税は、売上 (受取利息・住宅の家賃収入など) と経費 (保険料・利子など) の両方に付く。
      // 課税売上割合に使うのは売上だけなので、科目の区分で分ける
      const kind = classifyAccountCode(line.account_code, categories);
      if (kind === "revenue") {
        const net = credit - debit;
        bucket(code, tc.name, tc.sort_order).sales += net;
        agg.exemptSales += net;
      } else if (kind === "expense" || kind === "cogs") {
        bucket(code, tc.name, tc.sort_order).purchases += debit - credit;
      }
    }
  }

  /** 家事で使う分を課税仕入から除く (割合ごと・税率ごとに 1 回だけ端数処理)。除いた額を返す */
  const excludePrivate = (byPercent: Map<number, RateAmounts>, ratio: number): number => {
    let excludedTotal = 0;
    for (const [percent, amounts] of byPercent) {
      for (const rate of ["standard", "reduced"] as const) {
        if (amounts[rate] <= 0) continue;
        const excluded = amounts[rate] - Math.floor((amounts[rate] * ratio) / 100);
        purchaseBucket(percent)[rate] -= excluded;
        agg.privateUseExcluded[rate] += excluded;
        excludedTotal += excluded;
      }
    }
    return excludedTotal;
  };

  // 家事按分のある明細は、事業の分だけを課税仕入にする (科目と割合ごとに 1 回だけ端数処理)
  for (const [key, byPercent] of shared) {
    excludePrivate(byPercent, Math.min(100, Math.max(0, Math.round(sharedRatio.get(key) ?? 100))));
  }

  // 家事でも使う固定資産は、買った時の課税仕入のうち事業で使う割合の分だけを数える
  for (const [journalId, byPercent] of assetShared) {
    const p = assetPurchases.get(journalId) as AssetPurchase;
    const ratio = Math.min(100, Math.max(0, Math.round(p.businessRatio)));
    const excludedTotal = excludePrivate(byPercent, ratio);
    agg.partialUseAssets.push({ name: p.name, businessRatio: ratio, cost: p.cost, linked: true, excluded: excludedTotal });
  }

  agg.taxablePurchases = purchases.get(100) ?? { standard: 0, reduced: 0 };
  agg.noInvoicePurchases = [...purchases.entries()]
    .filter(([percent, a]) => percent !== 100 && (a.standard !== 0 || a.reduced !== 0))
    .sort((a, b) => b[0] - a[0])
    .map(([percent, amounts]) => ({ percent, amounts }));

  agg.salesByAccount = [...salesByAccount.entries()]
    .filter(([, a]) => a.standard !== 0 || a.reduced !== 0)
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([accountCode, amounts]) => ({ accountCode, amounts }));

  agg.byCode = [...totals.values()]
    .filter((t) => t.sales !== 0 || t.purchases !== 0)
    .sort((a, b) => a.sortOrder - b.sortOrder);
  return agg;
}

const CHUNK = 400;

/**
 * 固定資産台帳で手放した資産の代金を、集計に足す (純関数。agg を書き換える)。
 * 事業用の資産の譲渡は課税売上 (標準税率)、土地は非課税の売上。家事で使っていた割合の分は事業の取引ではないので数えない
 */
export function addAssetSales(agg: ConsumptionAggregate, assets: FixedAsset[]): void {
  for (const a of assets) {
    const disposal = disposalYearMonth(a);
    if (!disposal || disposal.year !== agg.year) continue;
    // 売った・下取り・ローン会社に返した (代物弁済) は、どれも資産の譲渡 (課税売上)。廃車・除却は譲渡ではない
    if (!isTransferKind(a.disposal_kind)) continue;
    const price = Math.max(0, Math.round(Number(a.disposal_price) || 0));
    if (price === 0) continue;
    const ratio = Math.min(100, Math.max(0, Math.round(Number(a.business_ratio ?? 100))));
    const amount = Math.floor((price * ratio) / 100);
    const exempt = a.asset_account_code === "164";
    agg.assetSales.push({ name: a.name, price, businessRatio: ratio, amount, exempt });
    if (amount === 0) continue;
    if (exempt) agg.exemptSales += amount;
    else agg.taxableSales.standard += amount;
  }
  const taxable = agg.assetSales.filter((s) => !s.exempt).reduce((t, s) => t + s.amount, 0);
  const exempt = agg.assetSales.filter((s) => s.exempt).reduce((t, s) => t + s.amount, 0);
  if (taxable > 0) {
    agg.byCode.push({ code: "ASSET_SALE", name: "固定資産の売却 (固定資産台帳から・10%)", sales: taxable, purchases: 0, sortOrder: 11 });
  }
  if (exempt > 0) {
    agg.byCode.push({ code: "ASSET_SALE_EXM", name: "土地の売却 (固定資産台帳から・非課税)", sales: exempt, purchases: 0, sortOrder: 31 });
  }
  agg.byCode.sort((a, b) => a.sortOrder - b.sortOrder);
}

/** その年の仕訳を、税区分ごとに集計する。 */
export async function aggregateConsumption(year: number): Promise<ConsumptionAggregate> {
  const { data: journalData, error: journalError } = await db
    .from("journals")
    .select("id, date, description")
    .gte("date", `${year}-01-01`)
    .lte("date", `${year}-12-31`);
  if (journalError) throw journalError;
  const journalRows = (journalData as { id: string; date: string; description: string | null }[] | null) ?? [];
  const journalIds = journalRows.map((j) => j.id);
  const journalDate = new Map(journalRows.map((j) => [j.id, j.date]));
  const journalDescription = new Map(journalRows.map((j) => [j.id, j.description ?? ""]));

  // 家事按分: どの明細がどの按分に当たるかは、家事按分の計算 (allocations.ts) と同じ決め方にする。
  // 事業の割合を掛けるのは、帳簿に反映済み (按分の仕訳がある) の按分だけ。未反映の按分は、所得の計算にもまだ効いていない
  const { data: allocData, error: allocError } = await db
    .from("biz_allocations")
    .select("id, account_code, business_ratio, generated_journal_id, match_text, created_at")
    .eq("fiscal_year", year);
  if (allocError) throw allocError;
  const ruleOf = allocationMatcher((allocData as AllocationRule[] | null) ?? []);

  const lines: AggregateLine[] = [];
  for (let i = 0; i < journalIds.length; i += CHUNK) {
    const { data, error } = await db
      .from("journal_lines")
      .select("journal_id, account_code, debit_amount, credit_amount, tax_code, memo")
      .in("journal_id", journalIds.slice(i, i + CHUNK));
    if (error) throw error;
    for (const l of (data as (AggregateLine & { memo?: string | null })[] | null) ?? []) {
      const rule = ruleOf({
        account_code: l.account_code,
        text: allocationLineText(l.journal_id ? journalDescription.get(l.journal_id) : "", l.memo),
      });
      lines.push({
        journal_id: l.journal_id,
        account_code: l.account_code,
        debit_amount: l.debit_amount,
        credit_amount: l.credit_amount,
        tax_code: l.tax_code,
        date: l.journal_id ? (journalDate.get(l.journal_id) ?? null) : null,
        business_ratio: rule?.generated_journal_id ? Number(rule.business_ratio) : null,
      });
    }
  }

  // 家事でも使う固定資産: 買った時の仕訳 (この年のもの) と結び付いていれば、事業で使う割合の分だけを数える
  const { data: assetData, error: assetError } = await db.from("fixed_assets").select("*");
  if (assetError) throw assetError;
  const allAssets = (assetData as FixedAsset[] | null) ?? [];
  const yearJournals = new Set(journalIds);
  const partial = allAssets.filter(
    (a) => a.business_ratio !== null && Number(a.business_ratio) < 100,
  );
  const assetPurchases = new Map<string, AssetPurchase>();
  for (const a of partial) {
    if (a.purchase_journal_id && yearJournals.has(a.purchase_journal_id)) {
      assetPurchases.set(a.purchase_journal_id, {
        name: a.name,
        accountCode: a.asset_account_code,
        businessRatio: Number(a.business_ratio),
        cost: Number(a.acquisition_cost) || 0,
      });
    }
  }

  const agg = aggregateLines(year, lines, await loadAccountCategoryMap(), journalIds.length, new Map(), assetPurchases);
  // この年に取得したのに、買った時の仕訳と結び付いていない資産 (全額が課税仕入に入っているかもしれない)
  for (const a of partial) {
    if (assetPurchases.has(a.purchase_journal_id ?? "")) continue;
    if (!a.acquisition_date.startsWith(`${year}-`)) continue;
    agg.partialUseAssets.push({
      name: a.name,
      businessRatio: Number(a.business_ratio),
      cost: Number(a.acquisition_cost) || 0,
      linked: false,
      excluded: 0,
    });
  }
  addAssetSales(agg, allAssets);
  return agg;
}

/**
 * 簡易課税の事業区分ごとの課税売上 (税込)。
 * 売上の科目ごとに決めた区分 (kubunByAccount) が無い科目は、主な事業区分に入れる。
 * 固定資産台帳で手放した事業用の資産の代金は、第四種 (自分で使っていた固定資産の譲渡)
 */
export function salesByKubunOf(
  agg: ConsumptionAggregate,
  businessType: string | null | undefined,
  kubunByAccount: Readonly<Record<string, number>> = {},
): Partial<Record<BusinessKubun, RateAmounts>> {
  const main = businessTypeOf(businessType).kubun as BusinessKubun;
  const out: Partial<Record<BusinessKubun, RateAmounts>> = {};
  const add = (kubun: BusinessKubun, rate: keyof RateAmounts, amount: number) => {
    const a = out[kubun] ?? (out[kubun] = { standard: 0, reduced: 0 });
    a[rate] += amount;
  };
  for (const row of agg.salesByAccount) {
    const k = Number(kubunByAccount[row.accountCode]);
    const kubun = BUSINESS_KUBUNS.includes(k as BusinessKubun) ? (k as BusinessKubun) : main;
    add(kubun, "standard", row.amounts.standard);
    add(kubun, "reduced", row.amounts.reduced);
  }
  for (const sale of agg.assetSales) {
    if (!sale.exempt && sale.amount > 0) add(ASSET_SALE_KUBUN, "standard", sale.amount);
  }
  return out;
}

/**
 * 課税売上を変えて試算する時の、事業区分ごとの課税売上 (税込): 帳簿の事業区分ごとの割合のまま、税率ごとに
 * 新しい額へ按分する (1 円未満の端数は、その税率の売上が一番多い事業区分に寄せる)。
 * 帳簿にその税率の売上が無い時は、全部を主な事業区分に入れる
 */
export function scaleSalesByKubun(
  base: Partial<Record<BusinessKubun, RateAmounts>>,
  sales: RateAmounts,
  mainKubun: BusinessKubun,
): Partial<Record<BusinessKubun, RateAmounts>> {
  const out: Partial<Record<BusinessKubun, RateAmounts>> = {};
  const put = (kubun: BusinessKubun, rate: keyof RateAmounts, amount: number) => {
    if (amount <= 0) return;
    const a = out[kubun] ?? (out[kubun] = { standard: 0, reduced: 0 });
    a[rate] += amount;
  };
  for (const rate of ["standard", "reduced"] as const) {
    const target = Math.max(0, Math.round(Number(sales[rate]) || 0));
    const shares = BUSINESS_KUBUNS.map((kubun) => ({
      kubun,
      amount: Math.max(0, Math.round(Number(base[kubun]?.[rate]) || 0)),
    })).filter((x) => x.amount > 0);
    const total = shares.reduce((a, x) => a + x.amount, 0);
    if (total === 0) {
      put(mainKubun, rate, target);
      continue;
    }
    // 掛け算が 2^53 を超えないよう BigInt で按分する
    let rest = target;
    for (const x of shares) {
      const part = Number((BigInt(target) * BigInt(x.amount)) / BigInt(total));
      put(x.kubun, rate, part);
      rest -= part;
    }
    const largest = shares.reduce((a, x) => (x.amount > a.amount ? x : a), shares[0]);
    put(largest.kubun, rate, rest);
  }
  return out;
}

/** 集計から、計算の入力を作る。 */
export function inputFromAggregate(
  agg: ConsumptionAggregate,
  businessType?: string | null,
  interim?: { national: number; local: number },
  kubunByAccount?: Readonly<Record<string, number>>,
): ConsumptionInput {
  return {
    year: agg.year,
    taxableSales: agg.taxableSales,
    taxablePurchases: agg.taxablePurchases,
    noInvoicePurchases: agg.noInvoicePurchases,
    exportSales: agg.exportSales,
    exemptSales: agg.exemptSales,
    businessType,
    salesByKubun: salesByKubunOf(agg, businessType, kubunByAccount),
    badDebts: agg.badDebts,
    interim,
  };
}

/**
 * 集計の中身についての注意書き。
 * 仕入についての注意は、仕入の金額を使う方式 (本則課税) の時と、方式を決めていない時だけ出す。
 */
export function aggregateNotes(agg: ConsumptionAggregate, method?: ConsumptionMethod | null): ConsumptionNote[] {
  const notes: ConsumptionNote[] = [];
  const purchasesMatter = method === undefined || method === null || method === "standard";
  const sales = agg.taxableSales.standard + agg.taxableSales.reduced;
  if (agg.journalCount > 0 && sales === 0 && agg.exportSales === 0) {
    notes.push({
      level: "warn",
      text: "この年の仕訳に、課税売上がありません。売上の仕訳が未登録か、売上の税区分が「対象外」になっていないかを確かめてください。",
    });
  }
  if (agg.taxExcludedLines > 0) {
    notes.push({
      level: "warn",
      text:
        `「仮払消費税」「仮受消費税」に金額のある明細が ${agg.taxExcludedLines.toLocaleString("ja-JP")} 行あります (税抜で記帳した仕訳)。` +
        "この画面は、売上・仕入の金額を税込として計算するので、その分だけ金額が小さく出ます。",
    });
  }
  const legacyCodes = [
    ...(agg.legacy8.sales !== 0 ? ["「課税売上8%」"] : []),
    ...(agg.legacy8.purchases !== 0 && purchasesMatter ? ["「課対仕入8%」"] : []),
  ];
  if (legacyCodes.length > 0) {
    notes.push({
      level: "warn",
      text:
        `${legacyCodes.join("")} (2019 年 9 月までの旧税率) の税区分が使われています。軽減税率 8% として計算しました。` +
        "飲食料品・新聞なら、税区分を「8%(軽)」に直してください。",
    });
  }
  if (agg.salesOnNonRevenueLines > 0) {
    notes.push({
      level: "info",
      text:
        `売上以外の科目に、課税売上の税区分が付いた明細が ${agg.salesOnNonRevenueLines.toLocaleString("ja-JP")} 行あります` +
        " (課税売上に含めています)。固定資産の売却などでなければ、その明細の税区分を「対象外」に直してください。",
    });
  }
  if (agg.unknownTaxCodeLines > 0) {
    notes.push({
      level: "warn",
      text: `税区分が一覧に無い明細が ${agg.unknownTaxCodeLines.toLocaleString("ja-JP")} 行あります。集計に入っていません。`,
    });
  }
  if (agg.taxableSales.standard < 0 || agg.taxableSales.reduced < 0) {
    notes.push({
      level: "warn",
      text: "課税売上の合計がマイナスです (返品・値引きが売上を上回っています)。0 円として計算しました。",
    });
  }
  const linkedAssets = agg.partialUseAssets.filter((a) => a.linked && a.excluded > 0);
  // privateUseExcluded には、家事でも使う固定資産の分も入っている。按分の注意書きには、家事按分の分だけを出す
  // (固定資産の分は、すぐ下の注意書きに資産ごとに出す)
  const allocatedPrivate =
    agg.privateUseExcluded.standard + agg.privateUseExcluded.reduced - linkedAssets.reduce((t, a) => t + a.excluded, 0);
  if (purchasesMatter && allocatedPrivate > 0) {
    notes.push({
      level: "info",
      text: `家事按分を帳簿に反映した経費は、家事で使う分 (税込 ${allocatedPrivate.toLocaleString("ja-JP")} 円) を課税仕入から除いています。`,
    });
  }
  if (purchasesMatter && linkedAssets.length > 0) {
    const names = linkedAssets
      .map((a) => `「${a.name}」(事業専用割合 ${a.businessRatio}%・家事の分 ${a.excluded.toLocaleString("ja-JP")} 円)`)
      .join("・");
    notes.push({
      level: "info",
      text: `家事でも使う固定資産 ${names} は、買った時の課税仕入のうち、家事で使う分を除いています。`,
    });
  }
  const unlinkedAssets = agg.partialUseAssets.filter((a) => !a.linked);
  if (purchasesMatter && unlinkedAssets.length > 0) {
    const names = unlinkedAssets.map((a) => `「${a.name}」(事業専用割合 ${a.businessRatio}%)`).join("・");
    notes.push({
      level: "warn",
      text:
        `この年に取得した固定資産 ${names} は、家事でも使う資産です。控除できるのは事業で使う割合の分だけですが、` +
        "買った時の仕訳と結び付いていないので、その仕訳に課税仕入の税区分が付いていると全額が課税仕入に入ります。" +
        "固定資産台帳の「直す」で、買った時の仕訳を選んでください。",
    });
  }
  const noInvoice = agg.noInvoicePurchases.filter((g) => g.amounts.standard + g.amounts.reduced > 0);
  if (purchasesMatter && noInvoice.length > 0) {
    const parts = noInvoice
      .map((g) => `税込 ${(g.amounts.standard + g.amounts.reduced).toLocaleString("ja-JP")} 円の ${g.percent}%`)
      .join("・");
    notes.push({
      level: "info",
      text:
        `インボイスの無い仕入 (税区分「インボイスなし」) は、経過措置で控除できる分だけを計算しています (${parts})。` +
        "本則課税の時だけ効きます (簡易課税・2 割特例は、仕入の額を使わない)。",
    });
  }
  if (purchasesMatter && (agg.taxablePurchases.standard < 0 || agg.taxablePurchases.reduced < 0)) {
    notes.push({
      level: "warn",
      text: "課税仕入の合計がマイナスです。0 円として計算しました。",
    });
  }
  const assetSales = agg.assetSales.filter((s) => s.amount > 0);
  if (assetSales.length > 0) {
    const names = assetSales
      .map(
        (s) =>
          `「${s.name}」${s.amount.toLocaleString("ja-JP")} 円${s.businessRatio < 100 ? ` (代金 ${s.price.toLocaleString("ja-JP")} 円の ${s.businessRatio}%)` : ""}${s.exempt ? "・非課税" : ""}`,
      )
      .join("・");
    notes.push({
      level: "info",
      text:
        `固定資産台帳で手放した事業用の資産の代金 ${names} を、売上に入れています (下取りも売上です)。` +
        "家事で使っていた割合の分は入れていません。手放した時に、別に売上の税区分で仕訳をしていたら、二重になるので直してください。" +
        (method === "simplified"
          ? " 簡易課税では、事業用の資産の売却は第四種事業 (みなし仕入率 60%) として計算しています。"
          : ""),
    });
  }
  const badDebts = nonNegative(agg.badDebts.standard) + nonNegative(agg.badDebts.reduced);
  if (badDebts > 0) {
    notes.push({
      level: "info",
      text:
        `貸倒れ (税区分「貸倒れ」) 税込 ${badDebts.toLocaleString("ja-JP")} 円に含まれる消費税額を、控除に入れています (申告書 ⑥)。` +
        "控除できるのは、課税事業者だった時の課税売上の売掛金などが回収できなくなった時だけです (免税事業者だった時の売上の分は控除できません)。" +
        "貸倒れの事実が分かる書類を 7 年間保存してください。貸倒れにした売掛金を後で回収した時 (貸倒回収) は、この計算に入れていません。",
    });
  }
  if (agg.badDebtUnmarked > 0) {
    notes.push({
      level: "info",
      text:
        `貸倒金に、税区分「貸倒れ」の付いていない額が ${agg.badDebtUnmarked.toLocaleString("ja-JP")} 円あります (消費税の控除には入れていません)。` +
        "課税事業者だった時の課税売上の売掛金が回収できなくなったものなら、仕訳帳でその行の税区分を「貸倒れ10%」(軽減税率の売上なら「貸倒れ8%(軽)」) にすると、" +
        "含まれる消費税額を控除できます。貸付金や、免税事業者だった時の売上の分は、いまのまま (対象外) にします。",
    });
  }
  if (agg.badDebts.standard < 0 || agg.badDebts.reduced < 0) {
    notes.push({
      level: "warn",
      text: "税区分「貸倒れ」の合計がマイナスです (貸方に入っています)。0 円として計算しました。貸倒れにした売掛金を回収した時は、税区分を「対象外」にして、e-Tax の画面で「貸倒回収に係る消費税額」を入れてください。",
    });
  }
  if (agg.year === 2023) {
    notes.push({
      level: "info",
      text: "2023 年にインボイス登録で課税事業者になった場合、申告の対象は登録日 (10 月 1 日など) 以後の取引だけです。この画面は 1 年分を集計しています。",
    });
  }
  return notes;
}

// ---------------------------------------------------------------------------
// 課税方式の選択 (年ごとに覚える)
// ---------------------------------------------------------------------------

/** 利用者が選ぶ課税方式。special = 2 割特例・3 割特例 (年によって変わる) */
export type ConsumptionChoiceType = "exempt" | ConsumptionMethod;

export interface ConsumptionChoice {
  /** null = まだ選んでいない */
  type: ConsumptionChoiceType | null;
  /** 簡易課税の主な事業区分 (売上の科目ごとに決めていない科目は、この区分) */
  businessType: SimplifiedBusinessType;
  /** 簡易課税: 売上の科目 → 事業区分の番号 (主な事業区分と違う科目だけ) */
  kubunByAccount?: Record<string, BusinessKubun>;
  /**
   * saved: この年分として選んだ / tax_return: 以前の版で確定申告データに保存していた /
   * carried: 前の年分の選択を引き継いだ / none: まだ選んでいない
   */
  source: "saved" | "tax_return" | "carried" | "none";
  /** carried の時、引き継いだ元の年 */
  carriedFrom?: number;
}

const CHOICE_SETTING_ID = "consumption_tax_choices";
const CHOICE_TYPES: readonly ConsumptionChoiceType[] = ["exempt", "standard", "simplified", "special"];

type StoredChoices = Record<
  string,
  { type: ConsumptionChoiceType; businessType: SimplifiedBusinessType; kubunByAccount?: Record<string, BusinessKubun> }
>;

/** 保存した「科目 → 事業区分」を読む (1〜6 以外の値は捨てる) */
function parseKubunByAccount(raw: unknown): Record<string, BusinessKubun> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Record<string, BusinessKubun> = {};
  for (const [account, value] of Object.entries(raw as Record<string, unknown>)) {
    const k = Number(value);
    if (account && BUSINESS_KUBUNS.includes(k as BusinessKubun)) out[account] = k as BusinessKubun;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function parseChoices(raw: string | null): StoredChoices {
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  const out: StoredChoices = {};
  for (const [year, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (!/^\d{4}$/.test(year) || !value || typeof value !== "object") continue;
    const v = value as { type?: unknown; businessType?: unknown; kubunByAccount?: unknown };
    if (!CHOICE_TYPES.includes(v.type as ConsumptionChoiceType)) continue;
    const kubunByAccount = parseKubunByAccount(v.kubunByAccount);
    out[year] = {
      type: v.type as ConsumptionChoiceType,
      businessType: businessTypeOf(typeof v.businessType === "string" ? v.businessType : null).value,
      ...(kubunByAccount ? { kubunByAccount } : {}),
    };
  }
  return out;
}

/** 確定申告データ (tax_returns.consumption_tax_type) の値。invoice = 特例 */
const LEGACY_TYPE: Record<string, ConsumptionChoiceType> = {
  simplified: "simplified",
  standard: "standard",
  invoice: "special",
};
const TO_LEGACY_TYPE: Record<ConsumptionChoiceType, string> = {
  exempt: "exempt",
  simplified: "simplified",
  standard: "standard",
  special: "invoice",
};

/**
 * その年分の課税方式。
 * 選んでいない年は、前の年分の選択を引き継ぐ (特例は、その年分に使える時だけ)。
 */
export async function loadConsumptionChoice(year: number): Promise<ConsumptionChoice> {
  let stored: StoredChoices = {};
  try {
    stored = parseChoices(await getSettingStrict(CHOICE_SETTING_ID));
  } catch {
    // 読めない時は「まだ選んでいない」として動く (保存する時にもう一度読む)
  }

  const own = stored[String(year)];
  if (own) return { ...own, source: "saved" };

  // 以前の版は、確定申告データに保存していた。既定値の exempt は「選んだ」のか分からないので使わない
  const { data, error } = await db.from("tax_returns").select("consumption_tax_type").eq("year", year).limit(1);
  const legacy = error ? undefined : (data as { consumption_tax_type: string | null }[] | null)?.[0]?.consumption_tax_type;
  const legacyType = legacy ? LEGACY_TYPE[legacy] : undefined;
  if (legacyType && (legacyType !== "special" || specialRuleFor(year))) {
    return { type: legacyType, businessType: DEFAULT_BUSINESS_TYPE, source: "tax_return" };
  }

  const earlier = Object.keys(stored)
    .map(Number)
    .filter((y) => y < year)
    .sort((a, b) => b - a)[0];
  if (earlier !== undefined) {
    const prev = stored[String(earlier)];
    // 特例が使えない年分へは引き継がない (2 割特例 → 3 割特例は、同じ「特例」として引き継ぐ)
    if (prev.type !== "special" || specialRuleFor(year)) {
      return { ...prev, source: "carried", carriedFrom: earlier };
    }
    return { type: null, businessType: prev.businessType, source: "none" };
  }
  return { type: null, businessType: DEFAULT_BUSINESS_TYPE, source: "none" };
}

/** その年分の課税方式を保存する。確定申告データがある年は、そちらの欄も揃える。 */
export async function saveConsumptionChoice(
  year: number,
  choice: { type: ConsumptionChoiceType; businessType?: string | null; kubunByAccount?: Record<string, number> | null },
): Promise<void> {
  // 読めなかった時に、ほかの年分の選択を空で上書きしないよう、ここは投げる方で読む
  const stored = parseChoices(await getSettingStrict(CHOICE_SETTING_ID));
  const main = businessTypeOf(choice.businessType);
  // 主な事業区分と同じ区分の科目は、覚えない (主な区分を変えた時に付いていく)
  const kubunByAccount = parseKubunByAccount(
    Object.fromEntries(Object.entries(choice.kubunByAccount ?? {}).filter(([, k]) => Number(k) !== main.kubun)),
  );
  stored[String(year)] = {
    type: choice.type,
    businessType: main.value,
    ...(kubunByAccount ? { kubunByAccount } : {}),
  };
  await setSetting(CHOICE_SETTING_ID, JSON.stringify(stored));

  const { error } = await db
    .from("tax_returns")
    .update({ consumption_tax_type: TO_LEGACY_TYPE[choice.type] })
    .eq("year", year);
  if (error) throw error;
}

// ---------------------------------------------------------------------------
// 中間納付 (年分ごとに覚える)
// ---------------------------------------------------------------------------

/** その年分に中間申告で納めた消費税 (国税) と地方消費税 */
export interface ConsumptionInterim {
  national: number;
  local: number;
}

const INTERIM_SETTING_ID = "consumption_tax_interim";

function parseInterims(raw: string | null): Record<string, ConsumptionInterim> {
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  const out: Record<string, ConsumptionInterim> = {};
  for (const [year, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (!/^\d{4}$/.test(year) || !value || typeof value !== "object") continue;
    const v = value as { national?: unknown; local?: unknown };
    out[year] = { national: nonNegative(Number(v.national)), local: nonNegative(Number(v.local)) };
  }
  return out;
}

/** その年分の中間納付額。入れていない年は 0 円。読めなかった時は投げる (0 円として申告書を作らないように) */
export async function loadConsumptionInterim(year: number): Promise<ConsumptionInterim> {
  const all = parseInterims(await getSettingStrict(INTERIM_SETTING_ID));
  return all[String(year)] ?? { national: 0, local: 0 };
}

/** その年分の中間納付額を保存する (両方 0 円なら消す) */
export async function saveConsumptionInterim(year: number, value: ConsumptionInterim): Promise<void> {
  const all = parseInterims(await getSettingStrict(INTERIM_SETTING_ID));
  const v = { national: nonNegative(value.national), local: nonNegative(value.local) };
  if (v.national === 0 && v.local === 0) delete all[String(year)];
  else all[String(year)] = v;
  await setSetting(INTERIM_SETTING_ID, JSON.stringify(all));
}

/**
 * 中間納付の地方消費税 (中間納付譲渡割額) の目安 = 国税 × 22/78 (百円未満切捨て)。
 * 中間申告の通知書に両方の額が書いてあるので、入れる時の既定にだけ使う
 */
export function interimLocalOf(national: number): number {
  return Math.floor((nonNegative(national) * 22) / 78 / 100) * 100;
}

/** 利用者が選ぶ方式 → 計算の方式。免税・未選択は null */
export function methodOfChoice(type: ConsumptionChoiceType | null): ConsumptionMethod | null {
  return type === null || type === "exempt" ? null : type;
}
