import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { installTestDb, type TestDb } from "@/test-stubs/test-db";
import {
  compareLedgerWithBooks,
  createFixedAsset,
  createSubsidyJournal,
  depreciableCost,
  depreciationPlan,
  findPurchaseJournalCandidates,
  findStalePostings,
  fixedAssetInputProblem,
  postDepreciation,
  purchaseTaxCodeForAssetAccount,
  repostDepreciation,
  subsidyReceivedLater,
  updateFixedAsset,
  usedAssetUsefulLife,
  type FixedAssetInput,
} from "@/lib/fixed-assets";
import { createJournal } from "@/lib/journal-save";
import { crossCheckFixedAssets } from "@/lib/etax/cross-check";
import type { FixedAsset, FixedAssetDepreciation } from "@/types";

const asset = (over: Partial<FixedAsset> = {}): FixedAsset => ({
  id: "a1",
  user_id: "local",
  name: "乗用車 (架空)",
  asset_account_code: "162",
  acquisition_date: "2026-06-17",
  acquisition_cost: 5_000_000,
  useful_life_years: 6,
  depreciation_method: "straight_line",
  business_ratio: 80,
  residual_value: 0,
  status: "active",
  disposed_at: null,
  notes: null,
  created_at: "2026-06-17",
  ...over,
});

describe("中古の資産の耐用年数 (簡便法)", () => {
  it("一部を過ぎたもの: (法定 − 経過) + 経過 × 20%、1 年未満は切り捨て", () => {
    // 6 年 = 72 か月、経過 30 か月: (72 − 30) + 6 = 48 か月 = 4 年
    expect(usedAssetUsefulLife(6, 30)).toBe(4);
    // 経過 13 か月: (72 − 13) + 2 (2.6 の切り捨て) = 61 か月 → 5 年
    expect(usedAssetUsefulLife(6, 13)).toBe(5);
    // 15 年・経過 60 か月: 120 + 12 = 132 か月 = 11 年
    expect(usedAssetUsefulLife(15, 60)).toBe(11);
    // 経過 0 か月 = 新品と同じ
    expect(usedAssetUsefulLife(4, 0)).toBe(4);
  });
  it("全部を過ぎたもの: 法定 × 20%。2 年に満たない時は 2 年", () => {
    expect(usedAssetUsefulLife(6, 72)).toBe(2); // 14.4 か月 → 1 年 → 2 年
    expect(usedAssetUsefulLife(6, 200)).toBe(2);
    expect(usedAssetUsefulLife(15, 180)).toBe(3); // 36 か月
  });
});

describe("補助金 (国庫補助金等) を差し引いて償却する", () => {
  it("償却の基になる額 = 取得価額 − 補助金。取得価額を超える補助金は丸める", () => {
    expect(depreciableCost(asset({ subsidy_amount: 1_000_000 }))).toBe(4_000_000);
    expect(depreciableCost(asset({ subsidy_amount: null }))).toBe(5_000_000);
    expect(depreciableCost(asset({ subsidy_amount: 9_000_000 }))).toBe(0);
  });
  it("6 月に取得した 6 年の車: 7 か月分。事業で使う割合 80% の分だけを経費にする", () => {
    // 補助金なし: 5,000,000 × 0.167 = 835,000 → 7/12 = 487,083
    const plain = depreciationPlan(asset(), 2026);
    expect(plain.depreciation).toBe(487_083);
    expect(plain.business).toBe(389_666);
    expect(plain.privatePart).toBe(97_417);
    // 補助金 100 万円: 4,000,000 × 0.167 = 668,000 → 7/12 = 389,666
    const withSubsidy = depreciationPlan(asset({ subsidy_amount: 1_000_000 }), 2026);
    expect(withSubsidy.depreciation).toBe(389_666);
    expect(withSubsidy.business).toBe(311_732);
    expect(withSubsidy.bookValue).toBe(4_000_000 - 389_666);
    // 翌年は 12 か月分
    expect(depreciationPlan(asset({ subsidy_amount: 1_000_000 }), 2027).depreciation).toBe(668_000);
  });
  it("仕訳化した後で補助金を入れると、その年の償却が台帳の計算と違うと分かる", () => {
    const record: FixedAssetDepreciation = {
      id: "r1",
      fixed_asset_id: "a1",
      fiscal_year: 2026,
      depreciation_amount: 487_083,
      book_value_after: 5_000_000 - 487_083,
      posted_journal_id: "j1",
    } as FixedAssetDepreciation;
    expect(findStalePostings(asset(), [record])).toEqual([]);
    const stale = findStalePostings(asset({ subsidy_amount: 1_000_000 }), [record]);
    expect(stale.map((s) => [s.record.fiscal_year, s.expected])).toEqual([[2026, 389_666]]);
  });
});

describe("固定資産を買った時の税区分", () => {
  it("車・建物・備品・ソフトウェアは課税仕入、土地は非課税", () => {
    expect(purchaseTaxCodeForAssetAccount("162")).toBe("P10");
    expect(purchaseTaxCodeForAssetAccount("160")).toBe("P10");
    expect(purchaseTaxCodeForAssetAccount("165")).toBe("P10");
    expect(purchaseTaxCodeForAssetAccount("164")).toBe("EXM");
  });
});

describe("入力の確かめ", () => {
  const input = (over: Partial<FixedAssetInput> = {}): FixedAssetInput => ({
    name: "乗用車",
    asset_account_code: "162",
    acquisition_date: "2026-06-17",
    acquisition_cost: 3_000_000,
    useful_life_years: 6,
    depreciation_method: "straight_line",
    business_ratio: 80,
    ...over,
  });
  it("問題のない入力", () => {
    expect(fixedAssetInputProblem(input())).toBeNull();
    expect(fixedAssetInputProblem(input({ asset_account_code: "164", depreciation_method: "none", useful_life_years: null }))).toBeNull();
  });
  it("誤り", () => {
    expect(fixedAssetInputProblem(input({ name: " " }))).toMatch(/名前/);
    expect(fixedAssetInputProblem(input({ asset_account_code: "699" }))).toMatch(/科目/);
    expect(fixedAssetInputProblem(input({ acquisition_cost: 0 }))).toMatch(/取得価額/);
    expect(fixedAssetInputProblem(input({ useful_life_years: 1 }))).toMatch(/耐用年数/);
    expect(fixedAssetInputProblem(input({ business_ratio: 120 }))).toMatch(/割合/);
    expect(fixedAssetInputProblem(input({ business_ratio: NaN }))).toMatch(/割合/);
    expect(fixedAssetInputProblem(input({ subsidy_amount: 3_000_001 }))).toMatch(/補助金/);
  });
});

describe("登録・償却の仕訳化・作り直し (DB)", () => {
  let t: TestDb;
  beforeEach(() => {
    t = installTestDb();
  });
  afterEach(() => t.close());

  const base: FixedAssetInput = {
    name: "乗用車 (架空)",
    asset_account_code: "162",
    acquisition_date: "2026-06-17",
    acquisition_cost: 5_000_000,
    useful_life_years: 6,
    depreciation_method: "straight_line",
    business_ratio: 80,
  };
  const loadAsset = (id: string) => t.all<FixedAsset>("SELECT * FROM fixed_assets WHERE id = ?", id)[0];
  const linesOf = (journalId: string) =>
    t.all<{ account_code: string; debit_amount: number; credit_amount: number }>(
      "SELECT account_code, debit_amount, credit_amount FROM journal_lines WHERE journal_id = ? ORDER BY account_code",
      journalId,
    );

  it("12/31 付で 減価償却費 (事業分) + 事業主貸 (家事分) / 車両運搬具。二重には作らない", async () => {
    const id = await createFixedAsset(base);
    const posted = await postDepreciation(2026, [loadAsset(id)]);
    expect(posted).toHaveLength(1);
    const rec = t.all<FixedAssetDepreciation>("SELECT * FROM fixed_asset_depreciations");
    expect(rec).toHaveLength(1);
    expect(rec[0].depreciation_amount).toBe(487_083);
    const journal = t.all<{ date: string; is_adjustment: number }>(
      "SELECT date, is_adjustment FROM journals WHERE id = ?",
      rec[0].posted_journal_id,
    )[0];
    expect(journal).toEqual({ date: "2026-12-31", is_adjustment: 1 });
    expect(linesOf(rec[0].posted_journal_id as string)).toEqual([
      { account_code: "162", debit_amount: 0, credit_amount: 487_083 },
      { account_code: "190", debit_amount: 97_417, credit_amount: 0 },
      { account_code: "611", debit_amount: 389_666, credit_amount: 0 },
    ]);
    expect(await postDepreciation(2026, [loadAsset(id)])).toEqual([]);
  });

  it("補助金を入れた後に作り直すと、古い仕訳と記録を消して新しい額で作る", async () => {
    const id = await createFixedAsset(base);
    await postDepreciation(2026, [loadAsset(id)]);
    const oldJournal = t.all<{ posted_journal_id: string }>("SELECT posted_journal_id FROM fixed_asset_depreciations")[0]
      .posted_journal_id;
    await updateFixedAsset(id, {
      ...base,
      subsidy_amount: 1_000_000,
      subsidy_name: "クリーンエネルギー自動車導入促進補助金",
      subsidy_received_on: "2026-10-01",
    });
    const a = loadAsset(id);
    expect(a.subsidy_amount).toBe(1_000_000);
    const records = t.all<FixedAssetDepreciation>("SELECT * FROM fixed_asset_depreciations");
    expect(findStalePostings(a, records)).toHaveLength(1);

    const plan = await repostDepreciation(a, 2026);
    expect(plan?.depreciation).toBe(389_666);
    const after = t.all<FixedAssetDepreciation>("SELECT * FROM fixed_asset_depreciations");
    expect(after).toHaveLength(1);
    expect(after[0].depreciation_amount).toBe(389_666);
    expect(t.all("SELECT id FROM journals WHERE id = ?", oldJournal)).toEqual([]);
    expect(linesOf(after[0].posted_journal_id as string)).toEqual([
      { account_code: "162", debit_amount: 0, credit_amount: 389_666 },
      { account_code: "190", debit_amount: 77_934, credit_amount: 0 },
      { account_code: "611", debit_amount: 311_732, credit_amount: 0 },
    ]);
    expect(findStalePostings(a, after)).toEqual([]);
  });

  it("補助金の入金の仕訳: 借方 普通預金 (個人の口座なら事業主貸) / 貸方 車両運搬具。どちらも不課税 (対象外)", async () => {
    const j = await createSubsidyJournal(
      { name: "乗用車", asset_account_code: "162" },
      { amount: 1_000_000, date: "2026-10-01", depositTo: "190", subsidyName: "CEV 補助金" },
    );
    expect(
      t.all("SELECT account_code, debit_amount, credit_amount, tax_code FROM journal_lines WHERE journal_id = ? ORDER BY account_code", j),
    ).toEqual([
      { account_code: "162", debit_amount: 0, credit_amount: 1_000_000, tax_code: "OUT" },
      { account_code: "190", debit_amount: 1_000_000, credit_amount: 0, tax_code: "OUT" },
    ]);
  });

  it("買った時の仕訳の候補: 同じ科目の借方があるもの。金額が同じものを先に", async () => {
    const line = (code: string, debit: number, credit: number) => ({
      account_code: code,
      account_name: code,
      debit_amount: debit,
      credit_amount: credit,
      tax_code: "OUT",
      tax_amount: 0,
      partner_id: null,
      memo: null,
    });
    const near = await createJournal({
      date: "2026-06-17",
      description: "頭金",
      lines: [line("162", 500_000, 0), line("110", 0, 500_000)],
    });
    const exact = await createJournal({
      date: "2026-06-30",
      description: "車の代金",
      lines: [line("162", 5_000_000, 0), line("110", 0, 5_000_000)],
    });
    await createJournal({
      date: "2026-06-20",
      description: "パソコン",
      lines: [line("163", 200_000, 0), line("110", 0, 200_000)],
    });
    await createJournal({
      date: "2025-12-01",
      description: "前の年の車",
      lines: [line("162", 5_000_000, 0), line("110", 0, 5_000_000)],
    });
    const found = await findPurchaseJournalCandidates({
      asset_account_code: "162",
      acquisition_date: "2026-06-17",
      acquisition_cost: 5_000_000,
    });
    expect(found.map((c) => c.journalId)).toEqual([exact, near]);
  });
});

describe("台帳と帳簿の残高を照らす", () => {
  const car = asset({ subsidy_amount: 1_000_000, subsidy_received_on: "2026-10-01" });
  const l = (date: string, account_code: string, debit: number, credit: number) => ({
    date,
    account_code,
    debit_amount: debit,
    credit_amount: credit,
  });
  // 買った時 + 補助金 + 2026 年の償却 (補助金を差し引いた額)
  const books = [
    l("2026-06-17", "162", 5_000_000, 0),
    l("2026-06-17", "110", 0, 5_000_000),
    l("2026-10-01", "110", 1_000_000, 0),
    l("2026-10-01", "162", 0, 1_000_000),
    l("2026-12-31", "162", 0, 389_666),
  ];

  it("全部の仕訳があれば合う", () => {
    expect(compareLedgerWithBooks([car], books, 2026)).toEqual([]);
    expect(crossCheckFixedAssets([car], books, 2026)).toEqual([]);
  });

  it("補助金の入金の仕訳が無い・償却を仕訳化していない・台帳に無い資産", () => {
    expect(compareLedgerWithBooks([car], books.filter((x) => x.date !== "2026-10-01"), 2026)).toEqual([
      { code: "162", name: "車両運搬具", ledger: 3_610_334, books: 4_610_334 },
    ]);
    expect(compareLedgerWithBooks([car], books.filter((x) => x.date !== "2026-12-31"), 2026)).toEqual([
      { code: "162", name: "車両運搬具", ledger: 3_610_334, books: 4_000_000 },
    ]);
    const pc = [l("2026-03-01", "163", 300_000, 0), l("2026-03-01", "110", 0, 300_000)];
    const issues = crossCheckFixedAssets([car], [...books, ...pc], 2026);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toContain("工具器具備品");
    expect(issues[0]).toContain("台帳に登録していない資産");
    // 次の年の仕訳は、その年の残高に入れない
    expect(compareLedgerWithBooks([car], [...books, l("2027-01-10", "162", 100_000, 0)], 2026)).toEqual([]);
  });

  it("補助金の明細書を付けた時と、補助金を翌年に受けた時の案内", () => {
    const issues = crossCheckFixedAssets([car], books, 2026, [
      { name: "架空の補助金", amount: 1_000_000, excluded: 1_000_000, receivedOn: "2026-10-01" },
    ]);
    expect(issues).toHaveLength(1);
    // 台帳に入っていない項目だけを案内する (受けた日は入っているので、案内しない)
    expect(issues[0]).toContain("交付した者の区分・補助金の返還を要しないことが確定した日が入っていません");
    expect(issues[0]).not.toContain("補助金を受けた日");
    expect(issues[0]).toContain("e-Tax の画面で入れてください。");
    const complete = crossCheckFixedAssets([car], books, 2026, [
      {
        name: "架空の補助金",
        amount: 1_000_000,
        excluded: 1_000_000,
        receivedOn: "2026-10-01",
        grantorKind: 3,
        fixedOn: "2026-10-01",
      },
    ]);
    expect(complete).toHaveLength(1);
    expect(complete[0]).not.toContain("入っていません");
    expect(complete[0]).toContain("内容を確かめてください");
    const late = asset({ subsidy_amount: 1_000_000, subsidy_received_on: "2027-02-01", acquisition_date: "2026-11-20" });
    expect(subsidyReceivedLater(late)).toBe(true);
    expect(subsidyReceivedLater(car)).toBe(false);
    const lateIssues = crossCheckFixedAssets([late], [], 2026);
    expect(lateIssues.some((t) => t.includes("翌年以後に受けています"))).toBe(true);
  });
});

describe("台帳の画面: その年の償却をまだ仕訳化していない資産", () => {
  const car = asset({ subsidy_amount: 1_000_000, subsidy_received_on: "2026-10-01" });
  const l = (date: string, account_code: string, debit: number, credit: number) => ({
    date,
    account_code,
    debit_amount: debit,
    credit_amount: credit,
  });
  const beforePosting = [l("2026-06-17", "162", 5_000_000, 0), l("2026-10-01", "162", 0, 1_000_000)];
  it("償却の前の額 (取得価額 − 補助金) で比べるので、年の途中でも合う", () => {
    expect(compareLedgerWithBooks([car], beforePosting, 2026, new Set())).toEqual([]);
    // 補助金の入金の仕訳が無いことは、年の途中でも分かる
    expect(compareLedgerWithBooks([car], beforePosting.slice(0, 1), 2026, new Set())).toEqual([
      { code: "162", name: "車両運搬具", ledger: 4_000_000, books: 5_000_000 },
    ]);
    // 仕訳化した資産は、償却の後の額で比べる
    expect(
      compareLedgerWithBooks([car], [...beforePosting, l("2026-12-31", "162", 0, 389_666)], 2026, new Set([car.id])),
    ).toEqual([]);
  });
});
