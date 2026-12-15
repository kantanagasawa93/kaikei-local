/**
 * 土地・建物を譲渡した時の所得 (分離課税の短期・長期譲渡所得。租税特別措置法 31 条・32 条)。
 *
 * 車などの譲渡 (総合課税。income-tax-return.ts computeTransferIncome) とは別に、ほかの所得と分けて税額を計算する:
 *   1. 資産ごとの差引金額 = 譲渡価額 − 取得費 − 譲渡費用
 *   2. 損は、土地・建物の譲渡のほかの益からだけ差し引く (同じ区分の中 → 短期と長期の間)。
 *      引き切れなかった損は、無かったものとされる (事業や給与の所得からは差し引けない)
 *   3. 特別控除 (収用 5,000 万円・居住用 3,000 万円など) は、利用者が資産ごとに選ぶ。要件に当てはまるかは判定しない。
 *      1 つの特例ごとの上限と、年に合わせて 5,000 万円の上限 (措法 36 条・措令 24 条の順) を掛ける
 *   4. 税率は、短期 30%・長期 15% (一般分だけ。軽減税率の特例・優良住宅地の特例は扱わない)
 *
 * 損を差し引く順 (措令 20 条 7 項): 特別控除を受けない益 → 低未利用土地 (35 条の 3) → 農地保有の合理化 (34 条の 3) →
 * 平成 21・22 年取得 (35 条の 2) → 特定住宅地造成 (34 条の 2) → 特定土地区画整理 (34 条) → 居住用 (35 条) → 収用 (33 条の 4)。
 * 大きい特別控除を受けられる益を、できるだけ残す順。
 *
 * 税額そのもの (所得控除の引き切れない分を差し引く・千円未満切捨て・税率) は、ほかの所得が要るので
 * income-tax-return.ts computeIncomeTaxReturn が separateTax() を呼んで求める。
 */

/** 特別控除の種類 */
export type SeparateSpecialKind = "s33_4" | "s35" | "s34" | "s34_2" | "s35_2" | "s34_3" | "s35_3";

export interface SeparateSpecialRule {
  /** 画面で選ぶ時の名前 */
  label: string;
  /** 説明に出す短い名前 */
  short: string;
  /** 1 年の上限 */
  limit: number;
  /** 特例適用条文 (租税特別措置法)。35 条の 2 第 1 項 → { jo: 35, no: 2, ko: 1 } */
  article: { jo: number; no?: number; ko: number };
  /** 所有期間が 5 年を超える (長期の) 譲渡だけ */
  longOnly?: boolean;
  /**
   * 土地 (と土地の上の権利) だけ。条文が「土地等」の譲渡に限っている特例 (34 条・34 条の 2・34 条の 3・35 条の 2・35 条の 3)。
   * 収用 (33 条の 4) と居住用 (35 条) は、建物の譲渡にも使える
   */
  landOnly?: boolean;
  /** 取得した日が、この期間の資産だけ (条文に期間が書いてある特例)。text は、使えない時に出す説明 */
  acquired?: { from: string; to: string; text: string };
  /** 譲渡した日が、この期間の譲渡だけ */
  transferred?: { from: string; to: string; text: string };
  /** 譲渡価額が、この額を超える資産には使えない */
  priceMax?: { amount: number; text: string };
}

export const SEPARATE_SPECIALS: Record<SeparateSpecialKind, SeparateSpecialRule> = {
  s33_4: {
    label: "収用などで譲渡した (5,000 万円)",
    short: "収用などの 5,000 万円控除",
    limit: 50_000_000,
    article: { jo: 33, no: 4, ko: 1 },
  },
  s35: {
    label: "自分が住んでいた家・その敷地を譲渡した (3,000 万円)",
    short: "居住用財産の 3,000 万円控除",
    limit: 30_000_000,
    article: { jo: 35, ko: 1 },
  },
  s34: {
    label: "特定土地区画整理事業などのために譲渡した (2,000 万円)",
    short: "特定土地区画整理事業などの 2,000 万円控除",
    limit: 20_000_000,
    article: { jo: 34, ko: 1 },
    landOnly: true,
  },
  s34_2: {
    label: "特定住宅地造成事業などのために譲渡した (1,500 万円)",
    short: "特定住宅地造成事業などの 1,500 万円控除",
    limit: 15_000_000,
    article: { jo: 34, no: 2, ko: 1 },
    landOnly: true,
  },
  s35_2: {
    label: "平成 21 年・22 年に取得した土地を譲渡した (1,000 万円)",
    short: "平成 21・22 年に取得した土地の 1,000 万円控除",
    limit: 10_000_000,
    article: { jo: 35, no: 2, ko: 1 },
    longOnly: true,
    landOnly: true,
    // 平成 21 年 1 月 1 日から平成 22 年 12 月 31 日までの間に取得した土地等 (措法 35 条の 2 第 1 項)
    acquired: { from: "2009-01-01", to: "2010-12-31", text: "平成 21 年・22 年 (2009・2010 年) に取得した土地だけです" },
  },
  s34_3: {
    label: "農地保有の合理化などのために農地を譲渡した (800 万円)",
    short: "農地保有の合理化などの 800 万円控除",
    limit: 8_000_000,
    article: { jo: 34, no: 3, ko: 1 },
    landOnly: true,
  },
  s35_3: {
    label: "低未利用土地等を譲渡した (100 万円。譲渡価額が 500 万円以下・一部の区域は 800 万円以下の時)",
    short: "低未利用土地等の 100 万円控除",
    limit: 1_000_000,
    article: { jo: 35, no: 3, ko: 1 },
    longOnly: true,
    landOnly: true,
    // 令和 2 年 7 月 1 日から令和 10 年 12 月 31 日までの間の譲渡 (措法 35 条の 3 第 1 項。期限は令和 8 年度の改正で延びた)
    transferred: { from: "2020-07-01", to: "2028-12-31", text: "2020 年 7 月 1 日から 2028 年 12 月 31 日までの譲渡だけです" },
    // 譲渡の対価が 500 万円 (一部の区域は 800 万円) を超えるものは除く (同条 2 項)。500 万円を超えて 800 万円までは、
    // 区域で決まるので、ここでは決めない (上に建っていた資産を一緒に売った時は、その対価も合わせて見る → 利用者が確かめる)
    priceMax: { amount: 8_000_000, text: "譲渡価額が 800 万円を超える土地には使えません (500 万円を超える時は、一部の区域だけ)" },
  },
};

/** 年に合わせて 5,000 万円まで (措法 36 条)。この順に上限を使う (措令 24 条) */
export const SEPARATE_SPECIAL_ORDER: readonly SeparateSpecialKind[] = ["s33_4", "s35", "s34", "s34_2", "s35_2", "s34_3", "s35_3"];
export const SEPARATE_SPECIAL_CAP = 50_000_000;

/** 損を差し引く順 (措令 20 条 7 項)。null = 特別控除を受けない益 */
const ABSORB_ORDER: readonly (SeparateSpecialKind | null)[] = [null, "s35_3", "s34_3", "s35_2", "s34_2", "s34", "s35", "s33_4"];

/** 税率 (所得税。一般分)。住民税は別に 短期 9%・長期 5% */
export const SEPARATE_RATE_PERCENT = { short: 30, long: 15 } as const;

export function isSeparateSpecialKind(v: unknown): v is SeparateSpecialKind {
  return typeof v === "string" && Object.prototype.hasOwnProperty.call(SEPARATE_SPECIALS, v);
}

/** 特例の条文の名前 (「措法 35 条の 2 第 1 項」) */
export function separateSpecialArticleText(kind: SeparateSpecialKind): string {
  const a = SEPARATE_SPECIALS[kind].article;
  return `措法 ${a.jo} 条${a.no ? `の ${a.no} ` : ""}第 ${a.ko} 項`;
}

/** 手放した土地・建物 1 つ (固定資産台帳から。fixed-assets.ts separateTransferPartsForYear) */
export interface SeparateTransferPart {
  /** 固定資産の id (利用者が選んだ特別控除・所在地を、これで引く) */
  id: string;
  name: string;
  /** 資産の種類 (土地・建物・建物附属設備) */
  assetKind: string;
  /** 土地か (建物・建物附属設備は false) */
  land: boolean;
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

/** 資産ごとに、利用者が決めること */
export interface SeparateTransferChoice {
  /** 受ける特別控除 (受けない時は省く) */
  special?: SeparateSpecialKind;
  /** 所在地 (申告書第三表の「所得の生ずる場所」に書く) */
  location?: string;
}

export type SeparateTransferChoices = Record<string, SeparateTransferChoice>;

/** 短期・長期ごとの合計 */
export interface SeparateTermResult {
  /** 収入金額 (譲渡価額の合計) */
  revenue: number;
  /** 取得費の合計 */
  cost: number;
  /** 譲渡費用の合計 */
  expense: number;
  /** 差引金額 = 収入 − 取得費 − 譲渡費用 (損益を通算する前。マイナスあり。第三表の下の表の「差引金額」) */
  gross: number;
  /** 通算した後の譲渡所得の金額 (0 以上。特別控除の前。合計所得金額に入る額) */
  net: number;
  /** 特別控除額 */
  special: number;
  /** 所得金額 = net − special (第三表の (67)・(69)) */
  income: number;
  /** 所在地 (この区分の資産のもの。複数ある時は「… ほか」) */
  location: string;
}

export interface SeparatePartResult extends SeparateTransferPart {
  /** 受ける特別控除 (選んだものが使えない時・損の資産は null) */
  special: SeparateSpecialKind | null;
  location: string;
}

export interface SeparateTransferResult {
  /** 計算に入れた資産 */
  parts: SeparatePartResult[];
  short: SeparateTermResult;
  long: SeparateTermResult;
  /** 通算した後の譲渡所得の金額の合計 (特別控除の前。0 以上)。合計所得金額に入る。第三表の (100) 差引金額の合計額 */
  net: number;
  /** ほかの益から引き切れず、無かったものとされた損 */
  ignoredLoss: number;
  /** 特別控除の種類ごとの額 (差し引いたものだけ・上限を使う順) */
  specials: { kind: SeparateSpecialKind; amount: number }[];
  /** 特別控除額の合計 (第三表の (101)) */
  specialTotal: number;
  /** 特別控除の後の所得の合計 (税額を計算する額) */
  income: number;
  /** 取得費を求められず、計算に入れていない資産の名前 */
  uncomputed: string[];
  /** 入力の食い違い (選んだ特別控除が使えない、など。利用者が直す) */
  problems: string[];
}

const int = (v: number | null | undefined): number => Math.round(Number(v) || 0);

function emptyTerm(): SeparateTermResult {
  return { revenue: 0, cost: 0, expense: 0, gross: 0, net: 0, special: 0, income: 0, location: "" };
}

type Buckets = Map<SeparateSpecialKind | null, number>;

/** 損を、決まった順に益から差し引く。引き切れなかった損を返す */
function absorb(buckets: Buckets, loss: number): number {
  let rest = loss;
  for (const kind of ABSORB_ORDER) {
    if (rest <= 0) break;
    const gain = buckets.get(kind) ?? 0;
    const used = Math.min(gain, rest);
    if (used > 0) {
      buckets.set(kind, gain - used);
      rest -= used;
    }
  }
  return rest;
}

const sumOf = (buckets: Buckets): number => [...buckets.values()].reduce((a, v) => a + v, 0);

/**
 * この特別控除を、この資産に使えない理由 (台帳の種類・日付・金額から決まるものだけ)。使える (かもしれない) 時は null。
 * 事業の内容・区域・買った人など、台帳から分からない要件は見ない (利用者が決める)。
 * 画面の選択肢 (SeparateTransferCard) と、計算 (computeSeparateTransfer) の両方がこれを使う
 */
export function separateSpecialUnavailable(
  part: Pick<SeparateTransferPart, "term" | "land" | "acquiredAt" | "disposedAt" | "revenue">,
  kind: SeparateSpecialKind,
): string | null {
  const rule = SEPARATE_SPECIALS[kind];
  if (rule.longOnly && part.term !== "long") return "譲渡した年の 1 月 1 日で 5 年を超えて持っていた資産 (長期) だけです";
  if (rule.landOnly && !part.land) return "土地だけです (建物には使えません)";
  if (rule.acquired && !(part.acquiredAt >= rule.acquired.from && part.acquiredAt <= rule.acquired.to)) return rule.acquired.text;
  if (rule.transferred && !(part.disposedAt >= rule.transferred.from && part.disposedAt <= rule.transferred.to)) {
    return rule.transferred.text;
  }
  if (rule.priceMax && int(part.revenue) > rule.priceMax.amount) return rule.priceMax.text;
  return null;
}

/** 選んだ特別控除が、この資産に使えるか。使えない時は理由 */
function specialProblem(part: SeparateTransferPart, kind: SeparateSpecialKind): string | null {
  const reason = separateSpecialUnavailable(part, kind);
  return reason ? `「${part.name}」の${SEPARATE_SPECIALS[kind].short}は、${reason}。差し引いていません。` : null;
}

/**
 * 手放した土地・建物の、分離課税の譲渡所得 (特別控除の後まで)。資産が無ければ null。
 * 取得費を求められない資産 (gain が null) は計算に入れず、uncomputed に名前を返す。
 */
export function computeSeparateTransfer(
  parts: SeparateTransferPart[],
  choices: SeparateTransferChoices = {},
): SeparateTransferResult | null {
  if (parts.length === 0) return null;
  const problems: string[] = [];
  const uncomputed: string[] = [];
  const used: SeparatePartResult[] = [];
  const terms = { short: emptyTerm(), long: emptyTerm() };
  const gains: Record<"short" | "long", Buckets> = { short: new Map(), long: new Map() };
  const losses = { short: 0, long: 0 };
  const locations: Record<"short" | "long", string[]> = { short: [], long: [] };

  for (const p of parts) {
    const choice = choices[p.id] ?? {};
    const location = (choice.location ?? "").trim();
    if (p.gain === null || p.cost === null) {
      uncomputed.push(p.name);
      continue;
    }
    const gain = int(p.gain);
    let special: SeparateSpecialKind | null = isSeparateSpecialKind(choice.special) ? choice.special : null;
    if (special) {
      const problem = specialProblem(p, special);
      if (problem) {
        problems.push(problem);
        special = null;
      } else if (gain <= 0) {
        // 損の資産には、特別控除は無い (知らせるほどのことではないので、黙って外す)
        special = null;
      }
    }
    const t = terms[p.term];
    t.revenue += int(p.revenue);
    t.cost += int(p.cost);
    t.expense += int(p.expense);
    t.gross += gain;
    if (gain >= 0) gains[p.term].set(special, (gains[p.term].get(special) ?? 0) + gain);
    else losses[p.term] += -gain;
    if (location && !locations[p.term].includes(location)) locations[p.term].push(location);
    used.push({ ...p, special, location });
  }

  // 損は、同じ区分の益 → もう一方の区分の益 の順に差し引く
  const restShort = absorb(gains.short, losses.short);
  const restLong = absorb(gains.long, losses.long);
  const ignoredLoss = absorb(gains.long, restShort) + absorb(gains.short, restLong);
  terms.short.net = sumOf(gains.short);
  terms.long.net = sumOf(gains.long);

  // 特別控除: 特例ごとの上限と、合わせて 5,000 万円の上限。同じ特例の中では、短期 → 長期の順 (措法 35 条 1 項)
  let cap = SEPARATE_SPECIAL_CAP;
  const specials: { kind: SeparateSpecialKind; amount: number }[] = [];
  for (const kind of SEPARATE_SPECIAL_ORDER) {
    let available = Math.min(SEPARATE_SPECIALS[kind].limit, cap);
    const fromShort = Math.min(gains.short.get(kind) ?? 0, available);
    available -= fromShort;
    const fromLong = Math.min(gains.long.get(kind) ?? 0, available);
    const amount = fromShort + fromLong;
    if (amount <= 0) continue;
    cap -= amount;
    terms.short.special += fromShort;
    terms.long.special += fromLong;
    specials.push({ kind, amount });
  }
  for (const term of ["short", "long"] as const) {
    const t = terms[term];
    t.income = t.net - t.special;
    const list = locations[term];
    t.location = list.length > 1 ? `${list[0]} ほか` : (list[0] ?? "");
  }

  return {
    parts: used,
    short: terms.short,
    long: terms.long,
    net: terms.short.net + terms.long.net,
    ignoredLoss,
    specials,
    specialTotal: terms.short.special + terms.long.special,
    income: terms.short.income + terms.long.income,
    uncomputed,
    problems,
  };
}

/** 分離課税の税額 (computeIncomeTaxReturn が求める) */
export interface SeparateTax {
  /** 所得控除のうち、総合課税の所得から引き切れずに、ここから差し引いた額 (短期 → 長期の順) */
  deductionShort: number;
  deductionLong: number;
  /** 課税される所得金額 (千円未満切捨て。第三表の (79)・(80)) */
  shortTaxable: number;
  longTaxable: number;
  /** 税額 (第三表の (87)・(88)) */
  shortTax: number;
  longTax: number;
  /** 分離課税の税額の合計 */
  tax: number;
}

/**
 * 分離課税の税額。shortfall = 所得控除のうち、総合課税の所得 (繰越損失を差し引いた後) から引き切れなかった額。
 * 引き切れなかった分は、短期 → 長期の順に差し引く (所得税法 87 条 2 項・措令 20 条 4 項・21 条)。
 * 課税される所得金額は、区分ごとに千円未満を切り捨てる。税額には端数処理をしない (千円単位 × 30%・15% は整数)
 */
export function separateTax(result: Pick<SeparateTransferResult, "short" | "long">, shortfall: number): SeparateTax {
  const lack = Math.max(0, int(shortfall));
  const deductionShort = Math.min(result.short.income, lack);
  const deductionLong = Math.min(result.long.income, lack - deductionShort);
  const floorThousand = (v: number) => Math.floor(Math.max(0, v) / 1000) * 1000;
  const shortTaxable = floorThousand(result.short.income - deductionShort);
  const longTaxable = floorThousand(result.long.income - deductionLong);
  const shortTax = (shortTaxable / 100) * SEPARATE_RATE_PERCENT.short;
  const longTax = (longTaxable / 100) * SEPARATE_RATE_PERCENT.long;
  return { deductionShort, deductionLong, shortTaxable, longTaxable, shortTax, longTax, tax: shortTax + longTax };
}

/** tax_returns.separate_detail に保存する形 (利用者の選択と、計算した結果) */
export interface SeparateDetail {
  choices: SeparateTransferChoices;
  result: SeparateTransferResult | null;
  tax: SeparateTax | null;
}

const EMPTY_DETAIL: SeparateDetail = { choices: {}, result: null, tax: null };

function parseChoices(v: unknown): SeparateTransferChoices {
  const out: SeparateTransferChoices = {};
  if (!v || typeof v !== "object") return out;
  for (const [id, raw] of Object.entries(v as Record<string, unknown>)) {
    if (!raw || typeof raw !== "object") continue;
    const c = raw as Record<string, unknown>;
    const choice: SeparateTransferChoice = {};
    if (isSeparateSpecialKind(c.special)) choice.special = c.special;
    if (typeof c.location === "string" && c.location.trim()) choice.location = c.location.trim();
    if (choice.special || choice.location) out[id] = choice;
  }
  return out;
}

const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? Math.round(v) : 0);

function parseTerm(v: unknown): SeparateTermResult {
  const t = (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
  return {
    revenue: num(t.revenue),
    cost: num(t.cost),
    expense: num(t.expense),
    gross: num(t.gross),
    net: num(t.net),
    special: num(t.special),
    income: num(t.income),
    location: typeof t.location === "string" ? t.location : "",
  };
}

/** tax_returns.separate_detail を読む。壊れた値・古い行 (列が無い) は空 */
export function parseSeparateDetail(json: string | null | undefined): SeparateDetail {
  if (!json) return EMPTY_DETAIL;
  try {
    const v = JSON.parse(json) as Record<string, unknown> | null;
    if (!v || typeof v !== "object") return EMPTY_DETAIL;
    const choices = parseChoices(v.choices);
    const r = v.result as Record<string, unknown> | null | undefined;
    if (!r || typeof r !== "object") return { choices, result: null, tax: null };
    const parts: SeparatePartResult[] = Array.isArray(r.parts)
      ? (r.parts as Record<string, unknown>[])
          .filter((p) => p && typeof p === "object")
          .map((p) => ({
            id: String(p.id ?? ""),
            name: String(p.name ?? ""),
            assetKind: String(p.assetKind ?? ""),
            land: Boolean(p.land),
            term: p.term === "long" ? ("long" as const) : ("short" as const),
            acquiredAt: String(p.acquiredAt ?? ""),
            disposedAt: String(p.disposedAt ?? ""),
            revenue: num(p.revenue),
            cost: num(p.cost),
            expense: num(p.expense),
            gain: num(p.gain),
            buyer: typeof p.buyer === "string" && p.buyer ? p.buyer : undefined,
            special: isSeparateSpecialKind(p.special) ? p.special : null,
            location: typeof p.location === "string" ? p.location : "",
          }))
      : [];
    const result: SeparateTransferResult = {
      parts,
      short: parseTerm(r.short),
      long: parseTerm(r.long),
      net: num(r.net),
      ignoredLoss: num(r.ignoredLoss),
      specials: Array.isArray(r.specials)
        ? (r.specials as Record<string, unknown>[])
            .filter((s) => s && isSeparateSpecialKind(s.kind) && num(s.amount) > 0)
            .map((s) => ({ kind: s.kind as SeparateSpecialKind, amount: num(s.amount) }))
        : [],
      specialTotal: num(r.specialTotal),
      income: num(r.income),
      uncomputed: Array.isArray(r.uncomputed) ? (r.uncomputed as unknown[]).map(String) : [],
      problems: [],
    };
    const t = v.tax as Record<string, unknown> | null | undefined;
    const tax: SeparateTax | null =
      t && typeof t === "object"
        ? {
            deductionShort: num(t.deductionShort),
            deductionLong: num(t.deductionLong),
            shortTaxable: num(t.shortTaxable),
            longTaxable: num(t.longTaxable),
            shortTax: num(t.shortTax),
            longTax: num(t.longTax),
            tax: num(t.tax),
          }
        : null;
    return { choices, result, tax };
  } catch {
    return EMPTY_DETAIL;
  }
}

/**
 * 所有期間が 10 年を超えるか (譲渡した年の 1 月 1 日で)。居住用財産の軽減税率の特例 (措法 31 条の 3) を
 * 受けられるかもしれないことを知らせるのに使う (この計算では、軽減税率は使わない)
 */
export function heldOverTenYears(acquiredAt: string, disposedAt: string): boolean {
  const acquired = Number(acquiredAt.slice(0, 4));
  const disposed = Number(disposedAt.slice(0, 4));
  if (!Number.isInteger(acquired) || !Number.isInteger(disposed)) return false;
  return acquired <= disposed - 11;
}
