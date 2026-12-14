/**
 * 固定資産 (車・パソコンなど) の登録・直す・償却の仕訳化。固定資産台帳ページの処理を切り出したもの。
 *
 * 車を買った時の流れ:
 *   1. 買った時の支払いを仕訳にする (借方 車両運搬具 / 貸方 普通預金)。明細取込の「仕訳」で科目を選ぶか、仕訳帳で入れる。
 *      台帳に登録しただけでは仕訳はできない。経費の科目で仕訳すると、代金が全額その年の経費になる (償却とも二重)
 *   2. 台帳に登録する (耐用年数・事業で使う割合)。買った時の仕訳と結び付けておくと、消費税の計算で
 *      事業で使う割合の分だけを課税仕入に数える (consumption-tax.ts)
 *   3. 補助金 (CEV など) を受けたら、台帳の「補助金」に入れる。取得価額からその額を引いた額を基に償却する
 *      (所得税法 42 条。補助金は収入にならない代わりに、その分は経費にもならない)。
 *      入金は 借方 普通預金 (個人の口座なら事業主貸) / 貸方 車両運搬具 で、帳簿の資産の額も減らす
 *   4. 年末に「N年分を仕訳化」で、その年の償却費を 12/31 付で仕訳にする
 *      (借方 減価償却費 (事業分) + 事業主貸 (家事分) / 貸方 資産の科目)。
 *      仕訳化した後で取得価額・補助金・割合を直した時は、その年の償却の仕訳を作り直す
 *   5. 売った・下取りに出した・廃車にした・ローン会社に返した時は「手放す」(disposeFixedAsset)。手放した月までの償却と、
 *      帳簿から外す仕訳を、手放した日付で作る。売った時の損益は事業の所得ではなく譲渡所得 (総合課税) なので、
 *      事業主借・事業主貸で受け、事業で使う割合の分を確定申告の「総合譲渡」に入れる (transferPartsOf)
 *
 * 残価設定ローン (最終回の支払いを据え置くローン) で買った車:
 *   - 買った時: 取得価額は車の代金の全額。口座から出たのが頭金だけなら、残りを「ローンで払った額」(長期借入金) にする
 *     (明細取込の「仕訳」)。据え置いた額 (残価) も、ローンの額に入っている
 *   - 毎月の返済: 明細取込で「長期借入金」を選び、利息を分ける
 *   - 最終回: 乗り続ける (据え置いた額を払う・ローンを組み直す) なら、台帳はそのまま (払った額は長期借入金の返済)。
 *     乗り換える (下取り) なら「売った」で、代金をローンの返済に充てる。返すなら「ローン会社・販売店に返した」(return):
 *     車を渡して、据え置いた額の支払いに充てる = 車をその額で譲渡したことになる (代物弁済)。査定が据え置いた額に
 *     届かず精算金を払った時は、その分だけ安く譲渡したものとして扱う (譲渡価額 = 据え置いた額 − 精算金)
 *
 * 10 万円以上 20 万円未満の物は「一括償却資産」(3 年で均等)、青色申告で 30 万円未満 (2026-04-01 以後に取得した物は
 * 40 万円未満) の物は「少額減価償却資産の特例」(取得した年に全額。年 300 万円まで) を選べる (expense_rule)。
 */
import { db } from "@/lib/localDb";
import { getAccountByCode } from "@/lib/accounts";
import {
  straightLineYear,
  bookValueAtYearEnd,
  bookValueAtDisposal,
  depreciableCost,
  disposalYearMonth,
  nonBusinessDepreciation,
  DISPOSAL_KIND_SHORT,
  isTransferKind,
  type DisposalKind,
} from "@/lib/depreciation";
import { todayLocal } from "@/lib/date-utils";
import { PRIVATE_PART_SUFFIX, type TransferPart } from "@/lib/income-tax-return";

export { subsidyOf, depreciableCost, DISPOSAL_KIND_SHORT, disposalKindOf, isTransferKind } from "@/lib/depreciation";
export type { DisposalKind } from "@/lib/depreciation";
import { createJournal, type JournalLineDraft } from "@/lib/journal-save";
import type { FixedAsset, FixedAssetDepreciation } from "@/types";

const yenInt = (v: number | null | undefined) => Math.max(0, Math.round(Number(v) || 0));

/** 固定資産の科目 (台帳に載せる科目) */
export const ASSET_ACCOUNT_CODES = ["160", "161", "162", "163", "164", "165"] as const;

/** 償却する資産の科目 (土地 164 は償却しない) */
const DEPRECIABLE_ACCOUNT_CODES: ReadonlySet<string> = new Set(["160", "161", "162", "163", "165"]);

export function isFixedAssetAccount(code: string | null | undefined): boolean {
  return !!code && (ASSET_ACCOUNT_CODES as readonly string[]).includes(code);
}

/**
 * 固定資産を買った時の仕訳の税区分。土地は非課税、それ以外 (建物・車・備品・ソフトウェア) は課税仕入。
 * 科目の既定 (資産は「対象外」) のままだと、本則課税で車の消費税が控除されない。
 */
export function purchaseTaxCodeForAssetAccount(code: string): string {
  if (code === "164") return "EXM";
  return DEPRECIABLE_ACCOUNT_CODES.has(code) ? "P10" : "OUT";
}


/** 耐用年数の目安 (国税庁「主な減価償却資産の耐用年数表」の新品の値) */
export interface UsefulLifePreset {
  label: string;
  accountCode: string;
  years: number;
}

export const USEFUL_LIFE_PRESETS: readonly UsefulLifePreset[] = [
  { label: "自動車 (普通車)", accountCode: "162", years: 6 },
  { label: "自動車 (軽自動車)", accountCode: "162", years: 4 },
  { label: "二輪車 (オートバイ)", accountCode: "162", years: 3 },
  { label: "自転車", accountCode: "162", years: 2 },
  { label: "パソコン (サーバー用以外)", accountCode: "163", years: 4 },
  { label: "サーバー", accountCode: "163", years: 5 },
  { label: "カメラ", accountCode: "163", years: 5 },
  { label: "複写機", accountCode: "163", years: 5 },
  { label: "事務机・いす (金属製)", accountCode: "163", years: 15 },
  { label: "事務机・いす (金属製以外)", accountCode: "163", years: 8 },
  { label: "ソフトウェア (自分で使うもの)", accountCode: "165", years: 5 },
];

/**
 * 中古の資産の耐用年数 (簡便法)。
 *   法定耐用年数を全部過ぎたもの: 法定耐用年数 × 20%
 *   一部を過ぎたもの: (法定耐用年数 − 経過年数) + 経過年数 × 20%
 * 1 年未満の端数は切り捨て、2 年に満たない時は 2 年。経過年数は月単位で数える。
 */
export function usedAssetUsefulLife(legalYears: number, elapsedMonths: number): number {
  const legal = Math.max(0, Math.round(legalYears)) * 12;
  const elapsed = Math.max(0, Math.round(elapsedMonths));
  // 月の 20% は整数で計算する (浮動小数で 1 か月ずれないように)
  const months = elapsed >= legal ? Math.floor((legal * 20) / 100) : legal - elapsed + Math.floor((elapsed * 20) / 100);
  return Math.max(2, Math.floor(months / 12));
}

// ---------------------------------------------------------------------------
// 償却の仕訳化
// ---------------------------------------------------------------------------

export interface DepreciationPlan {
  asset: FixedAsset;
  /** その年の償却費 (事業按分前) */
  depreciation: number;
  /** 経費にする分 (事業で使う割合) */
  business: number;
  /** 事業主貸にする分 (家事で使う割合) */
  privatePart: number;
  /** 年末の帳簿価額 */
  bookValue: number;
}

/** 事業で使う割合 (0〜100 の整数) */
export function businessRatioOf(asset: Pick<FixedAsset, "business_ratio">): number {
  return Math.min(100, Math.max(0, Math.round(Number(asset.business_ratio ?? 100))));
}

/** その年の償却の内訳 (純関数)。手放した年の bookValue は、手放した時の帳簿価額 */
export function depreciationPlan(asset: FixedAsset, year: number): DepreciationPlan {
  const depreciation = straightLineYear(asset, year);
  const ratio = businessRatioOf(asset);
  const business = Math.floor((depreciation * ratio) / 100);
  const disposal = disposalYearMonth(asset);
  return {
    asset,
    depreciation,
    business,
    privatePart: depreciation - business,
    bookValue: disposal && disposal.year === year ? (bookValueAtDisposal(asset) ?? 0) : bookValueAtYearEnd(asset, year),
  };
}

/** 台帳と帳簿の、資産の科目ごとの年末の残高 */
export interface LedgerBooksMismatch {
  code: string;
  name: string;
  /** 台帳の年末の残り (補助金・償却を差し引いた額) の合計 */
  ledger: number;
  /** 帳簿 (仕訳) の年末の残高 */
  books: number;
}

/**
 * 資産の科目ごとに、台帳の年末の残りと帳簿の残高を比べる (純関数)。
 * 買った時の仕訳・補助金の仕訳・償却の仕訳のどれかが足りない (または二重) と合わない。
 * 台帳に載っていない科目でも、帳簿に残高があれば出す (台帳への登録漏れ)。
 *
 * postedThisYear を渡すと、その年の償却をまだ仕訳化していない資産は「その年の償却の前」の額で比べる
 * (年の途中の台帳の画面で、年末の仕訳化を待たずに買った時・補助金の仕訳の漏れを見つけるため)。
 * 申告の時は渡さない (その年の償却の仕訳化の漏れも見つける)
 */
export function compareLedgerWithBooks(
  assets: FixedAsset[],
  lines: Array<{ date: string; account_code: string; debit_amount: number; credit_amount: number }>,
  year: number,
  postedThisYear?: ReadonlySet<string>,
): LedgerBooksMismatch[] {
  const end = `${year}-12-31`;
  const ledger = new Map<string, number>();
  for (const a of assets) {
    // 手放した資産は、手放した年の末から 0 (bookValueAtYearEnd)。前の年までは持っていた額で比べる
    if (!a.acquisition_date || a.acquisition_date > end) continue;
    const value =
      postedThisYear && !postedThisYear.has(a.id) ? bookValueAtYearEnd(a, year - 1) : bookValueAtYearEnd(a, year);
    ledger.set(a.asset_account_code, (ledger.get(a.asset_account_code) ?? 0) + value);
  }
  const books = new Map<string, number>();
  for (const l of lines) {
    if (!isFixedAssetAccount(l.account_code) || l.date > end) continue;
    books.set(
      l.account_code,
      (books.get(l.account_code) ?? 0) + Math.round(Number(l.debit_amount) || 0) - Math.round(Number(l.credit_amount) || 0),
    );
  }
  const codes = [...new Set([...ledger.keys(), ...books.keys()])].sort();
  return codes
    .map((code) => ({
      code,
      name: getAccountByCode(code)?.name ?? code,
      ledger: ledger.get(code) ?? 0,
      books: books.get(code) ?? 0,
    }))
    .filter((m) => m.ledger !== m.books);
}

/** 補助金を受けた日が、取得した年の翌年以後の資産 (台帳は取得した年から補助金を差し引いて償却している) */
export function subsidyReceivedLater(a: Pick<FixedAsset, "subsidy_amount" | "subsidy_received_on" | "acquisition_date">): boolean {
  if (!(Number(a.subsidy_amount) > 0) || !a.subsidy_received_on) return false;
  return a.subsidy_received_on.slice(0, 4) > a.acquisition_date.slice(0, 4);
}

/** 仕訳化した後で台帳を直したなどで、仕訳化した償却費が台帳の計算と違う年 */
export interface StalePosting {
  record: FixedAssetDepreciation;
  /** 台帳のいまの計算 */
  expected: number;
}

export function findStalePostings(asset: FixedAsset, records: FixedAssetDepreciation[]): StalePosting[] {
  return records
    .filter((r) => r.fixed_asset_id === asset.id)
    .map((record) => ({ record, expected: straightLineYear(asset, record.fiscal_year) }))
    .filter((s) => s.expected !== Number(s.record.depreciation_amount))
    .sort((a, b) => a.record.fiscal_year - b.record.fiscal_year);
}

/** 償却の仕訳の日付: 手放した年は手放した日、それ以外は 12/31 */
function depreciationDate(asset: FixedAsset, year: number): string {
  const disposal = disposalYearMonth(asset);
  return disposal && disposal.year === year && asset.disposed_at ? asset.disposed_at : `${year}-12-31`;
}

async function insertDepreciationJournal(plan: DepreciationPlan, year: number): Promise<string> {
  const a = plan.asset;
  const assetName = getAccountByCode(a.asset_account_code)?.name ?? a.asset_account_code;
  const lines = [
    { account_code: "611", account_name: "減価償却費", debit_amount: plan.business, credit_amount: 0 },
    { account_code: "190", account_name: "事業主貸", debit_amount: plan.privatePart, credit_amount: 0 },
    { account_code: a.asset_account_code, account_name: assetName, debit_amount: 0, credit_amount: plan.depreciation },
  ]
    .filter((l) => l.debit_amount > 0 || l.credit_amount > 0)
    .map((l) => ({ ...l, tax_code: null, tax_amount: 0, partner_id: null, memo: null }));
  const journalId = await createJournal({
    date: depreciationDate(a, year),
    description: `減価償却費 ${a.name} (${year}年分${a.expense_rule === "small_business" ? "・措法28の2" : a.expense_rule === "lump_sum" ? "・一括償却資産" : ""})`,
    lines,
    is_adjustment: true,
  });
  const { error } = await db.from("fixed_asset_depreciations").insert({
    id: crypto.randomUUID(),
    fixed_asset_id: a.id,
    fiscal_year: year,
    depreciation_amount: plan.depreciation,
    book_value_after: plan.bookValue,
    posted_journal_id: journalId,
  });
  if (error) {
    // 記録できなかった仕訳を残すと、もう一度押した時に二重になる
    await db.from("journals").delete().eq("id", journalId);
    throw error;
  }
  return journalId;
}

/**
 * その年の償却費を 12/31 付で仕訳にする。仕訳化済みの資産は飛ばす (二重に作らない)。
 * 戻り値は仕訳にした資産の内訳。
 */
export async function postDepreciation(year: number, assets: FixedAsset[]): Promise<DepreciationPlan[]> {
  const { data, error } = await db.from("fixed_asset_depreciations").select("fixed_asset_id").eq("fiscal_year", year);
  if (error) throw error;
  const done = new Set(((data as { fixed_asset_id: string }[] | null) ?? []).map((d) => d.fixed_asset_id));
  // 持っている資産と、その年に手放した資産 (手放した月までの分。ふつうは手放した時に仕訳化済み)。
  // 一括償却資産は、手放しても 3 年間は続ける
  const plans = assets
    .filter((a) => {
      if (done.has(a.id)) return false;
      if (a.status === "active" || a.expense_rule === "lump_sum") return true;
      return disposalYearMonth(a)?.year === year;
    })
    .map((a) => depreciationPlan(a, year))
    .filter((p) => p.depreciation > 0);
  const posted: DepreciationPlan[] = [];
  for (const p of plans) {
    await insertDepreciationJournal(p, year);
    posted.push(p);
  }
  return posted;
}

/**
 * 仕訳化した償却を、台帳のいまの内容で作り直す (古い仕訳と記録を消して作る)。
 * 新しい仕訳を先に作ってから古い方を消すので、途中で失敗しても償却の仕訳が無くなることはない。
 */
export async function repostDepreciation(asset: FixedAsset, year: number): Promise<DepreciationPlan | null> {
  const { data, error } = await db
    .from("fixed_asset_depreciations")
    .select("*")
    .eq("fixed_asset_id", asset.id)
    .eq("fiscal_year", year);
  if (error) throw error;
  const old = (data as FixedAssetDepreciation[] | null) ?? [];
  const plan = depreciationPlan(asset, year);
  let created: string | null = null;
  if (plan.depreciation > 0) created = await insertDepreciationJournal(plan, year);
  try {
    for (const r of old) {
      const { error: delRecError } = await db.from("fixed_asset_depreciations").delete().eq("id", r.id);
      if (delRecError) throw delRecError;
      if (r.posted_journal_id) {
        const { error: delJournalError } = await db.from("journals").delete().eq("id", r.posted_journal_id);
        if (delJournalError) throw delJournalError;
      }
    }
  } catch (e) {
    if (created) {
      await db.from("fixed_asset_depreciations").delete().eq("posted_journal_id", created);
      await db.from("journals").delete().eq("id", created);
    }
    throw e;
  }
  return plan.depreciation > 0 ? plan : null;
}

// ---------------------------------------------------------------------------
// 登録・直す
// ---------------------------------------------------------------------------

export interface FixedAssetInput {
  name: string;
  asset_account_code: string;
  acquisition_date: string;
  acquisition_cost: number;
  useful_life_years: number | null;
  depreciation_method: "straight_line" | "none";
  business_ratio: number;
  residual_value?: number;
  subsidy_amount?: number;
  subsidy_name?: string | null;
  subsidy_grantor?: string | null;
  subsidy_received_on?: string | null;
  /** 国庫補助金等を交付した者の区分: 1 国 / 2 地方公共団体 / 3 その他 */
  subsidy_grantor_kind?: 1 | 2 | 3 | null;
  /** 国庫補助金等の返還を要しないことが確定した日 */
  subsidy_fixed_on?: string | null;
  purchase_journal_id?: string | null;
  /** 償却のしかたの特例 (一括償却資産・少額減価償却資産の特例)。null = 定額法 */
  expense_rule?: "lump_sum" | "small_business" | null;
}

/** 一括償却資産にできる取得価額の上限 (未満) */
export const LUMP_SUM_LIMIT = 200_000;
/** 1 年に少額減価償却資産の特例で経費にできる取得価額の合計の上限 */
export const SMALL_BUSINESS_ANNUAL_CAP = 3_000_000;

/**
 * 少額減価償却資産の特例 (措法 28 条の 2) にできる取得価額の上限 (未満)。
 * 令和 8 年度改正で、2026-04-01 以後に取得した物は 40 万円未満 (それより前は 30 万円未満)
 */
export function smallBusinessLimit(acquisitionDate: string): number {
  return acquisitionDate >= "2026-04-01" ? 400_000 : 300_000;
}

export const EXPENSE_RULE_LABEL: Record<"lump_sum" | "small_business", string> = {
  lump_sum: "一括償却資産 (3 年で均等)",
  small_business: "少額減価償却資産の特例 (取得した年に全額)",
};

/** 入力の誤り (null = 問題なし)。画面と保存の両方で使う */
export function fixedAssetInputProblem(input: FixedAssetInput): string | null {
  if (!input.name.trim()) return "資産の名前を入れてください";
  if (!isFixedAssetAccount(input.asset_account_code)) return "固定資産の科目を選んでください";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.acquisition_date)) return "取得日を YYYY-MM-DD で入れてください";
  const cost = Math.round(Number(input.acquisition_cost) || 0);
  if (cost <= 0) return "取得価額を入れてください";
  // 一括償却資産・少額減価償却資産の特例は、耐用年数を使わない
  if (input.depreciation_method === "straight_line" && !input.expense_rule) {
    const years = Math.round(Number(input.useful_life_years) || 0);
    if (years < 2 || years > 100) return "耐用年数は 2〜100 年で入れてください";
  }
  const ratio = Math.round(Number(input.business_ratio));
  if (!(ratio >= 0 && ratio <= 100)) return "事業で使う割合は 0〜100% で入れてください";
  const subsidy = Math.round(Number(input.subsidy_amount) || 0);
  if (subsidy < 0) return "補助金の額がマイナスです";
  if (subsidy > cost) return "補助金の額が取得価額を超えています";
  if (subsidy > 0 && input.subsidy_received_on && !/^\d{4}-\d{2}-\d{2}$/.test(input.subsidy_received_on)) {
    return "補助金を受けた日を YYYY-MM-DD で入れてください";
  }
  if (subsidy > 0 && input.subsidy_fixed_on && !/^\d{4}-\d{2}-\d{2}$/.test(input.subsidy_fixed_on)) {
    return "補助金の返還が要らないと決まった日を YYYY-MM-DD で入れてください";
  }
  if (input.expense_rule) {
    if (!DEPRECIABLE_ACCOUNT_CODES.has(input.asset_account_code)) return "土地は一括償却・少額特例にできません";
    // 取得価額の判定は、補助金を差し引いた後の額 (所得税法 42 条 5 項で、その額が取得価額になる)
    const base = cost - Math.max(0, subsidy);
    if (input.expense_rule === "lump_sum" && base >= LUMP_SUM_LIMIT) {
      return `一括償却資産にできるのは、取得価額が ${LUMP_SUM_LIMIT.toLocaleString("ja-JP")} 円未満の物です`;
    }
    const limit = smallBusinessLimit(input.acquisition_date);
    if (input.expense_rule === "small_business" && base >= limit) {
      return `少額減価償却資産の特例にできるのは、取得価額が ${limit.toLocaleString("ja-JP")} 円未満の物です (${input.acquisition_date < "2026-04-01" ? "2026 年 3 月までに取得した物" : "2026 年 4 月以後に取得した物"})`;
    }
  }
  return null;
}

/**
 * その年に少額減価償却資産の特例で経費にした取得価額の合計と、上限 (300 万円) を超えた額。
 * 超えた分は特例を使えない (通常の償却にする資産を選び直してもらう)
 */
export function smallBusinessTotal(assets: FixedAsset[], year: number): { total: number; over: number } {
  const total = assets
    .filter((a) => a.expense_rule === "small_business" && Number(a.acquisition_date.slice(0, 4)) === year)
    .reduce((sum, a) => sum + depreciableCost(a), 0);
  return { total, over: Math.max(0, total - SMALL_BUSINESS_ANNUAL_CAP) };
}

function toRow(input: FixedAssetInput) {
  const subsidy = Math.max(0, Math.round(Number(input.subsidy_amount) || 0));
  return {
    name: input.name.trim(),
    asset_account_code: input.asset_account_code,
    acquisition_date: input.acquisition_date,
    acquisition_cost: Math.round(Number(input.acquisition_cost) || 0),
    useful_life_years:
      input.depreciation_method === "none" ? null : Math.round(Number(input.useful_life_years) || 0) || null,
    depreciation_method: input.depreciation_method,
    business_ratio: Math.round(Number(input.business_ratio)),
    residual_value: Math.max(0, Math.round(Number(input.residual_value) || 0)),
    subsidy_amount: subsidy,
    subsidy_name: subsidy > 0 ? (input.subsidy_name ?? "").trim() || null : null,
    subsidy_grantor: subsidy > 0 ? (input.subsidy_grantor ?? "").trim() || null : null,
    subsidy_received_on: subsidy > 0 ? input.subsidy_received_on || null : null,
    subsidy_grantor_kind:
      subsidy > 0 && [1, 2, 3].includes(Number(input.subsidy_grantor_kind)) ? Number(input.subsidy_grantor_kind) : null,
    subsidy_fixed_on: subsidy > 0 ? input.subsidy_fixed_on || null : null,
    purchase_journal_id: input.purchase_journal_id ?? null,
    expense_rule: input.expense_rule ?? null,
  };
}

export async function createFixedAsset(input: FixedAssetInput): Promise<string> {
  const problem = fixedAssetInputProblem(input);
  if (problem) throw new Error(problem);
  const id = crypto.randomUUID();
  const { error } = await db.from("fixed_assets").insert({ id, ...toRow(input) });
  if (error) throw error;
  return id;
}

export async function updateFixedAsset(id: string, input: FixedAssetInput): Promise<void> {
  const problem = fixedAssetInputProblem(input);
  if (problem) throw new Error(problem);
  const { error } = await db.from("fixed_assets").update(toRow(input)).eq("id", id);
  if (error) throw error;
}

/** 台帳の資産を、買った時の仕訳に結び付ける (null で外す) */
export async function linkPurchaseJournal(assetId: string, journalId: string | null): Promise<void> {
  const { error } = await db.from("fixed_assets").update({ purchase_journal_id: journalId }).eq("id", assetId);
  if (error) throw error;
}

/** 補助金の入金の仕訳 (借方 普通預金 or 事業主貸 / 貸方 資産の科目) を作る */
export async function createSubsidyJournal(
  asset: Pick<FixedAsset, "name" | "asset_account_code">,
  opts: { amount: number; date: string; depositTo: "110" | "190"; subsidyName?: string | null },
): Promise<string> {
  const amount = Math.round(Number(opts.amount) || 0);
  if (amount <= 0) throw new Error("補助金の額を入れてください");
  const assetName = getAccountByCode(asset.asset_account_code)?.name ?? asset.asset_account_code;
  const depositName = opts.depositTo === "110" ? "普通預金" : "事業主貸";
  return createJournal({
    date: opts.date,
    description: `${(opts.subsidyName ?? "").trim() || "補助金"} (${asset.name} の取得価額から差し引く)`,
    lines: [
      {
        account_code: opts.depositTo,
        account_name: depositName,
        debit_amount: amount,
        credit_amount: 0,
        tax_code: "OUT",
        tax_amount: 0,
        partner_id: null,
        memo: null,
      },
      // 補助金は不課税。買った時の課税仕入は減らさない (補助金を受けても、払った消費税の額は変わらない)
      {
        account_code: asset.asset_account_code,
        account_name: assetName,
        debit_amount: 0,
        credit_amount: amount,
        tax_code: "OUT",
        tax_amount: 0,
        partner_id: null,
        memo: null,
      },
    ],
  });
}

// ---------------------------------------------------------------------------
// 手放す (売った・下取りに出した・廃車にした)
// ---------------------------------------------------------------------------

export const DISPOSAL_KIND_LABEL: Record<DisposalKind, string> = {
  sale: "売った",
  trade_in: "下取りに出した",
  return: "ローン会社・販売店に返した (残価設定ローン)",
  scrap: "廃車にした・捨てた (除却)",
};


/** 売った代金を受け取った所 (241 = 受け取らずに、ローンの残りの返済に充てた) */
export type DisposalReceiveTo = "110" | "100" | "190" | "241";

export const DISPOSAL_RECEIVE_LABEL: Record<DisposalReceiveTo, string> = {
  "110": "事業用の口座 (普通預金)",
  "100": "現金",
  "190": "個人の口座 (事業主貸)",
  "241": "ローンの残りの返済に充てた (長期借入金)",
};

/** 残価設定ローンで返した時の、精算金の払い方 */
export type SettlementPaidFrom = "110" | "100" | "personal";

export const SETTLEMENT_PAID_LABEL: Record<SettlementPaidFrom, string> = {
  "110": "事業用の口座から払った",
  "100": "現金で払った",
  personal: "個人のお金で払った",
};

/** ローン (車などを買った時の借入金) の科目 */
export const ASSET_LOAN_ACCOUNT = { code: "241", name: "長期借入金" } as const;

/** 売るためにかかった費用 (譲渡費用) の払い方 */
export type DisposalCostPaidFrom = "deducted" | "110" | "100" | "personal";

export const DISPOSAL_COST_PAID_LABEL: Record<DisposalCostPaidFrom, string> = {
  deducted: "代金から差し引かれた",
  "110": "事業用の口座から払った",
  "100": "現金で払った",
  personal: "個人のお金で払った",
};

export interface DisposalInput {
  kind: DisposalKind;
  /** 手放した日 (YYYY-MM-DD) */
  date: string;
  /**
   * 売った額・下取りの額 (税込・家事の分も含む全体。手数料などを差し引かれる前の額)。
   * 廃車は使わない。返した時 (return) は residual と settlement から求めるので使わない
   */
  price: number;
  /** 返した時: 据え置いた額 (残価設定ローンの最終回の支払額。返すことで払わずに済んだ額) */
  residual?: number;
  /** 返した時: 査定が据え置いた額に届かず (走行距離の超過・キズなど)、追加で払った精算金。無ければ 0 */
  settlement?: number;
  /** 精算金の払い方 (省略時は事業用の口座) */
  settlementPaidFrom?: SettlementPaidFrom;
  /** 売った代金を受け取った所 (下取りは未収入金) */
  receiveTo?: DisposalReceiveTo;
  /**
   * 売るためにかかった費用 (譲渡費用。仲介手数料・出品の手数料・名義変更の代行料・陸送費など。税込・全体)。
   * 事業の経費ではなく、譲渡所得から差し引く。廃車は使わない
   */
  cost?: number;
  /** 譲渡費用の払い方 (省略時は「代金から差し引かれた」) */
  costPaidFrom?: DisposalCostPaidFrom;
  /**
   * 家事で使っていた割合の分も譲渡所得に入れる。通勤・買い物など生活に通常必要な範囲で使っていた分は
   * 非課税 (所得税法 9 条 1 項 9 号) なので false のまま。レジャーなどにも使っていた時だけ true
   */
  privateTaxable?: boolean;
  /** 売った相手・下取りに出した店の名前 (譲渡所得の内訳書に書く) */
  buyer?: string;
}

/** 下取りの代金 (次の資産を買った時に、代金の一部として使う) */
export const TRADE_IN_RECEIVABLE = { code: "122", name: "未収入金" } as const;
/** 廃車・除却で、帳簿に残っていた額のうち事業の分 */
export const DISPOSAL_LOSS_ACCOUNT = { code: "625", name: "固定資産除却損" } as const;

/** 土地・建物 (分離課税の譲渡所得。総合課税の譲渡所得に入れない) */
const SEPARATE_TAX_ACCOUNT_CODES: ReadonlySet<string> = new Set(["160", "161", "164"]);

export interface DisposalPlan {
  /** 手放した後の台帳の行 (状態・手放した日などを入れたもの) */
  after: FixedAsset;
  /** 手放した年の償却 (手放した月まで) */
  depreciation: DepreciationPlan;
  /** 手放した時の帳簿価額 (手放した年の償却の後) */
  bookValue: number;
  /** 帳簿から外す仕訳の行 (どの行も消費税は対象外。課税売上は消費税の計算で台帳から数える) */
  lines: JournalLineDraft[];
  /** 売った額 − 帳簿価額 (家事の分も含む全体。事業主借・事業主貸で受ける) */
  difference: number;
  /** 確定申告の総合課税の譲渡所得 (事業で使う割合の分)。廃車・土地・建物は null */
  transfer: TransferPart | null;
  /** 家事で使っていた割合の分の譲渡所得 (入れることにした時だけ) */
  privateTransfer: TransferPart | null;
  /** 譲渡費用 (税込・全体) */
  cost: number;
  /** 消費税の課税売上になる額 (事業で使う割合の分の代金・税込)。廃車・土地は 0 */
  taxableSale: number;
  /** 廃車の時に経費 (固定資産除却損) にする額 */
  disposalLoss: number;
  /** 返した時: 据え置いた額 (長期借入金から減らす額) と、追加で払った精算金 */
  residual: number;
  settlement: number;
}

/** 返した時の譲渡価額: 据え置いた額 − 精算金 (0 未満にはしない) */
export function returnPriceOf(input: Pick<DisposalInput, "residual" | "settlement">): number {
  return Math.max(0, yenInt(input.residual) - yenInt(input.settlement));
}

/** 手放す時の入力の誤り (null = 問題なし) */
export function disposalProblem(asset: FixedAsset, input: DisposalInput): string | null {
  if (asset.status && asset.status !== "active") return "この資産は手放し済みです";
  if (asset.expense_rule === "lump_sum") {
    return "一括償却資産は、手放しても 3 年間で経費にし続けます (台帳はこのまま)。売った代金は事業の収入 (雑収入・課税売上) として仕訳してください";
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.date)) return "手放した日を YYYY-MM-DD で入れてください";
  if (input.date < asset.acquisition_date) return "手放した日が取得日より前です";
  if (input.date > todayLocal()) return "手放した日が今日より後です";
  if (input.kind === "return") {
    const residual = Number(input.residual);
    if (!Number.isFinite(residual) || residual <= 0 || !Number.isInteger(residual)) {
      return "据え置いた額 (最終回の支払額) を 1 以上の整数で入れてください";
    }
    const settlement = Number(input.settlement ?? 0);
    if (!Number.isFinite(settlement) || settlement < 0 || !Number.isInteger(settlement)) {
      return "追加で払った精算金を 0 以上の整数で入れてください";
    }
    if (settlement > residual) {
      return "精算金が、据え置いた額より多くなっています (据え置いた額を超えて払った分は、車の代金ではありません。超えた分は、売るためにかかった費用に入れてください)";
    }
    const cost = Number(input.cost ?? 0);
    if (!Number.isFinite(cost) || cost < 0 || !Number.isInteger(cost)) return "返すためにかかった費用を 0 以上の整数で入れてください";
    if (cost > 0 && (input.costPaidFrom ?? "deducted") === "deducted") {
      return "返した時は受け取る代金が無いので、費用は「代金から差し引かれた」にできません (払い方を選んでください)";
    }
  } else if (input.kind !== "scrap") {
    const price = Number(input.price);
    if (!Number.isFinite(price) || price < 0 || !Number.isInteger(price)) return "売った額・下取りの額を 0 以上の整数で入れてください";
    const cost = Number(input.cost ?? 0);
    if (!Number.isFinite(cost) || cost < 0 || !Number.isInteger(cost)) return "売るためにかかった費用を 0 以上の整数で入れてください";
    if (cost > 0 && (input.costPaidFrom ?? "deducted") === "deducted" && cost > price) {
      return "代金から差し引かれた費用が、売った額より多くなっています (売った額は、差し引かれる前の額を入れます)";
    }
    if (input.kind === "trade_in" && input.receiveTo === "241") return "下取りの額は、次の資産を買う時の代金に充てます (ローンの返済には充てられません)";
  }
  return null;
}

/** 総合課税の譲渡所得で長期になるか: 取得した日から 5 年を超えて持っていた (所得税法 33 条 3 項) */
export function isLongTermTransfer(acquisitionDate: string, disposalDate: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(acquisitionDate);
  if (!m) return false;
  return disposalDate >= `${Number(m[1]) + 5}-${m[2]}-${m[3]}`;
}

function draftLine(code: string, name: string, debit: number, credit: number): JournalLineDraft {
  return {
    account_code: code,
    account_name: getAccountByCode(code)?.name ?? name,
    debit_amount: debit,
    credit_amount: credit,
    tax_code: "OUT",
    tax_amount: 0,
    partner_id: null,
    memo: null,
  };
}

/** 同じ科目・同じ側の行をまとめ、0 円の行を除く */
function mergeLines(lines: JournalLineDraft[]): JournalLineDraft[] {
  const out: JournalLineDraft[] = [];
  for (const l of lines) {
    if (l.debit_amount === 0 && l.credit_amount === 0) continue;
    const side = l.debit_amount > 0 ? "debit" : "credit";
    const same = out.find(
      (o) => o.account_code === l.account_code && (side === "debit" ? o.debit_amount > 0 : o.credit_amount > 0),
    );
    if (same) {
      same.debit_amount += l.debit_amount;
      same.credit_amount += l.credit_amount;
    } else {
      out.push({ ...l });
    }
  }
  return out;
}

/** 手放した資産のうち、総合課税の譲渡所得になるもの (売った・下取り・返した。土地・建物は分離課税なので除く) */
function isGeneralTransfer(asset: FixedAsset): asset is FixedAsset & { disposed_at: string } {
  if (!disposalYearMonth(asset) || !asset.disposed_at) return false;
  if (!isTransferKind(asset.disposal_kind)) return false;
  return !SEPARATE_TAX_ACCOUNT_CODES.has(asset.asset_account_code);
}

/** 手放した資産の、確定申告の総合課税の譲渡所得 (事業で使う割合の分)。持っている・廃車・土地建物は null */
export function transferPartOf(asset: FixedAsset): TransferPart | null {
  if (!isGeneralTransfer(asset)) return null;
  const ratio = businessRatioOf(asset);
  if (ratio === 0) return null;
  const price = yenInt(asset.disposal_price);
  const bookValue = bookValueAtDisposal(asset) ?? 0;
  const part: TransferPart = {
    name: asset.name,
    term: isLongTermTransfer(asset.acquisition_date, asset.disposed_at) ? "long" : "short",
    revenue: Math.floor((price * ratio) / 100),
    // 事業の分の取得費 = 手放した時の帳簿価額 (取得価額 − 補助金 − 償却の累計) のうち、事業で使う割合の分
    cost: Math.floor((bookValue * ratio) / 100),
    disposedAt: asset.disposed_at,
    acquiredAt: asset.acquisition_date,
    acquisitionCost: Math.floor((depreciableCost(asset) * ratio) / 100),
    assetKind: getAccountByCode(asset.asset_account_code)?.name ?? asset.asset_account_code,
  };
  const expense = Math.floor((yenInt(asset.disposal_cost) * ratio) / 100);
  if (expense > 0) part.expense = expense;
  const buyer = (asset.disposal_buyer ?? "").trim();
  if (buyer) part.buyer = buyer;
  return part;
}

/**
 * 家事で使っていた割合の分の譲渡所得 (入れることにした時だけ = disposal_private_taxable)。
 *
 * 通勤・買い物など生活に通常必要な動産の譲渡は非課税 (所得税法 9 条 1 項 9 号) で、損も無かったものとされる。
 * レジャーなど、生活に通常必要でない使い方をしていた資産は課税 (損は、ほかの譲渡益からだけ差し引ける)。
 * 取得費は「取得価額 − 減価の額」。減価の額は、耐用年数の 1.5 倍の年数の旧定額法で求める (nonBusinessDepreciation)
 */
export function privateTransferPartOf(asset: FixedAsset): TransferPart | null {
  if (!isGeneralTransfer(asset)) return null;
  if (!Boolean(Number(asset.disposal_private_taxable))) return null;
  const ratio = businessRatioOf(asset);
  if (ratio >= 100) return null;
  const price = yenInt(asset.disposal_price);
  const base = depreciableCost(asset);
  const acquisitionCost = base - Math.floor((base * ratio) / 100);
  // 耐用年数 × 1.5 が表に無い時 (50 年超) は減価の額を求められないので、取得価額のままにしない (取得費を大きく見せない)
  const reduction =
    nonBusinessDepreciation(acquisitionCost, asset.useful_life_years, asset.acquisition_date, asset.disposed_at) ??
    Math.floor((acquisitionCost * 95) / 100);
  const part: TransferPart = {
    name: `${asset.name}${PRIVATE_PART_SUFFIX}`,
    term: isLongTermTransfer(asset.acquisition_date, asset.disposed_at) ? "long" : "short",
    revenue: price - Math.floor((price * ratio) / 100),
    cost: acquisitionCost - reduction,
    privateUse: true,
    disposedAt: asset.disposed_at,
    acquiredAt: asset.acquisition_date,
    acquisitionCost,
    assetKind: getAccountByCode(asset.asset_account_code)?.name ?? asset.asset_account_code,
  };
  const total = yenInt(asset.disposal_cost);
  const expense = total - Math.floor((total * ratio) / 100);
  if (expense > 0) part.expense = expense;
  const buyer = (asset.disposal_buyer ?? "").trim();
  if (buyer) part.buyer = buyer;
  return part;
}

/** その年に手放した資産の消費税の課税売上 (事業で使う割合の分の代金・税込)。土地は非課税なので 0 */
export function taxableSaleOf(asset: FixedAsset): number {
  if (!disposalYearMonth(asset)) return 0;
  if (!isTransferKind(asset.disposal_kind)) return 0;
  if (asset.asset_account_code === "164") return 0;
  const price = Math.max(0, Math.round(Number(asset.disposal_price) || 0));
  return Math.floor((price * businessRatioOf(asset)) / 100);
}

/** 手放した時の仕訳・償却・譲渡所得の見込み (純関数) */
export function planDisposal(asset: FixedAsset, input: DisposalInput): DisposalPlan {
  const cost = input.kind === "scrap" ? 0 : yenInt(input.cost);
  const residual = input.kind === "return" ? yenInt(input.residual) : 0;
  const settlement = input.kind === "return" ? Math.min(residual, yenInt(input.settlement)) : 0;
  const after: FixedAsset = {
    ...asset,
    status: input.kind === "scrap" ? "disposed" : "sold",
    disposed_at: input.date,
    disposal_kind: input.kind,
    disposal_price:
      input.kind === "scrap"
        ? 0
        : input.kind === "return"
          ? residual - settlement
          : Math.max(0, Math.round(Number(input.price) || 0)),
    disposal_cost: cost,
    disposal_private_taxable: input.kind !== "scrap" && input.privateTaxable ? 1 : 0,
    disposal_buyer: input.kind === "scrap" ? null : (input.buyer ?? "").trim() || null,
  };
  const year = Number(input.date.slice(0, 4));
  const depreciation = depreciationPlan(after, year);
  const bookValue = bookValueAtDisposal(after) ?? 0;
  const ratio = businessRatioOf(after);
  const code = after.asset_account_code;
  const assetName = getAccountByCode(code)?.name ?? code;
  const price = Math.round(Number(after.disposal_price) || 0);

  let lines: JournalLineDraft[];
  let difference = 0;
  let disposalLoss = 0;
  if (input.kind === "scrap") {
    // 帳簿に残っていた額のうち、事業の分は経費 (資産損失)、家事の分は事業主貸
    disposalLoss = Math.floor((bookValue * ratio) / 100);
    lines = [
      draftLine(DISPOSAL_LOSS_ACCOUNT.code, DISPOSAL_LOSS_ACCOUNT.name, disposalLoss, 0),
      draftLine("190", "事業主貸", bookValue - disposalLoss, 0),
      draftLine(code, assetName, 0, bookValue),
    ];
  } else if (input.kind === "return") {
    // 車を渡して、据え置いた額の支払いに充てた (代物弁済)。譲渡価額 = 据え置いた額 − 精算金。
    // 長期借入金は、据え置いた額の全部が無くなる (車で払った分 + 精算金として払った分)
    difference = price - bookValue;
    const paidFrom = cost > 0 ? (input.costPaidFrom ?? "personal") : "personal";
    const settlementFrom = input.settlementPaidFrom ?? "110";
    const cashLine = (from: string, amount: number) =>
      from === "100" ? draftLine("100", "現金", 0, amount) : from === "110" ? draftLine("110", "普通預金", 0, amount) : null;
    lines = [
      draftLine(ASSET_LOAN_ACCOUNT.code, ASSET_LOAN_ACCOUNT.name, residual, 0),
      draftLine("190", "事業主貸", difference < 0 ? -difference : 0, 0),
      draftLine("190", "事業主貸", paidFrom === "110" || paidFrom === "100" ? cost : 0, 0),
      draftLine(code, assetName, 0, bookValue),
      draftLine("290", "事業主借", 0, difference > 0 ? difference : 0),
      // 精算金を個人のお金で払った時は、事業主借 (個人のお金で、事業の借入金を返した)
      settlement > 0 ? (cashLine(settlementFrom, settlement) ?? draftLine("290", "事業主借", 0, settlement)) : null,
      paidFrom === "110" || paidFrom === "100" ? cashLine(paidFrom, cost) : null,
    ].filter((l): l is JournalLineDraft => l !== null);
  } else {
    // 売った代金 − 帳簿価額 は、事業の所得ではなく譲渡所得なので、事業主借 (益) / 事業主貸 (損) で受ける
    const counter =
      input.kind === "trade_in"
        ? { code: TRADE_IN_RECEIVABLE.code, name: TRADE_IN_RECEIVABLE.name }
        : { code: input.receiveTo ?? "110", name: DISPOSAL_RECEIVE_LABEL[input.receiveTo ?? "110"] };
    difference = price - bookValue;
    // 譲渡費用 (売るためにかかった費用) は事業の経費ではなく、譲渡所得から差し引くので事業主貸で受ける。
    // 代金から差し引かれた時は、受け取った額 (代金 − 費用) を受け取った所に入れる。個人のお金で払った時は帳簿に出ない
    const paidFrom = cost > 0 ? (input.costPaidFrom ?? "deducted") : "personal";
    const received = paidFrom === "deducted" ? price - cost : price;
    lines = [
      draftLine(counter.code, counter.name, received, 0),
      draftLine("190", "事業主貸", difference < 0 ? -difference : 0, 0),
      draftLine("190", "事業主貸", paidFrom === "personal" ? 0 : cost, 0),
      draftLine(code, assetName, 0, bookValue),
      draftLine("290", "事業主借", 0, difference > 0 ? difference : 0),
      draftLine(paidFrom === "100" ? "100" : "110", paidFrom === "100" ? "現金" : "普通預金", 0, paidFrom === "110" || paidFrom === "100" ? cost : 0),
    ];
  }
  return {
    after,
    depreciation,
    bookValue,
    lines: mergeLines(lines),
    difference,
    transfer: transferPartOf(after),
    privateTransfer: privateTransferPartOf(after),
    cost,
    taxableSale: taxableSaleOf(after),
    disposalLoss,
    residual,
    settlement,
  };
}

/**
 * year 年分の確定申告に入れる、手放した資産の譲渡所得。
 * separate: 土地・建物 (分離課税で、この計算には入れない) の名前
 */
export function transferPartsForYear(assets: FixedAsset[], year: number): { parts: TransferPart[]; separate: string[] } {
  const parts: TransferPart[] = [];
  const separate: string[] = [];
  for (const a of assets) {
    if (disposalYearMonth(a)?.year !== year) continue;
    if (!isTransferKind(a.disposal_kind)) continue;
    if (SEPARATE_TAX_ACCOUNT_CODES.has(a.asset_account_code)) {
      separate.push(a.name);
      continue;
    }
    const part = transferPartOf(a);
    if (part) parts.push(part);
    const privatePart = privateTransferPartOf(a);
    if (privatePart) parts.push(privatePart);
  }
  return { parts, separate };
}

/** 土地・建物を手放した時の、分離課税の譲渡所得の内訳 (確定申告ページで見せるだけで、税額の計算には入れない) */
export interface SeparateTransferPart {
  name: string;
  /** 資産の種類 (土地・建物・建物附属設備) */
  assetKind: string;
  /** long = 譲渡した年の 1 月 1 日で、持っていた期間が 5 年を超える (長期譲渡所得) / short = 5 年以下 (短期譲渡所得) */
  term: "long" | "short";
  acquiredAt: string;
  disposedAt: string;
  /** 譲渡価額 (家事で使っていた分も含む全体。分離課税は、事業で使っていたかどうかで分けない) */
  revenue: number;
  /**
   * 取得費 = 取得価額 − 償却費相当額。事業の分は手放した時の帳簿価額、家事の分は耐用年数の 1.5 倍の年数の旧定額法で
   * 減った分を引いた額。家事の分の減った額を求められない時 (1.5 倍の年数が償却率の表に無い) は null
   */
  cost: number | null;
  /** 譲渡費用 (仲介手数料など) */
  expense: number;
  /** 差引金額 = 譲渡価額 − 取得費 − 譲渡費用 (特別控除の前)。取得費が null の時は null */
  gain: number | null;
  buyer?: string;
}

/**
 * 土地・建物の譲渡が長期になるか: 譲渡した年の 1 月 1 日で、持っていた期間が 5 年を超える (租税特別措置法 31 条・32 条)。
 * 2025 年中に譲渡した時は、2019-12-31 までに取得していれば長期、2020-01-01 以後の取得は短期。
 * 総合課税の譲渡 (車など。取得した日から 5 年。isLongTermTransfer) とは数え方が違う
 */
export function isLongTermRealEstate(acquisitionDate: string, disposalDate: string): boolean {
  const acquired = Number(acquisitionDate.slice(0, 4));
  const disposed = Number(disposalDate.slice(0, 4));
  if (!Number.isInteger(acquired) || !Number.isInteger(disposed)) return false;
  return acquired <= disposed - 6;
}

/** year 年に手放した土地・建物の、分離課税の譲渡所得の内訳 (売った・下取り・返した。除却は譲渡ではない) */
export function separateTransferPartsForYear(assets: FixedAsset[], year: number): SeparateTransferPart[] {
  const out: SeparateTransferPart[] = [];
  for (const a of assets) {
    if (disposalYearMonth(a)?.year !== year || !a.disposed_at) continue;
    if (!isTransferKind(a.disposal_kind)) continue;
    if (!SEPARATE_TAX_ACCOUNT_CODES.has(a.asset_account_code)) continue;
    const ratio = businessRatioOf(a);
    const base = depreciableCost(a);
    const bookValue = bookValueAtDisposal(a) ?? base;
    let cost: number | null;
    if (ratio >= 100 || !DEPRECIABLE_ACCOUNT_CODES.has(a.asset_account_code)) {
      // 全部を事業で使っていた資産・償却しない資産 (土地) は、帳簿価額がそのまま取得費
      cost = bookValue;
    } else {
      const privateBase = base - Math.floor((base * ratio) / 100);
      const reduction = nonBusinessDepreciation(privateBase, a.useful_life_years, a.acquisition_date, a.disposed_at);
      cost = reduction === null ? null : Math.floor((bookValue * ratio) / 100) + (privateBase - reduction);
    }
    const revenue = yenInt(a.disposal_price);
    const expense = yenInt(a.disposal_cost);
    const part: SeparateTransferPart = {
      name: a.name,
      assetKind: getAccountByCode(a.asset_account_code)?.name ?? a.asset_account_code,
      term: isLongTermRealEstate(a.acquisition_date, a.disposed_at) ? "long" : "short",
      acquiredAt: a.acquisition_date,
      disposedAt: a.disposed_at,
      revenue,
      cost,
      expense,
      gain: cost === null ? null : revenue - cost - expense,
    };
    const buyer = (a.disposal_buyer ?? "").trim();
    if (buyer) part.buyer = buyer;
    out.push(part);
  }
  return out;
}

/** 長期借入金の、帳簿の残高 (貸方 − 借方。date までの仕訳。ほかのローンの分も含む) */
export async function loadLoanBalance(date?: string): Promise<number> {
  const { data, error } = await db
    .from("journal_lines")
    .select("journal_id, debit_amount, credit_amount")
    .eq("account_code", ASSET_LOAN_ACCOUNT.code);
  if (error) throw error;
  const rows = (data as { journal_id: string; debit_amount: number; credit_amount: number }[] | null) ?? [];
  if (rows.length === 0) return 0;
  let allowed: Set<string> | null = null;
  if (date) {
    const { data: journals, error: journalError } = await db.from("journals").select("id").lte("date", date);
    if (journalError) throw journalError;
    allowed = new Set(((journals as { id: string }[] | null) ?? []).map((j) => j.id));
  }
  return rows
    .filter((l) => !allowed || allowed.has(l.journal_id))
    .reduce((a, l) => a + (Number(l.credit_amount) || 0) - (Number(l.debit_amount) || 0), 0);
}

async function loadAsset(id: string): Promise<FixedAsset> {
  const { data, error } = await db.from("fixed_assets").select("*").eq("id", id).single();
  if (error) throw error;
  const asset = data as FixedAsset | null;
  if (!asset) throw new Error("資産が見つかりません (削除されたかもしれません)");
  return asset;
}

const DISPOSAL_COLUMNS = [
  "status",
  "disposed_at",
  "disposal_kind",
  "disposal_price",
  "disposal_journal_id",
  "disposal_cost",
  "disposal_private_taxable",
  "disposal_buyer",
] as const;

function disposalColumnsOf(a: FixedAsset) {
  return {
    status: a.status,
    disposed_at: a.disposed_at ?? null,
    disposal_kind: a.disposal_kind ?? null,
    disposal_price: Math.round(Number(a.disposal_price) || 0),
    disposal_journal_id: a.disposal_journal_id ?? null,
    disposal_cost: Math.round(Number(a.disposal_cost) || 0),
    disposal_private_taxable: Boolean(Number(a.disposal_private_taxable)) ? 1 : 0,
    disposal_buyer: a.disposal_buyer ?? null,
  } satisfies Record<(typeof DISPOSAL_COLUMNS)[number], unknown>;
}

/**
 * 資産を手放す。順番: 帳簿から外す仕訳 → 台帳の状態 → 手放した年の償却 (手放した日付で作る・作り直す)。
 * 途中で失敗したら、それまでにしたことを戻す (localDb にトランザクションは無い)。
 */
export async function disposeFixedAsset(assetId: string, input: DisposalInput): Promise<DisposalPlan> {
  const asset = await loadAsset(assetId);
  const problem = disposalProblem(asset, input);
  if (problem) throw new Error(problem);
  const year = Number(input.date.slice(0, 4));

  // 手放した年より後の償却を仕訳化していたら、先に消してもらう (持っていない年の経費になる)
  const { data: recData, error: recError } = await db
    .from("fixed_asset_depreciations")
    .select("*")
    .eq("fixed_asset_id", asset.id);
  if (recError) throw recError;
  const records = (recData as FixedAssetDepreciation[] | null) ?? [];
  const later = records.filter((r) => r.fiscal_year > year).map((r) => r.fiscal_year);
  if (later.length > 0) {
    throw new Error(
      `${[...new Set(later)].sort().join("・")}年分の償却を仕訳化しています。手放した後の年の分なので、先に仕訳帳でその仕訳を消してください`,
    );
  }

  const plan = planDisposal(asset, input);
  const label = DISPOSAL_KIND_SHORT[input.kind];
  let journalId: string | null = null;
  if (plan.lines.length > 0) {
    journalId = await createJournal({
      date: input.date,
      description: `${label} ${asset.name}`,
      lines: plan.lines,
    });
  }
  const after = { ...plan.after, disposal_journal_id: journalId };
  const { error: updateError } = await db.from("fixed_assets").update(disposalColumnsOf(after)).eq("id", asset.id);
  if (updateError) {
    if (journalId) await db.from("journals").delete().eq("id", journalId);
    throw updateError;
  }

  // 手放した年の償却: 手放した月までの分を、手放した日付で。年末に仕訳化した分があれば作り直す
  try {
    if (records.some((r) => r.fiscal_year === year)) {
      await repostDepreciation(after, year);
    } else if (plan.depreciation.depreciation > 0) {
      await insertDepreciationJournal({ ...plan.depreciation, asset: after }, year);
    }
  } catch (e) {
    await db.from("fixed_assets").update(disposalColumnsOf(asset)).eq("id", asset.id);
    if (journalId) await db.from("journals").delete().eq("id", journalId);
    throw e;
  }
  return { ...plan, after };
}

/**
 * 手放したのを取り消す (入れ間違いを直す)。帳簿から外した仕訳と、手放した年の償却 (手放した月までの分) を消して、
 * 台帳を「持っている」に戻す。その年の償却は、年末に「N年分を仕訳化」で作り直す。
 */
export async function cancelDisposal(assetId: string): Promise<void> {
  const asset = await loadAsset(assetId);
  const disposal = disposalYearMonth(asset);
  if (asset.status === "active" || !asset.disposed_at) throw new Error("この資産は手放していません");
  const { data, error } = await db
    .from("fixed_asset_depreciations")
    .select("*")
    .eq("fixed_asset_id", asset.id);
  if (error) throw error;
  const records = ((data as FixedAssetDepreciation[] | null) ?? []).filter(
    (r) => disposal && r.fiscal_year === disposal.year,
  );

  // 先に台帳を戻す (仕訳を消した後で失敗すると、手放したのに帳簿から外す仕訳が無い資産が残る)
  const { error: updateError } = await db
    .from("fixed_assets")
    .update({
      status: "active",
      disposed_at: null,
      disposal_kind: null,
      disposal_price: 0,
      disposal_journal_id: null,
      disposal_cost: 0,
      disposal_private_taxable: 0,
      disposal_buyer: null,
    })
    .eq("id", asset.id);
  if (updateError) throw updateError;
  try {
    for (const r of records) {
      const { error: delRecError } = await db.from("fixed_asset_depreciations").delete().eq("id", r.id);
      if (delRecError) throw delRecError;
      if (r.posted_journal_id) {
        const { error: delJournalError } = await db.from("journals").delete().eq("id", r.posted_journal_id);
        if (delJournalError) throw delJournalError;
      }
    }
    if (asset.disposal_journal_id) {
      const { error: delError } = await db.from("journals").delete().eq("id", asset.disposal_journal_id);
      if (delError) throw delError;
    }
  } catch (e) {
    // 仕訳が残っている間は、台帳も手放したままにしておく (帳簿と台帳を食い違わせない)
    await db.from("fixed_assets").update(disposalColumnsOf(asset)).eq("id", asset.id);
    throw e;
  }
}

// ---------------------------------------------------------------------------
// 買った時の仕訳の候補
// ---------------------------------------------------------------------------

export interface PurchaseJournalCandidate {
  journalId: string;
  date: string;
  description: string;
  /** 資産の科目の借方の額 */
  amount: number;
}

/**
 * 資産の科目の借方がある仕訳のうち、取得日の前後 90 日のもの (台帳の資産と結び付ける候補)。
 * 金額が取得価額と同じものを先に並べる。
 */
export async function findPurchaseJournalCandidates(
  asset: Pick<FixedAsset, "asset_account_code" | "acquisition_date" | "acquisition_cost">,
): Promise<PurchaseJournalCandidate[]> {
  const base = new Date(`${asset.acquisition_date}T00:00:00`);
  if (Number.isNaN(base.getTime())) return [];
  const shift = (days: number) => {
    const d = new Date(base);
    d.setDate(d.getDate() + days);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  };
  const { data, error } = await db
    .from("journals")
    .select("id, date, description, journal_lines(account_code, debit_amount)")
    .gte("date", shift(-90))
    .lte("date", shift(90));
  if (error) throw error;
  type Row = { id: string; date: string; description: string | null; journal_lines: { account_code: string; debit_amount: number }[] | null };
  const out: PurchaseJournalCandidate[] = [];
  for (const j of (data as Row[] | null) ?? []) {
    const amount = (j.journal_lines ?? [])
      .filter((l) => l.account_code === asset.asset_account_code)
      .reduce((s, l) => s + (Number(l.debit_amount) || 0), 0);
    if (amount <= 0) continue;
    out.push({ journalId: j.id, date: j.date, description: j.description ?? "", amount });
  }
  const cost = Math.round(Number(asset.acquisition_cost) || 0);
  const dayDiff = (d: string) => Math.abs(new Date(`${d}T00:00:00`).getTime() - base.getTime());
  return out.sort((a, b) => Number(b.amount === cost) - Number(a.amount === cost) || dayDiff(a.date) - dayDiff(b.date));
}
