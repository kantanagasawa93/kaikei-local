/**
 * 既存の TaxReturn (確定申告データ) と仕訳から、XTX 入力用の型
 * (IncomeReturnData / BlueReturnData / ConsumptionTax*Data) を組み立てる。
 *
 * マッピング方針:
 *   - 売上・仕入・経費の区分は、科目表から引く (classifyAccountCode)。コードの先頭の数字では決めない
 *   - 青色決算書の「科目別経費」は勘定科目コード別の代表マッピングで寄せる
 *   - 月別売上は journals.date から集計
 *   - 所得の内訳 (第二表) は withholding_slips から作る
 *   - 消費税は、計算結果 (src/lib/consumption-tax.ts の ConsumptionTaxResult) をそのまま申告書の欄に移す
 */

import type {
  IncomeReturnData,
  BlueReturnData,
  MonthlyAmount,
  ConsumptionTaxStandardData,
  ConsumptionTaxSimplifiedData,
  MinashiJigyoKubun,
  IncomeBreakdownItem,
  DepreciationItem,
  BalanceSheetData,
} from "./index";
import { BS_EXTRA_ROWS_MAX, type BalanceSheetExtraRow } from "./koa210";
import type { SubsidyStatement } from "./kob210";
import { transferStatements, type GeneralTransferStatement } from "./koc020";
import {
  DEFAULT_SHUMOKU,
  combineWithTransfer,
  parseDeductionDetail,
  parseLossDetail,
  parseTransferDetail,
  slipKind,
  totalSlips,
  transferForReturn,
} from "@/lib/income-tax-return";
import { computeFamilyDeductions } from "@/lib/family-deductions";
import { SEPARATE_SPECIALS, parseSeparateDetail, type SeparateDetail, type SeparateTermResult } from "@/lib/separate-transfer";
import { calculateSalaryIncome, incomeAdjustmentForChildren, incomeAdjustmentForPension } from "@/lib/tax-calculator";
import { birthdayToWareki } from "./codes";
import type { ShohiCommonData } from "./shohi-common";
import type { ShohiPurchaseTableData, ShohiRateTableData } from "./shohi-fuhyo";
import {
  settleThirdPeriod,
  type FuyoShinzokuInfo,
  type HaigushaInfo,
  type HonninInfo,
  type KifuInfo,
  type LossReturnData,
  type SeparateReturnData,
  type SeparateReturnTerm,
  type TransferIncomeRow,
} from "./koa020";
import { specialRuleFor, type ConsumptionTaxResult } from "@/lib/consumption-tax";
import type {
  TaxReturn,
  WithholdingSlip,
  FixedAsset,
  FixedAssetDepreciation,
} from "@/types";
import {
  straightLineRate,
  monthsInService,
  depreciableCost,
  subsidyOf,
  disposalYearMonth,
  disposalKindOf,
  DISPOSAL_KIND_SHORT,
} from "@/lib/depreciation";
import {
  classifyAccountCode,
  DEFAULT_ACCOUNT_DIRECTORY,
  DEFAULT_CATEGORY_MAP,
  getAccountByCode,
  type AccountCategoryMap,
  type AccountDirectory,
} from "@/lib/accounts";

// ──────────────────────────────────────────────────────────
// 勘定科目コード → 青色決算書の経費科目 のマッピング
// ──────────────────────────────────────────────────────────

/**
 * アプリの勘定科目コード (src/lib/accounts.ts の DEFAULT_ACCOUNTS) を、
 * 青色申告決算書 (KOA210) の経費科目カラムに対応させる。
 *
 * e-Tax 固定の経費区分:
 *   租税公課 / 荷造運賃 / 水道光熱費 / 旅費交通費 / 通信費 /
 *   広告宣伝費 / 接待交際費 / 損害保険料 / 修繕費 / 消耗品費 /
 *   減価償却費 / 福利厚生費 / 給料賃金 / 外注工賃 / 利子割引料 /
 *   地代家賃 / 貸倒金 / 雑費
 *
 * 以前のこの表は、科目表を作り直す前の古いコード体系 (611=消耗品費、
 * 621=旅費交通費、622=通信費、…、629=減価償却費) のままだった。そのため
 *   - 減価償却費 (611) が「消耗品費」に、会議費 (621) が「旅費交通費」に、
 *     支払手数料 (622) が「通信費」に、車両費 (623) が「水道光熱費」に、
 *     研修費 (624) が「接待交際費」に計上され、
 *   - 租税公課〜消耗品費 (601〜610) と 612〜617 は全て「雑費」に落ち、
 *   - 決算書の「減価償却費」欄は常に空
 * になっていた (合計は合うが、科目別の内訳が全部間違っている)。
 * mapping.test.ts が科目表と突き合わせて検査するので、科目を足したらここも更新する。
 */
const EXPENSE_CODE_MAP: Record<string, keyof BlueReturnData> = {
  "601": "sozeikoka", // 租税公課
  "602": "nitsukuriunchin", // 荷造運賃
  "603": "suidokonetsu", // 水道光熱費
  "604": "ryohikotsu", // 旅費交通費
  "605": "tsushin", // 通信費
  "606": "kokoku", // 広告宣伝費
  "607": "settai", // 接待交際費
  "608": "songai_hoken", // 損害保険料
  "609": "shuzen", // 修繕費
  "610": "shomohin", // 消耗品費
  "611": "genka_shokyaku", // 減価償却費
  "612": "fukuri_kosei", // 福利厚生費
  "613": "kyuryo_chinkin", // 給料賃金
  "614": "gaichu_kochin", // 外注工賃
  "615": "rishi_waribiki", // 利子割引料
  "616": "chidai_yachin", // 地代家賃
  "617": "kashidaore", // 貸倒金
  // 620 新聞図書費 / 621 会議費 / 622 支払手数料 / 623 車両費 / 624 研修費 / 699 雑費 と
  // 利用者が追加した経費科目は、決算書に専用の欄が無いので「雑費」に合算する。
};

/**
 * コードから経費キーを解決。専用の欄が無い経費は "zappi" (雑費) に寄せる。
 * 完全一致のみ (前方一致で別の科目に寄せると、桁数の違うコードが誤って入る)。
 */
/** 期首商品棚卸高・期末商品棚卸高 (科目表 accounts.ts) */
const OPENING_INVENTORY_CODE = "500";
const CLOSING_INVENTORY_CODE = "502";

export function resolveExpenseKey(accountCode: string): keyof BlueReturnData {
  return EXPENSE_CODE_MAP[accountCode] ?? "zappi";
}

// ──────────────────────────────────────────────────────────
// 仕訳行型 (最低限)
// ──────────────────────────────────────────────────────────

export interface JournalLineLike {
  account_code: string;
  debit_amount: number;
  credit_amount: number;
}

export interface JournalLike {
  id: string;
  date: string; // YYYY-MM-DD
  lines?: JournalLineLike[];
}

// ──────────────────────────────────────────────────────────
// 確定申告書 (KOA020) マッピング
// ──────────────────────────────────────────────────────────

/**
 * 土地・建物の譲渡 (分離課税) を、申告書第三表に書く形にする (確定申告ページの計算結果から)。
 * 益が無い年 (計算結果に税額が無い = 申告書に入れない) は undefined。
 *   総合課税の課税される所得金額 (78) = tax_returns.taxable_income / その税額 (86) = income_tax − separate_tax
 */
export function separateToReturnData(
  detail: SeparateDetail,
  tr: Pick<TaxReturn, "taxable_income" | "income_tax" | "separate_tax">,
): SeparateReturnData | undefined {
  const { result, tax } = detail;
  if (!result || !tax) return undefined;
  const term = (t: SeparateTermResult, kazei: number, zei: number): SeparateReturnTerm | undefined =>
    t.revenue > 0 || t.cost > 0 || t.expense > 0
      ? {
          income: t.revenue,
          expense: t.cost + t.expense,
          gross: t.gross,
          net: t.net,
          special: t.special,
          kazei,
          zei,
          place: t.location || undefined,
        }
      : undefined;
  const short = term(result.short, tax.shortTaxable, tax.shortTax);
  const long = term(result.long, tax.longTaxable, tax.longTax);
  if (!short && !long) return undefined;
  const separateTax = Math.max(0, Math.round(tr.separate_tax ?? 0));
  return {
    short,
    long,
    kazei_sogo: Math.max(0, Math.round(tr.taxable_income)),
    zei_sogo: Math.max(0, Math.round(tr.income_tax) - separateTax),
    articles: result.specials.map((s) => SEPARATE_SPECIALS[s.kind].article),
  };
}

/**
 * TaxReturn から IncomeReturnData (第一表の金額部分) を生成。
 *
 * @param opts.yoteiNouzei 予定納税額 (第 1 期分 + 第 2 期分)。税務署から通知された額
 *
 * 源泉徴収票から作る欄 (第二表の所得の内訳・公的年金等の源泉徴収税額) は applyWithholdingSlips で足す。
 */
export function taxReturnToIncomeReturnData(
  tr: TaxReturn,
  opts?: { yoteiNouzei?: number }
): IncomeReturnData {
  // 青色申告特別控除は、控除前の所得金額が上限 (赤字・少額の黒字の年に満額は引けない)。
  // 第一表「その他」の青色申告特別控除額 (ABB00800) にも、実際に引いた額を書く
  // (決算書の AMF00510 と同じ額になる。koa210.ts computeBlueProfitLoss)
  const blueSpecial = Math.min(Math.max(0, tr.blue_special_deduction), Math.max(0, tr.income_total));
  // 家族の控除・寄附金控除 (migration v20。それより前の行は 0)
  const amount = (v: number | null | undefined) => Math.max(0, Math.round(v ?? 0));
  const specificRelative = amount(tr.specific_relative_deduction);
  const disability = amount(tr.disability_deduction);
  const widow = amount(tr.single_parent_deduction);
  const donation = amount(tr.donation_deduction);
  // 所得控除合計 (basic + その他)
  const kojoGoukei =
    tr.basic_deduction +
    tr.social_insurance_deduction +
    tr.life_insurance_deduction +
    tr.earthquake_insurance_deduction +
    tr.spouse_deduction +
    tr.dependents_deduction +
    specificRelative +
    disability +
    widow +
    tr.medical_deduction +
    tr.small_business_deduction +
    donation;

  // 事業所得 = 売上 − 経費 − 青色申告特別控除
  const businessIncome = tr.income_total - blueSpecial;
  // 給与・公的年金等 (確定申告ページで源泉徴収票から計算した額。migration v17・v18 より前の行は 0)
  const salaryRevenue = Math.max(0, Math.round(tr.salary_revenue ?? 0));
  const salaryIncome = salaryRevenue > 0 ? Math.max(0, Math.round(tr.salary_income ?? 0)) : 0;
  const pensionRevenue = Math.max(0, Math.round(tr.pension_revenue ?? 0));
  const pensionIncome = pensionRevenue > 0 ? Math.max(0, Math.round(tr.pension_income ?? 0)) : 0;
  // 総合課税の譲渡所得 (固定資産台帳で手放した資産。確定申告ページで計算した内訳)
  const transfer = parseTransferDetail(tr.transfer_detail);
  // 合計 (⑫)。事業の赤字は給与・年金の所得・総合譲渡から差し引く (損益通算)。引き切れない赤字はマイナスのまま書く
  // (第四表 (一) の「損失額又は所得金額の合計額」と同じ額)。長期の譲渡所得は損益通算の後に 1/2
  const ordinary = businessIncome + salaryIncome + pensionIncome;
  const combined = combineWithTransfer(ordinary, transfer);
  const goukei = combined.total;
  const totalIncome = tr.total_income ?? Math.max(0, goukei);
  // 第一表の総合譲渡 (ケ・コ・⑪)。収入ではなく、特別控除の後の所得を書く (経常所得の赤字を差し引く年は、差し引いた後)
  const forReturn = transferForReturn(ordinary, transfer);
  // 第二表の内訳。必要経費等 = 取得費 + 譲渡費用。家事の分の損のうち無かったものとされた額は、必要経費等から除いて
  // 差引金額を第四表・第一表の額と合わせる (差引金額 = 収入 − 必要経費等)
  const transferRows: TransferIncomeRow[] = transfer
    ? [
        { kind: "譲渡（短期）", income: transfer.shortRevenue, expense: transfer.shortRevenue - transfer.shortNet },
        { kind: "譲渡（長期）", income: transfer.longRevenue, expense: transfer.longRevenue - transfer.longNet },
      ].filter((r) => r.income > 0 || r.expense > 0)
    : [];

  // 家族と寄附金 (確定申告ページで登録した内容)。控除の額は tax_returns の列、○ を付ける欄はここから決める
  const detail = parseDeductionDetail(tr.deduction_detail);
  const family = detail.family;
  const fam = family ? computeFamilyDeductions(family, tr.year, totalIncome) : null;
  const spouse = family?.spouse ?? null;
  const spouseBirthday = spouse ? birthdayToWareki(spouse.birthday) : null;
  // 配偶者: 控除を受ける人と、控除は受けないが同一生計配偶者の人 (本人の所得が 1,000 万円を超える年。住民税の「同一」)
  const haigusha: HaigushaInfo | undefined =
    spouse && fam && spouseBirthday && (fam.spouse > 0 || fam.spouseSameLivelihood)
      ? {
          name: spouse.name,
          birthday: spouseBirthday,
          shogaisha: fam.disabilityDetail.spouse > 0 && spouse.disability === "general",
          tokubetsu_shogaisha: fam.disabilityDetail.spouse > 0 && spouse.disability === "special",
          douikyo: fam.spouse === 0 && fam.spouseSameLivelihood,
        }
      : undefined;
  const fuyoShinzoku: FuyoShinzokuInfo[] = [];
  (family?.dependents ?? []).forEach((d, i) => {
    const r = fam?.dependentResults[i];
    const birthday = birthdayToWareki(d.birthday);
    if (!r || r.kind === null || !birthday) return;
    fuyoShinzoku.push({
      name: d.name,
      zokugara: d.relation,
      birthday,
      shogaisha: r.disability > 0 && d.disability === "general",
      tokubetsu_shogaisha: r.disability > 0 && d.disability === "special",
      tokutei_shinzoku_man: r.specificRelative > 0 ? Math.round(r.specificRelative / 10_000) : undefined,
      under16: r.kind === "under16",
    });
  });
  const honnin: HonninInfo | undefined =
    family && fam && (fam.widowKind !== null || family.self.disability !== "none")
      ? {
          kafu: fam.widowKind === "widow",
          kafu_genin: fam.widowKind === "widow" ? family.self.widowCause : undefined,
          hitorioya: fam.widowKind === "single_parent",
          shogaisha: family.self.disability === "general",
          tokubetsu_shogaisha: family.self.disability === "special",
        }
      : undefined;
  // 寄附金: 申告書の欄は 1 つなので、寄附先が複数の時は「○○ ほか 2 件」と合計を書く
  const donations = detail.donations;
  const donationTotal = donations.reduce((a, d) => a + d.amount, 0);
  const furusatoTotal = donations.filter((d) => d.furusato).reduce((a, d) => a + d.amount, 0);
  const kifu: KifuInfo | undefined =
    donation > 0 && donations.length > 0
      ? {
          name: donations.length > 1 ? `${donations[0].name} ほか${donations.length - 1}件` : donations[0].name,
          address: donations[0].address,
          amount: donationTotal,
        }
      : undefined;

  // 公的年金等以外の合計所得金額 (公的年金等控除の区分を決めた額)。給与所得は、給与と年金の両方がある時の
  // 所得金額調整控除を差し引く前の額で数える (income-tax-return.ts と同じ)
  const pensionAdjustment =
    pensionRevenue > 0 && salaryRevenue > 0
      ? incomeAdjustmentForPension(calculateSalaryIncome(salaryRevenue, tr.year), pensionIncome)
      : 0;
  // 土地・建物の譲渡 (分離課税) の益 (特別控除の前) も、合計所得金額に入る (総合課税の赤字とは通算しない)
  const separate = parseSeparateDetail(tr.separate_detail);
  const bunri = separateToReturnData(separate, tr);
  const separateNet = bunri ? Math.max(0, separate.result?.net ?? 0) : 0;
  const kotekiIgai =
    Math.max(0, combineWithTransfer(businessIncome + salaryIncome + pensionAdjustment, transfer).total) + separateNet;

  // 住宅借入金等特別控除: 申告書の欄 (ABB00650) には計算明細書の控除額を書き、差引所得税額は 0 を下回らない
  const jutaku = Math.max(0, Math.round(tr.housing_loan_credit_input ?? 0));
  const sashihiki = Math.max(0, tr.income_tax - jutaku);
  // 所得税等の額 (= 差引所得税額 + 復興特別所得税額)
  const shotokuzeiNoGaku = sashihiki + tr.reconstruction_tax;

  // 申告納税額 (ABB00720) = 所得税等の額 − 源泉徴収税額。黒字の時は百円未満切捨て・赤字 (還付) はそのまま
  // (KOA020 項目の仕様書の計算式。外国税額控除等は扱っていない)
  const net = shotokuzeiNoGaku - tr.withholding_total;
  const shinkokuNouzei = net > 0 ? Math.floor(net / 100) * 100 : net;
  // 予定納税額 (ABB00730) と、第 3 期分の税額 (ABB00750 納める税金 / ABB00760 還付される税金)
  const yotei = Math.max(0, Math.round(opts?.yoteiNouzei ?? 0));

  // 所得金額調整控除を受けた時の、給与の「区分」: 1 子ども・特別障害者等 / 2 給与と年金の両方 / 3 どちらも
  const childAdjustment =
    Boolean(tr.income_adjustment_child) && salaryRevenue > 0 && incomeAdjustmentForChildren(salaryRevenue) > 0;
  const adjusted = amount(tr.income_adjustment) > 0;
  const kyuyoKubun: 1 | 2 | 3 | undefined = !adjusted
    ? undefined
    : childAdjustment && pensionAdjustment > 0
      ? 3
      : childAdjustment
        ? 1
        : pensionAdjustment > 0
          ? 2
          : undefined;

  // 第四表 (損失申告用): 純損失の年 (青色) か、前の年の損失を差し引く年
  const netLoss = tr.return_type === "blue" ? Math.max(0, Math.round(tr.net_loss ?? (goukei < 0 ? -goukei : 0))) : 0;
  // 翌年以後に繰り越す額は、前の年に繰り戻して還付を受ける分 (繰戻し還付) を除く
  const carriedForward = Math.max(0, netLoss - amount(tr.loss_carryback));
  const carried = parseLossDetail(tr.loss_carryforward_detail);
  const carryUsed = Math.max(0, Math.round(tr.loss_carryforward_used ?? 0));
  const sonshitsu: LossReturnData | undefined =
    netLoss > 0 || carried.some((c) => c.available > 0)
      ? {
          keijo_shotoku: transfer ? ordinary : goukei,
          keijo_after: transfer ? combined.ordinary : undefined,
          jouto: transfer
            ? {
                short_net: transfer.shortAfterOffset,
                long_net: transfer.longAfterOffset,
                short_deduction: transfer.shortDeduction,
                long_deduction: transfer.longDeduction,
                short: transfer.short,
                long: transfer.long,
                short_after: combined.short,
                long_after: combined.long,
              }
            : undefined,
          aoiro_sonshitsu: carriedForward || undefined,
          junsonshitsu: netLoss || undefined,
          carried,
          // 雑損控除・医療費控除・寄附金控除の計算で使う所得金額の合計額 (総所得金額等。土地・建物の譲渡の益を含む)
          income_after_carryforward: Math.max(0, totalIncome - carryUsed),
        }
      : undefined;

  return {
    shinkoku_shurui: tr.return_type === "blue" ? "青色" : "白色",

    // 収入金額等
    eigyo_income: tr.revenue_total,
    kyuyo_kubun: salaryRevenue > 0 ? kyuyoKubun : undefined,
    kyuyo_income: salaryRevenue > 0 ? salaryRevenue : undefined,
    koteki_nenkin: pensionRevenue > 0 ? pensionRevenue : undefined,
    // 総合譲渡の短期 (ケ)・長期 (コ) は、特別控除の後の所得 (収入ではない)。0 の欄は出さない
    soku_jouto_tanki: transfer && forReturn.short !== 0 ? forReturn.short : undefined,
    soku_jouto_choki: transfer && forReturn.long !== 0 ? forReturn.long : undefined,

    // 所得金額等。tax_returns.income_total は「売上 − 経費」(青色申告特別控除前) なので、
    // 申告書の所得金額 (①・⑫) には控除後の金額を入れる。控除前のままだと
    // 決算書の所得金額と一致せず、⑫ − 所得控除 ≠ 課税される所得金額 になる。
    eigyo_shotoku: businessIncome,
    kyuyo_shotoku: salaryRevenue > 0 ? salaryIncome : undefined,
    koteki_nenkin_shotoku: pensionRevenue > 0 ? pensionIncome : undefined,
    zatsu_shotoku: pensionRevenue > 0 ? pensionIncome : undefined,
    // 総合譲渡・一時 (⑪) = ケ + コ × 1/2 (譲渡が全体で赤字の年は、ケ + コ)
    soku_jouto_ichiji: transfer ? forReturn.income : undefined,
    goukei_shotoku: goukei,

    // 所得控除
    iryo_kojo: tr.medical_deduction,
    shakaihoken_kojo: tr.social_insurance_deduction,
    shokibo_kojo: tr.small_business_deduction,
    seimei_kojo: tr.life_insurance_deduction,
    jishin_kojo: tr.earthquake_insurance_deduction,
    kifu_kojo: donation > 0 ? donation : undefined,
    kafu_hitori_kojo: widow > 0 ? widow : undefined,
    hitorioya: fam?.widowKind === "single_parent",
    kinro_shogai_kojo: disability > 0 ? disability : undefined,
    haigu_kojo: tr.spouse_deduction,
    haigu_tokubetsu: fam?.spouseKind === "special",
    fuyou_kojo: tr.dependents_deduction,
    tokutei_shinzoku_kojo: specificRelative > 0 ? specificRelative : undefined,
    tokutei_shinzoku_ninzu: fam ? fam.dependentResults.filter((r) => r.specificRelative > 0).length : undefined,
    kiso_kojo: tr.basic_deduction,
    kojo_goukei: kojoGoukei,

    // 税金の計算
    kazei_shotoku: tr.taxable_income,
    shotokuzei: tr.income_tax,
    jutaku_kojo: jutaku > 0 ? jutaku : undefined,
    sashihiki_shotokuzei: sashihiki,
    fukkou_tokubetsu: tr.reconstruction_tax,
    shotokuzei_no_gaku: shotokuzeiNoGaku,
    gensen_choshu: tr.withholding_total,
    shinkoku_nouzei: shinkokuNouzei,
    yotei_nouzei: yotei > 0 ? yotei : undefined,
    ...settleThirdPeriod(shinkokuNouzei, yotei),

    // その他
    koteki_igai_goukei: pensionRevenue > 0 ? kotekiIgai : undefined,
    // 配偶者の合計所得金額: 配偶者控除・配偶者特別控除を受ける年だけ
    haigusha_shotoku: spouse && fam && fam.spouse > 0 ? spouse.income : undefined,
    aoiro_tokubetsu_kojo: blueSpecial || undefined,
    kurikoshi_sonshitsu: carryUsed > 0 ? carryUsed : undefined,
    shotoku_kingaku_chosei: Math.max(0, Math.round(tr.income_adjustment ?? 0)) || undefined,
    kurimodoshi: Math.min(netLoss, amount(tr.loss_carryback)) || undefined,

    sonshitsu,
    bunri,

    jouto_ichiji: transferRows.length > 0 ? transferRows : undefined,
    kifu,
    honnin,
    furusato_kifu: donation > 0 && furusatoTotal > 0 ? furusatoTotal : undefined,
    haigusha,
    fuyo_shinzoku: fuyoShinzoku.length > 0 ? fuyoShinzoku : undefined,
  };
}

// ──────────────────────────────────────────────────────────
// 青色申告決算書 (KOA210) マッピング
// ──────────────────────────────────────────────────────────

/**
 * 仕訳行から売上・仕入・経費科目別合計を集計し、
 * BlueReturnData の主要フィールドを組み立てる。
 *
 * 科目の区分 (売上 / 売上原価 / 経費) は科目表から引く (classifyAccountCode)。
 * 科目表に無い科目 (未分類) は、どの欄にも入らない。
 *
 * 青色申告特別控除額は、ここでは満額のまま持つ。控除前の所得金額を上限にするのは、
 * 決算書を組み立てる時 (koa210.ts computeBlueProfitLoss)。
 */
export function aggregateBlueReturnData(
  tr: TaxReturn,
  journals: JournalLike[],
  opts?: {
    aoiroTokubetsuKojo?: number;
    senjushaKyuyo?: number;
    /** コード → 区分。利用者が追加した科目も分類したい時に渡す (省略時は既定の科目表) */
    categories?: AccountCategoryMap;
  }
): BlueReturnData {
  const categories = opts?.categories ?? DEFAULT_CATEGORY_MAP;
  // 月別売上・仕入集計
  const monthly: MonthlyAmount[] = Array.from({ length: 12 }, () => ({
    income: 0,
    cost: 0,
  }));

  // 科目別経費集計
  const expenseByKey: Record<string, number> = {};

  let uriage = 0;
  let shiire = 0;
  // 期首・期末の商品棚卸高 (500・502) は、決算書の別の欄に書く (仕入金額に混ぜない)
  let kishuTanaoroshi = 0;
  let kimatsuTanaoroshi = 0;

  for (const j of journals) {
    // "YYYY-MM-DD" の月をそのまま読む (new Date() だと UTC 解釈でタイムゾーンによっては前月になる)
    const month = Number(j.date.slice(5, 7)) - 1; // 0-11
    for (const l of j.lines || []) {
      const code = l.account_code;
      // 区分は科目表から引く。コードの先頭桁で判定すると、取込で付いた 999 (未分類) を
      // 黙って捨てたり、桁の合う別体系のコードを誤って拾ったりする。
      const kind = classifyAccountCode(code, categories);
      if (kind === "revenue") {
        // 売上 (雑収入等を含む)
        const amount = l.credit_amount - l.debit_amount;
        uriage += amount;
        if (monthly[month]) monthly[month].income! += amount;
      } else if (kind === "cogs") {
        // 売上原価。期首・期末の商品棚卸高は別の欄、それ以外は仕入金額 (月別の仕入金額にも入れる)
        const amount = l.debit_amount - l.credit_amount;
        if (code === OPENING_INVENTORY_CODE) {
          kishuTanaoroshi += amount;
        } else if (code === CLOSING_INVENTORY_CODE) {
          kimatsuTanaoroshi -= amount; // 期末棚卸高は貸方 (売上原価から引く)
        } else {
          shiire += amount;
          if (monthly[month]) monthly[month].cost! += amount;
        }
      } else if (kind === "expense") {
        // 経費
        const amount = l.debit_amount - l.credit_amount;
        const key = resolveExpenseKey(code);
        expenseByKey[key] = (expenseByKey[key] || 0) + amount;
      }
    }
  }

  const data: BlueReturnData = {
    jigyo_kikan_jiko_from: `${tr.year}-01-01`,
    jigyo_kikan_itaru_to: `${tr.year}-12-31`,
    uriage,
    shiire,
    kishu_tanaoroshi: kishuTanaoroshi || undefined,
    kimatsu_tanaoroshi: kimatsuTanaoroshi || undefined,
    monthly,
    aoiro_tokubetsu_kojo: opts?.aoiroTokubetsuKojo ?? tr.blue_special_deduction,
    senjusha_kyuyo: opts?.senjushaKyuyo,
    // 経費科目を展開
    sozeikoka: expenseByKey["sozeikoka"],
    nitsukuriunchin: expenseByKey["nitsukuriunchin"],
    suidokonetsu: expenseByKey["suidokonetsu"],
    ryohikotsu: expenseByKey["ryohikotsu"],
    tsushin: expenseByKey["tsushin"],
    kokoku: expenseByKey["kokoku"],
    settai: expenseByKey["settai"],
    songai_hoken: expenseByKey["songai_hoken"],
    shuzen: expenseByKey["shuzen"],
    shomohin: expenseByKey["shomohin"],
    genka_shokyaku: expenseByKey["genka_shokyaku"],
    fukuri_kosei: expenseByKey["fukuri_kosei"],
    kyuryo_chinkin: expenseByKey["kyuryo_chinkin"],
    gaichu_kochin: expenseByKey["gaichu_kochin"],
    rishi_waribiki: expenseByKey["rishi_waribiki"],
    chidai_yachin: expenseByKey["chidai_yachin"],
    kashidaore: expenseByKey["kashidaore"],
    zappi: expenseByKey["zappi"],
  };

  return data;
}

// ──────────────────────────────────────────────────────────
// withholding_slips → ABD (所得の内訳) マッピング
// ──────────────────────────────────────────────────────────

/**
 * 源泉徴収票テーブルから ABD (所得の内訳) 項目を作る。
 *
 * 支払者の名前が入っていない源泉徴収票は、名前を空のまま渡す (「(不明)」のような作った値を申告書に書かない)。
 * e-Tax は、源泉徴収税額のある行に支払者の名前・所在地を求めるので、画面の側で利用者に知らせる
 * (slipsMissingPayer)。
 */
export function withholdingSlipsToIncomeDetails(
  slips: WithholdingSlip[]
): IncomeBreakdownItem[] {
  // 所得の種類: 給与の源泉徴収票は「給与」、報酬の支払調書は事業所得の「営業等」、
  // 公的年金等の源泉徴収票は「雑（公的年金等）」(確定申告の手引きの書き方)
  return slips.map((s) => {
    const kind = slipKind(s);
    return {
      kind: INCOME_DETAIL_KIND[kind],
      shumoku: (s.shumoku ?? "").trim() || DEFAULT_SHUMOKU[kind],
      payer_name: (s.payer_name ?? "").trim(),
      payer_identifier: (s.payer_address ?? "").trim() || undefined,
      income: s.payment_amount,
      withholding: s.withholding_tax,
    };
  });
}

/** 第二表「所得の内訳」の所得の種類 (10 文字まで) */
export const INCOME_DETAIL_KIND = {
  salary: "給与",
  business: "営業等",
  pension: "雑（公的年金等）",
} as const satisfies Record<ReturnType<typeof slipKind>, string>;

/**
 * 源泉徴収票から、第二表の所得の内訳と、第一表「雑所得・一時所得等の源泉徴収税額の合計額」(ABB00810。
 * 公的年金等の源泉徴収税額) を入れる
 */
export function applyWithholdingSlips(income: IncomeReturnData, slips: WithholdingSlip[]): void {
  if (slips.length === 0) return;
  income.income_details = withholdingSlipsToIncomeDetails(slips);
  const pensionWithholding = totalSlips(slips).pensionWithholding;
  income.zatsu_gensen = pensionWithholding > 0 ? pensionWithholding : undefined;
}

/** 支払者の名前か所在地が入っていない源泉徴収票の枚数 (e-Tax の「所得の内訳」では、どちらも要る) */
export function slipsMissingPayer(slips: WithholdingSlip[]): number {
  return slips.filter((s) => !(s.payer_name ?? "").trim() || !(s.payer_address ?? "").trim()).length;
}

// ──────────────────────────────────────────────────────────
// fixed_assets → KOA210 減価償却明細 (AMF01600)
// ──────────────────────────────────────────────────────────

/**
 * 固定資産マスタから当年の減価償却明細を組み立てる。
 * fixed_asset_depreciations で当年の減価償却額を引き、
 * 残高を計算する (ナイーブ実装: depr_amount は year 指定で取る)。
 */
/** 減価償却の欄の摘要 (15 文字まで)。桁区切りを入れると収まらない時は外す */
/** 摘要 (15 文字まで) に、入るだけ「・」でつなぐ */
function fitNote(parts: string[]): string {
  let out = "";
  for (const p of parts) {
    const next = out ? `${out}・${p}` : p;
    if (next.length > 15) break;
    out = next;
  }
  return out || parts[0].slice(0, 15);
}

function subsidyNote(amount: number): string {
  const withComma = `補助金${amount.toLocaleString("ja-JP")}円控除`;
  return withComma.length <= 15 ? withComma : `補助金${amount}円控除`;
}

export function fixedAssetsToDepreciationItems(
  assets: FixedAsset[],
  depreciations: FixedAssetDepreciation[],
  year: number
): DepreciationItem[] {
  const deprByAsset = new Map<string, FixedAssetDepreciation>();
  for (const d of depreciations) {
    if (d.fiscal_year === year) {
      deprByAsset.set(d.fixed_asset_id, d);
    }
  }

  const items: DepreciationItem[] = [];
  for (const a of assets) {
    // 手放した資産は、手放した年まで (その年は手放した月までの償却。期末の未償却残高は 0)
    const disposal = disposalYearMonth(a);
    if (a.status !== "active" && !(disposal && disposal.year === year) && a.expense_rule !== "lump_sum") continue;
    const d = deprByAsset.get(a.id);
    if (!d) continue; // 当年減価償却の実績なし

    // 一括償却資産 (12/36)・少額減価償却資産の特例は、償却期間・耐用年数・償却率を書かない (摘要に特例を書く)
    const months = a.expense_rule ? 0 : monthsInService(a, year);
    const useful = a.useful_life_years || 1;
    const rate =
      a.expense_rule ? 0 : a.depreciation_method === "straight_line" ? straightLineRate(useful) : 0;

    // 補助金 (国庫補助金等の総収入金額不算入額) を受けた資産は、取得価額から差し引いた額を書く
    // (所得税法施行令 90 条)。いくら差し引いたかは摘要に書く
    const cost = depreciableCost(a);
    const subsidy = subsidyOf(a);
    const disposalNote =
      disposal && disposal.year === year
        ? `${disposal.month}月${DISPOSAL_KIND_SHORT[disposalKindOf(a)]}`
        : undefined;
    const ruleNote = a.expense_rule === "lump_sum" ? "一括償却資産" : a.expense_rule === "small_business" ? "措法28の2" : undefined;
    const notes = [ruleNote, disposalNote, subsidy > 0 ? subsidyNote(subsidy) : undefined].filter(Boolean) as string[];
    items.push({
      name: a.name,
      acquired: a.acquisition_date.slice(0, 7),
      acquired_price: cost,
      // 平成 19 年 4 月以後に取得した資産の定額法は、取得価額がそのまま償却の基礎になる
      depreciation_base: cost,
      // 摘要は 15 文字まで。入りきらない分は落とす (補助金の額は国庫補助金等の明細書にある)
      note: notes.length > 0 ? fitNote(notes) : undefined,
      // 一括償却資産・少額減価償却資産の特例は、償却方法を書かない (摘要に特例を書く)
      method: a.expense_rule ? "" : a.depreciation_method === "straight_line" ? "定額" : "定率",
      useful_years: a.expense_rule ? 0 : useful,
      rate,
      months,
      depreciation_year: d.depreciation_amount,
      // business_ratio は 0-100 の整数。旧実装は ×100 して 10000% になっていた
      business_use_ratio: a.business_ratio ?? 100,
      expense_amount: Math.floor(
        (d.depreciation_amount * (a.business_ratio ?? 100)) / 100
      ),
      // 手放した資産は、帳簿から外したので期末の未償却残高は 0 (手放した月は摘要に書く)
      book_value_kimatsu: disposalNote ? 0 : d.book_value_after,
    });
  }

  return items;
}

// ──────────────────────────────────────────────────────────
// fixed_assets → KOB210 国庫補助金等の総収入金額不算入に関する明細書
// ──────────────────────────────────────────────────────────

/** 補助金を受けた年 (受けた日が無い時は、資産を取得した年) */
export function subsidyYear(a: Pick<FixedAsset, "subsidy_received_on" | "acquisition_date">): number {
  const d = a.subsidy_received_on || a.acquisition_date;
  return Number(String(d).slice(0, 4));
}

/**
 * 譲渡所得の内訳書【総合譲渡用】(KOC020) の中身: 確定申告ページで保存した譲渡所得の内訳 (tax_returns.transfer_detail)
 * から、譲渡した資産ごとに 1 枚 (申告書の総合譲渡の欄と同じ計算結果から作る)
 */
export function taxReturnToTransferStatements(tr: Pick<TaxReturn, "transfer_detail">): GeneralTransferStatement[] {
  return transferStatements(parseTransferDetail(tr.transfer_detail));
}

/**
 * その年に受けた補助金ごとに、明細書の中身を作る。
 * 収入にしない額は「固定資産の取得に充てた額」= 補助金 (取得価額が上限。subsidyOf)
 */
export function fixedAssetsToSubsidyStatements(assets: FixedAsset[], year: number): SubsidyStatement[] {
  return assets
    .filter((a) => subsidyOf(a) > 0 && subsidyYear(a) === year)
    .map((a) => {
      const excluded = subsidyOf(a);
      return {
        name: (a.subsidy_name ?? "").trim() || "補助金",
        grantorKind: [1, 2, 3].includes(Number(a.subsidy_grantor_kind)) ? (Number(a.subsidy_grantor_kind) as 1 | 2 | 3) : undefined,
        grantor: (a.subsidy_grantor ?? "").trim() || undefined,
        purpose: `${a.name}の取得`,
        amount: Math.round(Number(a.subsidy_amount) || 0),
        excluded,
        receivedOn: a.subsidy_received_on || undefined,
        assetKind: getAccountByCode(a.asset_account_code)?.name,
        assetDetail: a.name,
        fixedOn: a.subsidy_fixed_on || undefined,
      };
    });
}

// ──────────────────────────────────────────────────────────
// 仕訳残高 → BalanceSheetData (貸借対照表)
// ──────────────────────────────────────────────────────────

/**
 * アプリの勘定科目コード → 貸借対照表 (KOA210) の欄。
 *
 * 以前は古いコード体系 (111=現金、112=普通預金、311=元入金…) を
 * 前提にしていたため、現在の科目表 (100=現金、110=普通預金、300=元入金…) では
 * ほぼ全ての残高がどの欄にも入らず、貸借対照表が日付だけになっていた。
 * 一致してしまう一部のコードは逆に別の欄へ入っていた (111 当座預金 → 現金 など)。
 *
 * 決算書に専用の欄が無い科目 (未収入金・仮払金・仮払/仮受消費税・ソフトウェア・
 * 未払消費税・仮受金・マスタ取込で増やした科目) は、追加科目の行に科目名で書く (buildBalanceSheet)。
 * 事業主貸 (190)・事業主借 (290)・元入金 (300) は、それぞれの欄に別の求め方で入れる。
 */
const BS_CODE_MAP: Record<string, { side: "asset" | "liability"; base: string }> = {
  "100": { side: "asset", base: "genkin" }, // 現金
  "101": { side: "asset", base: "genkin" }, // 小口現金
  "110": { side: "asset", base: "sonota_yokin" }, // 普通預金 →「その他の預金」
  "111": { side: "asset", base: "toza" }, // 当座預金
  "112": { side: "asset", base: "teiki" }, // 定期預金
  "120": { side: "asset", base: "urikake" }, // 売掛金
  "121": { side: "asset", base: "uketori_tegata" }, // 受取手形
  "130": { side: "asset", base: "maebarai" }, // 前払金
  "131": { side: "asset", base: "maebarai" }, // 前払費用
  "140": { side: "asset", base: "tanaoroshi" }, // 棚卸資産
  "160": { side: "asset", base: "tatemono" }, // 建物
  "161": { side: "asset", base: "tatemono_fuzoku" }, // 建物附属設備
  "162": { side: "asset", base: "sharyo" }, // 車両運搬具
  "163": { side: "asset", base: "kogu" }, // 工具器具備品
  "164": { side: "asset", base: "tochi" }, // 土地
  "200": { side: "liability", base: "kaikake" }, // 買掛金
  "201": { side: "liability", base: "shiharai_tegata" }, // 支払手形
  "210": { side: "liability", base: "miharaikin" }, // 未払金
  "211": { side: "liability", base: "miharaikin" }, // 未払費用
  "220": { side: "liability", base: "azukari" }, // 預り金
  "221": { side: "liability", base: "azukari" }, // 源泉所得税預り
  "230": { side: "liability", base: "maeuke" }, // 前受金
  "240": { side: "liability", base: "kariirekin" }, // 短期借入金
  "241": { side: "liability", base: "kariirekin" }, // 長期借入金
};

/** 事業主貸・事業主借・元入金 (貸借対照表で別の欄に書く科目) */
const OWNER_DRAW_CODE = "190";
const OWNER_INVESTMENT_CODE = "290";

/** 貸借対照表の集計結果と、合わない時の原因を調べるための情報 */
export interface BalanceSheetAggregate {
  bs: BalanceSheetData;
  /** 帳簿から求めた、この年の損益 (収益 − 売上原価 − 経費)。決算書の「青色申告特別控除前の所得金額」と同じはず */
  ledgerProfit: number;
  /** 決算書に書いた「青色申告特別控除前の所得金額」 */
  aoiroMae: number;
  /** 科目表に無い科目の残高 (借方 − 貸方)。貸借対照表のどこにも入れられない */
  unplaced: Array<{ code: string; kishu: number; kimatsu: number }>;
  /** 年の初日にある、元入金を動かす仕訳 (開始残高として期首に入れた) */
  openingJournalIds: string[];
  /** 年の途中で元入金を動かした額 (貸方 − 借方)。事業主借 (プラス)・事業主貸 (マイナス) に入れた */
  capitalMovedInYear: number;
  /** 追加科目の行が足りず「その他」にまとめた科目の名前 */
  mergedExtra: string[];
  /** マイナスになった残高 (資産・負債の科目) */
  negatives: Array<{ code: string; name: string; when: "kishu" | "kimatsu"; amount: number }>;
}

/**
 * 仕訳全部から、青色申告決算書の貸借対照表 (4 ページ目) を作る。
 *
 * 個人事業の貸借対照表は、毎年 1 月 1 日に事業主貸・事業主借・前の年の所得を元入金に入れ直す。
 * 帳簿 (仕訳) ではその振替をしないので、ここで次のように組み立てる:
 *   - 資産・負債の科目: 期首 = 前の年までの仕訳の残高、期末 = その年の末日までの残高
 *   - 元入金 (期首・期末とも) = 期首の資産の合計 − 期首の負債の合計
 *     (前の年までの事業主貸・事業主借・所得・元入金の仕訳は、すべてここに入る)
 *   - 事業主貸・事業主借 (期末だけ) = その年の仕訳の分だけ
 *   - 青色申告特別控除前の所得金額 (期末だけ) = 損益計算書の金額 (opts.aoiroMae。無ければ帳簿の損益)
 * これで「期末の資産 + 事業主貸 = 負債 + 事業主借 + 元入金 + 控除前の所得」が成り立つ
 * (成り立たない時は、科目表に無い科目の仕訳があるか、損益計算書が帳簿と合っていない)。
 *
 * その年の 1 月 1 日付けで、元入金を動かす資産・負債だけの仕訳 (開始残高の入力) は、期首の残高に入れる。
 * それ以外の日付で元入金を動かした分は、事業主借 (貸方) ・事業主貸 (借方) として扱う
 * (年の途中に元入金は変わらない。事業に入れたお金は事業主借)。
 *
 * 決算書に専用の欄が無い科目 (未収入金・仮払金・ソフトウェア・未払消費税など) は「追加科目」の行に、
 * 科目名と金額で書く (資産・負債それぞれ 7 行まで。超えた分は「その他」にまとめる)。
 */
export function buildBalanceSheet(
  year: number,
  allJournals: JournalLike[],
  opts: {
    /** 科目の名前と区分 (省略時は既定の科目表) */
    accounts?: AccountDirectory;
    /** 損益計算書の「青色申告特別控除前の所得金額」(computeBlueProfitLoss の aoiro_mae) */
    aoiroMae?: number;
  } = {},
): BalanceSheetAggregate {
  const directory = opts.accounts ?? DEFAULT_ACCOUNT_DIRECTORY;
  const start = `${year}-01-01`;
  const end = `${year}-12-31`;
  const categoryOf = (code: string) => directory.get(code)?.category ?? null;
  const nameOf = (code: string) => directory.get(code)?.name ?? code;

  // 資産・負債の科目ごとの残高 (資産は借方残、負債は貸方残)
  const kishu = new Map<string, number>();
  const kimatsu = new Map<string, number>();
  const unplacedKishu = new Map<string, number>();
  const unplacedKimatsu = new Map<string, number>();
  let ownerDraw = 0;
  let ownerInvestment = 0;
  let capitalMoved = 0;
  let ledgerProfit = 0;
  const openingJournalIds: string[] = [];
  const add = (m: Map<string, number>, code: string, v: number) => m.set(code, (m.get(code) ?? 0) + v);

  for (const j of allJournals) {
    const date = (j.date ?? "").slice(0, 10);
    if (!date || date > end) continue; // 次の年以後の仕訳は入れない
    const lines = j.lines ?? [];
    const inYear = date >= start;
    const opening =
      inYear &&
      date === start &&
      lines.some((l) => categoryOf(l.account_code) === "equity") &&
      lines.every((l) => {
        const c = categoryOf(l.account_code);
        return c === "asset" || c === "liability" || c === "equity";
      });
    if (opening) openingJournalIds.push(j.id);
    // 期首の残高に入れる仕訳: 前の年まで + その年の開始残高
    const beforeYear = !inYear || opening;

    for (const l of lines) {
      const code = l.account_code;
      const debit = Number(l.debit_amount) || 0;
      const credit = Number(l.credit_amount) || 0;
      const category = categoryOf(code);
      if (category === "asset" || category === "liability") {
        if (code === OWNER_DRAW_CODE || code === OWNER_INVESTMENT_CODE) {
          // 前の年までの分は元入金に入る (期首の資産 − 負債で求まる)。この年の分だけを期末に書く
          if (!beforeYear) {
            if (code === OWNER_DRAW_CODE) ownerDraw += debit - credit;
            else ownerInvestment += credit - debit;
          }
          continue;
        }
        const signed = category === "asset" ? debit - credit : credit - debit;
        add(kimatsu, code, signed);
        if (beforeYear) add(kishu, code, signed);
      } else if (category === "equity") {
        // 元入金など。前の年まで・開始残高の分は、期首の「資産 − 負債」に入っている
        if (!beforeYear) capitalMoved += credit - debit;
      } else if (category === "revenue") {
        if (!beforeYear) ledgerProfit += credit - debit;
      } else if (category === "expense") {
        if (!beforeYear) ledgerProfit -= debit - credit;
      } else {
        // 科目表に無い科目 (取込で付いた 999 = 未分類 など)
        add(unplacedKimatsu, code, debit - credit);
        if (beforeYear) add(unplacedKishu, code, debit - credit);
      }
    }
  }

  const bs: BalanceSheetData = { kimatsu_date: end };
  const fields = bs as Record<string, unknown>;
  const addField = (key: string, v: number) => {
    if (!v) return;
    fields[key] = ((fields[key] as number | undefined) ?? 0) + v;
  };

  // 専用の欄に入る科目は欄へ、入らない科目は追加科目の行へ
  const codes = [...new Set([...kishu.keys(), ...kimatsu.keys()])].sort();
  const extra: Record<"asset" | "liability", BalanceSheetExtraRow[]> = { asset: [], liability: [] };
  const negatives: BalanceSheetAggregate["negatives"] = [];
  let assetKishu = 0;
  let assetKimatsu = 0;
  let liabilityKishu = 0;
  let liabilityKimatsu = 0;
  for (const code of codes) {
    const side = categoryOf(code) as "asset" | "liability";
    const ki = Math.round(kishu.get(code) ?? 0);
    const km = Math.round(kimatsu.get(code) ?? 0);
    if (!ki && !km) continue;
    if (ki < 0) negatives.push({ code, name: nameOf(code), when: "kishu", amount: ki });
    if (km < 0) negatives.push({ code, name: nameOf(code), when: "kimatsu", amount: km });
    if (side === "asset") {
      assetKishu += ki;
      assetKimatsu += km;
    } else {
      liabilityKishu += ki;
      liabilityKimatsu += km;
    }
    const mapped = BS_CODE_MAP[code];
    if (mapped && mapped.side === side) {
      addField(`${mapped.base}_kishu`, ki);
      addField(`${mapped.base}_kimatsu`, km);
    } else {
      extra[side].push({ name: nameOf(code), kishu: ki || undefined, kimatsu: km || undefined });
    }
  }

  // 追加科目は 7 行まで。超える時は 6 行 + 「その他」
  const mergedExtra: string[] = [];
  const fitRows = (rows: BalanceSheetExtraRow[]): BalanceSheetExtraRow[] => {
    if (rows.length <= BS_EXTRA_ROWS_MAX) return rows;
    const kept = rows.slice(0, BS_EXTRA_ROWS_MAX - 1);
    const rest = rows.slice(BS_EXTRA_ROWS_MAX - 1);
    mergedExtra.push(...rest.map((r) => r.name));
    const ki = rest.reduce((a, r) => a + (r.kishu ?? 0), 0);
    const km = rest.reduce((a, r) => a + (r.kimatsu ?? 0), 0);
    return [...kept, { name: "その他", kishu: ki || undefined, kimatsu: km || undefined }];
  };
  if (extra.asset.length > 0) bs.extra_assets = fitRows(extra.asset);
  if (extra.liability.length > 0) bs.extra_liabilities = fitRows(extra.liability);

  // 元入金 = 期首の資産 − 負債 (期首・期末とも同じ額)
  const motoire = assetKishu - liabilityKishu;
  const kashi = ownerDraw + Math.max(0, -capitalMoved);
  const kari = ownerInvestment + Math.max(0, capitalMoved);
  const aoiroMae = Math.round(opts.aoiroMae ?? ledgerProfit);
  addField("motoire_kishu", motoire);
  addField("motoire_kimatsu", motoire);
  addField("jigyonushi_kashi_kimatsu", Math.round(kashi));
  addField("jigyonushi_kari_kimatsu", Math.round(kari));
  addField("aoiro_mae_shotoku_kimatsu", aoiroMae);

  addField("shisan_goukei_kishu", assetKishu);
  addField("fusai_goukei_kishu", liabilityKishu + motoire);
  addField("shisan_goukei_kimatsu", assetKimatsu + Math.round(kashi));
  addField("fusai_goukei_kimatsu", liabilityKimatsu + Math.round(kari) + motoire + aoiroMae);

  const unplacedCodes = [...new Set([...unplacedKishu.keys(), ...unplacedKimatsu.keys()])].sort();
  const unplaced = unplacedCodes
    .map((code) => ({
      code,
      kishu: Math.round(unplacedKishu.get(code) ?? 0),
      kimatsu: Math.round(unplacedKimatsu.get(code) ?? 0),
    }))
    .filter((u) => u.kishu || u.kimatsu);

  return {
    bs,
    ledgerProfit: Math.round(ledgerProfit),
    aoiroMae,
    unplaced,
    openingJournalIds,
    capitalMovedInYear: Math.round(capitalMoved),
    mergedExtra,
    negatives,
  };
}

/** 仕訳全部から貸借対照表を作る (buildBalanceSheet の bs だけを返す) */
export function aggregateBalanceSheet(
  year: number,
  allJournals: JournalLike[],
  opts: { accounts?: AccountDirectory; aoiroMae?: number } = {},
): BalanceSheetData {
  return buildBalanceSheet(year, allJournals, opts).bs;
}

// ──────────────────────────────────────────────────────────
// 消費税 (RSH0010 / RSH0030) マッピング
// ──────────────────────────────────────────────────────────

/** 消費税の計算結果に足して渡すもの (集計 ConsumptionAggregate から取る) */
export interface ShohiMappingContext {
  /** 年分。課税期間は 1/1〜12/31 */
  year: number;
  /** 輸出などの免税売上 (ConsumptionAggregate.exportSales) */
  exportSales?: number;
  /** 非課税の売上 (ConsumptionAggregate.exemptSales) */
  exemptSales?: number;
}

const nonNegative = (n: number | undefined): number => Math.max(0, Math.round(n ?? 0));

/**
 * 消費税の計算結果 (computeConsumptionTax) → 申告書 第一表・第二表の、一般用・簡易課税用に共通の欄。
 *
 * 税率ごとの金額 (軽減 6.24% / 標準 7.8%) をそのまま移す。以前は標準税率 (7.8%) だけで計算し直していて、
 * 軽減税率の売上がある年は、消費税ページの金額と申告書の金額が合わなかった。
 *
 * 中間納付は、消費税ページで入れた額 (計算結果の interimNational・interimLocal) を ⑩㉑ に書き、
 * 納付税額 ⑪㉒・中間納付還付税額 ⑫㉓ を計算結果から移す。
 */
function shohiCommonFromResult(result: ConsumptionTaxResult, year: number): ShohiCommonData {
  if (result.unavailable) {
    throw new Error(`${year} 年分は「${result.methodName}」を使えないので、申告書を作れません。`);
  }
  const interim = result.interimNational > 0 || result.interimLocal > 0;
  return {
    kazei_from: `${year}-01-01`,
    kazei_to: `${year}-12-31`,
    // 課税標準額 (税率ごとに千円未満を切り捨てた合計) → 第一表 ①
    kazei_hyojun: result.taxBase.total,
    // 課税資産の譲渡等の対価の額 (税抜・切捨て前) → 第二表 ⑤⑥⑦
    taika_by_rate: { reduced: result.salesExcluded.reduced, standard: result.salesExcluded.standard },
    // 消費税額 → 第一表 ②・第二表 ⑪⑮⑯
    shohizei: result.salesTax.total,
    shohizei_by_rate: { reduced: result.salesTax.reduced, standard: result.salesTax.standard },
    // 控除対象仕入税額 → 第一表 ④ / 貸倒れに係る税額 → ⑥ (控除税額小計 ⑦ は ④ + ⑥)
    kojo_zeigaku: result.credit.total,
    kashidaore_zeigaku: result.badDebtTax.total > 0 ? result.badDebtTax.total : undefined,
    // 控除不足還付税額 (控除の方が多い時) → 第一表 ⑧⑰
    kojo_fusoku_kanpu: result.nationalRefund > 0 ? result.nationalRefund : undefined,
    // 差引税額 → 第一表 ⑨⑱
    sashihiki_zeigaku: result.nationalDue,
    // 中間納付税額 ⑩ / 納付税額 ⑪ (= ⑨ − ⑩) / 中間納付還付税額 ⑫ (= ⑩ − ⑨)
    chukan_nofu: interim ? result.interimNational : undefined,
    nofu_zeigaku: result.nationalPayable,
    chukan_kanpu: result.nationalInterimRefund > 0 ? result.nationalInterimRefund : undefined,
    chihou_kazei_hyojun: result.nationalDue,
    // 地方消費税 (譲渡割額) → 第一表 ⑲⑳ / 中間納付譲渡割額 ㉑ / 納付譲渡割額 ㉒ / 中間納付還付譲渡割額 ㉓
    jouto_wari_gaku: result.localDue,
    jouto_wari_kanpu: result.localRefund > 0 ? result.localRefund : undefined,
    chukan_jouto_wari: interim ? result.interimLocal : undefined,
    nofu_jouto_wari: result.localPayable,
    chukan_jouto_wari_kanpu: result.localInterimRefund > 0 ? result.localInterimRefund : undefined,
    // 消費税及び地方消費税の合計 (納付は正・還付は負) → 第一表 ㉖
    total_nofu: result.total,
  };
}

const rateAmounts = (a: { reduced: number; standard: number }) => ({ reduced: a.reduced, standard: a.standard });

/** 付表 1-3 / 付表 4-3 (税率別消費税額計算表) の金額。第一表と同じ計算結果から作る */
function rateTableFromResult(result: ConsumptionTaxResult): ShohiRateTableData {
  return {
    taxBase: rateAmounts(result.taxBase),
    taika: rateAmounts(result.salesExcluded),
    salesTax: rateAmounts(result.salesTax),
    credit: rateAmounts(result.credit),
    badDebtTax: result.badDebtTax.total > 0 ? rateAmounts(result.badDebtTax) : undefined,
    refund: result.nationalRefund > 0 ? result.nationalRefund : undefined,
    due: result.nationalDue,
    localRefund: result.localRefund > 0 ? result.localRefund : undefined,
    localDue: result.localDue,
  };
}

/**
 * 本則課税の計算結果 → 消費税の申告書 (一般用) + 付表 1-3・付表 2-3。
 */
export function consumptionResultToStandardData(
  result: ConsumptionTaxResult,
  c: ShohiMappingContext
): ConsumptionTaxStandardData {
  if (result.method !== "standard") {
    throw new Error("本則課税の計算結果ではありません (一般用の申告書は、本則課税の時だけ作れます)。");
  }
  // 課税売上割合の分子 (第一表 ⑮) = 課税売上 (税抜) + 免税売上 / 分母 (⑯) = 分子 + 非課税売上
  const kazeiShisan = result.salesExcluded.total + nonNegative(c.exportSales);
  const fuhyo23: ShohiPurchaseTableData = {
    salesExcluded: rateAmounts(result.salesExcluded),
    exportSales: nonNegative(c.exportSales),
    exemptSales: nonNegative(c.exemptSales),
    purchasesIncluded: rateAmounts(result.purchases.included),
    purchasesTax: rateAmounts(result.purchases.tax),
    transitionalIncluded: rateAmounts(result.transitional.included),
    transitionalTax: rateAmounts(result.transitional.tax),
    purchaseTaxTotal: rateAmounts(result.purchaseTaxTotal),
    fullCredit: result.fullCredit,
    credit: rateAmounts(result.credit),
  };
  return {
    ...shohiCommonFromResult(result, c.year),
    // 控除税額の計算方法 (参考事項)。全額控除か、一括比例配分方式
    // (個別対応方式は、このアプリでは計算していない)
    kojo_keisan_hoho: result.fullCredit ? "zengaku" : "ikkatsu",
    kazei_shisan_taika: kazeiShisan,
    shisan_taika: kazeiShisan + nonNegative(c.exemptSales),
    fuhyo13: rateTableFromResult(result),
    fuhyo23,
  };
}

/**
 * 2 割特例の計算結果 → 消費税の申告書 (一般用) + 付表 6。
 *
 * 3 割特例 (2027・2028 年分) は、申告書・付表の様式がまだ e-Tax の XML スキーマに無いので作らない。
 */
export function consumptionResultToSpecialData(
  result: ConsumptionTaxResult,
  c: ShohiMappingContext
): ConsumptionTaxStandardData {
  if (result.method !== "special") {
    throw new Error("2 割特例の計算結果ではありません。");
  }
  const rule = specialRuleFor(c.year);
  if (!rule || rule.name !== "2割特例") {
    throw new Error(
      rule
        ? `${c.year} 年分の${rule.name}の申告書は、まだ e-Tax の様式 (XML スキーマ) が公開されていないので作れません。`
        : `${c.year} 年分は 2 割特例を使えません。`,
    );
  }
  return {
    ...shohiCommonFromResult(result, c.year),
    // 2 割特例は、課税売上割合 (第一表 ⑮⑯) を書かない
    kojo_keisan_hoho: "niwari",
    fuhyo6: {
      taika: rateAmounts(result.salesExcluded),
      taxBase: rateAmounts(result.taxBase),
      salesTax: rateAmounts(result.salesTax),
      credit: rateAmounts(result.credit),
      badDebtTax: result.badDebtTax.total > 0 ? rateAmounts(result.badDebtTax) : undefined,
    },
  };
}

/** 売上割合 (%) の 10 倍 → "75.3" (書式は ZZZ.Z) */
function ratioText(tenths: number): string {
  const v = Math.min(1000, Math.max(0, Math.floor(tenths)));
  return `${Math.floor(v / 10)}.${v % 10}`;
}

/**
 * 簡易課税の計算結果 → 消費税の申告書 (簡易課税用)。
 *
 * 売上のある事業区分が 2 つ以上の時 (result.simplified) は、付表 5-3 の「3」(事業区分ごとの売上・消費税額) と
 * 二面 (原則計算・特例計算・選んだ計算) を書き、第一表の参考事項に区分ごとの課税売上高・売上割合・特例計算の有無を書く。
 *
 * @param c.jigyoKubun 主な事業区分 (第 1 種〜第 6 種)。1 種類の事業の時は、計算に使った区分 (result.businessKubun) を優先する
 */
export function consumptionResultToSimplifiedData(
  result: ConsumptionTaxResult,
  c: ShohiMappingContext & { jigyoKubun: MinashiJigyoKubun }
): ConsumptionTaxSimplifiedData {
  if (result.method !== "simplified") {
    throw new Error("簡易課税の計算結果ではありません (簡易課税用の申告書は、簡易課税の時だけ作れます)。");
  }
  const multi = result.simplified;
  const single = multi?.options.find((o) => o.kind === "single");
  return {
    ...shohiCommonFromResult(result, c.year),
    jigyo_kubun: result.businessKubun ?? c.jigyoKubun,
    jigyo_uriage: multi
      ? multi.rows.map((r) => ({ kubun: r.kubun, sales: r.sales.total, ratio: ratioText(r.ratioTenths) }))
      : [{ kubun: result.businessKubun ?? c.jigyoKubun, sales: result.salesExcluded.total, ratio: "100.0" }],
    tokurei_keisan: multi ? multi.chosen.kind !== "principle" : undefined,
    // この課税期間の課税売上高 (第一表 ⑮) = 課税売上 (税抜) + 免税売上
    kazei_uriage: result.salesExcluded.total + nonNegative(c.exportSales),
    fuhyo43: rateTableFromResult(result),
    // 付表 5-3: 1 種類の事業の専業者は ⑤ (基礎となる消費税額 × みなし仕入率)、2 種類以上の事業は ⑥〜㊲
    fuhyo53: {
      salesTax: rateAmounts(result.salesTax),
      credit: rateAmounts(result.credit),
      multi: multi
        ? {
            salesTotal: rateAmounts(multi.salesTotal),
            taxTotal: rateAmounts(multi.taxTotal),
            rows: multi.rows.map((r) => ({
              kubun: r.kubun,
              sales: rateAmounts(r.sales),
              ratio: ratioText(r.ratioTenths),
              tax: rateAmounts(r.tax),
            })),
            principle: rateAmounts(multi.options.find((o) => o.kind === "principle")!.credit),
            single: single ? { kubun: single.kubuns[0], credit: rateAmounts(single.credit) } : undefined,
            pairs: multi.options
              .filter((o) => o.kind === "pair")
              .map((o) => ({ kubuns: [o.kubuns[0], o.kubuns[1]], credit: rateAmounts(o.credit) })),
          }
        : undefined,
    },
  };
}
