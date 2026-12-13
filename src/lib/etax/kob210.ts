/**
 * 国庫補助金等の総収入金額不算入に関する明細書 KOB210 - v3.0 帳票個別部分。
 *
 * スキーマ: specs/etax/e-tax19/19XMLスキーマ/shotoku/KOB210-003.xsd
 *
 * 固定資産を買うための補助金 (例: 車の購入の補助金) は、所得税法 42 条で収入にしない代わりに、
 * その分を取得価額から差し引いて償却する。収入にしない扱いは、確定申告書にこの明細書を付けた時だけ
 * 認められる (同条)。補助金 1 件ごとに 1 枚 (RKO0010 の中に、KOA210 より後ろに並べる)。
 *
 * 交付した者の区分 (BUM00000) は 1 国 / 2 地方公共団体 / 3 その他 (KOB210 項目の仕様書)、
 * 返還を要しないことが確定した日 (BUJ00020) は、固定資産台帳に入れてあれば書く (無ければ e-Tax の画面で入れる)。
 *
 * 書かない欄: 年末までに返還不要が確定しない場合の欄 (BUK00000)・資産の交付を受けた事由 (BUN00000)
 */

import type { EtaxContext } from "./types";
import { EMBEDDED_FORM_VERSIONS, isoToWareki } from "./codes";
import { type XmlNode, el, elc, ref } from "./xml-builder";
import { etaxText, formAttrs, genYymmdd, group, isValidWareki, kubun, yen } from "./parts";

export interface SubsidyStatement {
  /** 国庫補助金等の名称 (40 文字まで) */
  name: string;
  /** 交付した者の区分: 1 国 / 2 地方公共団体 / 3 その他 */
  grantorKind?: 1 | 2 | 3;
  /** 交付した者の名称 (20 文字まで) */
  grantor?: string;
  /** 交付の目的 (40 文字まで) */
  purpose?: string;
  /** 交付を受けた額 */
  amount: number;
  /** うち総収入金額に算入しない額 (固定資産の取得に充てた額) */
  excluded: number;
  /** 交付を受けた日 (YYYY-MM-DD) */
  receivedOn?: string;
  /** 取得した固定資産の種類 (例: 車両運搬具。44 文字まで) */
  assetKind?: string;
  /** 細目 (例: 資産の名前。22 文字まで) */
  assetDetail?: string;
  /** 国庫補助金等の返還を要しないことが確定した日 (YYYY-MM-DD) */
  fixedOn?: string;
  /** その他参考事項 (60 文字まで) */
  note?: string;
}

function dateNode(tag: string, iso: string | undefined): XmlNode | undefined {
  if (!iso || !/^\d{4}-\d{2}-\d{2}$/.test(iso)) return undefined;
  const w = isoToWareki(iso);
  return isValidWareki(w) ? elc(tag, genYymmdd(w)) : undefined;
}

export function buildKOB210Part(ctx: EtaxContext, s: SubsidyStatement, seq = 1): XmlNode {
  const text = (tag: string, v: string | undefined, max: number) => {
    const t = etaxText(v, max);
    return t ? el(tag, t) : undefined;
  };
  const children: Array<XmlNode | undefined | null> = [
    ref("BUA00000", "NENBUN"),
    ref("BUB00000", "NOZEISHA_NM"),
    text("BUC00000", s.name, 40),
    s.grantorKind && [1, 2, 3].includes(s.grantorKind) ? kubun("BUM00000", s.grantorKind) : undefined,
    text("BUD00000", s.grantor, 20),
    text("BUE00000", s.purpose, 40),
    yen("BUH00000", Math.max(0, Math.round(s.amount))),
    yen("BUO00000", Math.max(0, Math.round(s.excluded))),
    dateNode("BUI00000", s.receivedOn),
    group("BUJ00000", [
      text("BUJ00010", s.assetKind, 44),
      text("BUJ00015", s.assetDetail, 22),
      dateNode("BUJ00020", s.fixedOn),
    ]),
    text("BUL00000", s.note, 60),
  ];
  return elc(
    "KOB210",
    children.filter((c): c is XmlNode => !!c),
    formAttrs(ctx, EMBEDDED_FORM_VERSIONS.KOB210, "KOB210", seq),
  );
}
