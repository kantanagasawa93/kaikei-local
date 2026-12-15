/**
 * 譲渡所得の内訳書 (確定申告書付表)【総合譲渡用】 KOC020 - v8.0 帳票個別部分。
 *
 * スキーマ: specs/etax/e-tax19/19XMLスキーマ/shotoku/KOC020-008.xsd
 *
 * 車・機械などを売った (下取りに出した・返した) 年に、資産 1 つごとに 1 枚付ける (RKO0010 の中に、
 * KOB210 より後ろに並べる)。1 面に「譲渡された資産」「購入代金など」「譲渡するために支払った費用」
 * 「譲渡所得金額の計算」がある。2 面 (買換え・交換の特例) は使わない。
 *
 * 欄の意味 (内訳書の番号):
 *   ① 譲渡価額 (EBD00400)
 *   ② 取得費 = 資産の購入価額 (EBE00210) − 償却費相当額 (EBE00220) → EBE00250
 *   ③ 譲渡費用 (EBF00080)
 *   A 収入金額 = ① / B 必要経費 = ② + ③ / C 差引金額 = A − B / D 特別控除額 / E 譲渡所得金額 = C − D
 *     (短期は EBG00100〜EBG00160・長期は EBG00290〜EBG00350)
 *
 * 特別控除 (50 万円) は、その年の総合課税の譲渡益の全体から 1 回だけ差し引く (短期から先に)。資産が 2 つ以上ある時は、
 * 短期・長期それぞれの控除額を、益のある資産に順に割り当てて書く (transferStatements)。
 *
 * 書かない欄: 売買契約の日・登記の日・売却理由・代金の受領状況・買主の住所と職業・購入先 (台帳に無い)。
 * 「上段合計額」(内訳書を 2 枚以上出す時に、合計を 1 枚目に書く欄) は使わない: 合計は申告書第一表・第二表に書く
 */

import type { EtaxContext } from "./types";
import { EMBEDDED_FORM_VERSIONS, isoToWareki } from "./codes";
import { itRef } from "./it-section";
import { type XmlNode, el, elc, ref } from "./xml-builder";
import { etaxText, formAttrs, genYymmdd, group, isValidWareki, yen } from "./parts";
import { transferAssetName, type TransferIncome, type TransferPart } from "@/lib/income-tax-return";

/** 内訳書 1 枚分 (譲渡した資産 1 つ) */
export interface GeneralTransferStatement {
  /** 譲渡した資産の名称 (60 文字まで) */
  name: string;
  /** 種類 (例: 車両運搬具。18 文字まで) */
  assetKind?: string;
  /** 利用状況 (例: 事業用。18 文字まで) */
  usage?: string;
  /** 譲渡先 (買主) の氏名・名称 */
  buyer?: string;
  /** 引き渡した日 (YYYY-MM-DD) */
  disposedAt?: string;
  /** 取得した日 (YYYY-MM-DD) */
  acquiredAt?: string;
  /** short = 取得から 5 年以内 / long = 5 年を超えて持っていた */
  term: "short" | "long";
  /** ① 譲渡価額 */
  revenue: number;
  /** 資産の購入価額 (分かる時だけ。補助金で取得価額を減らした資産は、減らした後の額) */
  acquisitionCost?: number;
  /** ② 取得費 */
  cost: number;
  /** ③ 譲渡費用 */
  expense: number;
  /** D 特別控除額 (この資産に割り当てた分) */
  specialDeduction: number;
}

const int = (v: number | undefined | null) => Math.round(Number(v) || 0);

/**
 * 譲渡所得の計算 (TransferIncome) を、資産ごとの内訳書にする (純関数)。
 *
 *   - 同じ資産の「事業の分」と「家事の分」は 1 枚にまとめる (譲渡価額・取得費・譲渡費用を足す)
 *   - 特別控除は、短期・長期それぞれの控除額 (shortDeduction・longDeduction) を、差引金額がプラスの資産に、
 *     並んでいる順に割り当てる (割り当てる額は、その資産の差引金額まで)
 *
 * 家事の分の損のうち、ほかの譲渡益から引き切れずに無かったものとされる額 (shortDisallowed・longDisallowed) は、
 * 内訳書には反映しない (資産ごとの差引金額は、そのままの額を書く)。合計は申告書の側で調整する
 */
export function transferStatements(transfer: TransferIncome | null | undefined): GeneralTransferStatement[] {
  if (!transfer) return [];
  const groups: Array<{ key: string; parts: TransferPart[] }> = [];
  for (const p of transfer.parts) {
    const key = `${transferAssetName(p)}\u0000${p.term}\u0000${p.disposedAt}\u0000${p.acquiredAt ?? ""}`;
    const g = groups.find((x) => x.key === key);
    if (g) g.parts.push(p);
    else groups.push({ key, parts: [p] });
  }
  const room = { short: Math.max(0, int(transfer.shortDeduction)), long: Math.max(0, int(transfer.longDeduction)) };
  return groups.map(({ parts }) => {
    const first = parts[0];
    const sum = (f: (p: TransferPart) => number | undefined) => parts.reduce((a, p) => a + Math.max(0, int(f(p))), 0);
    const revenue = sum((p) => p.revenue);
    const cost = sum((p) => p.cost);
    const expense = sum((p) => p.expense);
    const net = revenue - cost - expense;
    const specialDeduction = net > 0 ? Math.min(room[first.term], net) : 0;
    room[first.term] -= specialDeduction;
    const hasBusiness = parts.some((p) => !p.privateUse);
    const hasPrivate = parts.some((p) => p.privateUse);
    const s: GeneralTransferStatement = {
      name: transferAssetName(first),
      term: first.term,
      revenue,
      cost,
      expense,
      specialDeduction,
      usage: hasBusiness && hasPrivate ? "事業用・家事用" : hasPrivate ? "家事用" : "事業用",
    };
    if (first.assetKind) s.assetKind = first.assetKind;
    if (first.disposedAt) s.disposedAt = first.disposedAt;
    if (first.acquiredAt) s.acquiredAt = first.acquiredAt;
    const buyer = parts.map((p) => (p.buyer ?? "").trim()).find((b) => b !== "");
    if (buyer) s.buyer = buyer;
    // 購入価額は、全部の分に入っている時だけ書く (片方だけだと、取得費との差が償却費相当額にならない)
    if (parts.every((p) => p.acquisitionCost !== undefined && p.acquisitionCost !== null)) {
      s.acquisitionCost = sum((p) => p.acquisitionCost);
    }
    return s;
  });
}

function dateNode(tag: string, iso: string | undefined): XmlNode | undefined {
  if (!iso || !/^\d{4}-\d{2}-\d{2}$/.test(iso)) return undefined;
  const w = isoToWareki(iso);
  return isValidWareki(w) ? elc(tag, genYymmdd(w)) : undefined;
}

export function buildKOC020Part(ctx: EtaxContext, s: GeneralTransferStatement, seq = 1): XmlNode {
  const text = (tag: string, v: string | undefined, max: number) => {
    const t = etaxText(v, max);
    return t ? el(tag, t) : undefined;
  };
  const revenue = Math.max(0, int(s.revenue));
  const cost = Math.max(0, int(s.cost));
  const expense = Math.max(0, int(s.expense));
  const net = revenue - cost - expense;
  const deduction = Math.max(0, Math.min(int(s.specialDeduction), Math.max(0, net)));
  // 購入価額が取得費より小さいことは無い (取得費 = 購入価額 − 償却費相当額)。合わない時は、取得費だけを書く
  const acquisition =
    s.acquisitionCost !== undefined && int(s.acquisitionCost) >= cost ? int(s.acquisitionCost) : undefined;

  /** A 収入金額 → B 必要経費 → C 差引金額 → D 特別控除額 → E 譲渡所得金額 (短期・長期で要素名が違う) */
  const calc = (tags: { wrap: string; a: string; bWrap: string; b: string; c: string; d: string; e: string }) =>
    group(tags.wrap, [
      yen(tags.a, revenue),
      group(tags.bWrap, [yen(tags.b, cost + expense)]),
      yen(tags.c, net),
      deduction > 0 ? yen(tags.d, deduction) : undefined,
      yen(tags.e, net - deduction),
    ]);

  const page: Array<XmlNode | undefined | null> = [
    ref("EBA00000", "NENBUN"),
    ref("EBA00010", "ZEIMUSHO"),
    group("EBB00000", [
      group("EBB00010", [ref("EBB00030", "NOZEISHA_ADR")]),
      group("EBB00040", [itRef(ctx, "EBB00050", "NOZEISHA_NM_KN"), ref("EBB00060", "NOZEISHA_NM")]),
      itRef(ctx, "EBB00070", "NOZEISHA_TEL"),
      itRef(ctx, "EBB00080", "SHOKUGYO"),
    ]),
    // 1 譲渡 (売却) された資産について
    group("EBD00000", [
      group("EBD00010", [text("EBD00020", s.name, 60), text("EBD00030", s.assetKind, 18), text("EBD00040", s.usage, 18)]),
      group("EBD00100", [text("EBD00120", s.buyer, 30), dateNode("EBD00150", s.disposedAt)]),
      yen("EBD00400", revenue),
    ]),
    // 2 譲渡 (売却) された資産の購入代金などについて
    group("EBE00000", [
      acquisition !== undefined
        ? group("EBE00010", [
            group("EBE00020", [dateNode("EBE00060", s.acquiredAt), yen("EBE00070", acquisition)]),
            yen("EBE00150", acquisition),
          ])
        : group("EBE00010", [group("EBE00020", [dateNode("EBE00060", s.acquiredAt)])]),
      group("EBE00200", [
        acquisition !== undefined ? yen("EBE00210", acquisition) : undefined,
        acquisition !== undefined ? yen("EBE00220", acquisition - cost) : undefined,
        group("EBE00230", [yen("EBE00250", cost)]),
      ]),
    ]),
    // 3 譲渡 (売却) するために支払った費用について (内訳は台帳に無いので、合計を 1 行で)
    expense > 0
      ? group("EBF00000", [
          group("EBF00010", [el("EBF00020", "譲渡に要した費用"), yen("EBF00070", expense)]),
          yen("EBF00080", expense),
        ])
      : undefined,
    // 4 譲渡所得金額の計算
    group("EBG00000", [
      s.term === "short"
        ? group("EBG00010", [
            calc({ wrap: "EBG00090", a: "EBG00100", bWrap: "EBG00110", b: "EBG00130", c: "EBG00140", d: "EBG00150", e: "EBG00160" }),
          ])
        : group("EBG00200", [
            calc({ wrap: "EBG00280", a: "EBG00290", bWrap: "EBG00300", b: "EBG00320", c: "EBG00330", d: "EBG00340", e: "EBG00350" }),
          ]),
    ]),
  ];

  return elc(
    "KOC020",
    [
      elc(
        "KOC020-1",
        page.filter((c): c is XmlNode => !!c),
        { page: 1 },
      ),
    ],
    formAttrs(ctx, EMBEDDED_FORM_VERSIONS.KOC020, "KOC020", seq),
  );
}
