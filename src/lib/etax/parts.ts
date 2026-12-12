/**
 * 様式をまたいで使う、XML の小さな部品。
 *
 * 名前空間の決まり (XSD から):
 *   - 様式・IT 部の要素は、手続きの名前空間 (shotoku / shohi)。接頭辞なしで書く。
 *   - 共通ボキャブラリ (general/General.xsd) の「複合型」を使う要素は、その子だけが general の名前空間になる。
 *     年月日 (gen:yymmdd など) の子は gen:era / gen:yy / gen:mm / gen:dd、郵便番号は gen:zip1 / gen:zip2、
 *     電話番号は gen:tel1〜3、税務署は gen:zeimusho_CD / gen:zeimusho_NM、個人番号は gen:kojinbango。
 *   - 区分 (kubun) は、様式の XSD が型を定義し直しているので、子の kubun_CD は接頭辞なし。
 */

import type { EraName, EtaxContext, WarekiDate } from "./types";
import { buildSoftNM, yearToWareki } from "./codes";
import { type Attrs, type XmlNode, el, elc } from "./xml-builder";

/** 元号のコード (共通ボキャブラリ gen:era): 1 明治 / 2 大正 / 3 昭和 / 4 平成 / 5 令和 */
export const ERA_CODES: Record<EraName, number> = {
  明治: 1,
  大正: 2,
  昭和: 3,
  平成: 4,
  令和: 5,
};

// ──────────────────────────────────────────────────────────
// 文字
// ──────────────────────────────────────────────────────────

/**
 * XSD の文字列型 (gen:str) が受け付ける文字の範囲 (Unicode のブロック)。
 * 半角カタカナ (U+FF66〜FF9F) は、ブロックの中で唯一はじかれる。
 */
const ALLOWED_RANGES: Array<[number, number]> = [
  [0x20, 0x7e], // 基本ラテン (制御文字を除く)
  [0xa0, 0xff], // ラテン 1 補助
  [0x370, 0x3ff], // ギリシャ
  [0x400, 0x4ff], // キリル
  [0x2000, 0x206f], // 一般句読点
  [0x2150, 0x218f], // 数字に準じるもの (ローマ数字など)
  [0x2190, 0x21ff], // 矢印
  [0x2200, 0x22ff], // 数学記号
  [0x2460, 0x24ff], // 囲み英数字 (①など)
  [0x2500, 0x257f], // 罫線
  [0x25a0, 0x25ff], // 幾何学模様 (■○など)
  [0x3000, 0x303f], // CJK の記号・句読点
  [0x3040, 0x309f], // ひらがな
  [0x30a0, 0x30ff], // カタカナ
  [0x3200, 0x32ff], // 囲み CJK 文字 (㈱など)
  [0x3300, 0x33ff], // CJK 互換用文字 (㍻など)
  [0x4e00, 0x9fff], // CJK 統合漢字
  [0xf900, 0xfaff], // CJK 互換漢字
  [0xff00, 0xff65], // 全角英数・記号
  [0xffa0, 0xffef], // 半角・全角形の残り
];

function isAllowedChar(ch: string): boolean {
  const cp = ch.codePointAt(0);
  if (cp === undefined) return false;
  return ALLOWED_RANGES.some(([from, to]) => cp >= from && cp <= to);
}

/** e-Tax の XML に書けない文字を返す (重複なし)。空なら全部書ける */
export function findUnsupportedChars(s: string | undefined | null): string[] {
  const normalized = normalizeForEtax(s ?? "");
  const found = new Set<string>();
  for (const ch of Array.from(normalized)) {
    if (!isAllowedChar(ch)) found.add(ch);
  }
  return [...found];
}

/** 半角カタカナを全角に、改行・タブを空白に直す (どちらも XSD が受け付けない) */
function normalizeForEtax(s: string): string {
  return s
    .replace(/[ｦ-ﾟ]+/g, (m) => m.normalize("NFKC"))
    .replace(/[\t\n\r]+/g, " ");
}

/**
 * XML に書く文字列を、XSD が受け付ける形にする。
 *
 *   - 半角カタカナ → 全角 / 改行・タブ → 空白
 *   - それでも書けない文字 (絵文字・一部の外字など) は「〓」に置き換える。
 *     黙って削ると別の言葉になるので、置き換えたことが e-Tax の表示で分かるようにする
 *   - maxLength を渡すと、その文字数で切る (XSD の桁数。超えると文書全体が不適合になる)
 */
export function etaxText(s: string | undefined | null, maxLength?: number): string {
  const normalized = normalizeForEtax(s ?? "");
  let out = "";
  for (const ch of Array.from(normalized)) {
    out += isAllowedChar(ch) ? ch : "〓";
  }
  out = out.trim();
  if (maxLength !== undefined && out.length > maxLength) out = out.slice(0, maxLength);
  return out;
}

// ──────────────────────────────────────────────────────────
// 年月日 (gen:yy / gen:yymm / gen:yymmdd / gen:mmdd)
// ──────────────────────────────────────────────────────────

/** 元号 + 年 (gen:yy 型の中身) */
export function genYy(era: EraName, yy: number): XmlNode[] {
  return [el("gen:era", ERA_CODES[era]), el("gen:yy", yy)];
}

/** 西暦の年 → 元号 + 年 */
export function genYyOfYear(ce: number): XmlNode[] {
  const w = yearToWareki(ce);
  return genYy(w.era, w.yy);
}

/** 元号 + 年月 (gen:yymm 型の中身) */
export function genYymm(w: { era: EraName; yy: number; mm: number }): XmlNode[] {
  return [...genYy(w.era, w.yy), el("gen:mm", w.mm)];
}

/** 元号 + 年月日 (gen:yymmdd 型の中身) */
export function genYymmdd(w: WarekiDate): XmlNode[] {
  return [...genYy(w.era, w.yy), el("gen:mm", w.mm), el("gen:dd", w.dd)];
}

/** 月日 (gen:mmdd 型の中身) */
export function genMmdd(mm: number, dd: number): XmlNode[] {
  return [el("gen:mm", mm), el("gen:dd", dd)];
}

/** XSD の範囲 (年 1〜99 / 月 1〜12 / 日 1〜31) に入っているか */
export function isValidWareki(w: WarekiDate | undefined | null): w is WarekiDate {
  if (!w) return false;
  const inRange = (n: number, lo: number, hi: number) => Number.isInteger(n) && n >= lo && n <= hi;
  return w.era in ERA_CODES && inRange(w.yy, 1, 99) && inRange(w.mm, 1, 12) && inRange(w.dd, 1, 31);
}

// ──────────────────────────────────────────────────────────
// 郵便番号・電話番号・個人番号
// ──────────────────────────────────────────────────────────

/** 郵便番号 (gen:zipcode 型の中身)。7 桁でなければ null (= 要素ごと出さない) */
export function genZip(postal: string | undefined | null): XmlNode[] | null {
  const d = (postal ?? "").replace(/\D/g, "");
  if (d.length !== 7) return null;
  return [el("gen:zip1", d.slice(0, 3)), el("gen:zip2", d.slice(3))];
}

/**
 * 電話番号を 3 つに分ける (gen:tel-number: 市外局番 6 桁まで / 市内局番 4 桁まで / 加入者番号 4 桁まで)。
 *
 * ハイフンで 3 つに区切って入力されていれば、その区切りを使う。区切りが無い時は桁数から決める
 * (携帯・IP 電話は 3-4-4、03・06 は 2-4-4、ほかの 10 桁は 3-3-4)。市外局番が 4〜5 桁の地域では
 * 区切りの位置が実際と違うことがあるが、番号そのものは変わらない。
 */
export function splitPhone(phone: string | undefined | null): [string, string, string] | null {
  const half = (phone ?? "").replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0));
  const groups = half.split(/\D+/).filter((g) => g.length > 0);
  if (groups.length === 0) return null;
  if (groups.length === 3 && groups[0].length <= 6 && groups[1].length <= 4 && groups[2].length <= 4) {
    return [groups[0], groups[1], groups[2]];
  }
  const d = groups.join("");
  if (d.length > 14) return null;
  if (d.length <= 4) return ["", "", d];
  let head: number;
  if (d.length === 11) head = 3;
  else if (d.length === 10 && /^0[36]/.test(d)) head = 2;
  else if (d.length === 10 && /^0(120|800)/.test(d)) head = 4;
  else if (d.length === 10) head = 3;
  else head = Math.max(0, d.length - 8);
  const tail = d.slice(-4);
  const middle = d.slice(head, -4);
  if (head > 6 || middle.length > 4) return null;
  return [d.slice(0, head), middle, tail];
}

/** 電話番号 (gen:tel-number 型の中身)。分けられなければ null */
export function genTel(phone: string | undefined | null): XmlNode[] | null {
  const parts = splitPhone(phone);
  if (!parts) return null;
  const [a, b, c] = parts;
  const out: XmlNode[] = [];
  if (a) out.push(el("gen:tel1", a));
  if (b) out.push(el("gen:tel2", b));
  out.push(el("gen:tel3", c));
  return out;
}

/** 個人番号の要素 (gen:bango 型)。12 桁でなければ null */
export function kojinBango(tag: string, mynumber: string | undefined | null): XmlNode | null {
  const d = (mynumber ?? "").replace(/\D/g, "");
  if (d.length !== 12) return null;
  return elc(tag, [el("gen:kojinbango", d)]);
}

// ──────────────────────────────────────────────────────────
// 区分・金額・帳票の属性
// ──────────────────────────────────────────────────────────

/** 区分の要素: <TAG><kubun_CD>1</kubun_CD></TAG> */
export function kubun(tag: string, code: number | string, attrs?: Attrs): XmlNode {
  return elc(tag, [el("kubun_CD", String(code))], attrs);
}

/** 金額の要素 (gen:kingaku: 整数・15 桁まで)。値が無ければ undefined (= 出さない) */
export function yen(tag: string, amount: number | undefined | null): XmlNode | undefined {
  if (amount === undefined || amount === null || !Number.isFinite(amount)) return undefined;
  return el(tag, Math.round(amount));
}

/** 子が 1 つでもあれば包む。無ければ undefined (空の入れ物を出さない) */
export function group(
  tag: string,
  children: Array<XmlNode | undefined | null | false>,
  attrs?: Attrs
): XmlNode | undefined {
  const kids = children.filter((c): c is XmlNode => !!c);
  if (kids.length === 0) return undefined;
  return elc(tag, kids, attrs);
}

/**
 * 帳票 (KOA020 など) の要素に付ける属性 (gen:FormAttribute + VR)。
 *
 * id は「帳票名-連番」(データ形式等仕様書の例: AIA220-1)。CATALOG の FORM_SEC から、この id で参照する。
 */
export function formAttrs(ctx: EtaxContext, version: string, formId: string, seq = 1): Attrs {
  const soft = buildSoftNM(ctx.softName, ctx.vendorName);
  return {
    VR: version,
    id: `${formId}-${seq}`,
    page: 1,
    sakuseiDay: ctx.sakuseiDay,
    sakuseiNM: soft,
    softNM: soft,
  };
}

/** 配列を n 件ずつに分ける (次葉) */
export function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}
