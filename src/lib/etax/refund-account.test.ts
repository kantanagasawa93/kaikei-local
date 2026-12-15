import { describe, expect, it } from "vitest";
import {
  hasRefundAccount,
  hasRefundAccountInput,
  normalizeRefundAccount,
  refundAccountNodes,
  refundAccountProblems,
  refundAccountRef,
  refundAccountSummary,
} from "./refund-account";
import { renderNode, elc } from "./xml-builder";
import { validateTaxpayer } from "./validator";
import { TAXPAYER_MINIMAL } from "./xsd-fixtures";
import type { RefundAccount } from "./types";

const BANK: RefundAccount = {
  kind: "bank",
  bank_name: "サンプル銀行",
  bank_kind: "1",
  branch_name: "千代田支店",
  branch_kind: "2",
  deposit_kind: "1",
  account_number: "1234567",
};

const xmlOf = (a: RefundAccount) => renderNode(elc("KANPU_KINYUKIKAN", refundAccountNodes(a) ?? []));

describe("還付金の受取口座 (KANPU_KINYUKIKAN)", () => {
  it("銀行: 名前の終わりの「銀行」「支店」は、種類の属性に任せて外す", () => {
    expect(xmlOf(BANK)).toBe(
      '<KANPU_KINYUKIKAN><gen:kinyukikan_NM kinyukikan_KB="1">サンプル</gen:kinyukikan_NM>' +
        '<gen:shiten_NM shiten_KB="2">千代田</gen:shiten_NM><gen:yokin>1</gen:yokin><gen:koza>1234567</gen:koza></KANPU_KINYUKIKAN>',
    );
    expect(refundAccountSummary(BANK)).toBe("サンプル銀行 千代田支店 普通 ****567");
  });

  it("信用金庫・本店: 種類と同じ語だけを外す。名前が種類の語そのものの時は、そのまま書く", () => {
    const a: RefundAccount = { ...BANK, bank_name: "サンプル信用金庫", bank_kind: "2", branch_name: "本店", branch_kind: "1", deposit_kind: "2" };
    expect(xmlOf(a)).toContain('<gen:kinyukikan_NM kinyukikan_KB="2">サンプル信用</gen:kinyukikan_NM>');
    expect(xmlOf(a)).toContain('<gen:shiten_NM shiten_KB="1">本店</gen:shiten_NM><gen:yokin>2</gen:yokin>');
    expect(refundAccountSummary(a)).toBe("サンプル信用金庫 本店 当座 ****567");
  });

  it("種類の語が付いていない名前は、そのまま書く。全角の数字の口座番号は半角にする", () => {
    const a: RefundAccount = { ...BANK, bank_name: "サンプル", branch_name: "千代田", account_number: "００１２３４５" };
    expect(xmlOf(a)).toContain('<gen:kinyukikan_NM kinyukikan_KB="1">サンプル</gen:kinyukikan_NM>');
    expect(xmlOf(a)).toContain("<gen:koza>0012345</gen:koza>");
  });

  it("ゆうちょ銀行: 記号 5 桁と番号 (8 桁まで) だけを書く", () => {
    const a: RefundAccount = { kind: "yucho", yucho_kigo: "12345", yucho_bango: "1234567" };
    expect(xmlOf(a)).toBe(
      "<KANPU_KINYUKIKAN><gen:kigobango1>12345</gen:kigobango1><gen:kigobango2>1234567</gen:kigobango2></KANPU_KINYUKIKAN>",
    );
    expect(refundAccountSummary(a)).toBe("ゆうちょ銀行 記号 12345 番号 ****567");
  });

  it("何も入れていない時は、問題も口座も無い (何も言わない)", () => {
    for (const a of [undefined, null, { kind: "bank" } as RefundAccount, { kind: "yucho", yucho_kigo: "" } as RefundAccount]) {
      expect(hasRefundAccountInput(a)).toBe(false);
      expect(refundAccountProblems(a)).toEqual([]);
      expect(refundAccountNodes(a)).toBeNull();
      expect(normalizeRefundAccount(a)).toBeUndefined();
    }
    expect(hasRefundAccount({})).toBe(false);
    expect(refundAccountRef({}, "ABB00950")).toBeNull();
  });

  it("途中まで入れた口座は、口座ごと出さない (一部だけを書いたファイルを作らない)", () => {
    const noBranch: RefundAccount = { ...BANK, branch_name: " " };
    expect(refundAccountProblems(noBranch)).toEqual(["支店の名前が入っていません"]);
    expect(refundAccountNodes(noBranch)).toBeNull();
    expect(refundAccountRef({ refund_account: noBranch }, "ABB00950")).toBeNull();

    expect(refundAccountProblems({ ...BANK, account_number: "12345678901" })).toEqual(["口座番号は 10 桁までの数字です"]);
    expect(refundAccountProblems({ kind: "yucho", yucho_kigo: "1234", yucho_bango: "123456789" })).toEqual([
      "ゆうちょ銀行の記号は 5 桁の数字です",
      "ゆうちょ銀行の番号は 8 桁までの数字です",
    ]);

    // 納税者情報の検査では、警告として知らせる (保存は止めない)
    const warnings = validateTaxpayer({ ...TAXPAYER_MINIMAL, refund_account: noBranch });
    expect(warnings.find((w) => w.field === "taxpayer.refund_account")).toMatchObject({ severity: "warning" });
    expect(validateTaxpayer({ ...TAXPAYER_MINIMAL, refund_account: BANK }).some((w) => w.field === "taxpayer.refund_account")).toBe(false);
  });

  it("保存する形: 数字の欄は数字だけ・使わない方の欄は捨てる", () => {
    expect(normalizeRefundAccount({ ...BANK, account_number: " 123-4567 ", yucho_kigo: "99999" })).toEqual(BANK);
    expect(normalizeRefundAccount({ kind: "yucho", yucho_kigo: "１２３４５", yucho_bango: "1234567", bank_name: "サンプル銀行" })).toEqual({
      kind: "yucho",
      yucho_kigo: "12345",
      yucho_bango: "1234567",
    });
  });

  it("参照は、口座を書ける時だけ出す", () => {
    expect(renderNode(refundAccountRef({ refund_account: BANK }, "FJJ00000")!)).toBe('<FJJ00000 IDREF="KANPU_KINYUKIKAN"/>');
  });
});
