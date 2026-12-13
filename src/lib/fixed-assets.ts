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
 */
import { db } from "@/lib/localDb";
import { getAccountByCode } from "@/lib/accounts";
import { straightLineYear, bookValueAtYearEnd } from "@/lib/depreciation";

export { subsidyOf, depreciableCost } from "@/lib/depreciation";
import { createJournal } from "@/lib/journal-save";
import type { FixedAsset, FixedAssetDepreciation } from "@/types";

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

/** その年の償却の内訳 (純関数) */
export function depreciationPlan(asset: FixedAsset, year: number): DepreciationPlan {
  const depreciation = straightLineYear(asset, year);
  const ratio = Math.min(100, Math.max(0, Math.round(Number(asset.business_ratio ?? 100))));
  const business = Math.floor((depreciation * ratio) / 100);
  return {
    asset,
    depreciation,
    business,
    privatePart: depreciation - business,
    bookValue: bookValueAtYearEnd(asset, year),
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
    if (a.status && a.status !== "active") continue;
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
    date: `${year}-12-31`,
    description: `減価償却費 ${a.name} (${year}年分)`,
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
  const plans = assets
    .filter((a) => a.status === "active" && !done.has(a.id))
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
  purchase_journal_id?: string | null;
}

/** 入力の誤り (null = 問題なし)。画面と保存の両方で使う */
export function fixedAssetInputProblem(input: FixedAssetInput): string | null {
  if (!input.name.trim()) return "資産の名前を入れてください";
  if (!isFixedAssetAccount(input.asset_account_code)) return "固定資産の科目を選んでください";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.acquisition_date)) return "取得日を YYYY-MM-DD で入れてください";
  const cost = Math.round(Number(input.acquisition_cost) || 0);
  if (cost <= 0) return "取得価額を入れてください";
  if (input.depreciation_method === "straight_line") {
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
  return null;
}

function toRow(input: FixedAssetInput) {
  const subsidy = Math.max(0, Math.round(Number(input.subsidy_amount) || 0));
  return {
    name: input.name.trim(),
    asset_account_code: input.asset_account_code,
    acquisition_date: input.acquisition_date,
    acquisition_cost: Math.round(Number(input.acquisition_cost) || 0),
    useful_life_years: input.depreciation_method === "none" ? null : Math.round(Number(input.useful_life_years) || 0),
    depreciation_method: input.depreciation_method,
    business_ratio: Math.round(Number(input.business_ratio)),
    residual_value: Math.max(0, Math.round(Number(input.residual_value) || 0)),
    subsidy_amount: subsidy,
    subsidy_name: subsidy > 0 ? (input.subsidy_name ?? "").trim() || null : null,
    subsidy_grantor: subsidy > 0 ? (input.subsidy_grantor ?? "").trim() || null : null,
    subsidy_received_on: subsidy > 0 ? input.subsidy_received_on || null : null,
    purchase_journal_id: input.purchase_journal_id ?? null,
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
