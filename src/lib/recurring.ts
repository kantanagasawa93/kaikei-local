/**
 * Round 27 ㊤: 定期取引候補の自動検出.
 *
 * 過去 6 ヶ月の仕訳から「同 partner / 同金額が毎月発生」しているパターンを検出。
 * ダッシュボードに「定期取引候補 N 件」を表示し、ワンクリックで auto_rules に
 * ルール登録できるようにする (取引登録時の労力を激減)。
 *
 * 検出ロジック:
 *   - 過去 180 日の journals + journal_lines を取得
 *   - グルーピング: partner_id (or vendor 推定) + 借方金額の最大値
 *   - 同一グループに 3 件以上 + 月次間隔 (28-35 日刻み) なら "monthly" 候補
 *   - description は最頻値を採用
 */

import { db } from "@/lib/localDb";
import { classifyAccountCode, loadAccountCategoryMap, type AccountCategoryMap } from "@/lib/accounts";
import { normalizeStatementText } from "@/lib/card-settlement";
import { ruleTextFromDescription } from "@/lib/bank-journal";

export interface RecurringCandidate {
  /** グループ識別キー (partner_id + amount) */
  key: string;
  partnerId: string | null;
  partnerName: string | null;
  description: string;
  amount: number;
  /** 過去 180 日内の出現回数 */
  occurrences: number;
  /** 平均間隔 (日) — 28-35 なら月次, 6-9 なら週次 */
  avgIntervalDays: number;
  /** "monthly" | "weekly" | "irregular" */
  rhythm: "monthly" | "weekly" | "irregular";
  /** 直近の出現日 (YYYY-MM-DD) */
  lastSeen: string;
  /** 入金 (売上など) の取引か。ルールの入出金の向きに使う */
  isIncome: boolean;
  /** 相手の科目 (入金なら売上などの貸方、出金なら経費などの借方) */
  accountCode: string | null;
  accountName: string | null;
  /** ルールに使う文字 (取引先名。無ければ摘要から日付・振込の語を外したもの) */
  matchText: string;
}

interface LineLike {
  partner_id: string | null;
  account_code: string;
  account_name: string;
  debit_amount: number;
  credit_amount: number;
}

/**
 * 仕訳 1 件の「相手の科目」と金額を決める (純関数)。
 *   - 売上などの貸方がある → 入金。科目 = 売上の行、金額 = 口座などに入った額 (借方の資産の行。無ければ売上の額)
 *   - 経費の借方がある → 出金。科目 = いちばん大きい経費の行、金額 = 口座・カードから出た額 (貸方の行。無ければ経費の額)
 *   - どちらも無い (借入金の返済などの振替) → 借方のいちばん大きい行
 * 以前は借方のいちばん大きい行だけを見ていたので、入金の仕訳では「普通預金」をルールの科目にしていた
 * (明細取込で、普通預金 / 普通預金 の仕訳を作ろうとする)
 */
export function pickRecurringLine(
  lines: LineLike[],
  categories?: AccountCategoryMap,
): { isIncome: boolean; line: LineLike; amount: number } | null {
  if (lines.length === 0) return null;
  const kind = (l: LineLike) => classifyAccountCode(l.account_code, categories);
  const maxBy = (ls: LineLike[], f: (l: LineLike) => number) =>
    ls.reduce<LineLike | null>((best, l) => (best === null || f(l) > f(best) ? l : best), null);
  const revenue = lines.filter((l) => kind(l) === "revenue" && l.credit_amount > 0);
  if (revenue.length > 0) {
    const line = maxBy(revenue, (l) => l.credit_amount) as LineLike;
    const received = maxBy(lines.filter((l) => kind(l) === "bs" && l.debit_amount > 0), (l) => l.debit_amount);
    return { isIncome: true, line, amount: received?.debit_amount ?? line.credit_amount };
  }
  const expense = lines.filter((l) => (kind(l) === "expense" || kind(l) === "cogs") && l.debit_amount > 0);
  if (expense.length > 0) {
    const line = maxBy(expense, (l) => l.debit_amount) as LineLike;
    const paid = maxBy(lines.filter((l) => kind(l) === "bs" && l.credit_amount > 0), (l) => l.credit_amount);
    return { isIncome: false, line, amount: paid?.credit_amount ?? line.debit_amount };
  }
  const line = maxBy(lines, (l) => l.debit_amount) as LineLike;
  if (!(line.debit_amount > 0)) return null;
  return { isIncome: false, line, amount: line.debit_amount };
}

/** ルールの文字と科目の組 (登録済みかを比べる。半角・全角や空白の違いは同じとみなす) */
export function recurringRuleKey(matchText: string | null | undefined, accountCode: string | null | undefined): string {
  return `${normalizeStatementText(matchText ?? "")}:${accountCode ?? ""}`;
}

interface JournalRow {
  id: string;
  date: string;
  description: string | null;
  journal_lines: {
    partner_id: string | null;
    account_code: string;
    account_name: string;
    debit_amount: number;
    credit_amount: number;
  }[] | null;
}

export async function detectRecurringCandidates(): Promise<
  RecurringCandidate[]
> {
  const cutoff = new Date(Date.now() - 180 * 24 * 3600 * 1000)
    .toISOString()
    .slice(0, 10);

  const { data: journals } = await db
    .from("journals")
    .select("id, date, description, journal_lines(partner_id, account_code, account_name, debit_amount, credit_amount)")
    .gte("date", cutoff)
    .order("date", { ascending: false });
  const rows = (journals as JournalRow[] | null) ?? [];
  if (rows.length === 0) return [];
  const categories = await loadAccountCategoryMap().catch(() => undefined);

  // partner 名のキャッシュ
  const partnerNames = new Map<string, string>();
  try {
    const { data: ps } = await db.from("partners").select("id, name");
    for (const p of (ps as { id: string; name: string }[] | null) ?? []) {
      partnerNames.set(p.id, p.name);
    }
  } catch {
    /* 無くても動く */
  }

  // グループ化: partner_id + amount でキー
  interface Group {
    partnerId: string | null;
    isIncome: boolean;
    amount: number;
    accountCode: string;
    accountName: string;
    descriptions: string[];
    dates: string[];
  }
  const groups = new Map<string, Group>();
  for (const j of rows) {
    const lines = j.journal_lines ?? [];
    if (lines.length === 0) continue;
    const picked = pickRecurringLine(lines, categories);
    if (!picked) continue;
    const primary = picked.line;
    const partnerId = primary.partner_id ?? lines.find((l) => l.partner_id)?.partner_id ?? null;
    const key = `${partnerId ?? "_no_partner"}:${picked.isIncome ? "in" : "out"}:${picked.amount}`;
    let g = groups.get(key);
    if (!g) {
      g = {
        partnerId,
        isIncome: picked.isIncome,
        amount: picked.amount,
        accountCode: primary.account_code,
        accountName: primary.account_name,
        descriptions: [],
        dates: [],
      };
      groups.set(key, g);
    }
    if (j.description) g.descriptions.push(j.description);
    g.dates.push(j.date);
  }

  // 候補化: 3 件以上 + 一定の周期性
  const out: RecurringCandidate[] = [];
  for (const [key, g] of groups) {
    if (g.dates.length < 3) continue;
    // 日付差を計算 (新しい順 → 古い順にソート)
    const sorted = [...g.dates].sort();
    const gaps: number[] = [];
    for (let i = 1; i < sorted.length; i++) {
      const a = new Date(sorted[i - 1]).getTime();
      const b = new Date(sorted[i]).getTime();
      gaps.push((b - a) / (24 * 3600 * 1000));
    }
    const avgGap = gaps.reduce((a, b) => a + b, 0) / gaps.length;
    let rhythm: RecurringCandidate["rhythm"];
    if (avgGap >= 25 && avgGap <= 35) rhythm = "monthly";
    else if (avgGap >= 5 && avgGap <= 9) rhythm = "weekly";
    else rhythm = "irregular";
    if (rhythm === "irregular") continue; // 不規則は除外

    // description は最頻値 (なければ最初の物)
    const dCount = new Map<string, number>();
    for (const d of g.descriptions) {
      dCount.set(d, (dCount.get(d) ?? 0) + 1);
    }
    let topDesc = g.descriptions[0] ?? "(摘要なし)";
    let topN = 0;
    for (const [d, n] of dCount) {
      if (n > topN) {
        topN = n;
        topDesc = d;
      }
    }

    const partnerName = g.partnerId ? partnerNames.get(g.partnerId) ?? null : null;
    out.push({
      key,
      partnerId: g.partnerId,
      partnerName,
      // 明細の摘要は月ごとに日付などが変わる (「ﾃﾞﾝｷﾘﾖｳｷﾝ 0627」) ので、そのままでは翌月に当たらない
      matchText: (partnerName ?? "").trim() || ruleTextFromDescription(topDesc),
      isIncome: g.isIncome,
      description: topDesc,
      amount: g.amount,
      occurrences: g.dates.length,
      avgIntervalDays: Math.round(avgGap),
      rhythm,
      lastSeen: sorted[sorted.length - 1],
      accountCode: g.accountCode,
      accountName: g.accountName,
    });
  }

  // 出現回数順
  out.sort((a, b) => b.occurrences - a.occurrences);
  return out;
}

/**
 * Round 28 ㊦: 定期取引候補をワンクリックで auto_rules に登録する.
 *
 * 銀行明細取込時に「同 partner / 近い金額」の取引へ勘定科目を自動提案させる。
 * match_text は取引先名 (なければ摘要) を contains マッチ。金額は ±3% の窓。
 * 戻り値は INSERT した行の id。
 */
export async function createAutoRuleFromCandidate(
  c: RecurringCandidate,
): Promise<string> {
  const matchText = (c.matchText ?? "").trim();
  if (!matchText) throw new Error("ルール化できる取引先名/摘要がありません");
  const lo = Math.round(c.amount * 0.97);
  const hi = Math.round(c.amount * 1.03);
  const { data, error } = await db
    .from("auto_rules")
    .insert({
      bank_account_id: null,
      is_income: c.isIncome ? 1 : 0,
      match_text: matchText,
      match_type: "contains",
      amount_min: lo,
      amount_max: hi,
      priority: 50,
      action_type: "suggest_journal",
      account_code: c.accountCode,
      account_name: c.accountName,
      tax_code: null,
      partner_id: c.partnerId,
    })
    .select("id")
    .single();
  if (error) throw error;
  return (data as { id: string }).id;
}

/**
 * 既に同等の auto_rule が登録済みかどうかを判定する (match_text + account_code の一致)。
 * ダッシュボードで「ルール済」表示を出すために使う。
 */
export async function listRuledMatchTexts(): Promise<Set<string>> {
  const { data } = await db.from("auto_rules").select("match_text, account_code");
  const set = new Set<string>();
  for (const r of (data as { match_text: string; account_code: string | null }[] | null) ?? []) {
    set.add(recurringRuleKey(r.match_text, r.account_code));
  }
  return set;
}
