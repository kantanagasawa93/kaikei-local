/**
 * 純損失の金額の繰戻しによる所得税の還付請求 (手続き PKO0220 v23.1.0) と、その請求書 KOZ090 (v7.0)。
 *
 * スキーマ: specs/etax/e-tax19/19XMLスキーマ/shotoku/PKO0220-231.xsd (手続き)・KOZ090-007.xsd (請求書)
 *
 * 青色申告の年に出た純損失を前の年に繰り戻して、前の年の所得税の還付を受ける時の請求書。確定申告書と同じ期限までに、
 * 確定申告とは別の手続きとして出す (確定申告の XTX には入れられない。この手続きの帳票は請求書 1 枚だけ)。
 *
 * 書く欄 (請求書の番号):
 *   還付請求金額 (FJD00000) = ㉒ / 純損失の金額の生じた年分 (FJE00000)・繰り戻す年分 (FJF00000 = その前の年)
 *   既に繰戻しによる還付を受けた事実の有無 (FJH00000) = 2 無
 *   ② 純損失の金額 (総所得・その他 FJI00060) / ⑤ 前年分に繰り戻す金額 (FJI00130)
 *   ⑦ 前年分の課税される所得金額 (FJI00200) / ⑩ ⑦ に対する税額 (FJI00250) / ⑬ 計 (FJI00290・百円未満切捨て)
 *   ⑭ 源泉徴収税額を差し引く前の所得税額 (FJI00320)
 *   ⑮ 繰戻し後の課税される所得金額 (FJI00350・千円未満切捨て) / ⑱ ⑮ に対する税額 (FJI00400) / ㉑ 計 (FJI00440)
 *   ㉒ 還付金額 (FJI00470) = ⑬ − ㉑ と ⑭ の少ない方 (income-tax-return.ts lossCarrybackClaim)
 *   還付される税金の受取場所 (FJJ00000) = 納税者情報の口座 (登録してある時)
 *
 * 書かない欄 (アプリが持っていない):
 *   - 請求の事由 (FJG00000): 事業の廃止・休止・譲渡・相続で、前の年の純損失を前々年に繰り戻す時の欄
 *   - 変動所得・山林所得・退職所得の欄 / 個人番号 / 税理士
 * 納税地区分 (FJC00003) は 5 = 住所地 (納税者情報の住所を納税地として書く。申告書と同じ)。
 */
import type { EtaxContext, XtxDocument } from "./types";
import { EMBEDDED_FORM_VERSIONS, FORM_VERSIONS, NAMESPACES, PROCEDURE_CODES, yearToWareki } from "./codes";
import { wrapInEnvelope } from "./envelope";
import { buildItSection, itRef } from "./it-section";
import { type XmlNode, elc, ref } from "./xml-builder";
import { formAttrs, genYyOfYear, kubun, yen } from "./parts";
import { hasRefundAccount, refundAccountRef } from "./refund-account";
import type { LossCarrybackClaim } from "@/lib/income-tax-return";

/** 請求書に書く内容 */
export interface LossCarrybackClaimData {
  /** 純損失の金額の生じた年分 (暦年)。繰り戻す年分は、その前の年 */
  lossYear: number;
  /** その年の純損失の金額 (青色申告の赤字) */
  netLoss: number;
  /** 還付金額の計算 (lossCarrybackClaim) */
  claim: LossCarrybackClaim;
}

/** 請求書を作れない理由。空なら作れる */
export function lossCarrybackClaimProblems(d: LossCarrybackClaimData): string[] {
  const problems: string[] = [];
  if (d.lossYear < 2020) problems.push("令和 2 年分より前の年分の請求書は作れません。");
  if (d.netLoss <= 0) problems.push("この年は純損失 (青色申告の赤字) がありません。");
  if (d.claim.used <= 0) problems.push("前の年に繰り戻す額がありません (前の年の課税される所得金額が 0 円です)。");
  if (d.claim.used > d.netLoss) problems.push("繰り戻す額が、この年の純損失より多くなっています。確定申告ページで計算し直してください。");
  if (d.claim.used > 0 && d.claim.refund <= 0) {
    problems.push("還付される金額が 0 円です (前の年に、源泉徴収税額を差し引く前の所得税額がありません)。");
  }
  return problems;
}

/** KOZ090 (還付請求書) */
export function buildKOZ090Part(ctx: EtaxContext, d: LossCarrybackClaimData): XmlNode {
  const c = d.claim;
  const children: Array<XmlNode | null | undefined> = [
    ref("FJA00000", "ZEIMUSHO"),
    itRef(ctx, "FJB00000", "TEISYUTSU_DAY"),
    elc(
      "FJC00000",
      [
        kubun("FJC00003", 5),
        itRef(ctx, "FJC00005", "NOZEISHA_ZIP"),
        ref("FJC00010", "NOZEISHA_ADR"),
        elc(
          "FJC00020",
          [itRef(ctx, "FJC00030", "NOZEISHA_NM_KN"), ref("FJC00040", "NOZEISHA_NM")].filter((n): n is XmlNode => !!n),
        ),
        itRef(ctx, "FJC00050", "SHOKUGYO"),
        itRef(ctx, "FJC00060", "NOZEISHA_TEL"),
      ].filter((n): n is XmlNode => !!n),
    ),
    yen("FJD00000", c.refund),
    elc("FJE00000", genYyOfYear(d.lossYear)),
    elc("FJF00000", genYyOfYear(d.lossYear - 1)),
    kubun("FJH00000", 2),
    elc("FJI00000", [
      elc("FJI00010", [
        elc("FJI00020", genYyOfYear(d.lossYear)),
        elc("FJI00030", [elc("FJI00040", [yen("FJI00060", d.netLoss)!])]),
        elc("FJI00100", [elc("FJI00110", [yen("FJI00130", c.used)!])]),
      ]),
      elc("FJI00170", [
        elc("FJI00180", [
          elc("FJI00190", [yen("FJI00200", c.prevTaxable)!]),
          elc("FJI00240", [yen("FJI00250", c.prevTax)!, yen("FJI00290", c.prevTaxTotal)!]),
          yen("FJI00320", c.prevTaxBeforeWithholding)!,
        ]),
        elc("FJI00330", [
          elc("FJI00340", [yen("FJI00350", c.afterTaxable)!]),
          elc("FJI00390", [yen("FJI00400", c.afterTax)!, yen("FJI00440", c.afterTaxTotal)!]),
          yen("FJI00470", c.refund)!,
        ]),
      ]),
    ]),
    refundAccountRef(ctx.taxpayer, "FJJ00000"),
  ];
  return elc(
    "KOZ090",
    children.filter((n): n is XmlNode => !!n),
    formAttrs(ctx, EMBEDDED_FORM_VERSIONS.KOZ090, "KOZ090"),
  );
}

/** 還付請求の XTX のファイル名 (PKO0220_令和7年分の純損失_20260220.xtx) */
function claimFileName(lossYear: number, sakuseiDay: string): string {
  const w = yearToWareki(lossYear);
  return `${PROCEDURE_CODES.KURIMODOSHI_KANPU}_${w.era}${w.yy}年分の純損失_${sakuseiDay.replace(/-/g, "")}.xtx`;
}

/**
 * 純損失の金額の繰戻しによる所得税の還付請求の XTX を組み立てる。
 * 作れない内容 (lossCarrybackClaimProblems) の時は投げる。
 */
export function buildLossCarrybackClaimXtx(ctx: EtaxContext, data: LossCarrybackClaimData): XtxDocument {
  const problems = lossCarrybackClaimProblems(data);
  if (problems.length > 0) throw new Error(problems.join(" "));
  const procedureCode = PROCEDURE_CODES.KURIMODOSHI_KANPU;
  const version = FORM_VERSIONS[procedureCode];
  const xml = wrapInEnvelope({
    procedureCode,
    version,
    namespace: NAMESPACES.shotoku,
    ctx,
    // 還付の請求なので、還付先の口座を出す (登録してある時)
    itSection: buildItSection(ctx, { procedureCode, refundAccount: true }),
    formParts: [buildKOZ090Part(ctx, data)],
  });
  return { procedureCode, version, suggestedFileName: claimFileName(data.lossYear, ctx.sakuseiDay), xml };
}

/** 請求書を作った時に、利用者に知らせること (アプリが書かない欄・前提) */
export function lossCarrybackClaimNotes(ctx: EtaxContext, d: LossCarrybackClaimData): string[] {
  const notes: string[] = [
    "この請求書は、確定申告書と同じ期限までに、確定申告とは別に送信します (e-Tax の「申請・届出」)。" +
      "この年分と前の年分の両方が青色申告で、この年分の確定申告書を期限内に出すことが条件です。",
    `前の年 (${d.lossYear - 1} 年分) の課税される所得金額・所得税額は、このアプリで計算した前の年の申告から書いています。` +
      "実際に出した申告書 (修正申告・更正があればその後) の額と同じかを確かめてください。",
    "納税地は「住所地」として書いています。個人番号は入っていません。e-Tax で読み込んだ後、内容を確かめて、要るものを足してください。",
  ];
  if (d.lossYear - 1 === 2024) {
    // 令和 6 年分だけにあった定額減税 (令和 6 年分特別税額控除) を、このアプリは計算していない
    notes.push(
      "前の年 (2024 年分) には定額減税がありました。このアプリは定額減税を計算していないので、請求書の" +
        "「源泉徴収税額を差し引く前の所得税額」が、実際に出した申告書の額と違うことがあります。" +
        "実際の申告書と比べて、違う時は e-Tax の画面で直してください (還付金額は、この額までです)。",
    );
  }
  if (!hasRefundAccount(ctx.taxpayer)) {
    notes.push("還付金の受取口座が入っていません。納税者情報の設定で登録すると入ります (e-Tax の画面で入れることもできます)。");
  }
  if (d.claim.prevTaxTotal - d.claim.afterTaxTotal > d.claim.refund) {
    notes.push(
      "還付金額は、前の年の源泉徴収税額を差し引く前の所得税額 (税額控除の後) までです。" +
        "計算し直した税額の差より少なくなっています。",
    );
  }
  return notes;
}
