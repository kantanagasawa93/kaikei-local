import type { Account } from "@/types";

// 国税庁「青色申告決算書（一般用）」の標準勘定科目に準拠
export const DEFAULT_ACCOUNTS: Account[] = [
  // ===== 資産 =====
  { code: "100", name: "現金",         category: "asset", name_en: "Cash",                 is_default: true },
  { code: "101", name: "小口現金",     category: "asset", name_en: "Petty Cash",           is_default: true },
  { code: "110", name: "普通預金",     category: "asset", name_en: "Bank Deposit",         is_default: true },
  { code: "111", name: "当座預金",     category: "asset", name_en: "Checking Account",     is_default: true },
  { code: "112", name: "定期預金",     category: "asset", name_en: "Time Deposit",         is_default: true },
  { code: "120", name: "売掛金",       category: "asset", name_en: "Accounts Receivable",  is_default: true },
  { code: "121", name: "受取手形",     category: "asset", name_en: "Notes Receivable",     is_default: true },
  { code: "122", name: "未収入金",     category: "asset", name_en: "Other Receivable",     is_default: true },
  { code: "130", name: "前払金",       category: "asset", name_en: "Prepaid Expense",      is_default: true },
  { code: "131", name: "前払費用",     category: "asset", name_en: "Prepaid",              is_default: true },
  { code: "140", name: "棚卸資産",     category: "asset", name_en: "Inventory",            is_default: true },
  { code: "150", name: "仮払金",       category: "asset", name_en: "Suspense Payment",     is_default: true },
  { code: "151", name: "仮払消費税",   category: "asset", name_en: "Suspense Tax Payment", is_default: true },
  { code: "160", name: "建物",         category: "asset", name_en: "Buildings",            is_default: true },
  { code: "161", name: "建物附属設備", category: "asset", name_en: "Building Fixtures",    is_default: true },
  { code: "162", name: "車両運搬具",   category: "asset", name_en: "Vehicles",             is_default: true },
  { code: "163", name: "工具器具備品", category: "asset", name_en: "Tools & Equipment",    is_default: true },
  { code: "164", name: "土地",         category: "asset", name_en: "Land",                 is_default: true },
  { code: "165", name: "ソフトウェア", category: "asset", name_en: "Software",             is_default: true },
  { code: "190", name: "事業主貸",     category: "asset", name_en: "Owner Draw",           is_default: true },

  // ===== 負債 =====
  { code: "200", name: "買掛金",       category: "liability", name_en: "Accounts Payable",     is_default: true },
  { code: "201", name: "支払手形",     category: "liability", name_en: "Notes Payable",        is_default: true },
  { code: "210", name: "未払金",       category: "liability", name_en: "Accrued Expenses",     is_default: true },
  { code: "211", name: "未払費用",     category: "liability", name_en: "Accrued",              is_default: true },
  { code: "212", name: "未払消費税",   category: "liability", name_en: "Consumption Tax Pay",  is_default: true },
  { code: "220", name: "預り金",       category: "liability", name_en: "Deposits Received",    is_default: true },
  { code: "221", name: "源泉所得税預り", category: "liability", name_en: "Withholding Held",   is_default: true },
  { code: "230", name: "前受金",       category: "liability", name_en: "Advance Received",     is_default: true },
  { code: "240", name: "短期借入金",   category: "liability", name_en: "Short-term Loan",      is_default: true },
  { code: "241", name: "長期借入金",   category: "liability", name_en: "Long-term Loan",       is_default: true },
  { code: "250", name: "仮受金",       category: "liability", name_en: "Suspense Receipt",     is_default: true },
  { code: "251", name: "仮受消費税",   category: "liability", name_en: "Suspense Tax Receipt", is_default: true },
  { code: "290", name: "事業主借",     category: "liability", name_en: "Owner Investment",     is_default: true },

  // ===== 資本 =====
  { code: "300", name: "元入金",       category: "equity",  name_en: "Capital",      is_default: true },
  { code: "310", name: "青色申告特別控除前所得", category: "equity", name_en: "Pre-deduction Income", is_default: true },

  // ===== 収益 =====
  { code: "400", name: "売上高",       category: "revenue", name_en: "Sales",                 is_default: true },
  { code: "401", name: "家事消費等",   category: "revenue", name_en: "Self-consumption",      is_default: true },
  { code: "410", name: "雑収入",       category: "revenue", name_en: "Misc. Income",          is_default: true },
  { code: "420", name: "受取利息",     category: "revenue", name_en: "Interest Income",       is_default: true },

  // ===== 売上原価 =====
  { code: "500", name: "期首商品棚卸高", category: "expense", name_en: "Opening Inventory", is_default: true },
  { code: "501", name: "仕入高",         category: "expense", name_en: "Purchases",         is_default: true },
  { code: "502", name: "期末商品棚卸高", category: "expense", name_en: "Closing Inventory", is_default: true },

  // ===== 経費（青色申告決算書 経費欄の順序に準拠） =====
  { code: "601", name: "租税公課",     category: "expense", name_en: "Taxes & Dues",      is_default: true },
  { code: "602", name: "荷造運賃",     category: "expense", name_en: "Freight",           is_default: true },
  { code: "603", name: "水道光熱費",   category: "expense", name_en: "Utilities",         is_default: true },
  { code: "604", name: "旅費交通費",   category: "expense", name_en: "Travel",            is_default: true },
  { code: "605", name: "通信費",       category: "expense", name_en: "Communication",     is_default: true },
  { code: "606", name: "広告宣伝費",   category: "expense", name_en: "Advertising",       is_default: true },
  { code: "607", name: "接待交際費",   category: "expense", name_en: "Entertainment",     is_default: true },
  { code: "608", name: "損害保険料",   category: "expense", name_en: "Insurance",         is_default: true },
  { code: "609", name: "修繕費",       category: "expense", name_en: "Repairs",           is_default: true },
  { code: "610", name: "消耗品費",     category: "expense", name_en: "Supplies",          is_default: true },
  { code: "611", name: "減価償却費",   category: "expense", name_en: "Depreciation",      is_default: true },
  { code: "612", name: "福利厚生費",   category: "expense", name_en: "Welfare",           is_default: true },
  { code: "613", name: "給料賃金",     category: "expense", name_en: "Salaries",          is_default: true },
  { code: "614", name: "外注工賃",     category: "expense", name_en: "Outsourcing",       is_default: true },
  { code: "615", name: "利子割引料",   category: "expense", name_en: "Interest",          is_default: true },
  { code: "616", name: "地代家賃",     category: "expense", name_en: "Rent",              is_default: true },
  { code: "617", name: "貸倒金",       category: "expense", name_en: "Bad Debt",          is_default: true },
  // 任意項目（よく使う）
  { code: "620", name: "新聞図書費",   category: "expense", name_en: "Books",             is_default: true },
  { code: "621", name: "会議費",       category: "expense", name_en: "Meetings",          is_default: true },
  { code: "622", name: "支払手数料",   category: "expense", name_en: "Fees",              is_default: true },
  { code: "623", name: "車両費",       category: "expense", name_en: "Vehicle",           is_default: true },
  { code: "624", name: "研修費",       category: "expense", name_en: "Training",          is_default: true },
  // 事業用の資産を廃車・除却した時の、帳簿に残っていた額 (事業で使う割合の分)。売った時の損益は譲渡所得なので使わない
  { code: "625", name: "固定資産除却損", category: "expense", name_en: "Loss on Disposal", is_default: true },
  { code: "699", name: "雑費",         category: "expense", name_en: "Miscellaneous",     is_default: true },
];

// ---------------------------------------------------------------------------
// 科目の当て推量 (店名・品目名・明細の摘要 → 勘定科目)
// ---------------------------------------------------------------------------

/**
 * キーワード → 勘定科目の辞書 (当て推量の初期値)。
 *
 * 当てる相手は「店名」「品目名」「銀行・カード明細の摘要」のような短い文字列だけ。
 * 領収書の本文全体には当てない。以前は本文全体に部分一致で当てていたため、
 *   - 「本」(日本・本日・本体価格) → 新聞図書費
 *   - 「印紙」(レシートの定型文「印紙税申告納付につき…承認済」) → 租税公課
 *   - 「バー」(バーコード・メンバー) → 接待交際費
 *   - 「駐車場」(駐車場サービス券の案内) → 地代家賃
 * のように、店と無関係な定型文で科目が決まっていた。
 *
 * 載せる基準:
 *   - その語が店名や品目名に入っていれば、ほぼその科目だと言えるものだけ
 *   - 他の語の一部になりやすい短い語は載せない (本・バー・バス・au・ガス・保険 など)
 *   - 事業の経費にならないもの (所得税・住民税・国民年金・国民健康保険・生命保険) は載せない
 *   - スーパー・コンビニ・ドラッグストアは載せない (何を買ったかで科目が変わる。利用者が決める)
 *
 * keywords: 店名・摘要・品目名のどれにも当てる語
 * vendorOnly: 店名・摘要にだけ当てる語 (業態やチェーン名。品目名に出ても科目は決まらない)
 */
interface KeywordRule {
  account_code: string;
  keywords: string[];
  vendorOnly?: string[];
}

const KEYWORD_RULES: KeywordRule[] = [
  {
    account_code: "604", // 旅費交通費
    keywords: [
      "タクシー", "新幹線", "乗車券", "定期券", "高速バス", "路線バス", "バス運賃", "バス代",
      "航空券", "通行料", "高速料金", "駐車料", "宿泊",
    ],
    vendorOnly: [
      "JR", "電車", "地下鉄", "鉄道", "Suica", "PASMO", "ICOCA", "航空", "ANA", "JAL",
      "高速道路", "NEXCO", "ETC", "コインパーキング", "パーキング", "駐車場", "ホテル",
    ],
  },
  {
    account_code: "623", // 車両費
    keywords: ["ガソリン", "ハイオク", "軽油", "給油", "洗車", "車検", "オイル交換"],
    vendorOnly: [
      "ENEOS", "エネオス", "出光", "コスモ石油", "apollostation", "オートバックス",
      "イエローハット", "タイヤ館", "カー用品",
    ],
  },
  {
    account_code: "605", // 通信費
    keywords: [
      "携帯電話", "携帯料金", "通信料", "レンタルサーバ", "サーバー利用料", "ドメイン",
      "切手", "はがき", "ハガキ", "レターパック",
    ],
    vendorOnly: [
      "ドコモ", "docomo", "ソフトバンク", "SoftBank", "KDDI", "NTT", "楽天モバイル",
      "インターネット", "プロバイダ", "AWS", "Google Cloud", "Azure",
    ],
  },
  {
    account_code: "602", // 荷造運賃
    keywords: [
      "宅急便", "宅配便", "ゆうパック", "送料", "配送料", "梱包", "段ボール", "ダンボール",
    ],
    vendorOnly: ["ヤマト運輸", "クロネコ", "佐川急便"],
  },
  {
    account_code: "610", // 消耗品費
    keywords: [
      "文房具", "文具", "事務用品", "コピー用紙", "トナー", "USB", "充電器", "ケーブル", "電池",
    ],
    vendorOnly: [
      "Amazon", "アマゾン", "100均", "ダイソー", "セリア", "キャンドゥ", "ヤマダデンキ",
      "ヤマダ電機", "ビックカメラ", "ヨドバシ", "エディオン", "ケーズデンキ", "ホームセンター",
      "ニトリ", "無印良品",
    ],
  },
  {
    account_code: "607", // 接待交際費
    keywords: ["飲み会", "宴会", "お中元", "お歳暮", "手土産"],
    vendorOnly: [
      "居酒屋", "レストラン", "焼肉", "焼鳥", "寿司", "鮨", "割烹", "料亭", "ビストロ",
      "ダイニング", "酒場",
    ],
  },
  {
    account_code: "621", // 会議費
    keywords: ["会議室", "打ち合わせ"],
    vendorOnly: [
      "カフェ", "喫茶", "珈琲", "コーヒー", "COFFEE", "スターバックス", "STARBUCKS", "ドトール",
      "タリーズ", "コメダ",
    ],
  },
  {
    account_code: "616", // 地代家賃
    keywords: [
      "家賃", "月極", "月極駐車場", "賃料", "共益費", "レンタルオフィス", "コワーキング",
      "シェアオフィス",
    ],
  },
  {
    account_code: "603", // 水道光熱費
    keywords: [
      "電気料金", "電気代", "ガス料金", "ガス代", "水道料金", "水道代", "光熱費", "灯油",
    ],
    vendorOnly: [
      "水道局", "東京電力", "関西電力", "中部電力", "九州電力", "東北電力", "東京ガス",
      "大阪ガス", "西部ガス",
    ],
  },
  {
    account_code: "606", // 広告宣伝費
    keywords: [
      "広告費", "広告料", "広告掲載", "Google Ads", "Facebook広告", "Meta広告", "Instagram広告",
      "SNS広告", "チラシ印刷", "名刺", "看板",
    ],
    vendorOnly: ["ラクスル", "プリントパック"],
  },
  {
    account_code: "622", // 支払手数料
    keywords: ["振込手数料", "ATM手数料", "決済手数料", "仲介手数料"],
    vendorOnly: [
      "PayPal", "Stripe", "税理士", "司法書士", "行政書士", "社会保険労務士", "弁護士",
    ],
  },
  {
    account_code: "614", // 外注工賃
    keywords: ["外注", "業務委託", "デザイン依頼"],
    vendorOnly: ["クラウドワークス", "ランサーズ", "ココナラ"],
  },
  {
    account_code: "608", // 損害保険料
    keywords: ["損害保険", "火災保険", "自動車保険", "地震保険", "賠償責任保険"],
    vendorOnly: ["損保", "海上日動", "三井住友海上"],
  },
  {
    account_code: "609", // 修繕費
    keywords: ["修理", "修繕", "メンテナンス", "リフォーム"],
  },
  {
    account_code: "620", // 新聞図書費
    keywords: ["書籍", "雑誌", "新聞", "技術書", "Kindle"],
    vendorOnly: [
      "書店", "ブックス", "BOOK", "BOOKS", "日経", "紀伊國屋", "紀伊国屋", "丸善", "ジュンク堂",
    ],
  },
  {
    account_code: "601", // 租税公課
    keywords: [
      "収入印紙", "印紙代", "固定資産税", "自動車税", "事業税", "登録免許税", "交付手数料",
    ],
  },
  {
    account_code: "624", // 研修費
    keywords: ["セミナー", "受講料", "講習会", "研修"],
  },
];

/** テストから辞書そのものを検査するための出口 (科目表との整合・紛らわしい語が戻っていないこと)。 */
export const __accountKeywordRules: readonly Readonly<KeywordRule>[] = KEYWORD_RULES;

/** 突き合わせ用の正規化: 全角/半角の差 (半角カナ・全角英数) と大文字小文字を無視する。 */
function normalizeForKeyword(s: string): string {
  return s.normalize("NFKC").toLowerCase();
}

interface CompiledKeyword {
  code: string;
  keyword: string;
  /** 英数字だけの語か (単語の一部に当たらないよう、前後が英数字でないことを確かめる) */
  ascii: boolean;
  vendorOnly: boolean;
  /** 辞書に載っている順 (同じ長さの語が複数当たった時の優先順) */
  order: number;
}

const COMPILED_KEYWORDS: CompiledKeyword[] = (() => {
  const out: CompiledKeyword[] = [];
  let order = 0;
  for (const rule of KEYWORD_RULES) {
    const push = (kw: string, vendorOnly: boolean) => {
      const keyword = normalizeForKeyword(kw);
      out.push({
        code: rule.account_code,
        keyword,
        ascii: /^[\x20-\x7e]+$/.test(keyword),
        vendorOnly,
        order: order++,
      });
    };
    for (const kw of rule.keywords) push(kw, false);
    for (const kw of rule.vendorOnly ?? []) push(kw, true);
  }
  return out;
})();

function isAsciiAlnum(ch: string | undefined): boolean {
  return ch !== undefined && /[a-z0-9]/.test(ch);
}

/**
 * text に keyword が含まれるか。英数字だけの語は、単語として現れた時だけ当たる
 * ("ANA" が "BANANA" に、"BOOK" が "Facebook" に当たらないように)。
 * 後読み (?<!…) は古い WKWebView (macOS 11〜12) で構文エラーになるので使わない。
 */
function containsKeyword(text: string, k: CompiledKeyword): boolean {
  if (!k.ascii) return text.includes(k.keyword);
  let from = 0;
  for (;;) {
    const i = text.indexOf(k.keyword, from);
    if (i < 0) return false;
    if (!isAsciiAlnum(text[i - 1]) && !isAsciiAlnum(text[i + k.keyword.length])) return true;
    from = i + 1;
  }
}

/** 当たった語のうち、いちばん長い語の科目を返す (月極駐車場 > 駐車場、カフェレストラン → レストラン)。 */
function matchKeyword(text: string, includeVendorOnly: boolean): CompiledKeyword | null {
  const t = normalizeForKeyword(text);
  if (!t.trim()) return null;
  let best: CompiledKeyword | null = null;
  for (const k of COMPILED_KEYWORDS) {
    if (k.vendorOnly && !includeVendorOnly) continue;
    if (!containsKeyword(t, k)) continue;
    if (
      !best ||
      k.keyword.length > best.keyword.length ||
      (k.keyword.length === best.keyword.length && k.order < best.order)
    ) {
      best = k;
    }
  }
  return best;
}

function toSuggestion(code: string | null | undefined): { code: string; name: string } | null {
  if (!code) return null;
  const account = DEFAULT_ACCOUNTS.find((a) => a.code === code);
  return account ? { code: account.code, name: account.name } : null;
}

/**
 * 店名・明細の摘要のような短い文字列から科目を当て推量する。
 * 領収書の本文全体を渡さないこと (定型文に当たって科目が決まってしまう)。
 */
export function suggestAccount(text: string): { code: string; name: string } | null {
  return toSuggestion(matchKeyword(text, true)?.code);
}

/** 品目名から科目を当て推量する (業態・チェーン名の語は使わない)。 */
export function suggestAccountForItem(itemName: string): { code: string; name: string } | null {
  return toSuggestion(matchKeyword(itemName, false)?.code);
}

/**
 * 領収書の店名と品目名から科目を当て推量する。
 *   1. 店名で決まればそれ
 *   2. 決まらなければ品目名。ただし品目の半分以上が同じ科目を指している時だけ
 *      (8 品のうち 1 品が「書籍」でも、領収書全体を新聞図書費にはしない)
 */
export function suggestAccountFromReceipt(
  vendorName: string | null | undefined,
  items: readonly (string | { name: string })[] = [],
): { code: string; name: string } | null {
  const byVendor = vendorName ? suggestAccount(vendorName) : null;
  if (byVendor) return byVendor;

  const names = items
    .map((it) => (typeof it === "string" ? it : it?.name ?? "").trim())
    .filter((n) => n.length > 0);
  if (names.length === 0) return null;
  const votes = new Map<string, number>();
  for (const n of names) {
    const hit = suggestAccountForItem(n);
    if (hit) votes.set(hit.code, (votes.get(hit.code) ?? 0) + 1);
  }
  let top: { code: string; count: number } | null = null;
  for (const [code, count] of votes) {
    if (!top || count > top.count) top = { code, count };
  }
  if (!top || top.count * 2 < names.length) return null;
  return toSuggestion(top.code);
}

/** 科目の候補がどこから来たか。partner = 利用者が取引先ごとに決めた科目 / ai = AI 読み取り / keyword = 辞書 */
export type AccountSuggestionSource = "partner" | "ai" | "keyword";

export interface AccountSuggestion {
  code: string;
  name: string;
  source: AccountSuggestionSource;
}

/** partners.default_account_source: 利用者が決めた既定科目か、旧バージョンが当て推量で保存したものか */
export const PARTNER_DEFAULT_SOURCE_USER = "user";
export const PARTNER_DEFAULT_SOURCE_AUTO = "auto";

/** 取引先名の突き合わせ用キー (全角/半角・大文字小文字・空白の差を無視) */
export function partnerNameKey(name: string): string {
  return name.normalize("NFKC").toLowerCase().replace(/\s+/g, "");
}

interface PartnerDefaultRow {
  name: string | null;
  default_account_code: string | null;
  default_account_source: string | null;
}

/**
 * 利用者がその取引先に決めた既定科目を引く (無ければ null)。
 *
 * 旧バージョン (〜v0.3.6) は、キーワードの当て推量を取引先の既定科目として保存していた。
 * そのため一度まちがった科目が付くと、同じ店の領収書がずっと同じ科目になっていた。
 * 当て推量で入った既定科目 (default_account_source = 'auto') は、ここでは使わない。
 *
 * 突き合わせるのは店名だけ。領収書の本文は見ない (本文にはカード会社や施設名など
 * 別の取引先の名前が出てくる)。
 */
export async function findPartnerDefaultAccount(
  vendorName: string | null | undefined,
): Promise<{ code: string; name: string } | null> {
  const vendorKey = partnerNameKey(vendorName ?? "");
  if (vendorKey.length < 2) return null;
  let rows: PartnerDefaultRow[] = [];
  try {
    const { db } = await import("@/lib/localDb");
    const { data, error } = await db
      .from("partners")
      .select("name, default_account_code, default_account_source");
    if (error) return null;
    rows = (data as PartnerDefaultRow[] | null) ?? [];
  } catch {
    return null; // 取引先を読めない時は、当て推量に任せる
  }

  let best: { key: string; code: string } | null = null;
  for (const p of rows) {
    if (!p.default_account_code || !p.name) continue;
    if (p.default_account_source === PARTNER_DEFAULT_SOURCE_AUTO) continue;
    const key = partnerNameKey(p.name);
    if (key === vendorKey) {
      best = { key, code: p.default_account_code };
      break;
    }
    // 店舗名つきの表記ゆれ: 「タリーズコーヒー 千代田店」→ 取引先「タリーズコーヒー」
    if (key.length >= 3 && vendorKey.includes(key) && (!best || key.length > best.key.length)) {
      best = { key, code: p.default_account_code };
    }
  }
  return toSuggestion(best?.code);
}

/**
 * 領収書の科目の候補を返す。優先順:
 *   1. 利用者がその取引先に決めた既定科目
 *   2. AI 読み取りが答えた科目 (サーバが対応している時だけ)
 *   3. 店名・品目名のキーワード
 * どれでも決まらなければ null (呼び出し側が雑費にする)。
 * 2 と 3 は当て推量なので、取引先の既定科目としては保存しない。
 */
export async function suggestAccountForVendor(
  vendorName: string | null | undefined,
  opts: {
    items?: readonly (string | { name: string })[];
    aiAccountCode?: string | null;
  } = {},
): Promise<AccountSuggestion | null> {
  const byPartner = await findPartnerDefaultAccount(vendorName);
  if (byPartner) return { ...byPartner, source: "partner" };

  const byAi = toSuggestion(opts.aiAccountCode);
  if (byAi) return { ...byAi, source: "ai" };

  const byKeyword = suggestAccountFromReceipt(vendorName, opts.items ?? []);
  if (byKeyword) return { ...byKeyword, source: "keyword" };
  return null;
}

/**
 * 読み取り結果 (受信箱に保存済みのものを含む) から、領収書の科目の候補を決める。
 *
 * 読み取り結果に入っている suggested_account_* は、出所が "ai" の時だけ使う。
 * 出所の無いものは v0.3.6 以前が「領収書の本文全体へのキーワード一致」で付けた科目で、
 * 信用できないので、店名と品目名から決め直す。
 */
export async function suggestAccountForOcrResult(ocr: {
  vendor_name: string | null;
  items?: readonly (string | { name: string })[] | null;
  suggested_account_code?: string | null;
  suggested_account_source?: string | null;
}): Promise<AccountSuggestion | null> {
  return suggestAccountForVendor(ocr.vendor_name, {
    items: ocr.items ?? [],
    aiAccountCode: ocr.suggested_account_source === "ai" ? ocr.suggested_account_code : null,
  });
}

export function getAccountByCode(code: string): Account | undefined {
  return DEFAULT_ACCOUNTS.find((a) => a.code === code);
}

export function getExpenseAccounts(): Account[] {
  return DEFAULT_ACCOUNTS.filter((a) => a.category === "expense");
}

export function getAccountsByCategory(category: Account["category"]): Account[] {
  return DEFAULT_ACCOUNTS.filter((a) => a.category === category);
}

export function findAccountCodeByName(name: string | null): string | null {
  if (!name) return null;
  const account = DEFAULT_ACCOUNTS.find((a) => a.name === name);
  return account?.code ?? null;
}

// ---------------------------------------------------------------------------
// 科目コード → 区分 (売上/経費などの集計はここを単一の基準にする)
// ---------------------------------------------------------------------------

/** 取込時に科目名を解決できなかった明細に付く仮コード (未分類)。 */
export const UNCLASSIFIED_ACCOUNT_CODE = "999";

export type AccountCategoryMap = ReadonlyMap<string, Account["category"]>;

/** 既定の科目表だけで作った「コード → 区分」の対応表。 */
export const DEFAULT_CATEGORY_MAP: AccountCategoryMap = new Map(
  DEFAULT_ACCOUNTS.map((a) => [a.code, a.category]),
);

const CATEGORIES: readonly Account["category"][] = [
  "asset",
  "liability",
  "equity",
  "revenue",
  "expense",
];

/**
 * 既定の科目表 + DB の accounts テーブル (マスタ取込・ユーザ追加分) を合わせた
 * 「コード → 区分」の対応表を返す。既定コードの区分は DB 側で上書きさせない。
 */
export async function loadAccountCategoryMap(): Promise<AccountCategoryMap> {
  const map = new Map(DEFAULT_CATEGORY_MAP);
  try {
    const { db } = await import("@/lib/localDb");
    const { data } = await db.from("accounts").select("code, category");
    for (const row of (data as { code: string; category: string }[] | null) ?? []) {
      const cat = row.category as Account["category"];
      if (row.code && !map.has(row.code) && CATEGORIES.includes(cat)) {
        map.set(row.code, cat);
      }
    }
  } catch {
    /* DB が読めない時は既定の科目表だけで判定する */
  }
  return map;
}

/** コード → 科目名と区分 (既定の科目表 + DB の科目) */
export type AccountDirectory = ReadonlyMap<string, { name: string; category: Account["category"] }>;

/** 既定の科目表だけの AccountDirectory */
export const DEFAULT_ACCOUNT_DIRECTORY: AccountDirectory = new Map(
  DEFAULT_ACCOUNTS.map((a) => [a.code, { name: a.name, category: a.category }]),
);

/**
 * 既定の科目表 + DB の accounts テーブルの「コード → 科目名と区分」。loadAccountCategoryMap と同じく、
 * 既定のコードは DB 側で上書きさせない。DB を読めなかった時は投げる (申告書の科目を黙って落とさない)
 */
export async function loadAccountDirectory(): Promise<AccountDirectory> {
  const map = new Map(DEFAULT_ACCOUNT_DIRECTORY);
  const { db } = await import("@/lib/localDb");
  const { data, error } = await db.from("accounts").select("code, name, category");
  if (error) throw error;
  for (const row of (data as { code: string; name: string | null; category: string }[] | null) ?? []) {
    const cat = row.category as Account["category"];
    if (row.code && !map.has(row.code) && CATEGORIES.includes(cat)) {
      map.set(row.code, { name: (row.name ?? "").trim() || row.code, category: cat });
    }
  }
  return map;
}

/** 損益計算書・貸借対照表のどこに入るか。 */
export type AccountKind = "revenue" | "cogs" | "expense" | "bs";

/**
 * 科目コード → 集計上の区分。
 *   - revenue: 収益 / cogs: 売上原価 (5xx) / expense: 経費 / bs: 資産・負債・資本
 *   - null: 科目表に無いコード (取込で付いた 999 = 未分類 など)
 *
 * 以前は「コードの先頭が 4 なら売上、5・6 なら経費」と数字だけで判定していたため、
 * 999 (未分類) や A9xx (マスタ取込で採番) の明細が売上にも経費にも入らず、
 * 黙って集計から消えていた。区分は必ず科目表から引き、引けないものは
 * null として呼び出し側が「未分類」として扱う (= 利用者に見せる)。
 */
export function classifyAccountCode(
  code: string | null | undefined,
  categories: AccountCategoryMap = DEFAULT_CATEGORY_MAP,
): AccountKind | null {
  if (!code) return null;
  const cat = categories.get(code);
  if (!cat) return null;
  if (cat === "revenue") return "revenue";
  if (cat === "expense") return /^5\d\d$/.test(code) ? "cogs" : "expense";
  return "bs";
}

/**
 * 明細 1 行が、売上・経費にいくら効くか (資産・負債・資本の科目と、科目表に無い科目は 0)。
 *
 * ダッシュボード・月別の集計・年度サマリは、以前はコードの先頭の数字 (4 = 売上・5/6 = 経費) で分けていた。
 * マスタ取込で採番した科目 (A9xx) の売上・経費が集計に入らないので、区分は科目表から引く。
 */
export function incomeExpenseDelta(
  line: { account_code: string | null | undefined; debit_amount: number | null; credit_amount: number | null },
  categories: AccountCategoryMap = DEFAULT_CATEGORY_MAP,
): { income: number; expense: number } {
  const kind = classifyAccountCode(line.account_code, categories);
  const debit = Number(line.debit_amount) || 0;
  const credit = Number(line.credit_amount) || 0;
  if (kind === "revenue") return { income: credit - debit, expense: 0 };
  if (kind === "cogs" || kind === "expense") return { income: 0, expense: debit - credit };
  return { income: 0, expense: 0 };
}

/**
 * 他の会計ソフト (freee / マネーフォワード / 弥生) でよく使われる科目名の別名。
 * 意味が同じと言い切れるものだけを載せる (迷うものは未分類のまま利用者に選ばせる)。
 */
const ACCOUNT_NAME_ALIASES: Record<string, string> = {
  // 収益
  売上: "400",
  売上金額: "400",
  // 売上原価
  仕入: "501",
  仕入金額: "501",
  期首棚卸高: "500",
  期末棚卸高: "502",
  // 経費
  交際費: "607",
  接待費: "607",
  外注費: "614",
  業務委託費: "614",
  保険料: "608",
  支払保険料: "608",
  支払利息: "615",
  給料手当: "613",
  給与手当: "613",
  給料: "613",
  雑給: "613",
  家賃: "616",
  貸倒損失: "617",
  図書費: "620",
  書籍費: "620",
  手数料: "622",
  荷造発送費: "602",
  発送費: "602",
  広告費: "606",
  交通費: "604",
  旅費: "604",
  事務用品費: "610",
  // 資産・負債・資本
  預金: "110",
  未払い金: "210",
};

function normalizeAccountName(name: string): string {
  return name.normalize("NFKC").replace(/\s/g, "");
}

const ACCOUNT_BY_NORMALIZED_NAME = new Map(
  DEFAULT_ACCOUNTS.map((a) => [normalizeAccountName(a.name), a]),
);

/**
 * 科目名から既定の科目を引く (完全一致 → 別名)。空白と全角/半角の差は無視する。
 * 引けない時は null (取込側は未分類コードにして利用者に知らせる)。
 */
export function resolveAccountByName(
  name: string | null | undefined,
): { code: string; name: string } | null {
  if (!name) return null;
  const key = normalizeAccountName(name);
  if (!key) return null;
  const exact = ACCOUNT_BY_NORMALIZED_NAME.get(key);
  if (exact) return { code: exact.code, name: exact.name };
  const aliasCode = ACCOUNT_NAME_ALIASES[key];
  if (aliasCode) {
    const a = DEFAULT_ACCOUNTS.find((x) => x.code === aliasCode);
    if (a) return { code: a.code, name: a.name };
  }
  return null;
}

// ---------------------------------------------------------------------------
// 予測変換 (freee 風タイプアヘッド) 用の読み仮名 + 検索
// ---------------------------------------------------------------------------

/** 勘定科目コード → 読み仮名 (ひらがな)。「しょうもう」で消耗品費が出るように。 */
export const ACCOUNT_READINGS: Record<string, string> = {
  // 資産
  "100": "げんきん", "101": "こぐちげんきん", "110": "ふつうよきん",
  "111": "とうざよきん", "112": "ていきよきん", "120": "うりかけきん",
  "121": "うけとりてがた", "122": "みしゅうにゅうきん", "130": "まえばらいきん",
  "131": "まえばらいひよう", "140": "たなおろししさん", "150": "かりばらいきん",
  "151": "かりばらいしょうひぜい", "160": "たてもの", "161": "たてものふぞくせつび",
  "162": "しゃりょううんぱんぐ", "163": "こうぐきぐびひん", "164": "とち",
  "165": "そふとうぇあ", "190": "じぎょうぬしかし",
  // 負債
  "200": "かいかけきん", "201": "しはらいてがた", "210": "みばらいきん",
  "211": "みばらいひよう", "212": "みばらいしょうひぜい", "220": "あずかりきん",
  "221": "げんせんしょとくぜいあずかり", "230": "まえうけきん", "240": "たんきかりいれきん",
  "241": "ちょうきかりいれきん", "250": "かりうけきん", "251": "かりうけしょうひぜい",
  "290": "じぎょうぬしかり",
  // 資本
  "300": "もといれきん", "310": "あおいろしんこくとくべつこうじょまえしょとく",
  // 収益
  "400": "うりあげだか", "401": "かじしょうひとう", "410": "ざつしゅうにゅう",
  "420": "うけとりりそく",
  // 売上原価
  "500": "きしゅしょうひんたなおろしだか", "501": "しいれだか",
  "502": "きまつしょうひんたなおろしだか",
  // 経費
  "601": "そぜいこうか", "602": "にづくりうんちん", "603": "すいどうこうねつひ",
  "604": "りょひこうつうひ", "605": "つうしんひ", "606": "こうこくせんでんひ",
  "607": "せったいこうさいひ", "608": "そんがいほけんりょう", "609": "しゅうぜんひ",
  "610": "しょうもうひんひ", "611": "げんかしょうきゃくひ", "612": "ふくりこうせいひ",
  "613": "きゅうりょうちんぎん", "614": "がいちゅうこうちん", "615": "りしわりびきりょう",
  "616": "ちだいやちん", "617": "かしだおれきん", "620": "しんぶんとしょひ",
  "621": "かいぎひ", "622": "しはらいてすうりょう", "623": "しゃりょうひ",
  "624": "けんしゅうひ", "625": "こていしさんじょきゃくそん", "699": "ざっぴ",
};

function kataToHira(s: string): string {
  return s.replace(/[ァ-ヶ]/g, (c) =>
    String.fromCharCode(c.charCodeAt(0) - 0x60),
  );
}

/** 検索用の正規化: NFKC (全角→半角) + カタカナ→ひらがな + 小文字化。 */
export function normalizeForSearch(s: string): string {
  return kataToHira(s.normalize("NFKC")).toLowerCase();
}

/**
 * freee 風の予測変換。query を コード / 科目名 / 読み仮名 / 英名 で部分一致させ、
 * 関連度 (前方一致 > 部分一致、コード・名前 > 読み > 英名) の高い順に返す。
 * query が空なら pool をそのまま返す。
 */
export function searchAccounts(
  query: string,
  category?: Account["category"],
): Account[] {
  const pool = category
    ? DEFAULT_ACCOUNTS.filter((a) => a.category === category)
    : DEFAULT_ACCOUNTS;
  const q = normalizeForSearch(query.trim());
  if (!q) return pool;

  const scored: { account: Account; score: number }[] = [];
  for (const a of pool) {
    const code = a.code.toLowerCase();
    const name = normalizeForSearch(a.name);
    const reading = normalizeForSearch(ACCOUNT_READINGS[a.code] ?? "");
    const en = normalizeForSearch(a.name_en ?? "");
    let score = 0;
    if (code === q) score = 1000;
    else if (code.startsWith(q)) score = 900;
    else if (name.startsWith(q)) score = 820;
    else if (reading.startsWith(q)) score = 780;
    else if (name.includes(q)) score = 600;
    else if (reading.includes(q)) score = 520;
    else if (en.startsWith(q)) score = 400;
    else if (en.includes(q)) score = 300;
    else if (code.includes(q)) score = 200;
    if (score > 0) scored.push({ account: a, score });
  }
  scored.sort(
    (x, y) => y.score - x.score || x.account.code.localeCompare(y.account.code),
  );
  return scored.map((s) => s.account);
}
