import { describe, it, expect, afterEach } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { installTestDb, loadMigrations, type TestDb } from "@/test-stubs/test-db";
import { TAX_CLASSES } from "@/lib/tax-classes";

/**
 * 新規インストール (空の DB) からマイグレーションを順に適用できることの回帰テスト。
 *
 * 開発機の DB は v1 から順に育ってきたので、途中のマイグレーションが
 * 「既に何か入っている DB」でしか通らない書き方になっても気付けない。
 * 別の Mac に初めて入れた時にだけ壊れる、という事故をここで止める。
 */
describe("DB マイグレーション (新規インストール)", () => {
  let t: TestDb | null = null;
  afterEach(() => {
    t?.close();
    t = null;
  });

  it("lib.rs の sql_migrations は 1 から欠番・重複なく並んでいる", () => {
    const versions = loadMigrations().map((m) => m.version);
    expect(versions.length).toBeGreaterThan(0);
    expect(versions).toEqual(versions.map((_, i) => i + 1));
  });

  it("空の DB に全マイグレーションを適用できる", () => {
    t = installTestDb();
    const tables = t
      .all<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )
      .map((r) => r.name);
    // アプリが読み書きする主要テーブルが揃っていること
    for (const name of [
      "accounts",
      "app_settings",
      "auto_rules",
      "bank_accounts",
      "bank_transactions",
      "biz_allocations",
      "fixed_asset_depreciations",
      "fixed_assets",
      "invoice_items",
      "invoices",
      "issuer_settings",
      "journal_lines",
      "journals",
      "partners",
      "photo_inbox",
      "photo_scan_log",
      "receipts",
      "tax_classes",
      "tax_return_expenses",
      "tax_returns",
      "withholding_slips",
    ]) {
      expect(tables, `テーブル ${name}`).toContain(name);
    }
    expect(t.scalar<string>("PRAGMA integrity_check")).toBe("ok");
    expect(t.all("PRAGMA foreign_key_check")).toEqual([]);
  });

  it("税区分マスタが投入され、コード内の TAX_CLASSES と一致する", () => {
    t = installTestDb();
    const rows = t.all<{ code: string; rate: number }>(
      "SELECT code, rate FROM tax_classes ORDER BY code",
    );
    const fromCode = TAX_CLASSES.map((c) => ({ code: c.code, rate: c.rate })).sort((a, b) =>
      a.code.localeCompare(b.code),
    );
    expect(rows.map((r) => ({ code: r.code, rate: r.rate }))).toEqual(fromCode);
  });

  it("新規インストール直後は勘定科目テーブルが空 (既定科目はコード側が正)", () => {
    // ここが空であることを前提に、科目の解決は DEFAULT_ACCOUNTS を土台にしている。
    // 将来シードを入れる場合は journal-commit / 集計側の前提も合わせて見直すこと。
    t = installTestDb();
    expect(t.scalar("SELECT COUNT(*) FROM accounts")).toBe(0);
  });
});

describe("v14: photo_inbox.state_changed_at はトリガで維持される", () => {
  let t: TestDb | null = null;
  afterEach(() => {
    t?.close();
    t = null;
  });
  const changedAt = (id: string) =>
    t!.scalar<string | null>("SELECT state_changed_at FROM photo_inbox WHERE id = ?", id);

  it("追加した時と、state が変わった時だけ更新される", () => {
    t = installTestDb();
    t.raw.exec(
      "INSERT INTO photo_inbox (id, source_asset_id, taken_at) VALUES ('a', 'asset-a', '2020-01-01T00:00:00Z')",
    );
    const inserted = changedAt("a");
    expect(inserted).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);

    // state 以外の列を更新しても変わらない
    t.raw.exec("UPDATE photo_inbox SET state_changed_at = '2001-01-01T00:00:00Z' WHERE id = 'a'");
    t.raw.exec("UPDATE photo_inbox SET ocr_text = 'x', last_viewed_at = 'y' WHERE id = 'a'");
    expect(changedAt("a")).toBe("2001-01-01T00:00:00Z");
    // 同じ state を書いても変わらない
    t.raw.exec("UPDATE photo_inbox SET state = 'candidate' WHERE id = 'a'");
    expect(changedAt("a")).toBe("2001-01-01T00:00:00Z");
    // state が変わったら「いま」になる
    t.raw.exec("UPDATE photo_inbox SET state = 'dismissed' WHERE id = 'a'");
    expect(changedAt("a")).not.toBe("2001-01-01T00:00:00Z");
    expect(changedAt("a")).toMatch(/^20\d{2}-/);
  });

  it("明示的に指定して追加した値は尊重する (復元・取り消しで元の時刻を戻せる)", () => {
    t = installTestDb();
    t.raw.exec(
      `INSERT INTO photo_inbox (id, source_asset_id, taken_at, state, state_changed_at)
       VALUES ('b', 'asset-b', '2020-01-01T00:00:00Z', 'dismissed', '2024-05-05T00:00:00Z')`,
    );
    expect(changedAt("b")).toBe("2024-05-05T00:00:00Z");
  });

  it("既存データの移行: 破棄済みは『いま』から数え直し、それ以外は受信箱に入った時刻", () => {
    // v13 までを適用した DB に既存行を入れてから v14 を適用する
    const raw = new DatabaseSync(":memory:");
    const migs = loadMigrations();
    for (const m of migs.filter((x) => x.version <= 13)) raw.exec(m.sql);
    raw.exec(`
      INSERT INTO photo_inbox (id, source_asset_id, taken_at, detected_at, state) VALUES
        ('old-dismissed', 'a1', '2020-01-01T00:00:00Z', '2020-01-02 00:00:00', 'dismissed'),
        ('old-candidate', 'a2', '2020-01-01T00:00:00Z', '2020-01-03 00:00:00', 'candidate');
      INSERT INTO receipts (id, image_url) VALUES ('r', 'local://receipts/x.jpg');
      INSERT INTO photo_inbox (id, source_asset_id, taken_at, detected_at, state, imported_receipt_id, imported_at) VALUES
        ('old-imported', 'a3', '2020-01-01T00:00:00Z', '2020-01-04 00:00:00', 'imported', 'r', '2020-02-02T00:00:00Z');
    `);
    raw.exec(migs.find((x) => x.version === 14)!.sql);
    const get = (id: string) =>
      (raw.prepare("SELECT state_changed_at AS v FROM photo_inbox WHERE id = ?").get(id) as { v: string }).v;
    expect(get("old-dismissed").slice(0, 4)).not.toBe("2020"); // 物理削除までの猶予を数え直す
    expect(get("old-candidate")).toBe("2020-01-03 00:00:00");
    expect(get("old-imported")).toBe("2020-02-02T00:00:00Z");
    raw.close();
  });
});

describe("DB マイグレーション v17 (給与所得のある年の申告)", () => {
  it("源泉徴収票は「給与」になり、確定申告で直接入れていた社会保険料・源泉徴収税額を extra_* に移す", () => {
    const raw = new DatabaseSync(":memory:");
    const migs = loadMigrations();
    for (const m of migs.filter((x) => x.version <= 16)) raw.exec(m.sql);
    raw.exec(`
      INSERT INTO withholding_slips (id, year, payment_amount, withholding_tax, social_insurance) VALUES
        ('s1', 2025, 1200000, 20000, 150000),
        ('s2', 2025, 300000, 30630, 0);
      INSERT INTO tax_returns (id, year, social_insurance_deduction, withholding_total) VALUES
        ('with-slips', 2025, 150000, 50630),
        ('typed', 2024, 210000, 5000),
        ('more-than-slips', 2023, 0, 0);
      INSERT INTO withholding_slips (id, year, payment_amount, withholding_tax, social_insurance) VALUES
        ('s3', 2023, 100000, 1000, 9000);
    `);
    raw.exec(migs.find((x) => x.version === 17)!.sql);
    const slips = raw.prepare("SELECT id, income_kind, shumoku FROM withholding_slips ORDER BY id").all();
    expect(slips).toEqual([
      { id: "s1", income_kind: "salary", shumoku: null },
      { id: "s2", income_kind: "salary", shumoku: null },
      { id: "s3", income_kind: "salary", shumoku: null },
    ]);
    const returns = raw
      .prepare(
        "SELECT id, salary_revenue, salary_income, extra_social_insurance, extra_withholding FROM tax_returns ORDER BY id",
      )
      .all();
    expect(returns).toEqual([
      // 源泉徴収票の分は、源泉徴収票から足すので extra に入れない
      { id: "more-than-slips", salary_revenue: 0, salary_income: 0, extra_social_insurance: 0, extra_withholding: 0 },
      // 源泉徴収票の無い年: 画面で入れていた額
      { id: "typed", salary_revenue: 0, salary_income: 0, extra_social_insurance: 210000, extra_withholding: 5000 },
      { id: "with-slips", salary_revenue: 0, salary_income: 0, extra_social_insurance: 0, extra_withholding: 0 },
    ]);
    // 種類は 2 つだけ
    expect(() => raw.exec("UPDATE withholding_slips SET income_kind = 'pension' WHERE id = 's1'")).toThrow();
    raw.close();
  });
});

describe("DB マイグレーション v18 (固定資産の補助金・公的年金等・純損失の繰越し)", () => {
  it("源泉徴収票を作り直しても中身は残り、「公的年金等」を入れられる。これまでの申告から純損失・合計所得金額を求める", () => {
    const raw = new DatabaseSync(":memory:");
    const migs = loadMigrations();
    for (const m of migs.filter((x) => x.version <= 17)) raw.exec(m.sql);
    raw.exec(`
      INSERT INTO withholding_slips (id, year, payer_name, payment_amount, withholding_tax, social_insurance, income_kind, shumoku)
      VALUES ('s1', 2025, '株式会社サンプル', 1200000, 20000, 150000, 'salary', '給料'),
             ('s2', 2025, '架空デザイン事務所', 300000, 30630, 0, 'business', '報酬');
      INSERT INTO tax_returns (id, year, return_type, income_total, blue_special_deduction, salary_income) VALUES
        ('profit', 2025, 'blue', 2000000, 650000, 550000),
        -- 古い版で、赤字なのに青色申告特別控除を満額のまま保存した行
        ('loss-blue', 2024, 'blue', -1000000, 650000, 300000),
        ('loss-white', 2023, 'white', -500000, 0, 0);
      INSERT INTO fixed_assets (id, name, asset_account_code, acquisition_date, acquisition_cost, useful_life_years)
      VALUES ('car', '乗用車', '162', '2026-06-17', 3300000, 6);
    `);
    raw.exec(migs.find((x) => x.version === 18)!.sql);

    expect(raw.prepare("SELECT id, payer_name, income_kind, shumoku, pension_over_65 FROM withholding_slips ORDER BY id").all()).toEqual([
      { id: "s1", payer_name: "株式会社サンプル", income_kind: "salary", shumoku: "給料", pension_over_65: 0 },
      { id: "s2", payer_name: "架空デザイン事務所", income_kind: "business", shumoku: "報酬", pension_over_65: 0 },
    ]);
    raw.exec("INSERT INTO withholding_slips (id, year, income_kind, pension_over_65) VALUES ('s3', 2025, 'pension', 1)");
    expect(() => raw.exec("INSERT INTO withholding_slips (id, year, income_kind) VALUES ('s4', 2025, 'other')")).toThrow();

    expect(raw.prepare("SELECT id, total_income, net_loss, loss_carryforward_used FROM tax_returns ORDER BY id").all()).toEqual([
      // 赤字の年: 青色申告特別控除は引けない → −1,000,000 + 300,000 = −700,000 を繰り越せる
      { id: "loss-blue", total_income: 0, net_loss: 700000, loss_carryforward_used: 0 },
      // 白色申告の赤字は繰り越せない
      { id: "loss-white", total_income: 0, net_loss: 0, loss_carryforward_used: 0 },
      { id: "profit", total_income: 1900000, net_loss: 0, loss_carryforward_used: 0 },
    ]);
    expect(raw.prepare("SELECT subsidy_amount, purchase_journal_id FROM fixed_assets").all()).toEqual([
      { subsidy_amount: 0, purchase_journal_id: null },
    ]);
    raw.close();
  });
});

describe("DB マイグレーション v19 (インボイスの無い仕入・固定資産を手放す・譲渡所得)", () => {
  it("税区分「インボイスなし」を足し、固定資産・確定申告の行はそのまま新しい列を持つ", () => {
    const raw = new DatabaseSync(":memory:");
    raw.exec("PRAGMA foreign_keys = ON;");
    const migs = loadMigrations();
    for (const m of migs.filter((x) => x.version <= 18)) raw.exec(m.sql);
    raw.exec(`
      INSERT INTO fixed_assets (id, name, asset_account_code, acquisition_date, acquisition_cost, useful_life_years, subsidy_amount)
      VALUES ('car', '乗用車', '162', '2026-06-17', 3300000, 6, 1000000);
      INSERT INTO tax_returns (id, year, return_type, income_total) VALUES ('tr', 2025, 'blue', 2000000);
      INSERT INTO journals (id, date, description) VALUES ('j1', '2026-06-30', '売却 乗用車');
    `);
    raw.exec(migs.find((x) => x.version === 19)!.sql);

    expect(
      raw.prepare("SELECT code, rate, kind, reduced FROM tax_classes WHERE code IN ('P10N', 'P08RN') ORDER BY code").all(),
    ).toEqual([
      { code: "P08RN", rate: 8, kind: "taxable_purchase", reduced: 1 },
      { code: "P10N", rate: 10, kind: "taxable_purchase", reduced: 0 },
    ]);
    expect(
      raw
        .prepare(
          "SELECT subsidy_amount, disposal_kind, disposal_price, disposal_journal_id, expense_rule, subsidy_grantor_kind, subsidy_fixed_on FROM fixed_assets",
        )
        .all(),
    ).toEqual([
      {
        subsidy_amount: 1000000,
        disposal_kind: null,
        disposal_price: 0,
        disposal_journal_id: null,
        expense_rule: null,
        subsidy_grantor_kind: null,
        subsidy_fixed_on: null,
      },
    ]);
    expect(raw.prepare("SELECT income_total, transfer_income, transfer_detail FROM tax_returns").all()).toEqual([
      { income_total: 2000000, transfer_income: 0, transfer_detail: null },
    ]);
    // 手放した時の仕訳を仕訳帳で消しても、台帳の行は残る (結び付きだけ外れる)
    raw.exec("UPDATE fixed_assets SET status = 'sold', disposal_journal_id = 'j1' WHERE id = 'car'");
    raw.exec("DELETE FROM journals WHERE id = 'j1'");
    expect(raw.prepare("SELECT status, disposal_journal_id FROM fixed_assets").all()).toEqual([
      { status: "sold", disposal_journal_id: null },
    ]);
    // インボイスなしの税区分を仕訳に付けられる (税区分マスタの外部キー)
    raw.exec(`
      INSERT INTO journals (id, date, description) VALUES ('j2', '2026-07-01', '修繕');
      INSERT INTO journal_lines (id, journal_id, account_code, account_name, debit_amount, tax_code) VALUES ('l1', 'j2', '612', '修繕費', 33000, 'P10N');
    `);
    expect(raw.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    raw.close();
  });
});
