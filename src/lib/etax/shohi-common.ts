/**
 * 消費税の申告書 第一表・第二表の、一般用 (SHA010) と簡易課税用 (SHA020) に共通の部分。
 *
 * 2 つの様式は、タグの頭 3 文字が違うだけで、並びと下 5 桁の番号が同じ:
 *
 *                     一般用 SHA010   簡易課税用 SHA020
 *   第一表 納税者等部   AAI             ABH
 *   第一表 消費税       AAJ             ABI
 *   第一表 地方消費税   AAK             ABJ
 *   第二表 納税者等部   AAN             ABM
 *   第二表 課税標準額   AAP00000        ABO00000
 *   第二表 対価の額     AAQ             ABP
 *   第二表 消費税額     AAS00000        ABR00000
 *   第二表 消費税の内訳 AAT             ABS
 *   第二表 地方の標準   AAW             ABV
 *
 * 違うのは、第一表 ③ (一般: 控除過大調整税額 / 簡易: 貸倒回収に係る消費税額)・⑮⑯・参考事項で、
 * そこは各様式のファイル (rsh0010.ts / rsh0030.ts) が足す。
 */

import type { EtaxContext } from "./types";
import { type XmlNode, elc, ref } from "./xml-builder";
import { itRef } from "./it-section";
import { group, yen } from "./parts";
import { refundAccountRef } from "./refund-account";

/** 税率ごとの金額 (reduced = 軽減 8% → 国税 6.24% / standard = 10% → 国税 7.8%) */
export interface ShohiRateAmounts {
  reduced: number;
  standard: number;
}

/** 一般用・簡易課税用に共通の金額 */
export interface ShohiCommonData {
  /** 課税期間 (自) YYYY-MM-DD */
  kazei_from: string;
  /** 課税期間 (至) YYYY-MM-DD */
  kazei_to: string;

  /** 課税標準額 (税率ごとに千円未満を切り捨てた合計) → 第一表 ①・第二表 ① */
  kazei_hyojun: number;
  /** 課税資産の譲渡等の対価の額 (税抜・税率ごと) → 第二表 ⑤ (6.24%)・⑥ (7.8%)・⑦ (合計) */
  taika_by_rate?: ShohiRateAmounts;
  /** 消費税額 (国税) → 第一表 ②・第二表 ⑪ */
  shohizei: number;
  /** 消費税額の税率ごとの内訳 → 第二表 ⑮ (6.24%)・⑯ (7.8%) */
  shohizei_by_rate?: ShohiRateAmounts;
  /**
   * 控除対象仕入税額 → 第一表 ④。
   * 返還等対価に係る税額 (⑤) は扱っていない (売上の返品・値引きは、課税売上から差し引いて計算している)。
   */
  kojo_zeigaku: number;
  /** 貸倒れに係る税額 → 第一表 ⑥。控除税額小計 ⑦ は ④ + ⑥ で書く */
  kashidaore_zeigaku?: number;
  /** 控除不足還付税額 (控除の方が多い時) → 第一表 ⑧ と ⑰ */
  kojo_fusoku_kanpu?: number;
  /** 差引税額 (百円未満切捨て。還付の時は 0) → 第一表 ⑨ */
  sashihiki_zeigaku: number;
  /** 中間納付税額 → 第一表 ⑩ */
  chukan_nofu?: number;
  /** 納付税額 (= 差引税額 − 中間納付税額) → 第一表 ⑪ */
  nofu_zeigaku: number;
  /** 中間納付還付税額 (中間納付税額の方が差引税額より多い時の差額) → 第一表 ⑫ */
  chukan_kanpu?: number;

  // ── 地方消費税 ──
  /** 地方消費税の課税標準となる消費税額のうち、差引税額 → 第一表 ⑱ */
  chihou_kazei_hyojun: number;
  /** 譲渡割額の納税額 (= 差引税額 × 22/78・百円未満切捨て) → 第一表 ⑳ */
  jouto_wari_gaku: number;
  /** 譲渡割額の還付額 (還付の時) → 第一表 ⑲ */
  jouto_wari_kanpu?: number;
  /** 中間納付譲渡割額 → 第一表 ㉑ */
  chukan_jouto_wari?: number;
  /** 納付譲渡割額 (= 納税額 − 中間納付譲渡割額) → 第一表 ㉒ */
  nofu_jouto_wari: number;
  /** 中間納付還付譲渡割額 → 第一表 ㉓ */
  chukan_jouto_wari_kanpu?: number;

  /** 消費税及び地方消費税の合計税額 (納付は正・還付は負) → 第一表 ㉖ */
  total_nofu: number;
}

/** 様式ごとのタグの頭 */
export interface ShohiTags {
  /** 第一表 納税者等部 (AAI / ABH) */
  header1: string;
  /** 第一表 消費税の税額の計算 (AAJ / ABI) */
  tax: string;
  /** 第一表 地方消費税の税額の計算 (AAK / ABJ) */
  local: string;
  /** 第二表 納税者等部 (AAN / ABM) */
  header2: string;
  /** 第二表 課税標準額 (AAP00000 / ABO00000) */
  base2: string;
  /** 第二表 課税資産の譲渡等の対価の額 (AAQ / ABP) */
  taika: string;
  /** 第二表 消費税額 (AAS00000 / ABR00000) */
  tax2: string;
  /** 第二表 消費税額の内訳 (AAT / ABS) */
  taxByRate: string;
  /** 第二表 地方消費税の課税標準となる消費税額 (AAW / ABV) */
  localBase: string;
}

/** 正の金額だけを出す (0・未入力は、紙の申告書で空欄にする欄) */
function positive(tag: string, amount: number | undefined): XmlNode | undefined {
  return amount !== undefined && amount > 0 ? yen(tag, amount) : undefined;
}

/**
 * 名称・氏名の欄。個人の時の参照先は XML 構造設計書のとおり:
 *   名称又は屋号 → NOZEISHA_YAGO (フリガナは NOZEISHA_YAGO_KN。屋号のフリガナは持っていないので出さない)
 *   代表者氏名又は氏名 → NOZEISHA_NM / NOZEISHA_NM_KN
 */
function nameRefs(ctx: EtaxContext, p: string, yagoGroup: string, yago: string, nameGroup: string, kana: string, name: string) {
  return [
    group(`${p}${yagoGroup}`, [itRef(ctx, `${p}${yago}`, "NOZEISHA_YAGO")]),
    group(`${p}${nameGroup}`, [itRef(ctx, `${p}${kana}`, "NOZEISHA_NM_KN"), ref(`${p}${name}`, "NOZEISHA_NM")]),
  ];
}

/** 税金が戻る申告か (消費税及び地方消費税の合計税額がマイナス)。還付先の口座を出すかを、これで決める */
export function shohiHasRefund(d: Pick<ShohiCommonData, "total_nofu">): boolean {
  return d.total_nofu < 0;
}

/**
 * 第一表の納税者等部 (AAI00000 / ABH00000)。
 * refund: 税金が戻る申告の時は、「還付を受けようとする金融機関等」(…00190) から IT 部の口座を指す
 */
export function buildShohiHeader1(ctx: EtaxContext, t: ShohiTags, opts: { refund?: boolean } = {}): XmlNode {
  const p = t.header1;
  return elc(
    `${p}00000`,
    [
      itRef(ctx, `${p}00010`, "TEISYUTSU_DAY"),
      ref(`${p}00020`, "ZEIMUSHO"),
      ref(`${p}00030`, "NOZEISHA_ADR"),
      itRef(ctx, `${p}00040`, "NOZEISHA_TEL"),
      ...nameRefs(ctx, p, "00050", "00070", "00090", "00100", "00110"),
      elc(`${p}00120`, [ref(`${p}00130`, "KAZEI_KIKAN_FROM"), ref(`${p}00140`, "KAZEI_KIKAN_TO")]),
      ref(`${p}00150`, "SHINKOKU_KBN"),
      opts.refund ? refundAccountRef(ctx.taxpayer, `${p}00190`) : null,
    ].filter((n): n is XmlNode => !!n)
  );
}

/**
 * 第一表「この申告書による消費税の税額の計算」(AAJ00000 / ABI00000) の ①〜⑪。
 * extraAfter2 は ③ の欄、extraTail は ⑮⑯ の欄 (様式ごとに意味が違うので、呼び出し側が渡す)。
 */
export function buildShohiTax(
  d: ShohiCommonData,
  t: ShohiTags,
  extra: { after2?: XmlNode | undefined; tail?: Array<XmlNode | undefined> }
): XmlNode {
  const p = t.tax;
  return elc(
    `${p}00000`,
    [
      yen(`${p}00010`, d.kazei_hyojun),
      yen(`${p}00020`, d.shohizei),
      extra.after2,
      elc(
        `${p}00040`,
        [
          yen(`${p}00050`, d.kojo_zeigaku),
          positive(`${p}00070`, d.kashidaore_zeigaku),
          // ⑦ 控除税額小計 = ④ + ⑤ + ⑥
          yen(`${p}00080`, d.kojo_zeigaku + Math.max(0, d.kashidaore_zeigaku ?? 0)),
        ].filter((n): n is XmlNode => !!n),
      ),
      positive(`${p}00090`, d.kojo_fusoku_kanpu),
      yen(`${p}00100`, d.sashihiki_zeigaku),
      yen(`${p}00110`, d.chukan_nofu),
      yen(`${p}00120`, d.nofu_zeigaku),
      positive(`${p}00130`, d.chukan_kanpu),
      ...(extra.tail ?? []),
    ].filter((n): n is XmlNode => !!n)
  );
}

/** 第一表「この申告書による地方消費税の税額の計算」(AAK00000 / ABJ00000) の ⑰〜㉖ */
export function buildShohiLocal(d: ShohiCommonData, t: ShohiTags): XmlNode {
  const p = t.local;
  return elc(
    `${p}00000`,
    [
      group(`${p}00010`, [positive(`${p}00020`, d.kojo_fusoku_kanpu), yen(`${p}00030`, d.chihou_kazei_hyojun)]),
      group(`${p}00040`, [positive(`${p}00050`, d.jouto_wari_kanpu), yen(`${p}00060`, d.jouto_wari_gaku)]),
      yen(`${p}00070`, d.chukan_jouto_wari),
      yen(`${p}00080`, d.nofu_jouto_wari),
      positive(`${p}00090`, d.chukan_jouto_wari_kanpu),
      yen(`${p}00130`, d.total_nofu),
    ].filter((n): n is XmlNode => !!n)
  );
}

/** 第二表 (SHA010-2 / SHA020-2) の中身 */
export function buildShohiPage2(ctx: EtaxContext, d: ShohiCommonData, t: ShohiTags): XmlNode[] {
  const h = t.header2;
  const header = elc(
    `${h}00000`,
    [
      ref(`${h}00010`, "NOZEISHA_ADR"),
      itRef(ctx, `${h}00020`, "NOZEISHA_TEL"),
      ...nameRefs(ctx, h, "00030", "00050", "00060", "00070", "00080"),
      elc(`${h}00090`, [ref(`${h}00100`, "KAZEI_KIKAN_FROM"), ref(`${h}00110`, "KAZEI_KIKAN_TO")]),
      ref(`${h}00120`, "SHINKOKU_KBN"),
    ].filter((n): n is XmlNode => !!n)
  );

  const taika = d.taika_by_rate;
  const byRate = d.shohizei_by_rate;
  // 第二表 ⑳・㉓: 地方消費税の課税標準となる消費税額。還付の時はマイナスで書く欄なので、
  // 差引税額 (第一表 ⑨) − 控除不足還付税額 (第一表 ⑧) を入れる
  const localBase = d.chihou_kazei_hyojun - (d.kojo_fusoku_kanpu ?? 0);

  return [
    header,
    yen(t.base2, d.kazei_hyojun),
    taika
      ? group(`${t.taika}00000`, [
          positive(`${t.taika}00040`, taika.reduced),
          positive(`${t.taika}00050`, taika.standard),
          yen(`${t.taika}00060`, taika.reduced + taika.standard),
        ])
      : undefined,
    yen(t.tax2, d.shohizei),
    byRate
      ? group(`${t.taxByRate}00000`, [
          positive(`${t.taxByRate}00040`, byRate.reduced),
          positive(`${t.taxByRate}00050`, byRate.standard),
        ])
      : undefined,
    elc(`${t.localBase}00000`, [yen(`${t.localBase}00010`, localBase)!, yen(`${t.localBase}00040`, localBase)!]),
  ].filter((n): n is XmlNode => !!n);
}
