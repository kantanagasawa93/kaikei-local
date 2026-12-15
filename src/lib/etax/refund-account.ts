/**
 * 還付される税金の受取口座 (IT 部の KANPU_KINYUKIKAN。general/General.xsd の account 型)。
 *
 * 税金が戻る申告書・請求書だけに入れる (納める申告書には入れない):
 *   - 所得税の申告書 第一表「還付される税金の受取場所」(ABB00950)
 *   - 消費税の申告書 第一表「還付を受けようとする金融機関等」(AAI00190 / ABH00190)
 *   - 純損失の金額の繰戻しによる所得税の還付請求書 (FJJ00000)
 *
 * account 型は「銀行など」か「ゆうちょ銀行 (郵便局)」のどちらか:
 *   銀行など: 金融機関名 (15 文字まで・属性で 1 銀行 / 2 金庫 / 3 組合 / 4 農協 / 5 漁協) → 支店名 (15 文字まで・属性で
 *             1 本店 / 2 支店 / 3 本所 / 4 支所 / 5 出張所) → 預金種類 (1 普通 / 2 当座 / 3 納税準備 / 4 通知 / 5 別段 / 6 貯蓄) →
 *             口座番号 (数字 10 桁まで)
 *   ゆうちょ銀行: 貯金口座の記号番号 (上 5 桁・下 8 桁まで)。窓口で受け取る時の「郵便局名等」は扱わない
 *
 * 紙の申告書は「＿＿ 銀行・金庫・組合・農協・漁協」「＿＿ 本店・支店・出張所・本所・支所」と、名前と種類を分けて書く。
 * 名前の終わりに種類と同じ語が付いている時 (「サンプル銀行」+ 銀行) は、種類の語を外して書く (二重に表示されないように)。
 *
 * 口座は、本人名義のものだけが使える (氏名のフリガナと口座の名義が合わないと振り込まれない)。ここでは確かめられない。
 */
import type { RefundAccount, TaxpayerInfo } from "./types";
import { type XmlNode, el, ref } from "./xml-builder";
import { etaxText } from "./parts";

/** 金融機関の種類 (kinyukikan_KB) */
export const BANK_KIND_LABELS = { "1": "銀行", "2": "金庫", "3": "組合", "4": "農協", "5": "漁協" } as const;
/** 本支店の種類 (shiten_KB) */
export const BRANCH_KIND_LABELS = { "1": "本店", "2": "支店", "3": "本所", "4": "支所", "5": "出張所" } as const;
/** 預金の種類 (yokin)。「9 その他」は選ばせない */
export const DEPOSIT_KIND_LABELS = { "1": "普通", "2": "当座", "3": "納税準備", "4": "通知", "5": "別段", "6": "貯蓄" } as const;

export type BankKind = keyof typeof BANK_KIND_LABELS;
export type BranchKind = keyof typeof BRANCH_KIND_LABELS;
export type DepositKind = keyof typeof DEPOSIT_KIND_LABELS;

const digitsOf = (s: string | undefined | null): string => (s ?? "").normalize("NFKC").replace(/\D/g, "");

/** 名前の終わりの、種類と同じ語を外す (外すと空になる時は、そのまま) */
function withoutKindSuffix(name: string, label: string): string {
  const trimmed = name.trim();
  if (trimmed.length > label.length && trimmed.endsWith(label)) return trimmed.slice(0, -label.length).trim();
  return trimmed;
}

/** 何か 1 つでも入っているか (何も入れていない人には、何も言わない) */
export function hasRefundAccountInput(a: RefundAccount | null | undefined): boolean {
  if (!a) return false;
  if (a.kind === "yucho") return digitsOf(a.yucho_kigo).length > 0 || digitsOf(a.yucho_bango).length > 0;
  return [a.bank_name, a.branch_name, a.account_number].some((v) => (v ?? "").trim().length > 0);
}

/**
 * 口座として書けない理由。空なら書ける (何も入れていない時も空)。
 * 口座の一部だけを書いたファイルは作らないので、1 つでも理由があれば口座ごと出さない。
 */
export function refundAccountProblems(a: RefundAccount | null | undefined): string[] {
  if (!a || !hasRefundAccountInput(a)) return [];
  const problems: string[] = [];
  if (a.kind === "yucho") {
    const kigo = digitsOf(a.yucho_kigo);
    const bango = digitsOf(a.yucho_bango);
    if (kigo.length !== 5) problems.push("ゆうちょ銀行の記号は 5 桁の数字です");
    if (bango.length < 1 || bango.length > 8) problems.push("ゆうちょ銀行の番号は 8 桁までの数字です");
    return problems;
  }
  if (!etaxText(a.bank_name)) problems.push("金融機関の名前が入っていません");
  if (!etaxText(a.branch_name)) problems.push("支店の名前が入っていません");
  const number = digitsOf(a.account_number);
  if (number.length < 1 || number.length > 10) problems.push("口座番号は 10 桁までの数字です");
  if (!(String(a.bank_kind ?? "1") in BANK_KIND_LABELS)) problems.push("金融機関の種類を選んでください");
  if (!(String(a.branch_kind ?? "2") in BRANCH_KIND_LABELS)) problems.push("本店・支店の種類を選んでください");
  if (!(String(a.deposit_kind ?? "1") in DEPOSIT_KIND_LABELS)) problems.push("預金の種類を選んでください");
  return problems;
}

/** KANPU_KINYUKIKAN の中身 (gen:account の子)。書けない時は null */
export function refundAccountNodes(a: RefundAccount | null | undefined): XmlNode[] | null {
  if (!a || !hasRefundAccountInput(a) || refundAccountProblems(a).length > 0) return null;
  if (a.kind === "yucho") {
    return [el("gen:kigobango1", digitsOf(a.yucho_kigo)), el("gen:kigobango2", digitsOf(a.yucho_bango))];
  }
  const bankKind = (a.bank_kind ?? "1") as BankKind;
  const branchKind = (a.branch_kind ?? "2") as BranchKind;
  const bankName = etaxText(withoutKindSuffix(a.bank_name ?? "", BANK_KIND_LABELS[bankKind]), 15);
  const branchName = etaxText(withoutKindSuffix(a.branch_name ?? "", BRANCH_KIND_LABELS[branchKind]), 15);
  return [
    el("gen:kinyukikan_NM", bankName, { kinyukikan_KB: bankKind }),
    el("gen:shiten_NM", branchName, { shiten_KB: branchKind }),
    el("gen:yokin", a.deposit_kind ?? "1"),
    el("gen:koza", digitsOf(a.account_number)),
  ];
}

/** 口座を書けるか (登録されていて、足りない項目が無い) */
export function hasRefundAccount(t: Pick<TaxpayerInfo, "refund_account"> | null | undefined): boolean {
  return refundAccountNodes(t?.refund_account) !== null;
}

/**
 * 帳票から IT 部の口座への参照 (<TAG IDREF="KANPU_KINYUKIKAN"/>)。口座を書けない時は null。
 * IT 部に口座を出すのは、buildItSection に refundAccount: true を渡した時だけなので、
 * 参照を出す条件 (税金が戻る申告かどうか) は、IT 部を作る側と同じにする。
 */
export function refundAccountRef(t: Pick<TaxpayerInfo, "refund_account">, tag: string): XmlNode | null {
  return hasRefundAccount(t) ? ref(tag, "KANPU_KINYUKIKAN") : null;
}

/** 画面・確認用 PDF に出す 1 行 (口座番号は下 3 桁だけ) */
export function refundAccountSummary(a: RefundAccount | null | undefined): string | null {
  if (!a || refundAccountNodes(a) === null) return null;
  const mask = (digits: string) => (digits.length > 3 ? `${"*".repeat(digits.length - 3)}${digits.slice(-3)}` : digits);
  if (a.kind === "yucho") return `ゆうちょ銀行 記号 ${digitsOf(a.yucho_kigo)} 番号 ${mask(digitsOf(a.yucho_bango))}`;
  const bankKind = (a.bank_kind ?? "1") as BankKind;
  const branchKind = (a.branch_kind ?? "2") as BranchKind;
  const bank = `${withoutKindSuffix(a.bank_name ?? "", BANK_KIND_LABELS[bankKind])}${BANK_KIND_LABELS[bankKind]}`;
  const branchBase = withoutKindSuffix(a.branch_name ?? "", BRANCH_KIND_LABELS[branchKind]);
  const branch = branchBase === BRANCH_KIND_LABELS[branchKind] ? branchBase : `${branchBase}${BRANCH_KIND_LABELS[branchKind]}`;
  return `${bank} ${branch} ${DEPOSIT_KIND_LABELS[(a.deposit_kind ?? "1") as DepositKind]} ${mask(digitsOf(a.account_number))}`;
}

/** 保存する前に、数字の欄を数字だけにする。何も入っていなければ undefined (保存しない) */
export function normalizeRefundAccount(a: RefundAccount | null | undefined): RefundAccount | undefined {
  if (!a || !hasRefundAccountInput(a)) return undefined;
  if (a.kind === "yucho") {
    return { kind: "yucho", yucho_kigo: digitsOf(a.yucho_kigo).slice(0, 5), yucho_bango: digitsOf(a.yucho_bango).slice(0, 8) };
  }
  return {
    kind: "bank",
    bank_name: (a.bank_name ?? "").trim(),
    bank_kind: (a.bank_kind ?? "1") as BankKind,
    branch_name: (a.branch_name ?? "").trim(),
    branch_kind: (a.branch_kind ?? "2") as BranchKind,
    deposit_kind: (a.deposit_kind ?? "1") as DepositKind,
    account_number: digitsOf(a.account_number).slice(0, 10),
  };
}
