/**
 * 家事按分。
 *
 * 通信費・水道光熱費のように事業と私用で共用している経費について、
 * 科目ごとの年間合計に事業利用比率を掛け、家事分を 12/31 付で事業主貸へ振り替える。
 *
 * 以前はページ内に直接書かれていて、次の不具合があった:
 *   - 年間合計に「前回生成した按分仕訳」自身が含まれていたため、再計算するたびに
 *     按分後の金額をもう一度按分してしまい、押すたびに金額が変わっていた
 *   - 画面に表示中の (古い) 合計で仕訳を作っていた
 *   - 按分ルールを消しても生成済みの仕訳が帳簿に残った
 *   - 同じ科目を 2 回登録でき、二重に按分された
 *   - DB エラーを見ておらず、明細の無い仕訳が残り得た
 *
 * 科目の一部だけを按分する (Round 41): 按分に「摘要に含む文字」(match_text) を付けると、その科目の明細のうち、
 * 仕訳の摘要・行のメモにその文字を含む分だけを按分する (租税公課の中の自動車税・保険料の中の自動車保険など)。
 * 同じ科目に、文字の無い按分 (科目の全部) もある時は、文字のある按分に当たらなかった分だけを、そちらで按分する
 * (1 つの明細を 2 回按分しない)。どの明細がどの按分に当たるかは allocationMatcher が決め、消費税の計算
 * (consumption-tax.ts) も同じ決め方を使う。
 */

import { db } from "@/lib/localDb";
import { DEFAULT_CATEGORY_MAP, classifyAccountCode, getAccountByCode, loadAccountCategoryMap } from "@/lib/accounts";
import { normalizeStatementText } from "@/lib/card-settlement";
import { disposalYearMonth } from "@/lib/depreciation";
import type { BizAllocation, FixedAsset } from "@/types";

/** 家事分の振替先 (事業主貸)。 */
const OWNER_DRAW = { code: "190", name: "事業主貸" } as const;

/**
 * ここでは按分しない科目。
 * 611 減価償却費: 固定資産台帳の「仕訳化」が事業専用割合を掛けた金額で計上し、
 * 家事分は最初から事業主貸に入れている。ここでも按分すると二重になる。
 */
export const NON_ALLOCATABLE_ACCOUNT_CODES: ReadonlySet<string> = new Set(["611"]);

/** 車両運搬具 (固定資産台帳の資産の科目) */
export const VEHICLE_ASSET_ACCOUNT = "162";
/** 車両費 (ガソリン・車検など、車の維持費の科目) */
export const VEHICLE_EXPENSE_ACCOUNT = "623";

export interface SharedVehicle {
  name: string;
  /** 固定資産台帳の「事業で使う割合」 */
  businessRatio: number;
}

/**
 * その年に持っていた、家事でも使う車 (固定資産台帳の事業で使う割合が 100% 未満)。
 * 車の維持費 (ガソリン・車検・自動車税・保険) も、減価償却と同じ割合で按分する。
 */
export function sharedVehicles(assets: FixedAsset[], year: number): SharedVehicle[] {
  return assets
    .filter((a) => a.asset_account_code === VEHICLE_ASSET_ACCOUNT)
    .filter((a) => a.business_ratio !== null && a.business_ratio !== undefined && Number(a.business_ratio) < 100)
    .filter((a) => (a.acquisition_date ?? "") <= `${year}-12-31`)
    .filter((a) => {
      const disposal = disposalYearMonth(a);
      if (disposal) return disposal.year >= year;
      // 手放した日の無い古い記録 (売却済み・除却済み) は、いつまで持っていたか分からないので出さない
      return a.status === "active";
    })
    .map((a) => ({ name: a.name, businessRatio: Number(a.business_ratio) }));
}

/** 車の割合が 1 つに決まる時はその割合 (車が無い・割合の違う車が 2 台以上ある時は null) */
export function vehicleRatioOf(vehicles: SharedVehicle[]): number | null {
  const ratios = new Set(vehicles.map((v) => v.businessRatio));
  return ratios.size === 1 ? [...ratios][0] : null;
}

/** 家事按分の画面に出す、家事でも使う車 (読めない時は空) */
export async function loadSharedVehicles(year: number): Promise<SharedVehicle[]> {
  const { data, error } = await db.from("fixed_assets").select("*");
  if (error) throw error;
  return sharedVehicles((data as FixedAsset[] | null) ?? [], year);
}

// ---------------------------------------------------------------------------
// どの明細が、どの按分に当たるか
// ---------------------------------------------------------------------------

/** 按分の決め方に要る列 (biz_allocations の行) */
export type AllocationRule = Pick<BizAllocation, "id" | "account_code" | "business_ratio"> & {
  match_text?: string | null;
  created_at?: string | null;
  generated_journal_id?: string | null;
};

/** 按分の「摘要に含む文字」を、比べられる形にする (空・空白だけは「科目の全部」) */
export function allocationMatchKey(matchText: string | null | undefined): string {
  return normalizeStatementText(matchText ?? "");
}

/**
 * 明細 (科目と、仕訳の摘要 + 行のメモ) が当たる按分を返す関数を作る (純関数)。
 *   1. 同じ科目の、文字のある按分のうち、摘要にその文字を含むもの。2 つ以上に当たる時は、文字の長い方
 *      (「自動車」と「自動車税」なら「自動車税」)、同じ長さなら登録の古い方
 *   2. 無ければ、同じ科目の、文字の無い按分 (科目の全部)
 *   3. どちらも無ければ null (按分しない)
 * 文字は、全角・半角・カナの大小・空白のゆれを揃えてから比べる (normalizeStatementText)
 */
export function allocationMatcher<R extends AllocationRule>(
  rules: R[],
): (line: { account_code: string; text: string | null | undefined }) => R | null {
  const byAccount = new Map<string, { filtered: { key: string; rule: R }[]; whole: R | null }>();
  const ordered = [...rules].sort(
    (a, b) => (a.created_at ?? "").localeCompare(b.created_at ?? "") || a.id.localeCompare(b.id),
  );
  for (const rule of ordered) {
    let entry = byAccount.get(rule.account_code);
    if (!entry) byAccount.set(rule.account_code, (entry = { filtered: [], whole: null }));
    const key = allocationMatchKey(rule.match_text);
    if (key) entry.filtered.push({ key, rule });
    else if (!entry.whole) entry.whole = rule;
  }
  // 長い文字 (より狭い条件) を先に見る。sort は安定なので、同じ長さは登録の古い順のまま
  for (const entry of byAccount.values()) entry.filtered.sort((a, b) => b.key.length - a.key.length);
  const normalized = new Map<string, string>();
  return (line) => {
    const entry = byAccount.get(line.account_code);
    if (!entry) return null;
    if (entry.filtered.length > 0) {
      const raw = line.text ?? "";
      let text = normalized.get(raw);
      if (text === undefined) normalized.set(raw, (text = normalizeStatementText(raw)));
      for (const f of entry.filtered) if (text.includes(f.key)) return f.rule;
    }
    return entry.whole;
  };
}

/** 按分の呼び名: 「租税公課」/「租税公課のうち「自動車税」」 */
export function allocationLabel(row: Pick<BizAllocation, "account_name"> & { match_text?: string | null }): string {
  const text = (row.match_text ?? "").trim();
  return text ? `${row.account_name}のうち「${text}」` : row.account_name;
}

export type AllocationRow = BizAllocation & {
  /** この按分に当たった明細の件数 */
  matched_count: number;
  /** 同じ科目に、文字のある按分がほかにある (文字の無い按分は「それ以外の分」になる) */
  has_filtered_sibling: boolean;
  /** 按分前の年間合計 (生成済みの按分仕訳は除く) */
  total_amount: number;
  business_amount: number;
  private_amount: number;
  /** 生成済みの按分仕訳で事業主貸に振り替えている金額 (無ければ 0) */
  posted_private_amount: number;
  /** 帳簿に反映済みの金額と、いま計算した家事分が一致しているか */
  in_sync: boolean;
};

/** 年間合計を事業分と家事分に分ける (事業分は切り捨て)。 */
export function splitAllocation(
  total: number,
  businessRatio: number,
): { business: number; private: number } {
  const business = Math.floor((total * businessRatio) / 100);
  return { business, private: total - business };
}

function chunk<T>(items: T[], size = 400): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

type LineRow = {
  journal_id: string;
  account_code: string;
  account_name?: string | null;
  debit_amount: number;
  credit_amount: number;
  memo?: string | null;
};

async function loadLines(journalIds: string[]): Promise<LineRow[]> {
  const out: LineRow[] = [];
  for (const ids of chunk(journalIds)) {
    const { data, error } = await db
      .from("journal_lines")
      .select("journal_id, account_code, account_name, debit_amount, credit_amount, memo")
      .in("journal_id", ids);
    if (error) throw error;
    out.push(...((data as LineRow[] | null) ?? []));
  }
  return out;
}

/** 仕訳の摘要と行のメモを、按分の文字と比べる 1 つの文字列にする */
export function allocationLineText(description: string | null | undefined, memo: string | null | undefined): string {
  return `${description ?? ""} ${memo ?? ""}`;
}

interface YearLines {
  /** 按分の仕訳 (generatedIds) を除いた、その年の明細 */
  lines: (LineRow & { text: string })[];
}

/** その年の仕訳の明細 (摘要つき)。exclude の仕訳 (前回作った按分の仕訳) は入れない */
async function loadYearLines(year: number, exclude: ReadonlySet<string>): Promise<YearLines> {
  const { data: journalData, error: journalError } = await db
    .from("journals")
    .select("id, description")
    .gte("date", `${year}-01-01`)
    .lte("date", `${year}-12-31`);
  if (journalError) throw journalError;
  const journals = ((journalData as { id: string; description: string | null }[] | null) ?? []).filter(
    (j) => !exclude.has(j.id),
  );
  const description = new Map(journals.map((j) => [j.id, j.description ?? ""]));
  const lines = (await loadLines(journals.map((j) => j.id))).map((l) => ({
    ...l,
    text: allocationLineText(description.get(l.journal_id), l.memo),
  }));
  return { lines };
}

/** 指定年度の按分ルールと、按分前の年間合計・家事分を返す。 */
export async function loadAllocationRows(year: number): Promise<AllocationRow[]> {
  const { data: allocData, error: allocError } = await db
    .from("biz_allocations")
    .select("*")
    .eq("fiscal_year", year)
    .order("account_code");
  if (allocError) throw allocError;
  const allocs = (allocData as BizAllocation[] | null) ?? [];
  if (allocs.length === 0) return [];

  const generatedIds = new Set(
    allocs.map((a) => a.generated_journal_id).filter((id): id is string => !!id),
  );

  // 按分前の合計が欲しいので、前回生成した按分仕訳は集計に入れない
  const { lines } = await loadYearLines(year, generatedIds);
  const ruleOf = allocationMatcher(allocs);
  /** 按分の id → 当たった明細の合計・件数 */
  const totals = new Map<string, { total: number; count: number }>();
  for (const l of lines) {
    const rule = ruleOf(l);
    if (!rule) continue;
    const t = totals.get(rule.id) ?? { total: 0, count: 0 };
    t.total += (l.debit_amount || 0) - (l.credit_amount || 0);
    t.count += 1;
    totals.set(rule.id, t);
  }
  const filteredAccounts = new Set(allocs.filter((a) => allocationMatchKey(a.match_text)).map((a) => a.account_code));

  // 生成済みの按分仕訳が、いま事業主貸にいくら振り替えているか
  const posted = new Map<string, number>();
  for (const l of await loadLines([...generatedIds])) {
    if (l.account_code !== OWNER_DRAW.code) continue;
    posted.set(l.journal_id, (posted.get(l.journal_id) ?? 0) + (l.debit_amount || 0));
  }

  return allocs.map((a) => {
    const total = totals.get(a.id)?.total ?? 0;
    const split = splitAllocation(total, a.business_ratio);
    const postedAmount = a.generated_journal_id ? (posted.get(a.generated_journal_id) ?? 0) : 0;
    const expected = allocatable(a.account_code) && split.private > 0 ? split.private : 0;
    return {
      ...a,
      matched_count: totals.get(a.id)?.count ?? 0,
      has_filtered_sibling: !allocationMatchKey(a.match_text) && filteredAccounts.has(a.account_code),
      total_amount: total,
      business_amount: split.business,
      private_amount: split.private,
      posted_private_amount: postedAmount,
      in_sync: postedAmount === expected,
    };
  });
}

function allocatable(accountCode: string): boolean {
  return !NON_ALLOCATABLE_ACCOUNT_CODES.has(accountCode);
}

// ---------------------------------------------------------------------------
// 車の維持費の候補 (車両費のほかの科目に入っている分)
// ---------------------------------------------------------------------------

/**
 * 車を持っていることでかかる費用らしい摘要の語。自動車税は租税公課、自動車保険は保険料、ローンの利息は利子割引料に
 * 入れるのが普通で、科目の全部を按分すると、車と関係ない支払い (事業税・火災保険など) まで按分してしまう。
 * 摘要にこの語がある明細を候補として見せ、利用者が選んだ分だけを「科目のうち、この文字を含む分」として按分する。
 * 高速料金・コインパーキングは、事業で走った時の分だけを記帳するものなので入れない
 */
export const VEHICLE_COST_WORDS: readonly string[] = [
  "自動車税",
  "重量税",
  "環境性能割",
  "自賠責",
  "自動車保険",
  "任意保険",
  "車検",
  // 銀行の明細から作った仕訳は、摘要がカナのまま (漢字の語には当たらない)
  "ジドウシャゼイ",
  "ジドウシャホケン",
  "ジバイセキ",
  "法定点検",
  "オートローン",
  "マイカーローン",
  "カーローン",
  "自動車ローン",
  "月極",
  "ガソリン",
  "給油",
  "急速充電",
  "EV充電",
  "スーパーチャージャー",
  "タイヤ",
  "オイル交換",
  "洗車",
];

export interface VehicleCostCandidate {
  account_code: string;
  account_name: string;
  /** 摘要に含まれていた語 (按分の「摘要に含む文字」にする) */
  keyword: string;
  count: number;
  /** 借方 − 貸方 の合計 */
  total: number;
}

/**
 * 明細から、車の維持費の候補を科目・語ごとにまとめる (純関数)。
 * 車両費 (車の維持費の科目そのもの)・減価償却費 (台帳で按分)・既に按分に当たっている明細は出さない
 */
export function vehicleCostCandidates(
  lines: { account_code: string; account_name?: string | null; debit_amount: number; credit_amount: number; text: string }[],
  rules: AllocationRule[],
  isExpense: (accountCode: string) => boolean,
): VehicleCostCandidate[] {
  const ruleOf = allocationMatcher(rules);
  const words = VEHICLE_COST_WORDS.map((w) => ({ word: w, key: normalizeStatementText(w) }));
  const groups = new Map<string, VehicleCostCandidate>();
  for (const l of lines) {
    if (l.account_code === VEHICLE_EXPENSE_ACCOUNT || !allocatable(l.account_code)) continue;
    if (!isExpense(l.account_code) || ruleOf(l)) continue;
    const text = normalizeStatementText(l.text);
    const hit = words.find((w) => text.includes(w.key));
    if (!hit) continue;
    const key = `${l.account_code}\u0000${hit.word}`;
    let g = groups.get(key);
    if (!g) {
      groups.set(
        key,
        (g = {
          account_code: l.account_code,
          account_name: getAccountByCode(l.account_code)?.name ?? l.account_name ?? l.account_code,
          keyword: hit.word,
          count: 0,
          total: 0,
        }),
      );
    }
    g.count += 1;
    g.total += (Number(l.debit_amount) || 0) - (Number(l.credit_amount) || 0);
  }
  return [...groups.values()].filter((g) => g.total > 0).sort((a, b) => b.total - a.total);
}

/** その年の、車の維持費の候補 (家事でも使う車がある時に、家事按分の画面で見せる) */
export async function findVehicleCostCandidates(year: number): Promise<VehicleCostCandidate[]> {
  const { data, error } = await db.from("biz_allocations").select("*").eq("fiscal_year", year);
  if (error) throw error;
  const allocs = (data as BizAllocation[] | null) ?? [];
  const generatedIds = new Set(allocs.map((a) => a.generated_journal_id).filter((id): id is string => !!id));
  const [{ lines }, categories] = await Promise.all([loadYearLines(year, generatedIds), loadAccountCategoryMap()]);
  const isExpense = (code: string) => {
    const kind = classifyAccountCode(code, categories) ?? classifyAccountCode(code, DEFAULT_CATEGORY_MAP);
    return kind === "expense" || kind === "cogs";
  };
  return vehicleCostCandidates(lines, allocs, isExpense);
}

/**
 * 按分ルールを追加する。同じ年度・同じ科目・同じ「摘要に含む文字」の二重登録は拒否する。
 * match_text: 科目の一部だけを按分する時の、摘要に含む文字 (空なら科目の全部)
 */
export async function addAllocation(input: {
  account_code: string;
  business_ratio: number;
  fiscal_year: number;
  match_text?: string | null;
}): Promise<void> {
  const account = getAccountByCode(input.account_code);
  if (!account) throw new Error("勘定科目を選んでください");
  const matchText = (input.match_text ?? "").trim();
  const matchKey = allocationMatchKey(matchText);
  if (matchText && matchKey.length < 2) throw new Error("摘要に含む文字は 2 文字以上で入れてください");
  if (!allocatable(input.account_code)) {
    throw new Error(
      `${account.name}は固定資産台帳の事業専用割合で按分されるため、ここでは登録できません`,
    );
  }
  const ratio = Math.round(input.business_ratio);
  if (!Number.isFinite(ratio) || ratio < 0 || ratio > 100) {
    throw new Error("事業利用比率は 0〜100 で入力してください");
  }

  const { data: existing, error: existingError } = await db
    .from("biz_allocations")
    .select("id, match_text")
    .eq("fiscal_year", input.fiscal_year)
    .eq("account_code", input.account_code);
  if (existingError) throw existingError;
  const same = ((existing as { id: string; match_text: string | null }[] | null) ?? []).filter(
    (e) => allocationMatchKey(e.match_text) === matchKey,
  );
  if (same.length > 0) {
    throw new Error(
      `${input.fiscal_year}年の${allocationLabel({ account_name: account.name, match_text: matchText })}は登録済みです。比率を変える時は、いったん削除してから登録し直してください`,
    );
  }

  const { error } = await db.from("biz_allocations").insert({
    account_code: input.account_code,
    account_name: account.name,
    business_ratio: ratio,
    fiscal_year: input.fiscal_year,
    match_text: matchText || null,
  });
  if (error) throw error;
}

async function deleteJournal(id: string): Promise<void> {
  // journal_lines は ON DELETE CASCADE、biz_allocations.generated_journal_id は SET NULL
  const { error } = await db.from("journals").delete().eq("id", id);
  if (error) throw error;
}

/** 按分ルールを削除する。生成済みの按分仕訳も一緒に取り消す。 */
export async function deleteAllocation(id: string): Promise<void> {
  const { data, error } = await db
    .from("biz_allocations")
    .select("id, generated_journal_id")
    .eq("id", id)
    .single();
  if (error) throw error;
  const row = data as { id: string; generated_journal_id: string | null } | null;
  if (!row) return; // 既に無い
  if (row.generated_journal_id) await deleteJournal(row.generated_journal_id);
  const { error: deleteError } = await db.from("biz_allocations").delete().eq("id", id);
  if (deleteError) throw deleteError;
}

export interface RecalculateResult {
  /** 按分仕訳を作った (作り直した) 件数 */
  generated: number;
  /** 家事分が無く、仕訳を作らなかった (既存があれば取り消した) 件数 */
  cleared: number;
  /** ここでは按分しない科目のため飛ばしたルール (科目名) */
  skipped: string[];
}

/**
 * 指定年度の按分仕訳を作り直す。
 *
 * ルールごとに「新しい仕訳を作る → ルールの参照を付け替える → 古い仕訳を消す」の順で進める。
 * 先に古い仕訳を消すと、途中で失敗した時に按分が帳簿から消えたままになる
 * (= 家事分まで経費に入った状態になる) ため。
 */
export async function recalculateAllocations(year: number): Promise<RecalculateResult> {
  // 画面の表示ではなく、必ず DB から取り直した合計で計算する
  const rows = await loadAllocationRows(year);
  const result: RecalculateResult = { generated: 0, cleared: 0, skipped: [] };
  const now = new Date().toISOString();

  for (const row of rows) {
    const oldJournalId = row.generated_journal_id;

    if (!allocatable(row.account_code) || row.private_amount <= 0) {
      if (oldJournalId) await deleteJournal(oldJournalId);
      const { error } = await db
        .from("biz_allocations")
        .update({ last_calculated_at: now, generated_journal_id: null })
        .eq("id", row.id);
      if (error) throw error;
      if (allocatable(row.account_code)) result.cleared++;
      else result.skipped.push(allocationLabel(row));
      continue;
    }

    const journalId = crypto.randomUUID();
    const { error: headerError } = await db.from("journals").insert({
      id: journalId,
      date: `${year}-12-31`,
      description: `家事按分: ${allocationLabel(row)} (事業利用${row.business_ratio}%)`,
      is_adjustment: true,
    });
    if (headerError) throw headerError;

    const { error: linesError } = await db.from("journal_lines").insert([
      {
        journal_id: journalId,
        account_code: OWNER_DRAW.code,
        account_name: OWNER_DRAW.name,
        debit_amount: row.private_amount,
        credit_amount: 0,
        tax_code: "OUT",
        tax_amount: 0,
      },
      {
        journal_id: journalId,
        account_code: row.account_code,
        account_name: row.account_name,
        debit_amount: 0,
        credit_amount: row.private_amount,
        tax_code: "OUT",
        tax_amount: 0,
      },
    ]);
    if (linesError) {
      await db.from("journals").delete().eq("id", journalId); // 明細の無い仕訳を残さない
      throw linesError;
    }

    const { error: linkError } = await db
      .from("biz_allocations")
      .update({ last_calculated_at: now, generated_journal_id: journalId })
      .eq("id", row.id);
    if (linkError) {
      await db.from("journals").delete().eq("id", journalId);
      throw linkError;
    }

    if (oldJournalId) {
      try {
        await deleteJournal(oldJournalId);
      } catch (e) {
        // 古い仕訳を消せなかった → 新旧が二重に効くので、新しい方を取り消して元へ戻す
        await db
          .from("biz_allocations")
          .update({
            last_calculated_at: row.last_calculated_at,
            generated_journal_id: oldJournalId,
          })
          .eq("id", row.id);
        await db.from("journals").delete().eq("id", journalId);
        throw e;
      }
    }
    result.generated++;
  }
  return result;
}
