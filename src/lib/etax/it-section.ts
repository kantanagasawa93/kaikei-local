/**
 * IT 部 (納税者の情報) を作る。
 *
 * IT 部は、氏名・住所・税務署・年分など「どの帳票にも出てくる情報」を 1 か所に持ち、帳票の側からは
 * IDREF="NOZEISHA_NM" のように参照する。定義は general/ITdefinition.xsd (要素一覧は IT 部 Ver 1.5)。
 *
 * XSD の決まり:
 *   - 要素の並びは固定 (下の番号は ITdefinition.xsd の順)。必須は ZEIMUSHO / NOZEISHA_ID /
 *     NOZEISHA_NM / NOZEISHA_ADR / TETSUZUKI の 5 つ
 *   - どの要素にも属性 ID (大文字) が要る。値は要素名と同じにし、帳票の IDREF から指す
 *   - 年月日・郵便番号・電話番号・税務署は、中身を general の名前空間の子に分ける (parts.ts)
 *
 * 帳票の側は、IT 部に実際に出した要素だけを参照できる (無い ID を IDREF で指すと不適合)。
 * 屋号・職業などの任意の項目は itRef() を通して、出した時だけ参照する。
 */

import type { EtaxContext, IsoDate } from "./types";
import { type XmlNode, elc, el, ref } from "./xml-builder";
import { PROCEDURE_NAMES, type ProcedureCode, isoToWareki } from "./codes";
import { etaxText, genTel, genYyOfYear, genYymmdd, genZip, isValidWareki } from "./parts";
import { refundAccountNodes } from "./refund-account";

/** 申告の内容のうち、IT 部に書くもの */
export interface ItFiling {
  /** 手続き (RKO0010 / RSH0010 / RSH0030 / PKO0220)。IT 部の TETSUZUKI に書く */
  procedureCode: ProcedureCode;
  /** 課税期間 (消費税の手続きだけ)。KAZEI_KIKAN_FROM / KAZEI_KIKAN_TO に書く */
  kazeiKikan?: { from: IsoDate; to: IsoDate };
  /**
   * 還付される税金の受取口座 (KANPU_KINYUKIKAN) を出す。税金が戻る申告書・請求書の時だけ true にする
   * (納める申告書に口座を入れない)。帳票の側の参照 (refundAccountRef) と同じ条件で渡す
   */
  refundAccount?: boolean;
}

/**
 * 申告の種類 (IT 部 SHINKOKU_KBN)。所得税・消費税とも 1 = 確定申告
 * (KOA020 ABA00020: 1 確定 / 2 修正 / 3 準確 / 4 準確修正、SHA010 AAI00150: 1 確定 / 2 中間 / 3 修正確定 / 4 修正中間)。
 * このアプリが作るのは確定申告だけ。
 */
const SHINKOKU_KBN_KAKUTEI = { code: "1", name: "確定" } as const;

/** 属性 ID 付きの、文字だけの要素 */
function textEl(tag: string, value: string): XmlNode {
  return el(tag, value, { ID: tag });
}

/**
 * 納税者の情報から作る要素 (ITdefinition.xsd の 1〜33 番)。出せない項目は入れない。
 */
function taxpayerElements(ctx: EtaxContext, opts: { refundAccount?: boolean } = {}): XmlNode[] {
  const t = ctx.taxpayer;
  const out: XmlNode[] = [];

  // 1 税務署 (必須)。コードは XSD に列挙された実在の税務署番号だけが通る
  const zeimusho: XmlNode[] = [el("gen:zeimusho_CD", (t.zeimusho_cd || "").trim())];
  const zeimushoNm = etaxText(t.zeimusho_nm, 15);
  if (zeimushoNm) zeimusho.push(el("gen:zeimusho_NM", zeimushoNm));
  out.push(elc("ZEIMUSHO", zeimusho, { ID: "ZEIMUSHO" }));

  // 2 提出年月日 (作成日)
  const teishutsu = isoToWareki(ctx.sakuseiDay);
  if (isValidWareki(teishutsu)) {
    out.push(elc("TEISYUTSU_DAY", genYymmdd(teishutsu), { ID: "TEISYUTSU_DAY" }));
  }

  // 3 利用者識別番号 (必須・数字 16 桁まで)
  out.push(textEl("NOZEISHA_ID", (t.riyosha_shikibetsu_bango || "").replace(/\D/g, "").slice(0, 16)));

  // 4 個人番号 (NOZEISHA_BANGO) は出さない: このアプリはマイナンバーを保存しない

  // 6 氏名のフリガナ / 7 氏名 (必須)
  const kana = etaxText(t.name_kana);
  if (kana) out.push(textEl("NOZEISHA_NM_KN", kana));
  out.push(textEl("NOZEISHA_NM", etaxText(t.name)));

  // 8 郵便番号 / 9 住所のフリガナ / 10 住所 (必須)
  const zip = genZip(t.postal_code);
  if (zip) out.push(elc("NOZEISHA_ZIP", zip, { ID: "NOZEISHA_ZIP" }));
  const adrKana = etaxText(t.address_kana);
  if (adrKana) out.push(textEl("NOZEISHA_ADR_KN", adrKana));
  out.push(textEl("NOZEISHA_ADR", etaxText(t.address)));

  // 15 屋号 (30 文字まで)
  const yago = etaxText(t.yago, 30);
  if (yago) out.push(textEl("NOZEISHA_YAGO", yago));

  // 16 電話番号
  const tel = genTel(t.phone);
  if (tel) out.push(elc("NOZEISHA_TEL", tel, { ID: "NOZEISHA_TEL" }));

  // 18 生年月日
  if (isValidWareki(t.birthday_wareki)) {
    out.push(elc("BIRTHDAY", genYymmdd(t.birthday_wareki), { ID: "BIRTHDAY" }));
  }

  // 25 事業内容 / 26 職業 (どちらも 20 文字まで)
  const jigyoNaiyo = etaxText(t.jigyo_naiyo, 20);
  if (jigyoNaiyo) out.push(textEl("JIGYO_NAIYO", jigyoNaiyo));
  const shokugyo = etaxText(t.shokugyo, 20);
  if (shokugyo) out.push(textEl("SHOKUGYO", shokugyo));

  // 27 還付先の口座 (税金が戻る申告書・請求書の時だけ。口座の項目が足りない時は出さない)
  const account = opts.refundAccount ? refundAccountNodes(t.refund_account) : null;
  if (account) out.push(elc("KANPU_KINYUKIKAN", account, { ID: "KANPU_KINYUKIKAN" }));

  // 29〜33 事業所
  const jigyoshoNm = etaxText(t.jigyosho_nm);
  if (jigyoshoNm) out.push(textEl("JIGYOSHO_NM", jigyoshoNm));
  const jigyoshoZip = genZip(t.jigyosho_postal);
  if (jigyoshoZip) out.push(elc("JIGYOSHO_ZIP", jigyoshoZip, { ID: "JIGYOSHO_ZIP" }));
  const jigyoshoAdr = etaxText(t.jigyosho_address);
  if (jigyoshoAdr) out.push(textEl("JIGYOSHO_ADR", jigyoshoAdr));
  const jigyoshoTel = genTel(t.jigyosho_phone);
  if (jigyoshoTel) out.push(elc("JIGYOSHO_TEL", jigyoshoTel, { ID: "JIGYOSHO_TEL" }));

  return out;
}

/** 納税者の情報のうち、IT 部に出る要素の ID (還付先の口座は含めない。口座への参照は refundAccountRef で作る) */
export function itTaxpayerIds(ctx: EtaxContext): Set<string> {
  return new Set(taxpayerElements(ctx).map((n) => String(n.attrs?.ID)));
}

/**
 * IT 部への参照 (<TAG IDREF="…"/>)。IT 部にその要素が出ない時は null (= 参照ごと出さない)。
 * 納税者の情報から作る要素 (氏名・住所・屋号・職業・電話番号など) に使う。
 */
export function itRef(ctx: EtaxContext, tag: string, idref: string): XmlNode | null {
  return itTaxpayerIds(ctx).has(idref) ? ref(tag, idref) : null;
}

/**
 * IT 部 (<IT VR="1.5" id="IT">…) を作る。
 */
export function buildItSection(ctx: EtaxContext, filing: ItFiling): XmlNode {
  const children: XmlNode[] = taxpayerElements(ctx, { refundAccount: filing.refundAccount });

  // 51 手続き (必須)。子は手続きの XSD が定義する (接頭辞なし)
  children.push(
    elc(
      "TETSUZUKI",
      [el("procedure_CD", filing.procedureCode), el("procedure_NM", PROCEDURE_NAMES[filing.procedureCode])],
      { ID: "TETSUZUKI" }
    )
  );

  // 52 年分 (所得税の申告)。繰戻し還付請求 (PKO0220) は、請求書の中に年分の欄があるので出さない
  if (filing.procedureCode === "RKO0010") {
    children.push(elc("NENBUN", genYyOfYear(ctx.fiscalYear), { ID: "NENBUN" }));
  }

  // 56・57 課税期間 (消費税)
  if (filing.kazeiKikan) {
    children.push(
      elc("KAZEI_KIKAN_FROM", genYymmdd(isoToWareki(filing.kazeiKikan.from)), { ID: "KAZEI_KIKAN_FROM" }),
      elc("KAZEI_KIKAN_TO", genYymmdd(isoToWareki(filing.kazeiKikan.to)), { ID: "KAZEI_KIKAN_TO" })
    );
  }

  // 59 申告の種類 (申告の手続きだけ。請求書には無い)
  if (filing.procedureCode !== "PKO0220") {
    children.push(
      elc(
        "SHINKOKU_KBN",
        [el("kubun_CD", SHINKOKU_KBN_KAKUTEI.code), el("kubun_NM", SHINKOKU_KBN_KAKUTEI.name)],
        { ID: "SHINKOKU_KBN" }
      )
    );
  }

  return elc("IT", children, { VR: "1.5", id: "IT" });
}
