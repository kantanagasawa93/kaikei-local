/**
 * 確定申告 (所得税) の計算。事業所得 (帳簿) + 給与所得・公的年金等 (源泉徴収票) から税額までを、申告書と同じ順で求める。
 *
 *   事業所得 = 売上 − 経費 − 青色申告特別控除 (控除は事業の所得が上限)
 *   給与所得 = 給与の収入 − 給与所得控除 (calculateSalaryIncome) − 所得金額調整控除
 *   公的年金等に係る雑所得 = 公的年金等の収入 − 公的年金等控除 (calculatePensionIncome)
 *   合計所得金額 = 事業所得 + 給与所得 + 公的年金等 (事業の赤字は他の所得から引く = 損益通算。0 未満は 0)
 *   基礎控除・配偶者控除の上限は合計所得金額 (繰越損失を差し引く前) で判定する
 *   課税される所得金額 = 合計所得金額 − 前の年から繰り越した損失 − 所得控除 (千円未満切捨て)
 *   差引所得税額 = 算出税額 − 住宅借入金等特別控除 (0 未満は 0)。復興特別所得税はこの額 × 2.1%
 *   源泉徴収税額 = 源泉徴収票 (給与・事業の報酬・公的年金等) の合計 + 画面で入れた分
 *
 * 源泉徴収票は 3 種類ある (withholding_slips.income_kind):
 *   salary   = 給与所得の源泉徴収票。支払金額を給与の収入に、社会保険料を社会保険料控除に足す
 *   business = 報酬・料金などの支払調書。売上は帳簿に入っているので、源泉徴収税額だけを足す
 *   pension  = 公的年金等の源泉徴収票。支払金額を公的年金等の収入に、社会保険料 (介護保険料など) を控除に足す
 *
 * 純損失の繰越し (青色申告): 損益通算の後も残る赤字は、翌年以後 3 年間、古い年の分から所得を減らす。
 * 赤字の年は第四表 (損失申告用) を付けて申告する (etax/koa020.ts)。
 *
 * 総合課税の譲渡所得 (事業用の車などを売った・下取りに出した。固定資産台帳の「手放す」から):
 *   差引金額 = 収入 − (取得費 + 譲渡費用) を短期 (5 年以内)・長期 (5 年超) ごとに → 短期と長期の損益を差し引き →
 *   特別控除 50 万円 (短期から先に) → 経常所得 (事業・給与・年金) と損益通算 → 総所得金額には 短期 + 長期 × 1/2
 *   (国税庁「損益の通算の計算書」の順。第四表 (一) も同じ並び)
 *   家事で使っていた割合の分 (レジャーなど、生活に通常必要でない使い方をしていた時だけ入れる) の損は、
 *   ほかの譲渡の益からだけ差し引ける (経常所得からは引けない。所得税法 69 条 2 項)
 *
 * 家族の控除 (配偶者・扶養・特定親族・障害者・寡婦・ひとり親) は、家族の情報 (FamilyInfo) から計算する (family-deductions.ts)。
 * 寄附金控除 = (寄附金の合計と、総所得金額等の 40% の少ない方) − 2,000 円
 */
import type { TaxReturn, WithholdingIncomeKind, WithholdingSlip } from "@/types";
import {
  computeFamilyDeductions,
  incomeAdjustmentEligible,
  isEmptyFamily,
  parseFamilyInfo,
  type FamilyDeductions,
  type FamilyInfo,
} from "@/lib/family-deductions";
import {
  calculateBasicDeduction,
  calculateIncomeTax,
  calculatePensionIncome,
  calculateReconstructionTax,
  calculateSalaryIncome,
  calculateTaxDue,
  capBlueDeduction,
  incomeAdjustmentForChildren,
  incomeAdjustmentForPension,
  INCOME_ADJUSTMENT_SALARY_THRESHOLD,
  spouseDeductionCap,
} from "@/lib/tax-calculator";

export { INCOME_ADJUSTMENT_SALARY_THRESHOLD };

/** 青色申告特別控除の上限 (e-Tax で申告・電子帳簿の要件を満たす時) */
export const BLUE_SPECIAL_DEDUCTION_MAX = 650_000;

/** 青色申告の純損失を繰り越せる年数 (特定非常災害の 5 年は扱っていない) */
export const LOSS_CARRYFORWARD_YEARS = 3;

/** 住宅借入金等特別控除の欄に書ける上限 (KOA020 項目の仕様書 ABB00650) */
export const HOUSING_LOAN_CREDIT_MAX = 1_200_000;

/** 住宅借入金等特別控除を受けられる合計所得金額の上限 (令和 4 年以後に住み始めた人) */
export const HOUSING_LOAN_INCOME_LIMIT = 20_000_000;

/** 寄附金控除で、寄附金の合計から差し引く額 */
export const DONATION_FLOOR = 2_000;

/** その年に払った寄附金 (寄附金控除)。ふるさと納税は furusato に印を付ける */
export interface Donation {
  /** 寄附先の名前 (例: ○○市) */
  name: string;
  /** 寄附先の所在地 */
  address?: string;
  amount: number;
  /** 都道府県・市区町村への寄附 (ふるさと納税。住民税の「特例控除対象」) */
  furusato: boolean;
}

/**
 * 寄附金控除 = (特定寄附金の合計と、総所得金額等の 40% の少ない方) − 2,000 円 (所得税法 78 条。国税庁 No.1150)。
 * @param incomeBase 総所得金額等 (繰越損失を差し引いた後の所得)
 */
export function donationDeductionOf(total: number, incomeBase: number): number {
  const cap = Math.floor((Math.max(0, Math.round(incomeBase)) * 40) / 100);
  return Math.max(0, Math.min(Math.max(0, Math.round(total)), cap) - DONATION_FLOOR);
}

/** 確定申告の行に保存した、家族と寄附金 (tax_returns.deduction_detail の JSON) */
export interface DeductionDetail {
  family: FamilyInfo | null;
  donations: Donation[];
}

/**
 * 純損失の繰戻し還付の見込み (所得税法 140 条)。青色申告の年の純損失を前の年 (青色) の所得から差し引いて、
 * 前の年の所得税を計算し直した差額が戻る。復興特別所得税・住民税は戻らない (住民税は繰越しだけ)。
 * @param prevTaxableIncome 前の年の課税される所得金額
 * @param prevIncomeTax 前の年の所得税額 (税額控除の後・源泉徴収税額を差し引く前)。還付はこの額まで
 * @param loss 繰り戻す純損失の額
 */
export function estimateLossCarryback(
  prevTaxableIncome: number,
  prevIncomeTax: number,
  loss: number,
): { used: number; refund: number } {
  const taxable = Math.max(0, Math.round(prevTaxableIncome));
  const used = Math.min(Math.max(0, Math.round(loss)), taxable);
  if (used === 0) return { used: 0, refund: 0 };
  const before = calculateIncomeTax(taxable);
  const after = calculateIncomeTax(Math.floor((taxable - used) / 1000) * 1000);
  return { used, refund: Math.max(0, Math.min(before - after, Math.max(0, Math.round(prevIncomeTax)))) };
}

/** 源泉徴収票の種類 (古い行・不明な値は給与) */
export function slipKind(slip: Pick<WithholdingSlip, "income_kind">): WithholdingIncomeKind {
  if (slip.income_kind === "business" || slip.income_kind === "pension") return slip.income_kind;
  return "salary";
}

export const SLIP_KIND_LABEL: Record<WithholdingIncomeKind, string> = {
  salary: "給与",
  business: "事業の報酬",
  pension: "公的年金等",
};

/** e-Tax「所得の内訳」の種目の既定 (利用者が書いていない時) */
export const DEFAULT_SHUMOKU: Record<WithholdingIncomeKind, string> = {
  salary: "給料・賞与",
  business: "報酬",
  pension: "公的年金等",
};

export interface SlipTotals {
  salaryCount: number;
  /** 給与の収入金額 (給与の源泉徴収票の支払金額の合計) */
  salaryRevenue: number;
  salaryWithholding: number;
  salarySocialInsurance: number;
  salaryLifeInsurance: number;
  salaryEarthquakeInsurance: number;
  /** 年末調整で受けた住宅借入金等特別控除の額 (確定申告では、控除を入れ直す) */
  salaryHousingLoan: number;
  businessCount: number;
  /** 事業の報酬の支払金額 (帳簿の売上に入っている前提。申告書には足さない) */
  businessPayments: number;
  businessWithholding: number;
  pensionCount: number;
  /** 公的年金等の収入金額 (公的年金等の源泉徴収票の支払金額の合計) */
  pensionRevenue: number;
  pensionWithholding: number;
  /** 公的年金等から差し引かれた社会保険料 (介護保険料・後期高齢者医療保険料など) */
  pensionSocialInsurance: number;
  /** 受け取る人がその年の 12 月 31 日に 65 歳以上 (どれか 1 枚でもそうなら 65 歳以上の表を使う) */
  pensionOver65: boolean;
  /** 65 歳以上かどうかが、源泉徴収票によって違う (どれかが入れ間違い) */
  pensionAgeMixed: boolean;
}

const int = (v: number | null | undefined): number => Math.max(0, Math.round(Number(v) || 0));

export function totalSlips(slips: WithholdingSlip[]): SlipTotals {
  const t: SlipTotals = {
    salaryCount: 0,
    salaryRevenue: 0,
    salaryWithholding: 0,
    salarySocialInsurance: 0,
    salaryLifeInsurance: 0,
    salaryEarthquakeInsurance: 0,
    salaryHousingLoan: 0,
    businessCount: 0,
    businessPayments: 0,
    businessWithholding: 0,
    pensionCount: 0,
    pensionRevenue: 0,
    pensionWithholding: 0,
    pensionSocialInsurance: 0,
    pensionOver65: false,
    pensionAgeMixed: false,
  };
  let over65 = 0;
  for (const s of slips) {
    const kind = slipKind(s);
    if (kind === "business") {
      t.businessCount++;
      t.businessPayments += int(s.payment_amount);
      t.businessWithholding += int(s.withholding_tax);
    } else if (kind === "pension") {
      t.pensionCount++;
      t.pensionRevenue += int(s.payment_amount);
      t.pensionWithholding += int(s.withholding_tax);
      t.pensionSocialInsurance += int(s.social_insurance);
      if (Boolean(Number(s.pension_over_65))) over65++;
    } else {
      t.salaryCount++;
      t.salaryRevenue += int(s.payment_amount);
      t.salaryWithholding += int(s.withholding_tax);
      t.salarySocialInsurance += int(s.social_insurance);
      t.salaryLifeInsurance += int(s.life_insurance_deduction);
      t.salaryEarthquakeInsurance += int(s.earthquake_insurance_deduction);
      t.salaryHousingLoan += int(s.housing_loan_deduction);
    }
  }
  t.pensionOver65 = over65 > 0;
  t.pensionAgeMixed = over65 > 0 && over65 < t.pensionCount;
  return t;
}

// ──────────────────────────────────────────────────────────
// 純損失の繰越し
// ──────────────────────────────────────────────────────────

/** 前の年から繰り越してきた損失 (損失の生じた年ごと)。available はその年の初めに残っている額 */
export interface CarriedLossInput {
  year: number;
  available: number;
}

/** その年に差し引いた繰越損失 (tax_returns.loss_carryforward_detail に JSON で持つ) */
export interface CarriedLoss extends CarriedLossInput {
  used: number;
}

/** tax_returns.loss_carryforward_detail を読む。壊れた値は空として扱う */
export function parseLossDetail(json: string | null | undefined): CarriedLoss[] {
  if (!json) return [];
  try {
    const v = JSON.parse(json) as unknown;
    if (!Array.isArray(v)) return [];
    return v
      .map((e) => ({
        year: Number((e as CarriedLoss)?.year),
        available: int((e as CarriedLoss)?.available),
        used: int((e as CarriedLoss)?.used),
      }))
      .filter((e) => Number.isInteger(e.year) && e.year > 1900);
  } catch {
    return [];
  }
}

/**
 * year 年分に繰り越されてくる純損失を、前の年までの申告 (tax_returns) から求める。
 *
 *   損失の生じた年 (year − 3 〜 year − 1) が青色申告で net_loss がある → その額から始め、
 *   その後の年の申告で差し引いた額 (loss_carryforward_detail の used) を引く。
 *   後の年の申告に「その年の初めに残っていた額」(available。利用者が直した額) があれば、そこから数え直す。
 *
 * アプリで申告していない年がある時は、画面で利用者が直す (確定申告書の控えの第四表を見る)
 */
export function carriedLossesFromReturns(
  year: number,
  returns: Array<
    Pick<TaxReturn, "year" | "return_type" | "net_loss" | "loss_carryforward_detail"> &
      Partial<Pick<TaxReturn, "loss_carryback">>
  >,
): CarriedLossInput[] {
  const byYear = new Map(returns.map((r) => [Number(r.year), r]));
  const out: CarriedLossInput[] = [];
  for (let origin = year - LOSS_CARRYFORWARD_YEARS; origin < year; origin++) {
    const originRow = byYear.get(origin);
    // 前の年に繰り戻して還付を受けた分 (loss_carryback) は、繰り越さない
    let available =
      originRow && originRow.return_type === "blue"
        ? Math.max(0, int(originRow.net_loss) - int(originRow.loss_carryback ?? 0))
        : 0;
    for (let y = origin + 1; y < year; y++) {
      const entry = parseLossDetail(byYear.get(y)?.loss_carryforward_detail).find((e) => e.year === origin);
      if (entry) available = Math.max(0, entry.available - entry.used);
    }
    if (available > 0) out.push({ year: origin, available });
  }
  return out;
}

/** 繰越損失の食い違い 1 件 (carriedLossMismatches) */
export interface CarriedLossMismatch {
  /** 損失の生じた年 */
  year: number;
  /** この年の申告に入れた「その年の初めに残っていた額」 */
  entered: number;
  /** 前の年までの申告 (このアプリの計算) から求めた額 */
  fromReturns: number;
}

/**
 * この年の申告に入れた繰越損失が、前の年までの申告 (このアプリの計算) から求めた額と違う年を返す。
 *
 * 前の年の申告を後から直した時 (赤字の額が変わった・翌年に繰り越さずに前の年へ繰り戻すことにした) に、
 * この年の申告が古い額のままになっているのを見つける (そのままだと、繰り戻して還付を受けた赤字を、翌年にもう一度差し引く)。
 * 損失の生じた年の申告がアプリに無い年 (利用者が控えの第四表を見て入れた額) は比べない
 */
export function carriedLossMismatches(
  year: number,
  entered: CarriedLossInput[],
  returns: Parameters<typeof carriedLossesFromReturns>[1],
): CarriedLossMismatch[] {
  const known = new Set(returns.map((r) => Number(r.year)));
  const fromReturns = carriedLossesFromReturns(year, returns);
  const out: CarriedLossMismatch[] = [];
  for (let origin = year - LOSS_CARRYFORWARD_YEARS; origin < year; origin++) {
    if (!known.has(origin)) continue;
    const a = int(entered.find((l) => Number(l.year) === origin)?.available ?? 0);
    const b = fromReturns.find((l) => l.year === origin)?.available ?? 0;
    if (a !== b) out.push({ year: origin, entered: a, fromReturns: b });
  }
  return out;
}

/** 繰越損失を、古い年の分から所得 (損益通算の後の合計所得金額) の範囲で差し引く */
export function applyLossCarryforward(income: number, losses: CarriedLossInput[]): CarriedLoss[] {
  let room = Math.max(0, Math.round(income));
  return [...losses]
    .filter((l) => int(l.available) > 0)
    .sort((a, b) => a.year - b.year)
    .map((l) => {
      const available = int(l.available);
      const used = Math.min(available, room);
      room -= used;
      return { year: l.year, available, used };
    });
}

// ──────────────────────────────────────────────────────────
// 総合課税の譲渡所得
// ──────────────────────────────────────────────────────────

/**
 * 総合課税の譲渡所得の基になる 1 件 (資産を売った・下取りに出した)。
 * 事業で使う割合の分と、家事で使っていた割合の分 (privateUse。入れることにした時だけ) は別の 1 件にする
 */
/** 家事で使っていた割合の分の譲渡 (TransferPart.privateUse) の名前の終わりに付ける印 */
export const PRIVATE_PART_SUFFIX = " (家事の分)";

/** 譲渡した資産そのものの名前 (家事の分の印を外す。同じ資産の事業の分・家事の分をまとめて書く時に使う) */
export function transferAssetName(part: Pick<TransferPart, "name" | "privateUse">): string {
  return part.privateUse && part.name.endsWith(PRIVATE_PART_SUFFIX)
    ? part.name.slice(0, -PRIVATE_PART_SUFFIX.length)
    : part.name;
}

export interface TransferPart {
  name: string;
  /** short = 取得から 5 年以内に手放した / long = 5 年を超えて持っていた */
  term: "short" | "long";
  /** 譲渡価額 (この 1 件の割合の分) */
  revenue: number;
  /**
   * 取得費。事業の分 = 手放した時の帳簿価額のうち事業で使う割合の分 /
   * 家事の分 = 取得価額 − 減価の額 (耐用年数の 1.5 倍の年数・旧定額法。depreciation.ts nonBusinessDepreciation)
   */
  cost: number;
  /** 譲渡費用 (売るためにかかった費用のうち、この 1 件の割合の分) */
  expense?: number;
  /**
   * 家事で使っていた割合の分 (生活に通常必要でない資産)。損は、ほかの譲渡の益からだけ差し引ける
   * (経常所得との損益通算はできない。所得税法 69 条 2 項・施行令 200 条)
   */
  privateUse?: boolean;
  disposedAt: string;
  /** 取得した日・取得価額 (この 1 件の割合の分)・資産の種類・売った相手。譲渡所得の内訳を見せる時に使う */
  acquiredAt?: string;
  acquisitionCost?: number;
  assetKind?: string;
  buyer?: string;
}

/** 譲渡所得の特別控除 (総合課税。短期・長期あわせて) */
export const TRANSFER_SPECIAL_DEDUCTION = 500_000;

export interface TransferIncome {
  parts: TransferPart[];
  shortRevenue: number;
  /** 取得費の合計 */
  shortCost: number;
  /** 譲渡費用の合計 */
  shortExpense: number;
  longRevenue: number;
  longCost: number;
  longExpense: number;
  /**
   * 家事の分の損のうち、無かったものとされる額 (ほかの譲渡の益から引き切れなかった分)。
   * 申告書の必要経費等には、この額を除いて書く
   */
  shortDisallowed: number;
  longDisallowed: number;
  /** 差引金額 = 収入 − (取得費 + 譲渡費用)。無かったものとされる損を除いた後・短期と長期の差引きの前 (赤字はマイナス) */
  shortNet: number;
  longNet: number;
  /** 短期と長期の間で、損を益から差し引いた後 (第四表 (一) の差引金額の上段) */
  shortAfterOffset: number;
  longAfterOffset: number;
  /** 特別控除 (50 万円まで。短期の分から先に差し引く) */
  specialDeduction: number;
  shortDeduction: number;
  longDeduction: number;
  /** 譲渡所得の金額 (短期・長期の損益の差引きと特別控除の後。経常所得との損益通算の前。赤字はマイナス) */
  short: number;
  long: number;
}

/** 総合課税の譲渡所得の金額 (所得税法 33 条)。手放した資産が無ければ null */
export function computeTransferIncome(parts: TransferPart[]): TransferIncome | null {
  const valid = parts.filter((p) => p.revenue > 0 || p.cost > 0 || int(p.expense) > 0);
  if (valid.length === 0) return null;
  const sumOf = (term: "short" | "long", key: "revenue" | "cost" | "expense", list = valid) =>
    list.filter((p) => p.term === term).reduce((a, p) => a + int(p[key]), 0);
  const shortRevenue = sumOf("short", "revenue");
  const shortCost = sumOf("short", "cost");
  const shortExpense = sumOf("short", "expense");
  const longRevenue = sumOf("long", "revenue");
  const longCost = sumOf("long", "cost");
  const longExpense = sumOf("long", "expense");

  // 家事の分 (生活に通常必要でない資産) の損は、譲渡所得の中 (ほかの益) でだけ差し引ける。
  //   全体の損のうち認められる額 = min(0, 事業の分の差引き + max(家事の分の差引き, 0))
  // 引き切れなかった家事の分の損は、無かったものとする (家事の分に損がある区分から除く)
  const netOf = (term: "short" | "long", list: TransferPart[]) =>
    sumOf(term, "revenue", list) - sumOf(term, "cost", list) - sumOf(term, "expense", list);
  const privateParts = valid.filter((p) => p.privateUse);
  const businessParts = valid.filter((p) => !p.privateUse);
  const privateNet = { short: netOf("short", privateParts), long: netOf("long", privateParts) };
  const businessTotal = netOf("short", businessParts) + netOf("long", businessParts);
  const rawTotal = businessTotal + privateNet.short + privateNet.long;
  const allowedTotal = rawTotal >= 0 ? rawTotal : Math.min(0, businessTotal + Math.max(privateNet.short + privateNet.long, 0));
  let disallowed = allowedTotal - rawTotal; // 0 以上
  let shortDisallowed = 0;
  let longDisallowed = 0;
  // 損が大きい区分から除く (どちらから除いても税額は同じ。申告書の差引金額を、家事の分の損が無い形にする)
  for (const term of privateNet.short <= privateNet.long ? (["short", "long"] as const) : (["long", "short"] as const)) {
    const x = Math.min(disallowed, Math.max(0, -privateNet[term]));
    if (term === "short") shortDisallowed = x;
    else longDisallowed = x;
    disallowed -= x;
  }

  const shortNet = shortRevenue - shortCost - shortExpense + shortDisallowed;
  const longNet = longRevenue - longCost - longExpense + longDisallowed;
  return {
    parts: valid,
    shortRevenue,
    shortCost,
    shortExpense,
    longRevenue,
    longCost,
    longExpense,
    shortDisallowed,
    longDisallowed,
    shortNet,
    longNet,
    ...settleTransfer(shortNet, longNet),
  };
}

/**
 * 短期・長期の差引金額から、譲渡所得の金額を求める:
 * 短期と長期の間で損を益から差し引く → 特別控除 (50 万円まで。譲渡益の範囲で、短期から先に)
 */
function settleTransfer(
  shortNet: number,
  longNet: number,
): Pick<
  TransferIncome,
  "shortAfterOffset" | "longAfterOffset" | "specialDeduction" | "shortDeduction" | "longDeduction" | "short" | "long"
> {
  let short = shortNet;
  let long = longNet;
  if (short < 0 && long > 0) {
    const x = Math.min(-short, long);
    short += x;
    long -= x;
  } else if (long < 0 && short > 0) {
    const x = Math.min(-long, short);
    long += x;
    short -= x;
  }
  const shortAfterOffset = short;
  const longAfterOffset = long;
  let room = TRANSFER_SPECIAL_DEDUCTION;
  const fromShort = short > 0 ? Math.min(room, short) : 0;
  short -= fromShort;
  room -= fromShort;
  const fromLong = long > 0 ? Math.min(room, long) : 0;
  long -= fromLong;
  return {
    shortAfterOffset,
    longAfterOffset,
    specialDeduction: fromShort + fromLong,
    shortDeduction: fromShort,
    longDeduction: fromLong,
    short,
    long,
  };
}

/**
 * 経常所得と総合課税の譲渡所得を損益通算して、総所得金額 (赤字はマイナス) を求める (所得税法施行令 198 条)。
 *   経常所得の赤字 → 短期 → 長期の順に差し引く / 譲渡の赤字 → 経常所得から差し引く
 *   長期は、損益通算の後に 1/2 だけを総所得金額に入れる (所得税法 22 条 2 項 2 号)
 */
export function combineWithTransfer(
  ordinary: number,
  transfer: Pick<TransferIncome, "short" | "long"> | null,
): { total: number; ordinary: number; short: number; long: number } {
  let o = Math.round(ordinary);
  let short = transfer ? Math.round(transfer.short) : 0;
  let long = transfer ? Math.round(transfer.long) : 0;
  if (o < 0) {
    for (const key of ["short", "long"] as const) {
      const v = key === "short" ? short : long;
      if (o < 0 && v > 0) {
        const x = Math.min(-o, v);
        o += x;
        if (key === "short") short -= x;
        else long -= x;
      }
    }
  }
  for (const key of ["short", "long"] as const) {
    const v = key === "short" ? short : long;
    if (v < 0 && o > 0) {
      const x = Math.min(-v, o);
      o -= x;
      if (key === "short") short += x;
      else long += x;
    }
  }
  const total = o + short + (long > 0 ? Math.floor(long / 2) : long);
  return { total, ordinary: o, short, long };
}

/**
 * 申告書第一表の総合譲渡の欄: 収入金額等の「短期」(ケ)・「長期」(コ) と、所得金額等の「総合譲渡・一時」(⑪)。
 * 国税庁「損益の通算の計算書」の「申告書への転記」のとおり:
 *   譲渡が全体で赤字       → ケ = 短期、コ = 長期、⑪ = 短期 + 長期 (どれも経常所得と通算する前の額)
 *   それ以外               → ケ = 経常所得の赤字を差し引いた後の短期、コ = 同じく長期 (1/2 にする前)、⑪ = ケ + コ × 1/2
 * ケ・コは収入ではなく、特別控除の後の所得の額 (第一表の ⑪ の式 = ケ + (コ + サ) × 1/2)
 */
export function transferForReturn(
  ordinary: number,
  t: Pick<TransferIncome, "short" | "long"> | null,
): { short: number; long: number; income: number } {
  if (!t) return { short: 0, long: 0, income: 0 };
  if (t.short + t.long < 0) return { short: t.short, long: t.long, income: t.short + t.long };
  const c = combineWithTransfer(ordinary, t);
  return { short: c.short, long: c.long, income: c.short + (c.long > 0 ? Math.floor(c.long / 2) : c.long) };
}

/** tax_returns.transfer_detail を読む。壊れた値は null */
export function parseTransferDetail(json: string | null | undefined): TransferIncome | null {
  if (!json) return null;
  try {
    const v = JSON.parse(json) as Partial<TransferIncome> | null;
    if (!v || typeof v !== "object") return null;
    const num = (x: unknown) => Math.round(Number(x) || 0);
    const parts = Array.isArray(v.parts) ? (v.parts as TransferPart[]) : [];
    // 新しい欄 (譲渡費用・差引金額など) が無い古い行は、内訳から計算し直す (内訳が無ければ、保存された額から補う)
    if (v.shortNet === undefined || v.longNet === undefined) {
      const again = computeTransferIncome(parts);
      if (again) return again;
      const shortNet = num(v.shortRevenue) - num(v.shortCost);
      const longNet = num(v.longRevenue) - num(v.longCost);
      return {
        parts,
        shortRevenue: num(v.shortRevenue),
        shortCost: num(v.shortCost),
        shortExpense: 0,
        longRevenue: num(v.longRevenue),
        longCost: num(v.longCost),
        longExpense: 0,
        shortDisallowed: 0,
        longDisallowed: 0,
        shortNet,
        longNet,
        ...settleTransfer(shortNet, longNet),
      };
    }
    return {
      parts,
      shortRevenue: num(v.shortRevenue),
      shortCost: num(v.shortCost),
      shortExpense: num(v.shortExpense),
      longRevenue: num(v.longRevenue),
      longCost: num(v.longCost),
      longExpense: num(v.longExpense),
      shortDisallowed: num(v.shortDisallowed),
      longDisallowed: num(v.longDisallowed),
      shortNet: num(v.shortNet),
      longNet: num(v.longNet),
      shortAfterOffset: num(v.shortAfterOffset),
      longAfterOffset: num(v.longAfterOffset),
      specialDeduction: num(v.specialDeduction),
      shortDeduction: num(v.shortDeduction),
      longDeduction: num(v.longDeduction),
      short: num(v.short),
      long: num(v.long),
    };
  } catch {
    return null;
  }
}

// ──────────────────────────────────────────────────────────
// 計算
// ──────────────────────────────────────────────────────────

export interface IncomeTaxReturnInput {
  year: number;
  returnType: "blue" | "white";
  /** 帳簿の売上・経費 (売上原価を含む) */
  revenue: number;
  expense: number;
  /** その年の源泉徴収票 */
  slips: WithholdingSlip[];
  /** 源泉徴収票に載っていない社会保険料 (国民年金・国民健康保険など) */
  extraSocialInsurance: number;
  /** 源泉徴収票を登録していない源泉徴収税額 */
  extraWithholding: number;
  /** 生命保険料控除・地震保険料控除の額。0 なら源泉徴収票の控除額を使う */
  lifeInsurance: number;
  earthquakeInsurance: number;
  /** 配偶者控除・扶養控除の額 (家族を登録していない時だけ使う。登録している時は family から計算する) */
  spouse: number;
  dependents: number;
  medical: number;
  smallBusiness: number;
  /**
   * 家族の情報 (本人の障害・寡婦/ひとり親、配偶者、親族)。登録していれば、配偶者控除・配偶者特別控除・扶養控除・
   * 特定親族特別控除・障害者控除・寡婦控除・ひとり親控除をここから計算する (family-deductions.ts)
   */
  family?: FamilyInfo | null;
  /** その年に払った寄附金 (ふるさと納税など) */
  donations?: Donation[];
  /** 純損失のうち、前の年に繰り戻して還付を受ける額 (繰戻し還付請求書を出す。翌年には繰り越さない) */
  lossCarryback?: number;
  /** 青色申告特別控除の上限 (省略時 65 万円) */
  blueMax?: number;
  /**
   * 所得金額調整控除 (子ども・特別障害者等) の要件に当てはまる:
   * 本人が特別障害者 / 23 歳未満の扶養親族がいる / 特別障害者の同一生計配偶者・扶養親族がいる
   */
  incomeAdjustmentChild?: boolean;
  /** 住宅借入金等特別控除の額 (計算明細書の控除額。利用者が入れる) */
  housingLoanCredit?: number;
  /** 前の年から繰り越してきた純損失 (carriedLossesFromReturns か、利用者が直した額) */
  carriedLosses?: CarriedLossInput[];
  /** 事業用の資産を売った・下取りに出した (固定資産台帳の手放した資産。transferPartsForYear) */
  transfers?: TransferPart[];
  /** 手放した土地・建物の名前 (分離課税なので、この計算には入れない) */
  separateTransfers?: string[];
}

export interface IncomeTaxReturnResult {
  /** 事業の「売上 − 経費」(tax_returns.income_total) */
  businessProfit: number;
  blueDeduction: number;
  /** 事業所得 (青色申告特別控除の後。赤字はマイナス) */
  businessIncome: number;
  salaryRevenue: number;
  /** 給与所得控除後の給与等の金額 (所得金額調整控除の前) */
  salaryAfterDeduction: number;
  /** 所得金額調整控除 (子ども・特別障害者等 / 給与と年金の両方) */
  incomeAdjustment: { child: number; pension: number; total: number };
  /** 所得金額調整控除 (子ども・特別障害者等) の要件に当てはまる (印を付けた・家族の情報から分かった) */
  incomeAdjustmentChild: boolean;
  /** 給与所得 (所得金額調整控除の後) */
  salaryIncome: number;
  pensionRevenue: number;
  /** 公的年金等に係る雑所得 */
  pensionIncome: number;
  /** 公的年金等に係る雑所得以外の合計所得金額 (公的年金等控除の区分を決めた額) */
  otherIncomeForPension: number;
  /** 経常所得 = 事業所得 + 給与所得 + 公的年金等 (損益通算の後。赤字はマイナス。第四表 (一) の欄) */
  ordinaryIncome: number;
  /** 総合課税の譲渡所得 (手放した資産が無ければ null) */
  transfer: TransferIncome | null;
  /** 申告書の「総合譲渡・一時」(⑪)。経常所得の赤字を差し引く年は、差し引いた後の 短期 + 長期 × 1/2 (transferForReturn) */
  transferIncome: number;
  /** 総所得金額 = 経常所得と総合譲渡の損益通算の後 (赤字はマイナス。申告書の合計 ⑫) */
  grossIncome: number;
  /** 合計所得金額 (損益通算の後・繰越損失を差し引く前。0 未満は 0) */
  totalIncome: number;
  /** その年の純損失 (青色申告だけ。翌年以後に繰り越すか、前の年に繰り戻す) */
  netLoss: number;
  /** 純損失のうち、前の年に繰り戻す額 (繰戻し還付)。翌年以後に繰り越すのは netLoss − lossCarryback */
  lossCarryback: number;
  /** 前の年から繰り越した損失と、この年に差し引いた額 */
  lossCarryforward: CarriedLoss[];
  lossCarryforwardUsed: number;
  /** 繰越損失を差し引いた後の所得 (医療費控除などの計算に使う総所得金額等) */
  incomeAfterCarryforward: number;
  basicDeduction: number;
  /** 社会保険料控除 (源泉徴収票 + 画面の入力) */
  socialInsurance: number;
  lifeInsurance: number;
  earthquakeInsurance: number;
  /** 源泉徴収票の額を使った控除 (画面が空だった) */
  filledFromSlips: { lifeInsurance: boolean; earthquakeInsurance: boolean };
  /** 家族の控除の内訳 (家族を登録している時)。null = 画面で入れた配偶者控除・扶養控除の額を使った */
  family: FamilyDeductions | null;
  /** 配偶者控除・配偶者特別控除 */
  spouseDeduction: number;
  /** 扶養控除 */
  dependentsDeduction: number;
  /** 特定親族特別控除 */
  specificRelativeDeduction: number;
  /** 障害者控除 */
  disabilityDeduction: number;
  /** 寡婦控除・ひとり親控除 */
  widowDeduction: number;
  /** 寄附金の合計・うち ふるさと納税・寄附金控除の額 */
  donationTotal: number;
  furusatoTotal: number;
  donationDeduction: number;
  deductionTotal: number;
  taxableIncome: number;
  /** 算出所得税額 (課税される所得金額に対する税額) */
  incomeTax: number;
  /** 住宅借入金等特別控除の額 (百円未満切捨て・120 万円まで。申告書の欄に書く額) */
  housingLoanCreditInput: number;
  /** 住宅借入金等特別控除のうち、所得税から実際に差し引いた額 (算出税額が上限) */
  housingLoanCredit: number;
  /** 差引所得税額 (= 再差引所得税額。災害減免額は扱っていない) */
  taxAfterCredits: number;
  reconstructionTax: number;
  withholdingTotal: number;
  /** 納める税金 (百円未満切捨て)。還付はマイナス */
  taxDue: number;
  slips: SlipTotals;
  /** そのまま申告に使えないかもしれないこと (利用者が確かめる) */
  notes: string[];
  /** 計算に入れたこと・申告の時にすること */
  info: string[];
}

const yen = (v: number) => `${v.toLocaleString("ja-JP")} 円`;

export function computeIncomeTaxReturn(input: IncomeTaxReturnInput): IncomeTaxReturnResult {
  const slips = totalSlips(input.slips);
  const notes: string[] = [];
  const info: string[] = [];

  const businessProfit = Math.round(input.revenue - input.expense);
  // 青色申告特別控除は事業の所得が上限 (赤字・少額の黒字の年に、所得をマイナスにしない)
  const blueDeduction =
    input.returnType === "blue" ? capBlueDeduction(input.blueMax ?? BLUE_SPECIAL_DEDUCTION_MAX, businessProfit) : 0;
  const businessIncome = businessProfit - blueDeduction;

  // 給与: 給与所得控除 → 所得金額調整控除 (子ども・特別障害者等)
  const salaryRevenue = slips.salaryRevenue;
  const salaryAfterDeduction = calculateSalaryIncome(salaryRevenue, input.year);
  // 家族を登録している時は、所得金額調整控除 (子ども・特別障害者等) に当てはまるかも家族の情報から分かる
  const familyInfo = input.family && !isEmptyFamily(input.family) ? input.family : null;
  const adjEligible = Boolean(input.incomeAdjustmentChild) || incomeAdjustmentEligible(familyInfo, input.year);
  const adjChild = adjEligible ? Math.min(incomeAdjustmentForChildren(salaryRevenue), salaryAfterDeduction) : 0;

  // 公的年金等: 控除の区分は「公的年金等に係る雑所得以外の合計所得金額」で決まる。
  // 給与と年金の両方がある時の所得金額調整控除は、年金の所得から決まるので、ここでは差し引く前の額で見る
  const pensionRevenue = slips.pensionRevenue;
  const transfer = computeTransferIncome(input.transfers ?? []);
  const otherIncomeForPension = combineWithTransfer(businessIncome + salaryAfterDeduction - adjChild, transfer).total;
  const pensionIncome =
    pensionRevenue > 0 ? calculatePensionIncome(pensionRevenue, slips.pensionOver65, otherIncomeForPension) : 0;
  const adjPension = incomeAdjustmentForPension(salaryAfterDeduction, pensionIncome);
  const salaryIncome = Math.max(0, salaryAfterDeduction - adjChild - adjPension);

  // 損益通算 (事業の赤字は給与・年金の所得から引く。総合譲渡とも差し引く) → 合計所得金額
  const ordinaryIncome = businessIncome + salaryIncome + pensionIncome;
  const grossIncome = combineWithTransfer(ordinaryIncome, transfer).total;
  const transferIncome = transferForReturn(ordinaryIncome, transfer).income;
  const totalIncome = Math.max(0, grossIncome);
  const netLoss = input.returnType === "blue" && grossIncome < 0 ? -grossIncome : 0;
  const lossCarryback = Math.min(netLoss, int(input.lossCarryback));
  // 基礎控除は合計所得金額 (青色申告特別控除・損益通算の後、繰越損失を差し引く前) で判定する
  const basicDeduction = calculateBasicDeduction(totalIncome, input.year);

  // 前の年から繰り越した純損失は、所得控除より先に、古い年の分から差し引く
  const lossCarryforward = applyLossCarryforward(totalIncome, input.carriedLosses ?? []);
  const lossCarryforwardUsed = lossCarryforward.reduce((a, l) => a + l.used, 0);
  const incomeAfterCarryforward = totalIncome - lossCarryforwardUsed;

  const socialInsurance =
    slips.salarySocialInsurance + slips.pensionSocialInsurance + int(input.extraSocialInsurance);
  const lifeFromSlips = int(input.lifeInsurance) === 0 && slips.salaryLifeInsurance > 0;
  const earthquakeFromSlips = int(input.earthquakeInsurance) === 0 && slips.salaryEarthquakeInsurance > 0;
  const lifeInsurance = lifeFromSlips ? slips.salaryLifeInsurance : int(input.lifeInsurance);
  const earthquakeInsurance = earthquakeFromSlips ? slips.salaryEarthquakeInsurance : int(input.earthquakeInsurance);

  // 家族の控除: 家族を登録していれば、合計所得金額から計算する。登録していなければ、画面で入れた額を使う
  const family = familyInfo ? computeFamilyDeductions(familyInfo, input.year, totalIncome) : null;
  const spouseDeduction = family ? family.spouse : int(input.spouse);
  const dependentsDeduction = family ? family.dependents : int(input.dependents);
  const specificRelativeDeduction = family?.specificRelative ?? 0;
  const disabilityDeduction = family?.disability ?? 0;
  const widowDeduction = family?.widow ?? 0;

  // 寄附金控除: 総所得金額等 (繰越損失を差し引いた後) の 40% まで
  const donations = (input.donations ?? []).filter((d) => int(d.amount) > 0);
  const donationTotal = donations.reduce((a, d) => a + int(d.amount), 0);
  const furusatoTotal = donations.filter((d) => d.furusato).reduce((a, d) => a + int(d.amount), 0);
  const donationDeduction = donationDeductionOf(donationTotal, incomeAfterCarryforward);

  const deductionTotal =
    basicDeduction +
    socialInsurance +
    lifeInsurance +
    earthquakeInsurance +
    spouseDeduction +
    dependentsDeduction +
    specificRelativeDeduction +
    disabilityDeduction +
    widowDeduction +
    int(input.medical) +
    int(input.smallBusiness) +
    donationDeduction;
  const taxableIncome = Math.max(0, Math.floor((incomeAfterCarryforward - deductionTotal) / 1000) * 1000);
  const incomeTax = calculateIncomeTax(taxableIncome);

  // 住宅借入金等特別控除 (税額控除)。申告書の欄は百円未満切捨て・120 万円まで。
  // 差引所得税額は 0 未満にならない (引き切れない分は、住民税から差し引かれることがある)
  const housingLoanCreditInput = Math.min(
    HOUSING_LOAN_CREDIT_MAX,
    Math.floor(int(input.housingLoanCredit) / 100) * 100,
  );
  const housingLoanCredit = Math.min(housingLoanCreditInput, incomeTax);
  const taxAfterCredits = incomeTax - housingLoanCredit;
  // 復興特別所得税は、住宅借入金等特別控除の後の所得税額 (基準所得税額) に掛ける
  const reconstructionTax = calculateReconstructionTax(taxAfterCredits);
  const withholdingTotal =
    slips.salaryWithholding + slips.businessWithholding + slips.pensionWithholding + int(input.extraWithholding);
  const taxDue = calculateTaxDue(taxAfterCredits, reconstructionTax, withholdingTotal);

  // ── 確かめてほしいこと ──
  // 家族: 入力が足りない・食い違うこと (決まりどおりで控除が無いことは、下の「計算に入れたこと」に出す)
  if (family) notes.push(...family.problems);
  if (salaryRevenue > INCOME_ADJUSTMENT_SALARY_THRESHOLD && !adjEligible) {
    notes.push(
      `給与の収入が ${yen(INCOME_ADJUSTMENT_SALARY_THRESHOLD)} を超えています。本人が特別障害者か、23 歳未満の扶養親族・` +
        "特別障害者の同一生計配偶者や扶養親族がいる時は、所得金額調整控除 (最大 15 万円) を受けられます。" +
        "当てはまる時は、家族を登録するか「所得金額調整控除」に印を付けて、計算し直してください。",
    );
  }
  if (input.incomeAdjustmentChild && salaryRevenue <= INCOME_ADJUSTMENT_SALARY_THRESHOLD) {
    info.push(
      `所得金額調整控除 (子ども・特別障害者等) は、給与の収入が ${yen(INCOME_ADJUSTMENT_SALARY_THRESHOLD)} を超える年だけです。` +
        "この年は差し引いていません。",
    );
  }
  if (slips.salaryHousingLoan > 0 && housingLoanCreditInput === 0) {
    notes.push(
      `源泉徴収票に住宅借入金等特別控除 (${yen(slips.salaryHousingLoan)}) があります。確定申告では、控除をもう一度入れます` +
        "(入れないと、その分の税金が多く出ます)。「住宅借入金等特別控除」に、計算明細書の控除額を入れてください。",
    );
  }
  if (housingLoanCreditInput > 0 && totalIncome > HOUSING_LOAN_INCOME_LIMIT) {
    notes.push(
      `合計所得金額が ${yen(HOUSING_LOAN_INCOME_LIMIT)} を超える年は、住宅借入金等特別控除を受けられません` +
        "(令和 4 年以後に住み始めた人。床面積 40㎡以上 50㎡未満の家は 1,000 万円)。",
    );
  }
  const spouseCap = spouseDeductionCap(totalIncome);
  if (!family && int(input.spouse) > spouseCap) {
    notes.push(
      spouseCap === 0
        ? `合計所得金額 (${yen(totalIncome)}) が 1,000 万円を超えるので、配偶者控除・配偶者特別控除は受けられません。`
        : `合計所得金額 (${yen(totalIncome)}) では、配偶者控除・配偶者特別控除は ${yen(spouseCap)} までです` +
            "(70 歳以上の配偶者の配偶者控除の額。それ以外はもっと少ない)。入れた額を確かめてください。",
    );
  }
  if (slips.pensionAgeMixed) {
    notes.push(
      "公的年金等の源泉徴収票のうち、65 歳以上の印が付いているものと付いていないものがあります。" +
        "受け取る人がその年の 12 月 31 日に 65 歳以上かどうかで公的年金等控除の表が変わるので、源泉徴収票ページで揃えてください。",
    );
  }
  if (grossIncome < 0 && input.returnType === "white") {
    notes.push(
      `所得の赤字 (${yen(-grossIncome)}) は、白色申告では翌年に繰り越せません (被災した事業用資産・変動所得の損失を除く)。`,
    );
  }
  if (int(input.lossCarryback) > netLoss) {
    notes.push(
      netLoss === 0
        ? "この年は純損失 (青色申告の赤字) が無いので、繰戻し還付は使えません。"
        : `繰り戻す額は、この年の純損失 (${yen(netLoss)}) までです。`,
    );
  }
  if ((input.separateTransfers ?? []).length > 0) {
    notes.push(
      `土地・建物 (${(input.separateTransfers ?? []).join("・")}) を手放しています。土地・建物の譲渡は分離課税で、` +
        "申告書第三表と譲渡所得の内訳書が要ります。この計算には入れていません (税務署か税理士に確かめてください)。",
    );
  }

  // ── 計算に入れたこと・申告の時にすること ──
  if (adjChild + adjPension > 0) {
    info.push(
      `所得金額調整控除 ${yen(adjChild + adjPension)} を給与所得から差し引きました` +
        `${adjChild > 0 ? " (子ども・特別障害者等の分は、e-Tax で読み込んだ後、第二表の扶養親族などの欄を確かめてください)" : ""}。`,
    );
  }
  if (netLoss > 0) {
    const forward = netLoss - lossCarryback;
    info.push(
      (forward > 0
        ? `赤字 ${yen(forward)} は、翌年以後 3 年間に繰り越せます (純損失の繰越し)。`
        : `赤字 ${yen(netLoss)} は、全額を前の年に繰り戻します (翌年には繰り越しません)。`) +
        "期限内に、第四表 (損失申告用) を付けて申告してください (e-Tax 用のファイルには第四表を入れます)。" +
        (forward > 0 ? "翌年以後も毎年確定申告をすると、所得から差し引けます。" : "") +
        (lossCarryback > 0
          ? ` 前の年に繰り戻す ${yen(lossCarryback)} は、確定申告書と一緒に「純損失の金額の繰戻しによる所得税の還付請求書」を` +
            "期限内に出します (この請求書は e-Tax 用のファイルに入りません。e-Tax の「申請・届出」か書面で出してください)。" +
            "住民税には繰戻しが無いので、住民税ではこの分も繰り越されます。"
          : " 前の年も青色申告で所得税を納めていた時は、繰り越す代わりに前の年の所得税の還付を受けられます (純損失の繰戻し還付)。"),
    );
  }
  if (transfer) {
    const termText = (label: string, revenue: number, cost: number, expense: number) =>
      revenue > 0 || cost > 0 || expense > 0
        ? `${label}: 収入 ${yen(revenue)} − 取得費 ${yen(cost)}${expense > 0 ? ` − 譲渡費用 ${yen(expense)}` : ""}`
        : null;
    const terms = [
      termText("短期 (取得から 5 年以内)", transfer.shortRevenue, transfer.shortCost, transfer.shortExpense),
      termText("長期 (5 年超)", transfer.longRevenue, transfer.longCost, transfer.longExpense),
    ].filter(Boolean);
    const hasPrivate = transfer.parts.some((p) => p.privateUse);
    const disallowed = transfer.shortDisallowed + transfer.longDisallowed;
    info.push(
      `手放した資産 (${[...new Set(transfer.parts.map(transferAssetName))].join("・")}) を、総合課税の譲渡所得に入れました。` +
        `${terms.join(" / ")}${transfer.specialDeduction > 0 ? ` / 特別控除 ${yen(transfer.specialDeduction)}` : ""}。` +
        (hasPrivate
          ? "家事で使っていた割合の分は、固定資産台帳で「家事の分も譲渡所得に入れる」にしたものを入れています " +
            "(取得費は、耐用年数の 1.5 倍の年数で減価した後の額)。"
          : "家事で使っていた割合の分は入れていません (通勤・買い物など生活に通常必要な範囲で使っていた分は税金がかかりません。" +
            "レジャーなどにも使っていた時は、固定資産台帳の「手放す」で「家事の分も譲渡所得に入れる」を選びます)。") +
        (disallowed > 0
          ? ` 家事の分の損 ${yen(disallowed)} は、ほかの譲渡の益から引き切れなかったので、無かったものとしました` +
            "(生活に通常必要でない資産の損は、事業や給与の所得からは差し引けません)。"
          : "") +
        " 申告の時は「譲渡所得の内訳書（確定申告書付表）【総合譲渡用】」も付けます (e-Tax の画面で作ります)。",
    );
    if (ordinaryIncome < 0 && (transfer.short > 0 || transfer.long > 0)) {
      info.push(
        "事業などの赤字を譲渡所得から差し引きました (損益通算。短期 → 長期の順。長期は差し引いた後に 1/2)。" +
          "申告書の「総合譲渡・一時」(⑪) には差し引いた後の額を書くので、①〜⑪ の合計と合計 (⑫) は一致しません" +
          "(国税庁「損益の通算の計算書」の書き方どおり)。",
      );
    }
  }
  if (family) {
    const parts = [
      family.spouse > 0 ? `${family.spouseKind === "special" ? "配偶者特別控除" : "配偶者控除"} ${yen(family.spouse)}` : null,
      family.dependents > 0 ? `扶養控除 ${yen(family.dependents)}` : null,
      family.specificRelative > 0 ? `特定親族特別控除 ${yen(family.specificRelative)}` : null,
      family.disability > 0 ? `障害者控除 ${yen(family.disability)}` : null,
      family.widow > 0 ? `${family.widowKind === "single_parent" ? "ひとり親控除" : "寡婦控除"} ${yen(family.widow)}` : null,
    ].filter(Boolean);
    if (parts.length > 0) {
      info.push(
        `家族の情報から計算した控除: ${parts.join("・")}。配偶者・親族のマイナンバーは保存していないので、` +
          "e-Tax で読み込んだ後、第二表の「配偶者や親族に関する事項」に入れてください。",
      );
    }
    // 決まりどおりで控除が無い・減ったこと (このまま申告できる)
    info.push(...family.notes);
  }
  if (donationTotal > 0) {
    // 控除の計算に入る寄附金 = 寄附金の合計と、総所得金額等の 40% の少ない方
    const cap = Math.floor((Math.max(0, incomeAfterCarryforward) * 40) / 100);
    const counted = Math.min(donationTotal, cap);
    const capped = counted < donationTotal;
    info.push(
      (donationDeduction > 0
        ? `寄附金控除 ${yen(donationDeduction)} を差し引きました (寄附金 ${yen(counted)} − ${yen(DONATION_FLOOR)})。`
        : `寄附金 ${yen(donationTotal)} は、寄附金控除になりませんでした` +
          (capped ? "。" : ` (${yen(DONATION_FLOOR)} を超えた分が控除になります)。`)) +
        (capped
          ? `寄附金控除に入れられるのは、総所得金額等 (${yen(Math.max(0, incomeAfterCarryforward))}) の 40% までです` +
            ` (寄附金 ${yen(donationTotal)} のうち ${yen(counted)})。`
          : "") +
        (furusatoTotal > 0
          ? `ふるさと納税 ${yen(furusatoTotal)} は、住民税からも差し引かれます (申告書第二表の「都道府県、市区町村への寄附」に書きます)。` +
            "確定申告をする年は、ワンストップ特例の申請は無効になるので、全部の寄附をここに入れてください。"
          : "") +
        " 寄附金の受領書 (または寄附金控除に関する証明書) は、5 年間保存します。",
    );
  }
  if (lossCarryforwardUsed > 0) {
    const parts = lossCarryforward.filter((l) => l.used > 0).map((l) => `${l.year}年分 ${yen(l.used)}`);
    info.push(
      `前の年から繰り越した損失 ${yen(lossCarryforwardUsed)} (${parts.join("・")}) を差し引きました。` +
        "e-Tax 用のファイルには第四表 (繰越損失を差し引く計算) を入れます。",
    );
  }
  const expiring = lossCarryforward.find((l) => l.year <= input.year - LOSS_CARRYFORWARD_YEARS && l.available > l.used);
  if (expiring) {
    info.push(
      `${expiring.year}年分の損失のうち ${yen(expiring.available - expiring.used)} は、この年で繰り越せる期間 (3 年) が終わります。`,
    );
  }
  if (housingLoanCreditInput > 0) {
    info.push(
      `住宅借入金等特別控除 ${yen(housingLoanCreditInput)} を差し引きました。e-Tax で「住宅借入金等特別控除額の計算明細書」` +
        "(住み始めた年月日・区分など) を作って付けてください。" +
        (housingLoanCreditInput > incomeTax
          ? ` 所得税から引き切れない ${yen(housingLoanCreditInput - incomeTax)} は、住民税から差し引かれることがあります (上限あり・市区町村が計算)。`
          : ""),
    );
  }

  return {
    businessProfit,
    blueDeduction,
    businessIncome,
    salaryRevenue,
    salaryAfterDeduction,
    incomeAdjustment: { child: adjChild, pension: adjPension, total: adjChild + adjPension },
    incomeAdjustmentChild: adjEligible,
    salaryIncome,
    pensionRevenue,
    pensionIncome,
    otherIncomeForPension,
    ordinaryIncome,
    transfer,
    transferIncome,
    grossIncome,
    totalIncome,
    netLoss,
    lossCarryback,
    lossCarryforward,
    lossCarryforwardUsed,
    incomeAfterCarryforward,
    basicDeduction,
    socialInsurance,
    lifeInsurance,
    earthquakeInsurance,
    filledFromSlips: { lifeInsurance: lifeFromSlips, earthquakeInsurance: earthquakeFromSlips },
    family,
    spouseDeduction,
    dependentsDeduction,
    specificRelativeDeduction,
    disabilityDeduction,
    widowDeduction,
    donationTotal,
    furusatoTotal,
    donationDeduction,
    deductionTotal,
    taxableIncome,
    incomeTax,
    housingLoanCreditInput,
    housingLoanCredit,
    taxAfterCredits,
    reconstructionTax,
    withholdingTotal,
    taxDue,
    slips,
    notes,
    info,
  };
}

/** 計算結果を tax_returns の列に (確定申告ページが保存する形。e-Tax の XTX はこの行から作る) */
export function taxReturnColumns(input: IncomeTaxReturnInput, r: IncomeTaxReturnResult) {
  return {
    year: input.year,
    return_type: input.returnType,
    status: "calculated" as const,
    revenue_total: Math.round(input.revenue),
    expense_total: Math.round(input.expense),
    income_total: r.businessProfit,
    salary_revenue: r.salaryRevenue,
    salary_income: r.salaryIncome,
    pension_revenue: r.pensionRevenue,
    pension_income: r.pensionIncome,
    income_adjustment_child: r.incomeAdjustmentChild ? 1 : 0,
    income_adjustment: r.incomeAdjustment.total,
    total_income: r.totalIncome,
    transfer_income: r.transferIncome,
    transfer_detail: r.transfer ? JSON.stringify(r.transfer) : null,
    net_loss: r.netLoss,
    loss_carryback: r.lossCarryback,
    loss_carryforward_used: r.lossCarryforwardUsed,
    loss_carryforward_detail: r.lossCarryforward.length > 0 ? JSON.stringify(r.lossCarryforward) : null,
    basic_deduction: r.basicDeduction,
    social_insurance_deduction: r.socialInsurance,
    extra_social_insurance: int(input.extraSocialInsurance),
    life_insurance_deduction: r.lifeInsurance,
    earthquake_insurance_deduction: r.earthquakeInsurance,
    spouse_deduction: r.spouseDeduction,
    dependents_deduction: r.dependentsDeduction,
    specific_relative_deduction: r.specificRelativeDeduction,
    disability_deduction: r.disabilityDeduction,
    single_parent_deduction: r.widowDeduction,
    donation_deduction: r.donationDeduction,
    deduction_detail: JSON.stringify({
      family: input.family && !isEmptyFamily(input.family) ? input.family : null,
      donations: (input.donations ?? []).filter((d) => int(d.amount) > 0),
    } satisfies DeductionDetail),
    medical_deduction: int(input.medical),
    small_business_deduction: int(input.smallBusiness),
    blue_special_deduction: r.blueDeduction,
    taxable_income: r.taxableIncome,
    income_tax: r.incomeTax,
    housing_loan_credit_input: r.housingLoanCreditInput,
    housing_loan_credit: r.housingLoanCredit,
    reconstruction_tax: r.reconstructionTax,
    withholding_total: r.withholdingTotal,
    extra_withholding: int(input.extraWithholding),
    tax_due: r.taxDue,
  };
}

/** tax_returns.deduction_detail (家族と寄附金) を読む。壊れた値・古い行は空 */
export function parseDeductionDetail(json: string | null | undefined): DeductionDetail {
  if (!json) return { family: null, donations: [] };
  try {
    const v = JSON.parse(json) as Partial<DeductionDetail> | null;
    if (!v || typeof v !== "object") return { family: null, donations: [] };
    const family = parseFamilyInfo(v.family);
    return {
      family: family && !isEmptyFamily(family) ? family : null,
      donations: Array.isArray(v.donations)
        ? v.donations
            .filter((d) => d && typeof d === "object")
            .map((d) => ({
              name: String(d.name ?? ""),
              address: d.address ? String(d.address) : undefined,
              amount: int(d.amount),
              furusato: Boolean(d.furusato),
            }))
            .filter((d) => d.amount > 0)
        : [],
    };
  } catch {
    return { family: null, donations: [] };
  }
}

/**
 * 報酬の支払調書を、給与の源泉徴収票として登録していそうか。
 * 報酬・料金の源泉徴収は支払金額の 10.21% (100 万円を超える分は 20.42%)。給与の源泉徴収票には
 * ふつう社会保険料が載る。両方に当てはまる時だけ疑う (決めつけずに、画面で確かめてもらう)
 */
export function looksLikeBusinessPayment(slip: WithholdingSlip): boolean {
  if (slipKind(slip) !== "salary") return false;
  const pay = int(slip.payment_amount);
  const tax = int(slip.withholding_tax);
  if (pay <= 0 || tax <= 0 || int(slip.social_insurance) > 0) return false;
  // 浮動小数の掛け算で 1 円ずれないよう、整数で計算する
  const expected =
    pay <= 1_000_000 ? Math.floor((pay * 1021) / 10_000) : 102_100 + Math.floor(((pay - 1_000_000) * 2042) / 10_000);
  return Math.abs(tax - expected) <= 1;
}
