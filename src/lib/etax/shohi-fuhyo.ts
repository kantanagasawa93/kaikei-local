/**
 * 消費税の申告書に付ける付表 (税率ごとの計算表)。
 *
 *   本則課税 (一般用 RSH0010):    付表 1-3 (SHB017 v2.0) + 付表 2-3 (SHB033 v2.0)
 *   簡易課税 (簡易課税用 RSH0030): 付表 4-3 (SHB047 v1.0) + 付表 5-3 (SHB067 v1.0)
 *   2 割特例 (一般用 RSH0010):    付表 6 (SHB070 v1.0)
 *
 * スキーマ: specs/etax/e-tax19/19XMLスキーマ/shohi/SHB0xx-00x.xsd。欄の名前は XSD の appinfo のとおり。
 * 「-1」「-2」の付表 (旧税率の経過措置のある課税期間用) は使わない (旧税率 8% は軽減税率として計算している)。
 *
 * 書かない欄 (アプリが持っていない金額): 特定課税仕入れ・控除過大調整税額・返還等対価に係る税額・
 * 貸倒回収・課税貨物・納税義務の免除を受けない (受ける) こととなった場合の調整・調整対象固定資産・
 * 居住用賃貸建物・個別対応方式。
 *
 * 金額は申告書 (第一表) と同じ計算結果から作る。付表の ⑨ 差引税額・⑬ 譲渡割額の納税額は「第一表へ」写す欄なので、
 * 第一表と同じ百円未満切捨ての額を書く。
 */

import { type Attrs, type XmlNode, el, elc, ref } from "./xml-builder";
import { group, kubun, yen } from "./parts";
import type { ShohiRateAmounts } from "./shohi-common";

const total = (a: ShohiRateAmounts) => a.reduced + a.standard;
const ZERO: ShohiRateAmounts = { reduced: 0, standard: 0 };
const plus = (a: ShohiRateAmounts, b: ShohiRateAmounts | undefined): ShohiRateAmounts =>
  b ? { reduced: a.reduced + b.reduced, standard: a.standard + b.standard } : a;

/**
 * 税率ごとの 3 つの欄 (6.24% 適用分・7.8% 適用分・合計)。
 * 税率の欄は 0 の時は書かない (紙の付表で空欄の所)。合計は always = true の時は 0 でも書く
 */
function byRate(tag: string, tags: [string, string, string], a: ShohiRateAmounts, always = true): XmlNode | undefined {
  const sum = total(a);
  if (!always && a.reduced === 0 && a.standard === 0) return undefined;
  return group(tag, [
    a.reduced !== 0 ? yen(tags[0], a.reduced) : undefined,
    a.standard !== 0 ? yen(tags[1], a.standard) : undefined,
    yen(tags[2], sum),
  ]);
}

/** 付表の連番の 3 つのタグ (例: DSB00010・DSB00020・DSB00030) */
function tags3(prefix: string, first: number): [string, string, string] {
  const t = (n: number) => `${prefix}${String(n).padStart(5, "0")}`;
  return [t(first), t(first + 10), t(first + 20)];
}

/** 付表の納税者等部 (課税期間・氏名又は名称)。値は IT 部を参照する */
function header(prefix: string): XmlNode {
  return elc(`${prefix}00000`, [
    elc(`${prefix}00010`, [ref(`${prefix}00020`, "KAZEI_KIKAN_FROM"), ref(`${prefix}00030`, "KAZEI_KIKAN_TO")]),
    ref(`${prefix}00040`, "NOZEISHA_NM"),
  ]);
}

function positive(tag: string, amount: number | undefined): XmlNode | undefined {
  return amount !== undefined && amount > 0 ? yen(tag, amount) : undefined;
}

// ──────────────────────────────────────────────────────────
// 付表 1-3 / 付表 4-3 (税率別消費税額計算表 兼 地方消費税の課税標準となる消費税額計算表)
// ──────────────────────────────────────────────────────────

export interface ShohiRateTableData {
  /** ① 課税標準額 (税率ごとに千円未満切捨て) */
  taxBase: ShohiRateAmounts;
  /** ①-1 課税資産の譲渡等の対価の額 (税抜) */
  taika: ShohiRateAmounts;
  /** ② 消費税額 */
  salesTax: ShohiRateAmounts;
  /** ④ 控除対象仕入税額 (本則: 付表 2-3 ㉖ / 簡易: 付表 5-3 ⑤ か ㊲) */
  credit: ShohiRateAmounts;
  /** ⑥ 貸倒れに係る税額 (⑦ 控除税額小計は ④ + ⑥ で書く) */
  badDebtTax?: ShohiRateAmounts;
  /** ⑧ 控除不足還付税額 */
  refund?: number;
  /** ⑨ 差引税額 (第一表 ⑨ と同じ、百円未満切捨ての額) */
  due: number;
  /** ⑫ 譲渡割額の還付額 */
  localRefund?: number;
  /** ⑬ 譲渡割額の納税額 */
  localDue: number;
}

/** 付表 1-3 (本則課税) SHB017 */
export function buildSHB017(d: ShohiRateTableData, attrs: Attrs): XmlNode {
  const children = [
    header("DSA"),
    byRate("DSB00000", tags3("DSB", 10), d.taxBase),
    group("DSC00000", [byRate("DSC00010", tags3("DSC", 20), d.taika)]),
    byRate("DSD00000", tags3("DSD", 10), d.salesTax),
    elc(
      "DSF00000",
      [
        byRate("DSF00010", tags3("DSF", 20), d.credit),
        byRate("DSF00170", tags3("DSF", 180), d.badDebtTax ?? ZERO, false),
        // ⑦ 控除税額小計 = ④ + ⑤ + ⑥ (返還等対価に係る税額 ⑤ は扱っていない)
        byRate("DSF00210", tags3("DSF", 220), plus(d.credit, d.badDebtTax)),
      ].filter((n): n is XmlNode => !!n),
    ),
    positive("DSG00000", d.refund),
    yen("DSH00000", d.due),
    group("DSI00000", [positive("DSI00010", d.refund), yen("DSI00020", d.due)]),
    group("DSJ00000", [positive("DSJ00010", d.localRefund), yen("DSJ00020", d.localDue)]),
  ].filter((n): n is XmlNode => !!n);
  return elc("SHB017", children, attrs);
}

/** 付表 4-3 (簡易課税) SHB047 */
export function buildSHB047(d: ShohiRateTableData, attrs: Attrs): XmlNode {
  const children = [
    header("DUA"),
    byRate("DUB00000", tags3("DUB", 10), d.taxBase),
    byRate("DUC00000", tags3("DUC", 10), d.taika),
    byRate("DUD00000", tags3("DUD", 10), d.salesTax),
    elc(
      "DUF00000",
      [
        byRate("DUF00010", tags3("DUF", 20), d.credit),
        byRate("DUF00090", tags3("DUF", 100), d.badDebtTax ?? ZERO, false),
        byRate("DUF00130", tags3("DUF", 140), plus(d.credit, d.badDebtTax)),
      ].filter((n): n is XmlNode => !!n),
    ),
    positive("DUG00000", d.refund),
    yen("DUH00000", d.due),
    group("DUI00000", [positive("DUI00010", d.refund), yen("DUI00020", d.due)]),
    group("DUJ00000", [positive("DUJ00010", d.localRefund), yen("DUJ00020", d.localDue)]),
  ].filter((n): n is XmlNode => !!n);
  return elc("SHB047", children, attrs);
}

// ──────────────────────────────────────────────────────────
// 付表 2-3 (課税売上割合・控除対象仕入税額等の計算表)
// ──────────────────────────────────────────────────────────

export interface ShohiPurchaseTableData {
  /** ① 課税売上額 (税抜) */
  salesExcluded: ShohiRateAmounts;
  /** ② 免税売上額 */
  exportSales: number;
  /** ⑥ 非課税売上額 */
  exemptSales: number;
  /** ⑨ 課税仕入れに係る支払対価の額 (税込。インボイスの無い仕入は含まない) */
  purchasesIncluded: ShohiRateAmounts;
  /** ⑩ 課税仕入れに係る消費税額 */
  purchasesTax: ShohiRateAmounts;
  /** ⑪ インボイスの無い仕入 (経過措置の適用を受けるもの) の支払対価の額 (税込) */
  transitionalIncluded: ShohiRateAmounts;
  /** ⑫ ⑪ のうち、経過措置で課税仕入れに係る消費税額とみなされる額 */
  transitionalTax: ShohiRateAmounts;
  /** ⑰ 課税仕入れ等の税額の合計額 */
  purchaseTaxTotal: ShohiRateAmounts;
  /** 課税売上高 5 億円以下・課税売上割合 95% 以上 (⑱ に全額)。false なら一括比例配分方式 (㉒) */
  fullCredit: boolean;
  /** ㉖ 控除対象仕入税額 (付表 1-3 ④ へ) */
  credit: ShohiRateAmounts;
}

/**
 * 課税売上割合 (%) を、小数第 2 位までの切捨てで書く。XSD は 0.00〜100.00
 * (端数は切り捨てる。95% 以上かどうかの判定は、切り捨てる前の割合で行う)
 */
export function formatSalesRatio(numerator: number, denominator: number): string | null {
  if (denominator <= 0) return null;
  const hundredths = Math.floor((Math.max(0, numerator) * 10000) / denominator);
  const v = Math.min(10000, Math.max(0, hundredths));
  return v % 100 === 0 ? String(v / 100) : (v / 100).toFixed(2);
}

/** 付表 2-3 (本則課税) SHB033 */
export function buildSHB033(d: ShohiPurchaseTableData, attrs: Attrs): XmlNode {
  const kazei = total(d.salesExcluded) + Math.max(0, d.exportSales);
  const shisan = kazei + Math.max(0, d.exemptSales);
  const ratio = formatSalesRatio(kazei, shisan);
  const transitional = total(d.transitionalIncluded) !== 0;
  const children = [
    header("DTA"),
    elc(
      "DTB00000",
      [
        byRate("DTB00010", tags3("DTB", 20), d.salesExcluded),
        positive("DTB00050", d.exportSales),
        yen("DTB00070", kazei),
      ].filter((n): n is XmlNode => !!n),
    ),
    elc("DTC00000", [yen("DTC00010", kazei)!, ...(d.exemptSales > 0 ? [yen("DTC00020", d.exemptSales)!] : []), yen("DTC00030", shisan)!]),
    ratio !== null ? el("DTD00000", ratio) : undefined,
    elc(
      "DTE00000",
      [
        byRate("DTE00010", tags3("DTE", 20), d.purchasesIncluded),
        byRate("DTE00050", tags3("DTE", 60), d.purchasesTax),
        transitional ? byRate("DTE00270", tags3("DTE", 280), d.transitionalIncluded) : undefined,
        transitional ? byRate("DTE00310", tags3("DTE", 320), d.transitionalTax) : undefined,
        byRate("DTE00230", tags3("DTE", 240), d.purchaseTaxTotal),
      ].filter((n): n is XmlNode => !!n),
    ),
    d.fullCredit ? byRate("DTF00000", tags3("DTF", 10), d.purchaseTaxTotal) : undefined,
    d.fullCredit ? undefined : group("DTG00000", [byRate("DTG00140", tags3("DTG", 150), d.credit)]),
    group("DTI00000", [byRate("DTI00010", tags3("DTI", 20), d.credit)]),
  ].filter((n): n is XmlNode => !!n);
  return elc("SHB033", children, attrs);
}

// ──────────────────────────────────────────────────────────
// 付表 5-3 (控除対象仕入税額等の計算表・簡易課税)
// ──────────────────────────────────────────────────────────

type JigyoKubun = 1 | 2 | 3 | 4 | 5 | 6;

/** 事業区分ごとの行 (付表 5-3 ⑦〜⑫・⑭〜⑲) */
export interface ShohiDeemedKubunRow {
  kubun: JigyoKubun;
  /** 課税売上高 (税抜) */
  sales: ShohiRateAmounts;
  /** 売上割合 (%)。小数第 1 位まで (例: "75.3") */
  ratio: string;
  /** 課税売上高に係る消費税額 */
  tax: ShohiRateAmounts;
}

/** 2 種類以上の事業を営む時の計算 (付表 5-3 の 3) */
export interface ShohiDeemedMultiData {
  /** ⑥ 事業区分別の合計額 (税抜) */
  salesTotal: ShohiRateAmounts;
  /** ⑬ 事業区分別の消費税額の合計 */
  taxTotal: ShohiRateAmounts;
  /** 売上のある事業区分 */
  rows: ShohiDeemedKubunRow[];
  /** ⑳ 原則計算 */
  principle: ShohiRateAmounts;
  /** ㉑ 1 種類の事業で 75% 以上 (当てはまる時だけ) */
  single?: { kubun: JigyoKubun; credit: ShohiRateAmounts };
  /** ㉒〜㊱ 2 種類の事業で 75% 以上 (当てはまる組だけ。kubuns は番号の小さい方が先) */
  pairs: { kubuns: [JigyoKubun, JigyoKubun]; credit: ShohiRateAmounts }[];
}

export interface ShohiDeemedTableData {
  /** ① 課税標準額に対する消費税額 (= ④ 控除対象仕入税額の計算の基礎となる消費税額) */
  salesTax: ShohiRateAmounts;
  /** 事業区分 (第 1 種〜第 6 種)。1 種類の事業の専業者の時に使う */
  jigyoKubun: JigyoKubun;
  /** ⑤ 控除対象仕入税額 (④ × みなし仕入率)。2 種類以上の事業の時は ㊲ (選んだ計算の額) */
  credit: ShohiRateAmounts;
  /** 2 種類以上の事業の時の計算。あれば「3」(⑥〜㊲) を書き、「2」(⑤) は書かない */
  multi?: ShohiDeemedMultiData;
}

/** 税率ごとの 2 つの欄 (0 は書かない) */
function rateCells(reducedTag: string, standardTag: string, a: ShohiRateAmounts): XmlNode[] {
  return [
    ...(a.reduced !== 0 ? [yen(reducedTag, a.reduced)!] : []),
    ...(a.standard !== 0 ? [yen(standardTag, a.standard)!] : []),
  ];
}

const dvd = (n: number) => `DVD${String(n).padStart(5, "0")}`;
const dve = (n: number) => `DVE${String(n).padStart(5, "0")}`;

/**
 * ㉒〜㊱「2 種類の事業で 75% 以上」の、組ごとの入れ物の番号。
 * 第一種及び第二種 = DVE00120、以下 (1,3) (1,4) … (5,6) の順に 40 ずつ増える
 */
export function pairTagNumber(a: JigyoKubun, b: JigyoKubun): number {
  let index = 0;
  for (let i = 1; i <= 6; i++) {
    for (let j = i + 1; j <= 6; j++) {
      if (i === a && j === b) return 120 + index * 40;
      index++;
    }
  }
  throw new Error(`事業区分の組 (${a}, ${b}) がありません`);
}

/** 付表 5-3 の「3 2 種類以上の事業を営む事業者の場合」の一面の部分 (⑥〜⑲) */
function buildDVD(m: ShohiDeemedMultiData): XmlNode {
  // ⑦〜⑫: 第一種 = DVD00060、以下 60 ずつ。合計の欄だけ「金額・売上割合」の入れ物になっている
  const salesRows = m.rows.map((r) => {
    const base = 60 + (r.kubun - 1) * 60;
    return elc(dvd(base), [
      ...rateCells(dvd(base + 10), dvd(base + 20), r.sales),
      elc(dvd(base + 30), [yen(dvd(base + 40), total(r.sales))!, el(dvd(base + 50), r.ratio)]),
    ]);
  });
  // ⑭〜⑲: 第一種 = DVD00470、以下 40 ずつ
  const taxRows = m.rows.map((r) => {
    const base = 470 + (r.kubun - 1) * 40;
    return elc(dvd(base), [...rateCells(dvd(base + 10), dvd(base + 20), r.tax), yen(dvd(base + 30), total(r.tax))!]);
  });
  return elc("DVD00000", [
    elc("DVD00010", [byRate("DVD00020", tags3("DVD", 30), m.salesTotal)!, ...salesRows]),
    elc("DVD00420", [byRate("DVD00430", tags3("DVD", 440), m.taxTotal)!, ...taxRows]),
  ]);
}

/** 付表 5-3 の二面 (⑳〜㊲ 控除対象仕入税額の計算式区分の明細) */
function buildDVE(m: ShohiDeemedMultiData, chosen: ShohiRateAmounts): XmlNode {
  const pairs = [...m.pairs].sort((a, b) => pairTagNumber(...a.kubuns) - pairTagNumber(...b.kubuns));
  const special: XmlNode[] = [];
  if (m.single) {
    special.push(
      elc("DVE00060", [
        kubun("DVE00070", m.single.kubun),
        ...rateCells("DVE00080", "DVE00090", m.single.credit),
        yen("DVE00100", total(m.single.credit))!,
      ]),
    );
  }
  if (pairs.length > 0) {
    special.push(
      elc(
        "DVE00110",
        pairs.map((p) => {
          const base = pairTagNumber(...p.kubuns);
          return elc(dve(base), [...rateCells(dve(base + 10), dve(base + 20), p.credit), yen(dve(base + 30), total(p.credit))!]);
        }),
      ),
    );
  }
  return elc("DVE00000", [
    byRate("DVE00010", tags3("DVE", 20), m.principle)!,
    ...(special.length > 0 ? [elc("DVE00050", special)] : []),
    byRate("DVE00720", tags3("DVE", 730), chosen)!,
  ]);
}

/**
 * 付表 5-3 (簡易課税) SHB067。
 * 1 種類の事業の専業者は一面の「2」(⑤) まで。2 種類以上の事業の時は一面の「3」(⑥〜⑲) と二面 (⑳〜㊲) を書く
 */
export function buildSHB067(d: ShohiDeemedTableData, attrs: Attrs): XmlNode {
  const page1 = [
    header("DVA"),
    elc(
      "DVB00000",
      [byRate("DVB00010", tags3("DVB", 20), d.salesTax), byRate("DVB00130", tags3("DVB", 140), d.salesTax)].filter(
        (n): n is XmlNode => !!n,
      ),
    ),
    d.multi
      ? buildDVD(d.multi)
      : elc("DVC00000", [
          kubun("DVC00010", d.jigyoKubun),
          ...rateCells("DVC00020", "DVC00030", d.credit),
          yen("DVC00040", total(d.credit))!,
        ]),
  ];
  return elc(
    "SHB067",
    [
      elc("SHB067-1", page1, { page: 1 }),
      ...(d.multi ? [elc("SHB067-2", [buildDVE(d.multi, d.credit)], { page: 1 })] : []),
    ],
    attrs,
  );
}

// ──────────────────────────────────────────────────────────
// 付表 6 (2 割特例)
// ──────────────────────────────────────────────────────────

export interface ShohiSpecialTableData {
  /** 課税資産の譲渡等の対価の額 (税抜) */
  taika: ShohiRateAmounts;
  /** 課税標準額 */
  taxBase: ShohiRateAmounts;
  /** 課税標準額に対する消費税額 (= 控除対象仕入税額の計算の基礎となる消費税額) */
  salesTax: ShohiRateAmounts;
  /** 特別控除税額 (基礎となる消費税額 × 80%) */
  credit: ShohiRateAmounts;
  /** 貸倒れに係る税額 (付表 6 の 3) */
  badDebtTax?: ShohiRateAmounts;
}

/** 付表 6 (小規模事業者に係る税額控除に関する経過措置 = 2 割特例) SHB070 */
export function buildSHB070(d: ShohiSpecialTableData, attrs: Attrs): XmlNode {
  return elc(
    "SHB070",
    [
      header("AYA"),
      elc(
        "AYB00000",
        [
          byRate("AYB00010", tags3("AYB", 20), d.taika),
          byRate("AYB00050", tags3("AYB", 60), d.taxBase),
          byRate("AYB00090", tags3("AYB", 100), d.salesTax),
          // 貸倒回収・売上対価の返還等は扱っていないので、基礎となる消費税額 = 課税標準額に対する消費税額
          byRate("AYB00210", tags3("AYB", 220), d.salesTax),
        ].filter((n): n is XmlNode => !!n),
      ),
      elc("AYC00000", [byRate("AYC00010", tags3("AYC", 20), d.credit)!]),
      group("AYD00000", [byRate("AYD00010", tags3("AYD", 20), d.badDebtTax ?? ZERO, false)]),
    ].filter((n): n is XmlNode => !!n),
    attrs,
  );
}
