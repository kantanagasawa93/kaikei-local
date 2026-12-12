/**
 * 申告書と決算書の「帳票どうしの辻褄」を、ファイルを作る前に確かめる。
 *
 * XSD (XML スキーマ) は、帳票ひとつひとつの形しか見ない。e-Tax は読み込んだ後に、帳票をまたいだ金額の一致も
 * 確かめる (e-Tax 仕様書の所得税の検算)。ここで見るのは、そのうちアプリのデータで起こりうるもの:
 *
 *   - 申告書 第一表の営業等の収入 (ABB00030) = 決算書の売上 (収入) 金額 (AMF00100)
 *   - 申告書 第一表の営業等の所得 (ABB00300) = 決算書の所得金額 (AMF00530)
 *   - 源泉徴収税額 (ABB00710) が 1 円以上なら、第二表「所得の内訳」の源泉徴収税額の合計 (ABD00070) と同じ
 *   - 「所得の内訳」で源泉徴収税額を書いた行には、支払者の名前 (ABD00040) と所在地・法人番号 (ABD00030) が要る
 *
 * 見つけても、ファイルは作る (止めない)。利用者に見せて、元のデータを直してもらう。
 */

import type { IncomeReturnData } from "./koa020";
import { type BlueReturnData, computeBlueProfitLoss } from "./koa210";

const yen = (n: number): string => `${Math.round(n).toLocaleString("ja-JP")} 円`;

/** 辻褄が合わない点を、利用者に見せる文で返す。空なら問題なし */
export function crossCheckShotoku(income: IncomeReturnData, blue?: BlueReturnData): string[] {
  const issues: string[] = [];

  if (blue) {
    const pl = computeBlueProfitLoss(blue);
    const uriage = Math.round(blue.uriage);
    if (Math.round(income.eigyo_income ?? 0) !== uriage) {
      issues.push(
        `申告書の営業等の収入 (${yen(income.eigyo_income ?? 0)}) と、決算書の売上金額 (${yen(uriage)}) が違います。` +
          "仕訳を変えた後に、確定申告ページで計算し直していない時に起こります。"
      );
    }
    if (Math.round(income.eigyo_shotoku ?? 0) !== pl.shotoku) {
      issues.push(
        `申告書の営業等の所得 (${yen(income.eigyo_shotoku ?? 0)}) と、決算書の所得金額 (${yen(pl.shotoku)}) が違います。` +
          "確定申告ページで計算し直してください (科目表に無い科目の仕訳があると、決算書の側に入らず合わなくなります)。"
      );
    }
  }

  const details = income.income_details ?? [];
  const gensen = Math.round(income.gensen_choshu ?? 0);
  const detailTotal = details.reduce((a, r) => a + Math.round(r.withholding), 0);
  if (gensen >= 1 && gensen !== detailTotal) {
    issues.push(
      `源泉徴収税額 (${yen(gensen)}) と、第二表「所得の内訳」の源泉徴収税額の合計 (${yen(detailTotal)}) が違います。` +
        "源泉徴収票の登録を確かめてください。"
    );
  }

  const missing = details.filter(
    (r) => Math.round(r.withholding) > 0 && (!r.payer_name.trim() || !(r.payer_identifier ?? "").trim())
  ).length;
  if (missing > 0) {
    issues.push(
      `支払者の名前か所在地が入っていない源泉徴収票が ${missing} 件あります。` +
        "e-Tax では「所得の内訳」に支払者の名前と所在地 (または法人番号) が要るので、源泉徴収票に入力してください。"
    );
  }

  return issues;
}
