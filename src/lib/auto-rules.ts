/**
 * 自動登録ルールのマッチング・学習ロジック
 */

import { db } from "@/lib/localDb";
import { normalizeStatementText } from "@/lib/card-settlement";
import { classifyAccountCode, loadAccountCategoryMap, type AccountCategoryMap } from "@/lib/accounts";
import { addDaysToDateString } from "@/lib/date-utils";
import type { AutoRule, BankTransaction } from "@/types";

// 危険な regex パターン（catastrophic backtracking を誘発しやすい形）を検出する。
// 厳密な検証は不可能だが、代表的な「ネストした量指定子」を弾く。
function looksDangerousRegex(pattern: string): boolean {
  if (pattern.length > 200) return true;
  // (a+)+ / (a*)* / (.+)+ のようなパターンを大雑把に検出
  const suspicious = /\([^)]*[+*]\)[+*]/;
  return suspicious.test(pattern);
}

function safeRegexTest(pattern: string, input: string): boolean {
  if (looksDangerousRegex(pattern)) return false;
  try {
    const re = new RegExp(pattern);
    // 入力文字列が極端に長い場合は切り詰める
    const safeInput = input.length > 2000 ? input.slice(0, 2000) : input;
    return re.test(safeInput);
  } catch {
    return false;
  }
}

/**
 * ルールの文字が明細の摘要に当たるか (純関数)。
 * 銀行の摘要は半角カナ・小さいカナを大きく書いたもの (「ﾃﾞﾝｷﾘﾖｳｷﾝ」) が多いので、「含む」「始まる」は
 * 両方を同じ形 (全角・大きいカナ・空白なし) に揃えてから比べる。ルールに全角で「デンキ」と書いても「ﾃﾞﾝｷ」に当たる
 */
export function ruleTextMatches(rule: Pick<AutoRule, "match_text" | "match_type">, description: string): boolean {
  const desc = description || "";
  const needle = rule.match_text || "";
  if (!needle) return false;
  switch (rule.match_type) {
    case "contains":
      return (
        desc.toLowerCase().includes(needle.toLowerCase()) ||
        normalizeStatementText(desc).includes(normalizeStatementText(needle))
      );
    case "starts":
      return (
        desc.toLowerCase().startsWith(needle.toLowerCase()) ||
        normalizeStatementText(desc).startsWith(normalizeStatementText(needle))
      );
    case "equals":
      return desc === needle || normalizeStatementText(desc) === normalizeStatementText(needle);
    case "regex":
      return safeRegexTest(needle, desc);
  }
  return false;
}

/** 明細に当たるルール (口座・入出金・金額・文字) のうち、優先度の高い順 (純関数) */
export function matchingRules(
  rules: AutoRule[],
  tx: Pick<BankTransaction, "bank_account_id" | "description" | "amount" | "is_income">,
): AutoRule[] {
  return rules
    .filter((r) => {
      // 口座スコープ
      if (r.bank_account_id && r.bank_account_id !== tx.bank_account_id) return false;
      // 収支フィルタ
      if (r.is_income !== null && r.is_income !== undefined) {
        // is_income は SQLite から 0/1 (数値) で返る。boolean と === で比べると
        // 常に不一致になり、収支を指定したルールが 1 件も当たらなくなる。
        if (Boolean(r.is_income) !== Boolean(tx.is_income)) return false;
      }
      // 金額範囲
      const absAmount = Math.abs(tx.amount);
      if (r.amount_min != null && absAmount < r.amount_min) return false;
      if (r.amount_max != null && absAmount > r.amount_max) return false;
      return ruleTextMatches(r, tx.description);
    })
    .sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0));
}

/**
 * 1件の銀行明細に対して、最も優先度の高いマッチルールを返す
 */
export async function findMatchingRule(
  tx: Pick<BankTransaction, "bank_account_id" | "description" | "amount" | "is_income">
): Promise<AutoRule | null> {
  const { data: rules } = await db
    .from("auto_rules")
    .select("*")
    .eq("is_enabled", 1);

  if (!rules) return null;
  return matchingRules(rules as AutoRule[], tx)[0] || null;
}

/**
 * ルール適用履歴を1件追加。accepted が true なら「採用」、false なら「却下」。
 * ルール自体の applied_count / accepted_count も同時に更新する。
 */
export async function recordRuleApplication(
  ruleId: string,
  bankTransactionId: string | null,
  accepted: boolean
) {
  // 履歴行
  await db.from("auto_rule_applications").insert({
    rule_id: ruleId,
    bank_transaction_id: bankTransactionId,
    accepted: accepted ? 1 : 0,
  });

  // ルールのカウンタ更新
  const { data: r } = await db.from("auto_rules").select("*").eq("id", ruleId).single();
  if (!r) return;
  const rule = r as AutoRule;
  await db
    .from("auto_rules")
    .update({
      applied_count: (rule.applied_count ?? 0) + 1,
      accepted_count: (rule.accepted_count ?? 0) + (accepted ? 1 : 0),
    })
    .eq("id", ruleId);
}

// ──────────────────────────────────────────────────────────
// 見直したほうがよいルール
// ──────────────────────────────────────────────────────────

export type StaleRuleReason = "unused" | "shadowed" | "low_accuracy" | "duplicate" | "unknown_account";

export const STALE_RULE_REASON_LABEL: Record<StaleRuleReason, string> = {
  unused: "半年間、どの明細にも当たっていません",
  shadowed: "当たる明細には、いつも優先度の高いほかのルールが使われています",
  low_accuracy: "提案の半分以上が選び直されています",
  duplicate: "同じ条件のルールがほかにあります",
  unknown_account: "科目表に無い科目を指しています",
};

export interface StaleRule {
  rule: AutoRule;
  reasons: StaleRuleReason[];
}

/** 見直しの対象にする、作ってからの日数・当たらなかった期間 */
export const STALE_RULE_DAYS = 180;

/**
 * 有効なルールのうち、見直したほうがよいもの (純関数)。
 *   - 作ってから半年以上たち、直近半年の明細のどれにも当たっていない (サブスクの解約などで使われなくなった)
 *   - 当たる明細はあるが、いつも優先度の高いほかのルールが勝っている
 *   - 3 回以上提案して、採用が半分未満
 *   - 同じ条件 (文字・口座・入出金・金額・科目) のルールが先にある
 *   - 科目表に無い科目を指している
 * 判定は「無効にする」までで、消さない (利用者が有効に戻せる)
 */
export function findStaleRules(
  rules: AutoRule[],
  transactions: Array<Pick<BankTransaction, "bank_account_id" | "description" | "amount" | "is_income" | "date">>,
  opts: { today: string; categories?: AccountCategoryMap; days?: number },
): StaleRule[] {
  const days = opts.days ?? STALE_RULE_DAYS;
  const since = addDaysToDateString(opts.today, -days);
  const enabled = rules.filter((r) => Boolean(r.is_enabled));
  const recent = transactions.filter((t) => t.date >= since);

  const hits = new Map<string, number>();
  const wins = new Map<string, number>();
  for (const tx of recent) {
    const matched = matchingRules(enabled, tx);
    matched.forEach((r, i) => {
      hits.set(r.id, (hits.get(r.id) ?? 0) + 1);
      if (i === 0) wins.set(r.id, (wins.get(r.id) ?? 0) + 1);
    });
  }

  const ordered = [...enabled].sort(
    (a, b) => (b.priority ?? 0) - (a.priority ?? 0) || String(a.created_at).localeCompare(String(b.created_at)),
  );
  const seen = new Set<string>();
  const out: StaleRule[] = [];
  for (const r of ordered) {
    const reasons: StaleRuleReason[] = [];
    const key = [
      normalizeStatementText(r.match_text ?? ""),
      r.match_type,
      r.bank_account_id ?? "",
      r.is_income === null || r.is_income === undefined ? "any" : Boolean(r.is_income) ? "in" : "out",
      r.amount_min ?? "",
      r.amount_max ?? "",
      r.action_type,
      r.account_code ?? "",
    ].join("|");
    const duplicate = seen.has(key);
    seen.add(key);
    const created = String(r.created_at ?? "").slice(0, 10);
    if (created && created < since) {
      if (!hits.get(r.id)) reasons.push("unused");
      // 同じ条件のルールの 2 つ目以降は、負けるのが当たり前 (「同じ条件」の方で知らせる)
      else if (!wins.get(r.id) && !duplicate) reasons.push("shadowed");
    }
    const applied = Number(r.applied_count) || 0;
    if (applied >= 3 && (Number(r.accepted_count) || 0) / applied < 0.5) reasons.push("low_accuracy");
    if (duplicate) reasons.push("duplicate");
    if (r.action_type !== "ignore" && r.account_code && classifyAccountCode(r.account_code, opts.categories) === null) {
      reasons.push("unknown_account");
    }
    if (reasons.length > 0) out.push({ rule: r, reasons });
  }
  return out;
}

/** 見直したほうがよいルールを、明細と科目表を読んで探す */
export async function loadStaleRules(today: string): Promise<StaleRule[]> {
  const since = addDaysToDateString(today, -STALE_RULE_DAYS);
  const [{ data: rules }, { data: txs }, categories] = await Promise.all([
    db.from("auto_rules").select("*"),
    db.from("bank_transactions").select("bank_account_id, description, amount, is_income, date").gte("date", since),
    loadAccountCategoryMap(),
  ]);
  return findStaleRules(
    (rules as AutoRule[] | null) ?? [],
    (txs as Array<Pick<BankTransaction, "bank_account_id" | "description" | "amount" | "is_income" | "date">> | null) ?? [],
    { today, categories },
  );
}
