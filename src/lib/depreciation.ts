import type { FixedAsset } from "@/types";

/**
 * 定額法償却率 (平成19年4月1日以後取得の減価償却資産) を ‰ (千分率) の整数で返す。
 * 国税庁の償却率表は「1 / 耐用年数 を小数第3位で切り上げ」した値と一致する
 * (例: 3年→0.334, 6年→0.167, 10年→0.100)。整数で扱うのは浮動小数の丸め事故
 * (0.1 * 1000 === 100.00000000000001) を避けるため。
 */
export function straightLineRateMilli(usefulLifeYears: number): number {
  if (usefulLifeYears <= 0) return 0;
  return Math.ceil(1000 / usefulLifeYears);
}

/** 償却率を小数で返す (e-Tax 減価償却明細の「償却率」欄用)。 */
export function straightLineRate(usefulLifeYears: number): number {
  return straightLineRateMilli(usefulLifeYears) / 1000;
}

/** 補助金の額 (0 未満・取得価額を超える値は丸める) */
export function subsidyOf(asset: Pick<FixedAsset, "acquisition_cost" | "subsidy_amount">): number {
  const cost = Math.max(0, Math.round(Number(asset.acquisition_cost) || 0));
  return Math.min(cost, Math.max(0, Math.round(Number(asset.subsidy_amount) || 0)));
}

/**
 * 償却の基になる取得価額 = 実際の取得価額 − 国庫補助金等の総収入金額不算入額 (所得税法 42 条・施行令 90 条)。
 * 補助金は収入にならない代わりに、その分は償却費 (経費) にもならない。決算書の「取得価額」もこの額を書く。
 */
export function depreciableCost(asset: Pick<FixedAsset, "acquisition_cost" | "subsidy_amount">): number {
  return Math.max(0, Math.round(Number(asset.acquisition_cost) || 0)) - subsidyOf(asset);
}

/** 手放し方 (fixed_assets.disposal_kind) */
export type DisposalKind = "sale" | "trade_in" | "scrap" | "return";

/** 台帳の一覧・決算書に出す短い言い方 */
export const DISPOSAL_KIND_SHORT: Record<DisposalKind, string> = {
  sale: "売却",
  trade_in: "下取り",
  return: "返却",
  scrap: "除却",
};

/** 代金 (下取りの額・ローンの返済に充てた額も) を受けて手放した = 譲渡。廃車・除却は譲渡ではない */
export function isTransferKind(kind: string | null | undefined): kind is "sale" | "trade_in" | "return" {
  return kind === "sale" || kind === "trade_in" || kind === "return";
}

/** 手放し方として台帳に入っている値を、知っている種類に直す (知らない値・空は売却として扱う) */
export function disposalKindOf(asset: Pick<FixedAsset, "disposal_kind">): DisposalKind {
  const k = asset.disposal_kind;
  return k === "trade_in" || k === "scrap" || k === "return" ? k : "sale";
}

/**
 * "YYYY-MM-DD" を年・月に分解する。Date パースだと日付だけの文字列は UTC 解釈に
 * なり実行環境のタイムゾーン次第で月がずれるため、文字列から直接取り出す。
 */
function parseYearMonth(dateStr: string): { year: number; month: number } {
  const m = /^(\d{4})-(\d{2})/.exec(dateStr);
  if (m) return { year: Number(m[1]), month: Number(m[2]) };
  const d = new Date(dateStr);
  return { year: d.getFullYear(), month: d.getMonth() + 1 };
}

type DisposalFields = Pick<FixedAsset, "status" | "disposed_at"> & Partial<Pick<FixedAsset, "expense_rule">>;

/**
 * 手放した年・月 (売却・下取り・廃車)。持っている間は null。
 * 一括償却資産は、手放しても残りを 3 年間で経費にし続ける (所得税法施行令 139 条) ので、手放した扱いにしない
 */
export function disposalYearMonth(asset: Partial<DisposalFields>): { year: number; month: number } | null {
  if (asset.expense_rule === "lump_sum") return null;
  if (asset.status !== "sold" && asset.status !== "disposed") return null;
  if (!asset.disposed_at || !/^\d{4}-\d{2}/.test(asset.disposed_at)) return null;
  return parseYearMonth(asset.disposed_at);
}

/**
 * fiscalYear 中にその資産を事業に使った月数。取得した年は取得した月から、手放した年は手放した月まで (どちらも含む)。
 */
export function monthsInService(
  asset: Pick<FixedAsset, "acquisition_date"> & Partial<DisposalFields>,
  fiscalYear: number
): number {
  const acq = parseYearMonth(asset.acquisition_date);
  if (fiscalYear < acq.year) return 0;
  const disposal = disposalYearMonth(asset);
  if (disposal && fiscalYear > disposal.year) return 0;
  const start = fiscalYear === acq.year ? acq.month : 1;
  const end = disposal && fiscalYear === disposal.year ? disposal.month : 12;
  return Math.max(0, end - start + 1);
}

/** 一括償却資産: 取得価額 (補助金を差し引いた後) を 3 年で均等に。端数は 3 年目に寄せる */
function lumpSumYear(cost: number, acqYear: number, year: number): { depreciation: number; bookValue: number } {
  const third = Math.floor(cost / 3);
  const index = year - acqYear;
  if (index < 0) return { depreciation: 0, bookValue: cost };
  if (index > 2) return { depreciation: 0, bookValue: 0 };
  const depreciation = index < 2 ? third : cost - third * 2;
  const bookValue = index < 2 ? cost - third * (index + 1) : 0;
  return { depreciation, bookValue };
}

/**
 * 償却スケジュールを取得年から throughYear まで歩いて、throughYear の償却費と
 * その年の償却の後の帳簿価額を返す (手放した年は、手放した時の帳簿価額。その後の年は 0)。
 *
 * 税法上のルール:
 *   - 各年の償却費は「取得価額 × 償却率」(取得年・手放した年は月割り) が限度
 *   - 帳簿価額は備忘価額 1円 (residual_value 指定時はその額) を下回れない
 *   - 端数は円未満切り捨てで継続適用
 * このため年の途中で取得した資産は耐用年数 + 1 年目に残りを償却し切る。
 * (旧実装は耐用年数の最終年に残額を一括計上しており、償却限度額を超えていた)
 *
 * 償却のしかたの特例 (expense_rule):
 *   - 一括償却資産 (lump_sum): 3 年で均等 (月割りしない・手放しても続ける・備忘価額なし)
 *   - 少額減価償却資産の特例 (small_business): 取得した年に全額 (備忘価額なし)
 */
function walkSchedule(
  asset: FixedAsset,
  throughYear: number
): { depreciation: number; bookValue: number } {
  // 補助金 (国庫補助金等) を受けた資産は、取得価額から補助金を引いた額を基に償却する
  const cost = depreciableCost(asset);
  const acq = parseYearMonth(asset.acquisition_date);
  if (throughYear < acq.year) {
    return { depreciation: 0, bookValue: cost };
  }
  if (asset.expense_rule === "lump_sum") return lumpSumYear(cost, acq.year, throughYear);
  const disposal = disposalYearMonth(asset);
  if (disposal && throughYear > disposal.year) return { depreciation: 0, bookValue: 0 };
  if (asset.expense_rule === "small_business") {
    return throughYear === acq.year ? { depreciation: cost, bookValue: 0 } : { depreciation: 0, bookValue: 0 };
  }
  if (asset.depreciation_method === "none" || !asset.useful_life_years) {
    return { depreciation: 0, bookValue: cost };
  }
  const annualLimit = Math.floor((cost * straightLineRateMilli(asset.useful_life_years)) / 1000);
  const minBook = Math.max(1, asset.residual_value || 0);
  let book = cost;
  let dep = 0;
  for (let y = acq.year; y <= throughYear; y++) {
    const months = monthsInService(asset, y);
    const limit = months >= 12 ? annualLimit : Math.floor((annualLimit * months) / 12);
    dep = Math.min(limit, Math.max(0, book - minBook));
    book -= dep;
  }
  return { depreciation: dep, bookValue: book };
}

/** 定額法によるその年 1 年分の減価償却費 (事業按分前の全額)。 */
export function straightLineYear(asset: FixedAsset, fiscalYear: number): number {
  return walkSchedule(asset, fiscalYear).depreciation;
}

/** fiscalYear 年末時点の帳簿価額 (未償却残高)。手放した年の末からは 0 (帳簿から外れている) */
export function bookValueAtYearEnd(asset: FixedAsset, fiscalYear: number): number {
  const disposal = disposalYearMonth(asset);
  if (disposal && fiscalYear >= disposal.year) return 0;
  return walkSchedule(asset, fiscalYear).bookValue;
}

/** 手放した時の帳簿価額 (手放した年の、手放した月までの償却を差し引いた後)。持っている間は null */
export function bookValueAtDisposal(asset: FixedAsset): number | null {
  const disposal = disposalYearMonth(asset);
  if (!disposal) return null;
  return walkSchedule(asset, disposal.year).bookValue;
}

// ---------------------------------------------------------------------------
// 事業に使っていない資産 (家事で使っていた割合の分) を売った時の取得費
// ---------------------------------------------------------------------------

/**
 * 旧定額法の償却率 (‰)。耐用年数 2〜50 年。国税庁「減価償却資産の償却率等表」の
 * 「平成19年3月31日以前取得・旧定額法」の列をそのまま写したもの (1/n の切捨てでも切上げでもない年があるので、式にしない)。
 */
const OLD_STRAIGHT_LINE_RATE_MILLI: readonly number[] = [
  // 2 〜 10 年
  500, 333, 250, 200, 166, 142, 125, 111, 100,
  // 11 〜 20 年
  90, 83, 76, 71, 66, 62, 58, 55, 52, 50,
  // 21 〜 30 年
  48, 46, 44, 42, 40, 39, 37, 36, 35, 34,
  // 31 〜 40 年
  33, 32, 31, 30, 29, 28, 27, 27, 26, 25,
  // 41 〜 50 年
  25, 24, 24, 23, 23, 22, 22, 21, 21, 20,
];

/** 旧定額法の償却率 (‰)。表に無い年数 (2 年未満・50 年超) は null */
export function oldStraightLineRateMilli(years: number): number | null {
  if (!Number.isInteger(years) || years < 2 || years > 50) return null;
  return OLD_STRAIGHT_LINE_RATE_MILLI[years - 2];
}

/**
 * 経過年数 (取得した日から手放した日まで)。6 か月以上の端数は 1 年、6 か月未満の端数は切り捨てる
 * (所得税法施行令 85 条。国税庁タックスアンサー No.3261 の※2)
 */
export function elapsedYearsForTransfer(acquisitionDate: string, disposalDate: string): number {
  const a = /^(\d{4})-(\d{2})-(\d{2})/.exec(acquisitionDate);
  const d = /^(\d{4})-(\d{2})-(\d{2})/.exec(disposalDate);
  if (!a || !d) return 0;
  const months =
    (Number(d[1]) - Number(a[1])) * 12 + (Number(d[2]) - Number(a[2])) - (Number(d[3]) < Number(a[3]) ? 1 : 0);
  if (months <= 0) return 0;
  return Math.floor(months / 12) + (months % 12 >= 6 ? 1 : 0);
}

/**
 * 事業に使っていない資産 (家事で使っていた分) を売った時の「減価の額」(取得費 = 取得価額 − 減価の額)。
 *
 *   減価の額 = 取得価額 × 0.9 × 旧定額法の償却率 (耐用年数 × 1.5。1 年未満切捨て) × 経過年数
 *   上限は取得価額の 95% (所得税法 38 条 2 項 2 号・施行令 85 条。国税庁タックスアンサー No.3261)
 *
 * 償却しない資産 (耐用年数なし) は 0。耐用年数 × 1.5 が表に無い (50 年超) 時は null (計算できない)
 */
export function nonBusinessDepreciation(
  cost: number,
  usefulLifeYears: number | null | undefined,
  acquisitionDate: string,
  disposalDate: string,
): number | null {
  const base = Math.max(0, Math.round(cost));
  const life = Math.floor(Number(usefulLifeYears) || 0);
  if (base === 0 || life <= 0) return 0;
  const stretched = Math.floor((life * 3) / 2);
  // 耐用年数 1 年 (× 1.5 = 1 年) は表に無い。1 年で償却し切る率として扱う
  const rate = stretched < 2 ? 1000 : oldStraightLineRateMilli(stretched);
  if (rate === null) return null;
  const years = elapsedYearsForTransfer(acquisitionDate, disposalDate);
  // 浮動小数で掛けない (0.9 × 0.111 の誤差で 1 円ずれる)
  const amount = Math.floor((base * 9 * rate * years) / 10_000);
  return Math.min(amount, Math.floor((base * 95) / 100));
}
