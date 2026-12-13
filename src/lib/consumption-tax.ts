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
 *                         簡易: 消費税額 × みなし仕入率
 *                         2 割特例: 消費税額 × 80% / 3 割特例: 消費税額 × 70%
 *   差引税額 (国税)       消費税額 − 控除税額 → 百円未満切捨て (控除の方が多ければ還付)
 *   地方消費税 (譲渡割額) 差引税額 × 22/78 → 百円未満切捨て
 *
 * 家事按分 (allocations.ts) を帳簿に反映した科目は、家事分を課税仕入から除く
 * (家事で使う分は課税仕入にならない。按分の仕訳は「対象外」で振り替えるので、税区分の集計だけでは除けない)。
 *
 * 対応していないもの (画面に注意書きを出す):
 *   - 事業専用割合が 100% でない固定資産の購入のうち、固定資産台帳で買った時の仕訳と結び付けていないもの
 *     (結び付けたものは、事業で使う割合の分だけを課税仕入に数える)
 *   - インボイスの無い仕入 (免税事業者などからの仕入) の控除の制限
 *     (2023-10〜2026-09 は 80%・2026-10〜2028-09 は 70%・2028-10〜2030-09 は 50%・2030-10〜2031-09 は 30%)。
 *     税区分で区別していないので、全額を控除として計算する
 *   - 簡易課税で 2 種類以上の事業がある時 (事業区分ごとの売上が要る)
 *   - 貸倒れ・中間納付
 *   - 課税売上割合が 95% 未満の時の個別対応方式 (一括比例配分方式で計算する)
 *
 * 2 割特例は令和 8 年分 (2026 年) まで。令和 9・10 年分 (2027・2028 年) は、個人事業者に限り 3 割特例
 * (納付税額を売上税額の 3 割にできる)。国税庁「インボイス制度に関する令和 8 年度税制改正について」。
 */

import { classifyAccountCode, loadAccountCategoryMap, type AccountCategoryMap } from "@/lib/accounts";
import { getSettingStrict, setSetting } from "@/lib/app-settings";
import { db } from "@/lib/localDb";
import { TAX_CLASSES } from "@/lib/tax-classes";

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

export interface ConsumptionInput {
  year: number;
  /** 課税売上 (税込)。値引き・返品を引いた後 */
  taxableSales: RateAmounts;
  /** 課税仕入 (税込)。経費・固定資産の購入を含み、値引き・返品と家事分を引いた後 */
  taxablePurchases: RateAmounts;
  /** 輸出免税の売上 (課税売上割合の計算にだけ使う) */
  exportSales?: number;
  /** 非課税の売上 (課税売上割合の計算にだけ使う) */
  exemptSales?: number;
  /** 簡易課税の事業区分 */
  businessType?: string | null;
}

export interface ConsumptionNote {
  level: "info" | "warn";
  text: string;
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
  /** 消費税及び地方消費税の合計。納付は正・還付は負 */
  total: number;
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

const METHOD_NAME: Record<Exclude<ConsumptionMethod, "special">, string> = {
  standard: "本則課税",
  simplified: "簡易課税",
};

/** 納付税額を計算する。 */
export function computeConsumptionTax(method: ConsumptionMethod, input: ConsumptionInput): ConsumptionTaxResult {
  const notes: ConsumptionNote[] = [];
  const special = specialRuleFor(input.year);
  const methodName = method === "special" ? (special?.name ?? "2割特例") : METHOD_NAME[method];

  const salesExcluded = excludeTax(input.taxableSales);
  const taxBase = taxBaseOf(salesExcluded);
  const salesTax = nationalTaxOnBase(taxBase);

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
    const raw = nationalTaxInPurchases(input.taxablePurchases);
    // 課税売上高が 5 億円以下で、課税売上割合が 95% 以上なら全額を控除できる。
    // それ以外は一括比例配分方式 (控除する税額 × 課税売上割合)
    const fullCredit = taxableSalesRatio >= 0.95 && ratioNumerator <= 500_000_000;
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
    const type = businessTypeOf(input.businessType);
    credit = percentOf(salesTax, type.deemedRate);
    creditBasis = `みなし仕入率 ${type.deemedRate}% (${type.label})`;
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
      taxableSalesRatio,
      nationalDue: 0,
      nationalRefund: 0,
      localDue: 0,
      localRefund: 0,
      total: 0,
      notes,
    };
  }

  const salesTaxTotal = salesTax.standard + salesTax.reduced;
  const creditTotal = credit.standard + credit.reduced;
  const difference = salesTaxTotal - creditTotal;
  // 差引税額は百円未満切捨て。控除の方が多い時は、その差額が還付される (端数処理なし)
  const nationalDue = difference > 0 ? Math.floor(difference / 100) * 100 : 0;
  const nationalRefund = difference < 0 ? -difference : 0;
  // 地方消費税 = 国税 × 22/78。納税額は百円未満切捨て、還付額は 1 円未満切捨て
  const localDue = Math.floor(Math.floor((nationalDue * 22) / 78) / 100) * 100;
  const localRefund = Math.floor((nationalRefund * 22) / 78);

  return {
    method,
    methodName,
    unavailable,
    salesExcluded: withTotal(salesExcluded),
    taxBase: withTotal(taxBase),
    salesTax: withTotal(salesTax),
    credit: withTotal(credit),
    creditBasis,
    taxableSalesRatio,
    nationalDue,
    nationalRefund,
    localDue,
    localRefund,
    total: nationalDue + localDue - nationalRefund - localRefund,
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
  /** 課税仕入 (税込) */
  taxablePurchases: RateAmounts;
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

interface AggregateLine {
  journal_id?: string | null;
  account_code: string;
  debit_amount: number | null;
  credit_amount: number | null;
  tax_code: string | null;
}

/**
 * 明細を税区分ごとに集計する (純関数)。
 *
 * @param businessRatios 家事按分を帳簿に反映した科目 → 事業で使う割合 (0〜100)。
 *   その科目の課税仕入は、事業の分だけを数える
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
  /** 家事按分のある科目の課税仕入 (科目ごと・税率ごと) */
  const shared = new Map<string, RateAmounts>();
  /** 家事でも使う固定資産を買った時の課税仕入 (仕訳ごと・税率ごと) */
  const assetShared = new Map<string, RateAmounts>();
  const agg: ConsumptionAggregate = {
    year,
    byCode: [],
    taxableSales: { standard: 0, reduced: 0 },
    taxablePurchases: { standard: 0, reduced: 0 },
    exportSales: 0,
    exemptSales: 0,
    legacy8: { sales: 0, purchases: 0 },
    privateUseExcluded: { standard: 0, reduced: 0 },
    partialUseAssets: [],
    unknownTaxCodeLines: 0,
    taxExcludedLines: 0,
    salesOnNonRevenueLines: 0,
    journalCount,
  };

  const bucket = (code: string, name: string, sortOrder: number) => {
    let t = totals.get(code);
    if (!t) totals.set(code, (t = { code, name, sales: 0, purchases: 0, sortOrder }));
    return t;
  };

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

    if (tc.kind === "taxable_sales") {
      const net = credit - debit;
      bucket(code, tc.name, tc.sort_order).sales += net;
      agg.taxableSales[rate] += net;
      if (tc.rate === 8 && !tc.reduced) agg.legacy8.sales += net;
      if (classifyAccountCode(line.account_code, categories) !== "revenue") agg.salesOnNonRevenueLines++;
    } else if (tc.kind === "export") {
      const net = credit - debit;
      bucket(code, tc.name, tc.sort_order).sales += net;
      agg.exportSales += net;
    } else if (tc.kind === "taxable_purchase") {
      const net = debit - credit;
      bucket(code, tc.name, tc.sort_order).purchases += net;
      agg.taxablePurchases[rate] += net;
      if (tc.rate === 8 && !tc.reduced) agg.legacy8.purchases += net;
      const purchase = line.journal_id ? assetPurchases.get(line.journal_id) : undefined;
      if (purchase && purchase.accountCode === line.account_code) {
        let a = assetShared.get(line.journal_id as string);
        if (!a) assetShared.set(line.journal_id as string, (a = { standard: 0, reduced: 0 }));
        a[rate] += net;
      } else if (businessRatios.has(line.account_code)) {
        let a = shared.get(line.account_code);
        if (!a) shared.set(line.account_code, (a = { standard: 0, reduced: 0 }));
        a[rate] += net;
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

  // 家事按分のある科目は、事業の分だけを課税仕入にする (科目ごと・税率ごとに 1 回だけ端数処理)
  for (const [account, amounts] of shared) {
    const ratio = Math.min(100, Math.max(0, Math.round(businessRatios.get(account) ?? 100)));
    for (const rate of ["standard", "reduced"] as const) {
      if (amounts[rate] <= 0) continue;
      const excluded = amounts[rate] - Math.floor((amounts[rate] * ratio) / 100);
      agg.taxablePurchases[rate] -= excluded;
      agg.privateUseExcluded[rate] += excluded;
    }
  }

  // 家事でも使う固定資産は、買った時の課税仕入のうち事業で使う割合の分だけを数える
  for (const [journalId, amounts] of assetShared) {
    const p = assetPurchases.get(journalId) as AssetPurchase;
    const ratio = Math.min(100, Math.max(0, Math.round(p.businessRatio)));
    let excludedTotal = 0;
    for (const rate of ["standard", "reduced"] as const) {
      if (amounts[rate] <= 0) continue;
      const excluded = amounts[rate] - Math.floor((amounts[rate] * ratio) / 100);
      agg.taxablePurchases[rate] -= excluded;
      agg.privateUseExcluded[rate] += excluded;
      excludedTotal += excluded;
    }
    agg.partialUseAssets.push({ name: p.name, businessRatio: ratio, cost: p.cost, linked: true, excluded: excludedTotal });
  }

  agg.byCode = [...totals.values()]
    .filter((t) => t.sales !== 0 || t.purchases !== 0)
    .sort((a, b) => a.sortOrder - b.sortOrder);
  return agg;
}

const CHUNK = 400;

/** その年の仕訳を、税区分ごとに集計する。 */
export async function aggregateConsumption(year: number): Promise<ConsumptionAggregate> {
  const { data: journalData, error: journalError } = await db
    .from("journals")
    .select("id")
    .gte("date", `${year}-01-01`)
    .lte("date", `${year}-12-31`);
  if (journalError) throw journalError;
  const journalIds = ((journalData as { id: string }[] | null) ?? []).map((j) => j.id);

  const lines: AggregateLine[] = [];
  for (let i = 0; i < journalIds.length; i += CHUNK) {
    const { data, error } = await db
      .from("journal_lines")
      .select("journal_id, account_code, debit_amount, credit_amount, tax_code")
      .in("journal_id", journalIds.slice(i, i + CHUNK));
    if (error) throw error;
    lines.push(...((data as AggregateLine[] | null) ?? []));
  }

  // 家事按分: 帳簿に反映済み (按分の仕訳がある) の科目だけ。未反映の按分は、所得の計算にもまだ効いていない
  const { data: allocData, error: allocError } = await db
    .from("biz_allocations")
    .select("account_code, business_ratio, generated_journal_id")
    .eq("fiscal_year", year);
  if (allocError) throw allocError;
  const businessRatios = new Map<string, number>();
  for (const a of (allocData as
    | { account_code: string; business_ratio: number; generated_journal_id: string | null }[]
    | null) ?? []) {
    if (a.generated_journal_id) businessRatios.set(a.account_code, Number(a.business_ratio));
  }

  // 家事でも使う固定資産: 買った時の仕訳 (この年のもの) と結び付いていれば、事業で使う割合の分だけを数える
  const { data: assetData, error: assetError } = await db
    .from("fixed_assets")
    .select("name, asset_account_code, business_ratio, acquisition_cost, acquisition_date, purchase_journal_id");
  if (assetError) throw assetError;
  type AssetRow = {
    name: string;
    asset_account_code: string;
    business_ratio: number | null;
    acquisition_cost: number;
    acquisition_date: string;
    purchase_journal_id: string | null;
  };
  const yearJournals = new Set(journalIds);
  const partial = ((assetData as AssetRow[] | null) ?? []).filter(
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

  const agg = aggregateLines(year, lines, await loadAccountCategoryMap(), journalIds.length, businessRatios, assetPurchases);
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
  return agg;
}

/** 集計から、計算の入力を作る。 */
export function inputFromAggregate(agg: ConsumptionAggregate, businessType?: string | null): ConsumptionInput {
  return {
    year: agg.year,
    taxableSales: agg.taxableSales,
    taxablePurchases: agg.taxablePurchases,
    exportSales: agg.exportSales,
    exemptSales: agg.exemptSales,
    businessType,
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
  const privateUse = agg.privateUseExcluded.standard + agg.privateUseExcluded.reduced;
  if (purchasesMatter && privateUse > 0) {
    notes.push({
      level: "info",
      text: `家事按分で事業主貸へ振り替えた科目は、家事で使う分 (税込 ${privateUse.toLocaleString("ja-JP")} 円) を課税仕入から除いています。`,
    });
  }
  const linkedAssets = agg.partialUseAssets.filter((a) => a.linked && a.excluded > 0);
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
  if (purchasesMatter && (agg.taxablePurchases.standard < 0 || agg.taxablePurchases.reduced < 0)) {
    notes.push({
      level: "warn",
      text: "課税仕入の合計がマイナスです。0 円として計算しました。",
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
  businessType: SimplifiedBusinessType;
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

type StoredChoices = Record<string, { type: ConsumptionChoiceType; businessType: SimplifiedBusinessType }>;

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
    const v = value as { type?: unknown; businessType?: unknown };
    if (!CHOICE_TYPES.includes(v.type as ConsumptionChoiceType)) continue;
    out[year] = {
      type: v.type as ConsumptionChoiceType,
      businessType: businessTypeOf(typeof v.businessType === "string" ? v.businessType : null).value,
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
  choice: { type: ConsumptionChoiceType; businessType?: string | null },
): Promise<void> {
  // 読めなかった時に、ほかの年分の選択を空で上書きしないよう、ここは投げる方で読む
  const stored = parseChoices(await getSettingStrict(CHOICE_SETTING_ID));
  stored[String(year)] = { type: choice.type, businessType: businessTypeOf(choice.businessType).value };
  await setSetting(CHOICE_SETTING_ID, JSON.stringify(stored));

  const { error } = await db
    .from("tax_returns")
    .update({ consumption_tax_type: TO_LEGACY_TYPE[choice.type] })
    .eq("year", year);
  if (error) throw error;
}

/** 利用者が選ぶ方式 → 計算の方式。免税・未選択は null */
export function methodOfChoice(type: ConsumptionChoiceType | null): ConsumptionMethod | null {
  return type === null || type === "exempt" ? null : type;
}
