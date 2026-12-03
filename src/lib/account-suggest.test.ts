import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { installTestDb, loadMigrations, type TestDb } from "@/test-stubs/test-db";
import {
  DEFAULT_ACCOUNTS,
  __accountKeywordRules,
  classifyAccountCode,
  findPartnerDefaultAccount,
  suggestAccount,
  suggestAccountForItem,
  suggestAccountForOcrResult,
  suggestAccountForVendor,
  suggestAccountFromReceipt,
} from "@/lib/accounts";
import { suggestAccountFromOcr } from "@/lib/ai-ocr";

const code = (r: { code: string } | null) => r?.code ?? null;

describe("科目の当て推量 — 店名・摘要", () => {
  it("業態やチェーン名で科目が決まる", () => {
    expect(code(suggestAccount("ENEOS 千代田SS"))).toBe("623");
    expect(code(suggestAccount("JR東日本 東京駅"))).toBe("604");
    expect(code(suggestAccount("タイムズ千代田第2駐車場"))).toBe("604");
    expect(code(suggestAccount("スターバックス コーヒー 千代田店"))).toBe("621");
    expect(code(suggestAccount("テスト書店 千代田本店"))).toBe("620");
    expect(code(suggestAccount("ヤマダデンキ テスト店"))).toBe("610");
    expect(code(suggestAccount("鮨 ちよだ"))).toBe("607");
    expect(code(suggestAccount("東京電力エナジーパートナー"))).toBe("603");
  });

  it("領収書の定型文や、他の語の一部では科目を決めない (v0.3.6 までの誤判定)", () => {
    // 「本」→ 新聞図書費
    expect(suggestAccount("本日はご来店ありがとうございます")).toBeNull();
    expect(suggestAccount("日本橋商店 本店")).toBeNull();
    expect(suggestAccount("本体価格 1,000 円")).toBeNull();
    // 「印紙」→ 租税公課
    expect(suggestAccount("印紙税申告納付につき麹町税務署承認済")).toBeNull();
    // 「バー」→ 接待交際費
    expect(suggestAccount("会員ナンバー 1234 / バーコード決済 / メンバーズカード")).toBeNull();
    expect(suggestAccount("ハンバーガーショップ千代田")).toBeNull();
    // 「広告」→ 広告宣伝費、「バス」→ 旅費交通費、「ガス」→ 水道光熱費、「保険」→ 損害保険料
    expect(suggestAccount("広告の品 特売")).toBeNull();
    expect(suggestAccount("バスタオル 2 枚")).toBeNull();
    expect(suggestAccount("ガスト 千代田店")).toBeNull();
    expect(suggestAccount("テスト調剤薬局 保険調剤")).toBeNull();
    // 「事務所」「マンション」(住所や社名の一部) → 地代家賃
    expect(suggestAccount("千代田マンション 101 号 テスト法律事務所")).toBeNull();
  });

  it("スーパー・コンビニ・ドラッグストアは決めない (何を買ったかで科目が変わる)", () => {
    expect(suggestAccount("フードマート千代田店")).toBeNull();
    expect(suggestAccount("セブン-イレブン 千代田1丁目店")).toBeNull();
    expect(suggestAccount("ドラッグストア テスト 千代田店")).toBeNull();
  });

  it("事業の経費にならない支払いは、経費の科目にしない", () => {
    for (const text of ["国民年金保険料", "国民健康保険料", "所得税 予定納税", "住民税 第1期", "生命保険料"]) {
      expect(suggestAccount(text), text).toBeNull();
    }
  });

  it("英数字の語は、単語として現れた時だけ当たる", () => {
    expect(suggestAccount("BANANA REPUBLIC")).toBeNull(); // ANA
    expect(suggestAccount("Facebook")).toBeNull(); // BOOK
    expect(suggestAccount("MacBook Air")).toBeNull();
    expect(suggestAccount("au PAY 支払")).toBeNull(); // 「au」は載せていない
    expect(code(suggestAccount("ANA 国内線"))).toBe("604");
    expect(code(suggestAccount("JR九州"))).toBe("604");
    expect(code(suggestAccount("TEST BOOKS 千代田"))).toBe("620");
    expect(code(suggestAccount("AMAZON.CO.JP"))).toBe("610");
  });

  it("全角/半角・大文字小文字の差を無視する (銀行明細の半角カナ)", () => {
    expect(code(suggestAccount("ﾄﾞｺﾓ ｹｲﾀｲﾘﾖｳﾘﾖｳ"))).toBe("605");
    expect(code(suggestAccount("ｅｎｅｏｓ"))).toBe("623");
    expect(code(suggestAccount("starbucks coffee"))).toBe("621");
  });

  it("複数の語が当たった時は、長い語を優先する", () => {
    expect(code(suggestAccount("月極駐車場 12 月分"))).toBe("616"); // 駐車場 (旅費交通費) より 月極駐車場
    expect(code(suggestAccount("カフェレストラン ちよだ"))).toBe("607"); // カフェ より レストラン
    expect(code(suggestAccount("高速バス 乗車券"))).toBe("604");
  });
});

describe("科目の当て推量 — 品目名", () => {
  it("品目そのものを表す語だけが当たる", () => {
    expect(code(suggestAccountForItem("収入印紙 200円"))).toBe("601");
    expect(code(suggestAccountForItem("コピー用紙 A4 500枚"))).toBe("610");
    expect(code(suggestAccountForItem("レターパックライト"))).toBe("605");
    expect(code(suggestAccountForItem("ハイオク 30.5L"))).toBe("623");
  });

  it("業態・チェーン名の語は、品目名には当てない", () => {
    expect(suggestAccountForItem("にぎり寿司 10貫")).toBeNull(); // スーパーの惣菜
    expect(suggestAccountForItem("カフェラテ")).toBeNull();
    expect(suggestAccountForItem("駐車場サービス券")).toBeNull();
    expect(suggestAccountForItem("ホテルブレッド")).toBeNull();
  });
});

describe("suggestAccountFromReceipt — 店名と品目から", () => {
  it("店名で決まれば、品目は見ない", () => {
    expect(code(suggestAccountFromReceipt("テスト書店", ["コピー用紙", "トナー"]))).toBe("620");
  });

  it("店名で決まらない時、品目の半分以上が同じ科目ならそれ", () => {
    expect(code(suggestAccountFromReceipt("フードマート", ["コピー用紙 A4", "トナー", "ボールペン"]))).toBe("610");
    expect(code(suggestAccountFromReceipt(null, [{ name: "ゆうパック 60サイズ" }]))).toBe("602");
  });

  it("一部の品目だけが当たっても、領収書全体の科目にはしない", () => {
    expect(suggestAccountFromReceipt("フードマート", ["雑誌", "牛乳", "卵", "食パン"])).toBeNull();
    expect(suggestAccountFromReceipt("フードマート", [])).toBeNull();
    expect(suggestAccountFromReceipt(null, [])).toBeNull();
  });
});

describe("辞書そのものの検査", () => {
  it("どの語も、科目表にある経費の科目を指している", () => {
    for (const rule of __accountKeywordRules) {
      const account = DEFAULT_ACCOUNTS.find((a) => a.code === rule.account_code);
      expect(account, rule.account_code).toBeTruthy();
      expect(classifyAccountCode(rule.account_code)).toBe("expense");
    }
  });

  it("1 文字の語・同じ語の重複を載せていない", () => {
    // 1 文字でも他の語の一部にならない字だけ、理由を添えてここに載せる
    const SINGLE_CHAR_OK = new Set(["鮨"]); // 寿司店の屋号にしか使われない字
    const seen = new Map<string, string>();
    for (const rule of __accountKeywordRules) {
      for (const kw of [...rule.keywords, ...(rule.vendorOnly ?? [])]) {
        if (!SINGLE_CHAR_OK.has(kw)) expect(kw.length, kw).toBeGreaterThanOrEqual(2);
        const key = kw.normalize("NFKC").toLowerCase();
        expect(seen.has(key), `${kw} が ${seen.get(key)} と ${rule.account_code} の両方にある`).toBe(false);
        seen.set(key, rule.account_code);
      }
    }
  });

  it("誤判定の原因だった語が戻っていない", () => {
    const all = new Set(
      __accountKeywordRules.flatMap((r) => [...r.keywords, ...(r.vendorOnly ?? [])]),
    );
    for (const banned of ["本", "印紙", "バー", "バス", "au", "ガス", "電気", "水道", "保険", "広告", "郵便", "事務所", "マンション", "定期", "ビール", "ワイン", "国民年金", "国民健康保険", "所得税", "住民税", "生命保険"]) {
      expect(all.has(banned), banned).toBe(false);
    }
  });
});

describe("suggestAccountFromOcr — AI の答えと辞書", () => {
  it("AI が経費の科目名を答えていれば、それを使う", () => {
    expect(suggestAccountFromOcr("フードマート", [], "消耗品費")).toEqual({
      code: "610",
      name: "消耗品費",
      source: "ai",
    });
    // 別名も受ける
    expect(suggestAccountFromOcr("テスト商店", [], "交際費")).toMatchObject({ code: "607", source: "ai" });
  });

  it("AI の答えが科目表に無い・経費でない・空の時は、店名と品目の辞書で決める", () => {
    expect(suggestAccountFromOcr("ENEOS 千代田SS", [], "ガソリン代")).toMatchObject({ code: "623", source: "keyword" });
    expect(suggestAccountFromOcr("ENEOS 千代田SS", [], "現金")).toMatchObject({ code: "623", source: "keyword" });
    expect(suggestAccountFromOcr("ENEOS 千代田SS", [], null)).toMatchObject({ code: "623", source: "keyword" });
    expect(suggestAccountFromOcr("ENEOS 千代田SS", [], 610)).toMatchObject({ code: "623", source: "keyword" });
    expect(suggestAccountFromOcr("フードマート", ["牛乳"], undefined)).toBeNull();
  });
});

describe("取引先の既定科目", () => {
  let t: TestDb;
  beforeEach(() => {
    t = installTestDb();
  });
  afterEach(() => t.close());

  const partner = (id: string, name: string, accountCode: string | null, source: string | null) =>
    t.raw
      .prepare("INSERT INTO partners (id, name, default_account_code, default_account_source) VALUES (?, ?, ?, ?)")
      .run(id, name, accountCode, source);

  it("利用者が決めた既定科目が最優先 (AI の答えやキーワードより前)", async () => {
    partner("p1", "ENEOS 千代田SS", "604", "user");
    const r = await suggestAccountForVendor("ENEOS 千代田SS", { aiAccountCode: "623" });
    expect(r).toEqual({ code: "604", name: "旅費交通費", source: "partner" });
  });

  it("旧バージョンが当て推量で保存した既定科目 (auto) は使わない", async () => {
    partner("p1", "フードマート千代田店", "620", "auto");
    expect(await findPartnerDefaultAccount("フードマート千代田店")).toBeNull();
    // AI の答えがあればそれ、無ければ辞書 (スーパーは決まらない → null)
    expect(await suggestAccountForVendor("フードマート千代田店", { aiAccountCode: "610" })).toMatchObject({
      code: "610",
      source: "ai",
    });
    expect(await suggestAccountForVendor("フードマート千代田店")).toBeNull();
  });

  it("出所の記録が無い既定科目は、利用者が入れたものとして扱う", async () => {
    partner("p1", "テスト商店", "610", null);
    expect(await findPartnerDefaultAccount("テスト商店")).toEqual({ code: "610", name: "消耗品費" });
  });

  it("店舗名つきの表記ゆれは、取引先名が店名に含まれていれば同じ取引先とみなす", async () => {
    partner("p1", "タリーズコーヒー", "607", "user");
    const r = await suggestAccountForVendor("タリーズコーヒー　千代田店");
    expect(r).toMatchObject({ code: "607", source: "partner" }); // 辞書なら会議費 (621)
    // 全角/半角・空白の差も無視
    expect(code(await findPartnerDefaultAccount("ﾀﾘｰｽﾞｺｰﾋｰ 千代田店"))).toBe("607");
  });

  it("複数の取引先が当たる時は、名前が完全に一致するもの → 長い名前の順", async () => {
    partner("p1", "イオン", "610", "user");
    partner("p2", "イオンシネマ", "607", "user");
    expect(code(await findPartnerDefaultAccount("イオンシネマ千代田"))).toBe("607");
    expect(code(await findPartnerDefaultAccount("イオン"))).toBe("610");
    expect(code(await findPartnerDefaultAccount("イオン千代田店"))).toBe("610");
  });

  it("短すぎる取引先名は、部分一致には使わない", async () => {
    partner("p1", "山田", "607", "user");
    expect(await findPartnerDefaultAccount("山田うどん 千代田店")).toBeNull();
    expect(code(await findPartnerDefaultAccount("山田"))).toBe("607"); // 完全一致は可
  });

  it("AI の答えが科目表に無いコードなら無視して辞書で決める", async () => {
    expect(await suggestAccountForVendor("テスト書店", { aiAccountCode: "Z99" })).toMatchObject({
      code: "620",
      source: "keyword",
    });
  });

  it("保存済みの読み取り結果: 出所の無い科目 (v0.3.6 以前) は使わず、店名と品目から決め直す", async () => {
    const legacy = {
      vendor_name: "フードマート千代田店",
      items: ["牛乳", "卵"],
      suggested_account_code: "620", // 本文の「本日」に当たって付いていた新聞図書費
      suggested_account_name: "新聞図書費",
    };
    expect(await suggestAccountForOcrResult(legacy)).toBeNull();
    expect(
      await suggestAccountForOcrResult({ ...legacy, suggested_account_code: "610", suggested_account_source: "ai" }),
    ).toMatchObject({ code: "610", source: "ai" });
    // 辞書由来 ("keyword") も、保存値ではなく今の辞書で引き直す
    expect(
      await suggestAccountForOcrResult({ ...legacy, suggested_account_source: "keyword" }),
    ).toBeNull();
  });
});

describe("migration v16 — 既存の既定科目に「当て推量」の印を付ける", () => {
  it("v15 までに保存された既定科目はすべて auto になり、値は消えない", () => {
    const raw = new DatabaseSync(":memory:");
    raw.exec("PRAGMA foreign_keys = ON;");
    const migrations = loadMigrations();
    for (const m of migrations.filter((x) => x.version <= 15)) raw.exec(m.sql);
    raw.exec(`
      INSERT INTO partners (id, name, default_account_code, notes) VALUES
        ('a', 'フードマート千代田店', '620', '[auto-learned] OCR 領収書 で初出 — レビューしてください'),
        ('b', '承認済みの店', '601', NULL),
        ('c', '科目なしの店', NULL, '[auto-learned] OCR 発注書 で初出 — レビューしてください'),
        ('d', '空文字の店', '', NULL);
    `);
    const v16 = migrations.find((x) => x.version === 16);
    expect(v16, "lib.rs に v16 が登録されている").toBeTruthy();
    raw.exec(v16!.sql);
    const rows = raw
      .prepare("SELECT id, default_account_code AS code, default_account_source AS source FROM partners ORDER BY id")
      .all() as { id: string; code: string | null; source: string | null }[];
    expect(rows).toEqual([
      { id: "a", code: "620", source: "auto" },
      { id: "b", code: "601", source: "auto" },
      { id: "c", code: null, source: null },
      { id: "d", code: "", source: null },
    ]);
    raw.close();
  });
});
