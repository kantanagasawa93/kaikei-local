import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { installTestDb, type TestDb } from "@/test-stubs/test-db";
import {
  addAllocation,
  allocationLabel,
  allocationMatcher,
  deleteAllocation,
  findVehicleCostCandidates,
  loadAllocationRows,
  recalculateAllocations,
  splitAllocation,
  vehicleCostCandidates,
  type AllocationRule,
} from "@/lib/allocations";

let t: TestDb;
beforeEach(() => {
  t = installTestDb();
});
afterEach(() => t.close());

let seq = 0;
/** 経費を 1 件、現金払いで計上する。 */
function expense(date: string, code: string, name: string, amount: number): string {
  const id = `j${++seq}`;
  t.raw.exec(`INSERT INTO journals (id, date, description) VALUES ('${id}', '${date}', '${name}')`);
  t.raw.exec(
    `INSERT INTO journal_lines (id, journal_id, account_code, account_name, debit_amount, credit_amount)
     VALUES ('${id}-d', '${id}', '${code}', '${name}', ${amount}, 0),
            ('${id}-c', '${id}', '100', '現金', 0, ${amount})`,
  );
  return id;
}

/** 科目の帳簿残高 (借方 − 貸方)。按分後に経費がいくら残っているか。 */
const balance = (code: string, year = 2025) =>
  t.scalar<number>(
    `SELECT COALESCE(SUM(l.debit_amount - l.credit_amount), 0)
       FROM journal_lines l JOIN journals j ON j.id = l.journal_id
      WHERE l.account_code = ? AND j.date BETWEEN ? AND ?`,
    code,
    `${year}-01-01`,
    `${year}-12-31`,
  );

describe("splitAllocation", () => {
  it("事業分は切り捨て、残りが家事分", () => {
    expect(splitAllocation(100_001, 50)).toEqual({ business: 50_000, private: 50_001 });
    expect(splitAllocation(120_000, 30)).toEqual({ business: 36_000, private: 84_000 });
    expect(splitAllocation(120_000, 100)).toEqual({ business: 120_000, private: 0 });
    expect(splitAllocation(120_000, 0)).toEqual({ business: 0, private: 120_000 });
  });
});

describe("家事按分の再計算", () => {
  it("家事分を 12/31 付で事業主貸に振り替える", async () => {
    expense("2025-03-10", "605", "通信費", 60_000);
    expense("2025-09-10", "605", "通信費", 60_000);
    await addAllocation({ account_code: "605", business_ratio: 70, fiscal_year: 2025 });

    const res = await recalculateAllocations(2025);
    expect(res).toEqual({ generated: 1, cleared: 0, skipped: [] });

    expect(balance("605")).toBe(84_000); // 120,000 × 70%
    expect(balance("190")).toBe(36_000);
    const j = t.all<{ date: string; is_adjustment: number; description: string }>(
      "SELECT date, is_adjustment, description FROM journals WHERE description LIKE '家事按分%'",
    );
    expect(j).toEqual([
      { date: "2025-12-31", is_adjustment: 1, description: "家事按分: 通信費 (事業利用70%)" },
    ]);
  });

  it("何度再計算しても金額が変わらない (前回の按分仕訳を合計に含めない)", async () => {
    expense("2025-03-10", "605", "通信費", 120_000);
    await addAllocation({ account_code: "605", business_ratio: 50, fiscal_year: 2025 });

    for (let i = 0; i < 3; i++) {
      await recalculateAllocations(2025);
      expect(balance("605"), `${i + 1} 回目`).toBe(60_000);
      expect(balance("190"), `${i + 1} 回目`).toBe(60_000);
      // 按分仕訳は常に 1 本だけ
      expect(t.scalar("SELECT COUNT(*) FROM journals WHERE description LIKE '家事按分%'")).toBe(1);
    }

    const [row] = await loadAllocationRows(2025);
    expect(row.total_amount).toBe(120_000); // 表示する合計は按分前
    expect(row.business_amount).toBe(60_000);
    expect(row.private_amount).toBe(60_000);
    expect(row.posted_private_amount).toBe(60_000);
    expect(row.in_sync).toBe(true);
  });

  it("取引を足した後は「未反映」になり、再計算で追従する", async () => {
    expense("2025-03-10", "605", "通信費", 100_000);
    await addAllocation({ account_code: "605", business_ratio: 50, fiscal_year: 2025 });
    await recalculateAllocations(2025);

    expense("2025-10-01", "605", "通信費", 20_000);
    let [row] = await loadAllocationRows(2025);
    expect(row.total_amount).toBe(120_000);
    expect(row.posted_private_amount).toBe(50_000);
    expect(row.in_sync).toBe(false);

    await recalculateAllocations(2025);
    [row] = await loadAllocationRows(2025);
    expect(row.in_sync).toBe(true);
    expect(balance("605")).toBe(60_000);
  });

  it("まだ再計算していないルールは未反映として見える", async () => {
    expense("2025-03-10", "605", "通信費", 100_000);
    await addAllocation({ account_code: "605", business_ratio: 50, fiscal_year: 2025 });
    const [row] = await loadAllocationRows(2025);
    expect(row.posted_private_amount).toBe(0);
    expect(row.in_sync).toBe(false);
  });

  it("他の年度の取引・按分には触れない", async () => {
    expense("2024-06-01", "605", "通信費", 500_000);
    expense("2025-06-01", "605", "通信費", 100_000);
    await addAllocation({ account_code: "605", business_ratio: 50, fiscal_year: 2024 });
    await addAllocation({ account_code: "605", business_ratio: 80, fiscal_year: 2025 });
    await recalculateAllocations(2024);
    await recalculateAllocations(2025);
    expect(balance("605", 2024)).toBe(250_000);
    expect(balance("605", 2025)).toBe(80_000);
    await recalculateAllocations(2025);
    expect(balance("605", 2024)).toBe(250_000);
  });

  it("家事分が無くなったら、既存の按分仕訳を取り消す", async () => {
    const id = expense("2025-03-10", "605", "通信費", 100_000);
    await addAllocation({ account_code: "605", business_ratio: 50, fiscal_year: 2025 });
    await recalculateAllocations(2025);
    t.raw.exec(`DELETE FROM journals WHERE id = '${id}'`); // 元の経費を消した

    const res = await recalculateAllocations(2025);
    expect(res).toEqual({ generated: 0, cleared: 1, skipped: [] });
    expect(t.scalar("SELECT COUNT(*) FROM journals")).toBe(0);
    expect(
      t.scalar<string | null>("SELECT generated_journal_id FROM biz_allocations"),
    ).toBeNull();
  });
});

describe("按分ルールの登録・削除", () => {
  it("同じ年度に同じ科目は 2 回登録できない (二重按分の防止)", async () => {
    await addAllocation({ account_code: "605", business_ratio: 50, fiscal_year: 2025 });
    await expect(
      addAllocation({ account_code: "605", business_ratio: 30, fiscal_year: 2025 }),
    ).rejects.toThrow(/登録済み/);
    // 別の年度なら登録できる
    await addAllocation({ account_code: "605", business_ratio: 30, fiscal_year: 2026 });
    expect(t.scalar("SELECT COUNT(*) FROM biz_allocations")).toBe(2);
  });

  it("減価償却費は登録できない (固定資産台帳側で按分済み)", async () => {
    await expect(
      addAllocation({ account_code: "611", business_ratio: 50, fiscal_year: 2025 }),
    ).rejects.toThrow(/固定資産台帳/);
    expect(t.scalar("SELECT COUNT(*) FROM biz_allocations")).toBe(0);
  });

  it("以前に登録されていた減価償却費のルールは再計算で飛ばし、既存の仕訳も取り消す", async () => {
    expense("2025-12-31", "611", "減価償却費", 300_000);
    t.raw.exec(
      `INSERT INTO journals (id, date, description, is_adjustment) VALUES ('old', '2025-12-31', '家事按分: 減価償却費 (事業利用50%)', 1)`,
    );
    t.raw.exec(
      `INSERT INTO journal_lines (id, journal_id, account_code, account_name, debit_amount, credit_amount)
       VALUES ('old-d', 'old', '190', '事業主貸', 150000, 0), ('old-c', 'old', '611', '減価償却費', 0, 150000)`,
    );
    t.raw.exec(
      `INSERT INTO biz_allocations (id, account_code, account_name, business_ratio, fiscal_year, generated_journal_id)
       VALUES ('a611', '611', '減価償却費', 50, 2025, 'old')`,
    );

    const res = await recalculateAllocations(2025);
    expect(res).toEqual({ generated: 0, cleared: 0, skipped: ["減価償却費"] });
    expect(balance("611")).toBe(300_000); // 二重に按分しない
    expect(balance("190")).toBe(0);
  });

  it("ルールを削除すると、生成済みの按分仕訳も取り消す", async () => {
    expense("2025-03-10", "605", "通信費", 100_000);
    await addAllocation({ account_code: "605", business_ratio: 50, fiscal_year: 2025 });
    await recalculateAllocations(2025);
    expect(balance("605")).toBe(50_000);

    const id = t.scalar<string>("SELECT id FROM biz_allocations");
    await deleteAllocation(id);
    expect(t.scalar("SELECT COUNT(*) FROM biz_allocations")).toBe(0);
    expect(balance("605")).toBe(100_000); // 按分前に戻る
    expect(balance("190")).toBe(0);
  });
});

/** 摘要 (とメモ) を決めて、経費を 1 件計上する */
function expenseWith(date: string, code: string, accountName: string, description: string, amount: number, memo: string | null = null): string {
  const id = `j${++seq}`;
  t.raw.prepare("INSERT INTO journals (id, date, description) VALUES (?, ?, ?)").run(id, date, description);
  const line = t.raw.prepare(
    "INSERT INTO journal_lines (id, journal_id, account_code, account_name, debit_amount, credit_amount, memo) VALUES (?, ?, ?, ?, ?, ?, ?)",
  );
  line.run(`${id}-d`, id, code, accountName, amount, 0, memo);
  line.run(`${id}-c`, id, "100", "現金", 0, amount, null);
  return id;
}

describe("どの明細がどの按分に当たるか (純関数)", () => {
  const rule = (id: string, account: string, match: string | null, created = "2025-01-01"): AllocationRule => ({
    id,
    account_code: account,
    business_ratio: 50,
    match_text: match,
    created_at: created,
  });

  it("文字のある按分は、摘要にその文字を含む明細だけ。当たらなければ、文字の無い按分 (科目の全部)", () => {
    const ruleOf = allocationMatcher([rule("whole", "601", null), rule("car", "601", "自動車税")]);
    expect(ruleOf({ account_code: "601", text: "自動車税 (架空)" })?.id).toBe("car");
    expect(ruleOf({ account_code: "601", text: "個人事業税" })?.id).toBe("whole");
    expect(ruleOf({ account_code: "605", text: "自動車税" })).toBeNull();
  });

  it("文字のある按分だけの科目は、当たらない明細を按分しない", () => {
    const ruleOf = allocationMatcher([rule("car", "601", "自動車税")]);
    expect(ruleOf({ account_code: "601", text: "個人事業税" })).toBeNull();
    expect(ruleOf({ account_code: "601", text: null })).toBeNull();
  });

  it("全角・半角・カナの大小・空白を区別しない", () => {
    const ruleOf = allocationMatcher([rule("car", "601", "ジドウシャゼイ"), rule("etc", "604", "ＥＶ 充電")]);
    expect(ruleOf({ account_code: "601", text: "ｼﾞﾄﾞｳｼﾔｾﾞｲ 4ｶﾞﾂ" })?.id).toBe("car");
    expect(ruleOf({ account_code: "604", text: "ev充電スタンド" })?.id).toBe("etc");
  });

  it("2 つに当たる時は文字の長い方。同じ長さなら登録の古い方", () => {
    const ruleOf = allocationMatcher([
      rule("short", "601", "自動車", "2025-01-01"),
      rule("long", "601", "自動車税", "2025-02-01"),
      rule("newer", "608", "保険A", "2025-03-01"),
      rule("older", "608", "保険B", "2025-01-01"),
    ]);
    expect(ruleOf({ account_code: "601", text: "軽自動車税" })?.id).toBe("long");
    expect(ruleOf({ account_code: "601", text: "自動車取得の手数料" })?.id).toBe("short");
    expect(ruleOf({ account_code: "608", text: "保険A・保険B" })?.id).toBe("older");
  });

  it("呼び名", () => {
    expect(allocationLabel({ account_name: "租税公課", match_text: " 自動車税 " })).toBe("租税公課のうち「自動車税」");
    expect(allocationLabel({ account_name: "租税公課", match_text: null })).toBe("租税公課");
  });
});

describe("科目の一部だけを按分する (摘要に含む文字)", () => {
  it("文字を含む明細だけを按分する (租税公課の中の自動車税)", async () => {
    expenseWith("2025-05-31", "601", "租税公課", "自動車税 (架空)", 45_000);
    expenseWith("2025-05-31", "601", "租税公課", "軽自動車税", 10_800);
    expenseWith("2025-08-31", "601", "租税公課", "個人事業税", 30_000);
    await addAllocation({ account_code: "601", business_ratio: 80, fiscal_year: 2025, match_text: "自動車税" });

    const before = await loadAllocationRows(2025);
    expect(before).toHaveLength(1);
    expect(before[0]).toMatchObject({
      match_text: "自動車税",
      matched_count: 2,
      has_filtered_sibling: false,
      total_amount: 55_800,
      business_amount: 44_640,
      private_amount: 11_160,
      in_sync: false,
    });

    expect(await recalculateAllocations(2025)).toEqual({ generated: 1, cleared: 0, skipped: [] });
    expect(balance("601")).toBe(85_800 - 11_160);
    expect(balance("190")).toBe(11_160);
    expect(t.all("SELECT description FROM journals WHERE description LIKE '家事按分%'")).toEqual([
      { description: "家事按分: 租税公課のうち「自動車税」 (事業利用80%)" },
    ]);
    // 何度やり直しても同じ
    await recalculateAllocations(2025);
    expect(balance("190")).toBe(11_160);
    expect((await loadAllocationRows(2025))[0]).toMatchObject({ in_sync: true, posted_private_amount: 11_160 });
  });

  it("同じ科目に、文字のある按分と無い按分がある時は、1 つの明細を 2 回按分しない", async () => {
    expenseWith("2025-04-01", "608", "損害保険料", "自動車保険 (架空損保)", 80_000);
    expenseWith("2025-04-01", "608", "損害保険料", "火災保険 (自宅兼事務所)", 20_000);
    await addAllocation({ account_code: "608", business_ratio: 50, fiscal_year: 2025 });
    await addAllocation({ account_code: "608", business_ratio: 80, fiscal_year: 2025, match_text: "自動車保険" });

    const rows = await loadAllocationRows(2025);
    const whole = rows.find((r) => !r.match_text);
    const car = rows.find((r) => r.match_text === "自動車保険");
    expect(whole).toMatchObject({ total_amount: 20_000, private_amount: 10_000, matched_count: 1, has_filtered_sibling: true });
    expect(car).toMatchObject({ total_amount: 80_000, private_amount: 16_000, matched_count: 1 });

    await recalculateAllocations(2025);
    expect(balance("608")).toBe(100_000 - 26_000);
    expect(balance("190")).toBe(26_000);
  });

  it("行のメモの文字でも当たる。半角カナの摘要にも当たる", async () => {
    expenseWith("2025-06-01", "608", "損害保険料", "架空損保", 60_000, "自動車保険 1 年分");
    expenseWith("2025-06-02", "608", "損害保険料", "ｼﾞﾄﾞｳｼﾔﾎｹﾝ ｶｸｳｿﾝﾎﾟ", 40_000);
    expenseWith("2025-06-03", "608", "損害保険料", "架空損保", 30_000, "賠償責任保険");
    await addAllocation({ account_code: "608", business_ratio: 70, fiscal_year: 2025, match_text: "自動車保険" });
    await addAllocation({ account_code: "608", business_ratio: 70, fiscal_year: 2025, match_text: "ジドウシャホケン" });
    const rows = await loadAllocationRows(2025);
    expect(rows.map((r) => [r.match_text, r.total_amount]).sort()).toEqual([
      ["ジドウシャホケン", 40_000],
      ["自動車保険", 60_000],
    ]);
  });

  it("同じ科目・同じ文字 (全角・半角の違いだけ) は 2 回登録できない。1 文字の文字は断る", async () => {
    await addAllocation({ account_code: "601", business_ratio: 80, fiscal_year: 2025, match_text: "自動車税" });
    await expect(
      addAllocation({ account_code: "601", business_ratio: 50, fiscal_year: 2025, match_text: " 自動車税　" }),
    ).rejects.toThrow(/租税公課のうち「自動車税」は登録済み/);
    await expect(addAllocation({ account_code: "601", business_ratio: 50, fiscal_year: 2025, match_text: "税" })).rejects.toThrow(
      /2 文字以上/,
    );
    // 別の文字・文字なし・別の年は登録できる
    await addAllocation({ account_code: "601", business_ratio: 50, fiscal_year: 2025, match_text: "重量税" });
    await addAllocation({ account_code: "601", business_ratio: 50, fiscal_year: 2025 });
    await addAllocation({ account_code: "601", business_ratio: 80, fiscal_year: 2026, match_text: "自動車税" });
    await expect(addAllocation({ account_code: "601", business_ratio: 60, fiscal_year: 2025 })).rejects.toThrow(/登録済み/);
    expect(t.scalar("SELECT COUNT(*) FROM biz_allocations")).toBe(4);
  });

  it("文字のある按分を削除すると、その按分の仕訳だけを取り消す", async () => {
    expenseWith("2025-05-31", "601", "租税公課", "自動車税", 45_000);
    expenseWith("2025-08-31", "601", "租税公課", "個人事業税", 30_000);
    await addAllocation({ account_code: "601", business_ratio: 80, fiscal_year: 2025, match_text: "自動車税" });
    await addAllocation({ account_code: "601", business_ratio: 90, fiscal_year: 2025 });
    await recalculateAllocations(2025);
    expect(balance("190")).toBe(9_000 + 3_000);

    const car = (await loadAllocationRows(2025)).find((r) => r.match_text === "自動車税");
    await deleteAllocation(car!.id);
    expect(balance("190")).toBe(3_000);
    // 残った「科目の全部」の按分は、自動車税も含めて計算し直すまで「未反映」
    const rest = await loadAllocationRows(2025);
    expect(rest).toHaveLength(1);
    expect(rest[0]).toMatchObject({ total_amount: 75_000, private_amount: 7_500, in_sync: false, has_filtered_sibling: false });
  });
});

describe("車の維持費の候補 (車両費のほかの科目)", () => {
  const line = (code: string, text: string, debit: number, credit = 0) => ({
    account_code: code,
    account_name: null,
    debit_amount: debit,
    credit_amount: credit,
    text,
  });
  const isExpense = (code: string) => code.startsWith("6");

  it("経費の科目の、車の語のある明細を、科目と語ごとにまとめる (合計の多い順)", () => {
    const found = vehicleCostCandidates(
      [
        line("601", "自動車税 (架空)", 45_000),
        line("601", "軽自動車税", 10_800),
        line("601", "個人事業税", 30_000),
        line("608", "ｼﾞﾄﾞｳｼﾔﾎｹﾝ ｶｸｳｿﾝﾎﾟ", 80_000),
        line("615", "オートローン 利息", 12_000),
        line("604", "ガソリン代", 3_000),
        line("604", "ガソリン代 (取消)", 0, 3_000),
        line("623", "ガソリン", 5_000), // 車両費そのものは出さない
        line("611", "車検", 9_000), // 減価償却費は按分しない科目
        line("400", "洗車サービス 売上", 0, 50_000), // 経費ではない
      ],
      [],
      isExpense,
    );
    expect(found).toEqual([
      // 半角カナの摘要 (銀行の明細から作った仕訳) は、カナの語で当たる
      { account_code: "608", account_name: "損害保険料", keyword: "ジドウシャホケン", count: 1, total: 80_000 },
      { account_code: "601", account_name: "租税公課", keyword: "自動車税", count: 2, total: 55_800 },
      { account_code: "615", account_name: "利子割引料", keyword: "オートローン", count: 1, total: 12_000 },
    ]);
  });

  it("既に按分に当たっている明細は出さない (文字のある按分・科目の全部の按分)", () => {
    const lines = [line("601", "自動車税", 45_000), line("601", "重量税", 24_600), line("608", "自動車保険", 80_000)];
    const rules: AllocationRule[] = [
      { id: "a", account_code: "601", business_ratio: 80, match_text: "自動車税" },
      { id: "b", account_code: "608", business_ratio: 50, match_text: null },
    ];
    expect(vehicleCostCandidates(lines, rules, isExpense).map((c) => [c.account_code, c.keyword])).toEqual([["601", "重量税"]]);
  });

  it("DB から: その年の明細だけ。前に作った按分の仕訳は数えない", async () => {
    expenseWith("2025-05-31", "601", "租税公課", "自動車税", 45_000);
    expenseWith("2024-05-31", "601", "租税公課", "自動車税", 39_500);
    expenseWith("2025-06-10", "608", "損害保険料", "自動車保険", 80_000);
    expect((await findVehicleCostCandidates(2025)).map((c) => [c.account_name, c.keyword, c.total])).toEqual([
      ["損害保険料", "自動車保険", 80_000],
      ["租税公課", "自動車税", 45_000],
    ]);
    await addAllocation({ account_code: "608", business_ratio: 80, fiscal_year: 2025, match_text: "自動車保険" });
    await recalculateAllocations(2025);
    expect((await findVehicleCostCandidates(2025)).map((c) => c.keyword)).toEqual(["自動車税"]);
  });
});
