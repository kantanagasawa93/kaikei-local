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
 *   短期 (5 年以内) と長期 (5 年超) の損益を差し引き → 特別控除 50 万円 (短期から先に) →
 *   経常所得 (事業・給与・年金) と損益通算 → 総所得金額には 短期 + 長期 × 1/2
 */
import type { TaxReturn, WithholdingIncomeKind, WithholdingSlip } from "@/types";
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
  returns: Array<Pick<TaxReturn, "year" | "return_type" | "net_loss" | "loss_carryforward_detail">>,
): CarriedLossInput[] {
  const byYear = new Map(returns.map((r) => [Number(r.year), r]));
  const out: CarriedLossInput[] = [];
  for (let origin = year - LOSS_CARRYFORWARD_YEARS; origin < year; origin++) {
    const originRow = byYear.get(origin);
    let available = originRow && originRow.return_type === "blue" ? int(originRow.net_loss) : 0;
    for (let y = origin + 1; y < year; y++) {
      const entry = parseLossDetail(byYear.get(y)?.loss_carryforward_detail).find((e) => e.year === origin);
      if (entry) available = Math.max(0, entry.available - entry.used);
    }
    if (available > 0) out.push({ year: origin, available });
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

/** 総合課税の譲渡所得の基になる 1 件 (事業用の資産を売った・下取りに出した。事業で使う割合の分) */
export interface TransferPart {
  name: string;
  /** short = 取得から 5 年以内に手放した / long = 5 年を超えて持っていた */
  term: "short" | "long";
  /** 譲渡価額 (事業で使う割合の分) */
  revenue: number;
  /** 取得費 (手放した時の帳簿価額のうち、事業で使う割合の分) */
  cost: number;
  disposedAt: string;
}

/** 譲渡所得の特別控除 (総合課税。短期・長期あわせて) */
export const TRANSFER_SPECIAL_DEDUCTION = 500_000;

export interface TransferIncome {
  parts: TransferPart[];
  shortRevenue: number;
  shortCost: number;
  longRevenue: number;
  longCost: number;
  /** 特別控除 (50 万円まで。短期の分から先に差し引く) */
  specialDeduction: number;
  /** 譲渡所得の金額 (短期・長期の損益の差引きと特別控除の後。経常所得との損益通算の前。赤字はマイナス) */
  short: number;
  long: number;
}

/** 総合課税の譲渡所得の金額 (所得税法 33 条)。手放した資産が無ければ null */
export function computeTransferIncome(parts: TransferPart[]): TransferIncome | null {
  const valid = parts.filter((p) => p.revenue > 0 || p.cost > 0);
  if (valid.length === 0) return null;
  const sumOf = (term: "short" | "long", key: "revenue" | "cost") =>
    valid.filter((p) => p.term === term).reduce((a, p) => a + int(p[key]), 0);
  const shortRevenue = sumOf("short", "revenue");
  const shortCost = sumOf("short", "cost");
  const longRevenue = sumOf("long", "revenue");
  const longCost = sumOf("long", "cost");
  let short = shortRevenue - shortCost;
  let long = longRevenue - longCost;
  // 短期と長期の間で、損を益から差し引く
  if (short < 0 && long > 0) {
    const x = Math.min(-short, long);
    short += x;
    long -= x;
  } else if (long < 0 && short > 0) {
    const x = Math.min(-long, short);
    long += x;
    short -= x;
  }
  // 特別控除は譲渡益の範囲で、短期から先に
  let room = TRANSFER_SPECIAL_DEDUCTION;
  const fromShort = short > 0 ? Math.min(room, short) : 0;
  short -= fromShort;
  room -= fromShort;
  const fromLong = long > 0 ? Math.min(room, long) : 0;
  long -= fromLong;
  return {
    parts: valid,
    shortRevenue,
    shortCost,
    longRevenue,
    longCost,
    specialDeduction: fromShort + fromLong,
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

/** 申告書の「総合譲渡・一時」(⑪) に書く額 = 短期 + 長期 × 1/2 (経常所得との損益通算の前) */
export function transferIncomeForReturn(t: Pick<TransferIncome, "short" | "long"> | null): number {
  if (!t) return 0;
  return t.short + (t.long > 0 ? Math.floor(t.long / 2) : t.long);
}

/** tax_returns.transfer_detail を読む。壊れた値は null */
export function parseTransferDetail(json: string | null | undefined): TransferIncome | null {
  if (!json) return null;
  try {
    const v = JSON.parse(json) as Partial<TransferIncome> | null;
    if (!v || typeof v !== "object") return null;
    const num = (x: unknown) => Math.round(Number(x) || 0);
    return {
      parts: Array.isArray(v.parts) ? (v.parts as TransferPart[]) : [],
      shortRevenue: num(v.shortRevenue),
      shortCost: num(v.shortCost),
      longRevenue: num(v.longRevenue),
      longCost: num(v.longCost),
      specialDeduction: num(v.specialDeduction),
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
  spouse: number;
  dependents: number;
  medical: number;
  smallBusiness: number;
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
  /** 申告書の「総合譲渡・一時」(⑪) = 短期 + 長期 × 1/2 */
  transferIncome: number;
  /** 総所得金額 = 経常所得と総合譲渡の損益通算の後 (赤字はマイナス。申告書の合計 ⑫) */
  grossIncome: number;
  /** 合計所得金額 (損益通算の後・繰越損失を差し引く前。0 未満は 0) */
  totalIncome: number;
  /** その年の純損失のうち翌年以後に繰り越せる額 (青色申告だけ) */
  netLoss: number;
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
  const adjChild = input.incomeAdjustmentChild
    ? Math.min(incomeAdjustmentForChildren(salaryRevenue), salaryAfterDeduction)
    : 0;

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
  const transferIncome = transferIncomeForReturn(transfer);
  const totalIncome = Math.max(0, grossIncome);
  const netLoss = input.returnType === "blue" && grossIncome < 0 ? -grossIncome : 0;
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

  const deductionTotal =
    basicDeduction +
    socialInsurance +
    lifeInsurance +
    earthquakeInsurance +
    int(input.spouse) +
    int(input.dependents) +
    int(input.medical) +
    int(input.smallBusiness);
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
  if (salaryRevenue > INCOME_ADJUSTMENT_SALARY_THRESHOLD && !input.incomeAdjustmentChild) {
    notes.push(
      `給与の収入が ${yen(INCOME_ADJUSTMENT_SALARY_THRESHOLD)} を超えています。本人が特別障害者か、23 歳未満の扶養親族・` +
        "特別障害者の同一生計配偶者や扶養親族がいる時は、所得金額調整控除 (最大 15 万円) を受けられます。" +
        "当てはまる時は「所得金額調整控除」に印を付けて、計算し直してください。",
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
  if (int(input.spouse) > spouseCap) {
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
  if (transfer && (netLoss > 0 || (input.carriedLosses ?? []).some((l) => int(l.available) > 0))) {
    notes.push(
      "総合課税の譲渡所得がある年の第四表 (損失申告用) には、譲渡の欄を入れていません (経常所得の欄だけ)。" +
        "e-Tax の画面で第四表の「総合譲渡」の欄を確かめて直してください。",
    );
  }
  if (transfer && ordinaryIncome < 0 && transfer.long > 0) {
    notes.push(
      "事業などの赤字を長期の譲渡所得から差し引く年は、差し引いた後に 1/2 を合計に入れます (この計算はそうしています)。" +
        "申告書の「総合譲渡・一時」(⑪) には差し引く前の額を書いているので、合計 (⑫) と ①〜⑪ の合計が合いません。" +
        "e-Tax の画面で確かめてください。",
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
    info.push(
      `赤字 ${yen(netLoss)} は、翌年以後 3 年間に繰り越せます (純損失の繰越し)。期限内に、第四表 (損失申告用) を付けて` +
        "申告してください (e-Tax 用のファイルには第四表を入れます)。翌年以後も毎年確定申告をすると、所得から差し引けます。" +
        "前の年も青色申告なら、繰り越す代わりに前の年の所得税の還付を受ける方法もあります (純損失の繰戻し還付。この計算では扱っていません)。",
    );
  }
  if (transfer) {
    const terms = [
      transfer.shortRevenue > 0 || transfer.shortCost > 0
        ? `短期 (取得から 5 年以内): 収入 ${yen(transfer.shortRevenue)} − 取得費 ${yen(transfer.shortCost)}`
        : null,
      transfer.longRevenue > 0 || transfer.longCost > 0
        ? `長期 (5 年超): 収入 ${yen(transfer.longRevenue)} − 取得費 ${yen(transfer.longCost)}`
        : null,
    ].filter(Boolean);
    info.push(
      `手放した事業用の資産 (${transfer.parts.map((p) => p.name).join("・")}) を、総合課税の譲渡所得に入れました。` +
        `${terms.join(" / ")}${transfer.specialDeduction > 0 ? ` / 特別控除 ${yen(transfer.specialDeduction)}` : ""}。` +
        "家事で使っていた割合の分は入れていません (通勤・買い物など生活に通常必要な範囲で使っていた分は税金がかかりません。" +
        "レジャーにも使う車などで、家事の分に売却益が出る時は、その分も譲渡所得になります。損は差し引けません)。" +
        "仲介手数料など売るためにかかった費用は入れていないので、あれば e-Tax の画面で必要経費に足してください。",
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
    lossCarryforward,
    lossCarryforwardUsed,
    incomeAfterCarryforward,
    basicDeduction,
    socialInsurance,
    lifeInsurance,
    earthquakeInsurance,
    filledFromSlips: { lifeInsurance: lifeFromSlips, earthquakeInsurance: earthquakeFromSlips },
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
    income_adjustment_child: input.incomeAdjustmentChild ? 1 : 0,
    income_adjustment: r.incomeAdjustment.total,
    total_income: r.totalIncome,
    transfer_income: r.transferIncome,
    transfer_detail: r.transfer ? JSON.stringify(r.transfer) : null,
    net_loss: r.netLoss,
    loss_carryforward_used: r.lossCarryforwardUsed,
    loss_carryforward_detail: r.lossCarryforward.length > 0 ? JSON.stringify(r.lossCarryforward) : null,
    basic_deduction: r.basicDeduction,
    social_insurance_deduction: r.socialInsurance,
    extra_social_insurance: int(input.extraSocialInsurance),
    life_insurance_deduction: r.lifeInsurance,
    earthquake_insurance_deduction: r.earthquakeInsurance,
    spouse_deduction: int(input.spouse),
    dependents_deduction: int(input.dependents),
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
