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
 *   - 申告書の給与の収入 (ABB00080) = 給与の源泉徴収票の支払金額の合計 (確定申告ページで計算し直したか)
 *   - 決算書の減価償却費 (AMF00290) = 減価償却費の計算 (3 ページ目) の本年分の必要経費算入額の合計
 *   - 貸借対照表の期末: 資産の合計 (AMG00440) = 負債・資本の合計 (AMG00760)
 *   - 現金・預金・未払金などの残高がマイナスになっていない (帳簿の付け漏れ・支払元の取り違えのしるし)
 *
 * 見つけても、ファイルは作る (止めない)。利用者に見せて、元のデータを直してもらう。
 */

import type { IncomeReturnData } from "./koa020";
import { type BlueReturnData, computeBlueProfitLoss } from "./koa210";
import type { BalanceSheetAggregate } from "./mapping";

const yen = (n: number): string => `${Math.round(n).toLocaleString("ja-JP")} 円`;

/** 辻褄が合わない点を、利用者に見せる文で返す。空なら問題なし */
export function crossCheckShotoku(
  income: IncomeReturnData,
  blue?: BlueReturnData,
  opts: {
    /** 貸借対照表を作った時の情報 (buildBalanceSheet)。合わない時の原因を示すのに使う */
    balanceSheet?: BalanceSheetAggregate;
  } = {},
): string[] {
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

    const depreciationTotal = (blue.depreciation ?? []).reduce((a, d) => a + Math.round(d.expense_amount), 0);
    const plDepreciation = Math.round(blue.genka_shokyaku ?? 0);
    if ((blue.depreciation ?? []).length > 0 && depreciationTotal !== plDepreciation) {
      issues.push(
        `決算書 3 ページ目「減価償却費の計算」の必要経費算入額の合計 (${yen(depreciationTotal)}) と、` +
          `損益計算書の減価償却費 (${yen(plDepreciation)}) が違います。` +
          "固定資産の台帳で、その年分の減価償却を「仕訳化」していない (または仕訳を後から変えた) 時に起こります。"
      );
    }

    if (blue.bs) issues.push(...balanceSheetIssues(blue, opts.balanceSheet));
  }

  const details = income.income_details ?? [];
  const gensen = Math.round(income.gensen_choshu ?? 0);
  const detailTotal = details.reduce((a, r) => a + Math.round(r.withholding), 0);
  if (gensen >= 1 && gensen !== detailTotal) {
    issues.push(
      `源泉徴収税額 (${yen(gensen)}) と、第二表「所得の内訳」の源泉徴収税額の合計 (${yen(detailTotal)}) が違います。` +
        (gensen > detailTotal
          ? "e-Tax では、源泉徴収税額を支払者ごとに「所得の内訳」に書く必要があります。確定申告ページで直接入れた" +
            "源泉徴収税額がある時は、源泉徴収票のページに支払者ごとに登録し、確定申告ページで計算し直してください。"
          : "源泉徴収票を登録・変更した後に、確定申告ページで計算し直していない時に起こります。")
    );
  }

  const salaryDetails = details.filter((r) => r.kind === "給与");
  const salaryFromSlips = salaryDetails.reduce((a, r) => a + Math.round(r.income), 0);
  const salaryInReturn = Math.round(income.kyuyo_income ?? 0);
  if (salaryFromSlips !== salaryInReturn) {
    issues.push(
      `給与の源泉徴収票の支払金額の合計 (${yen(salaryFromSlips)}) と、申告書の給与の収入 (${yen(salaryInReturn)}) が違います。` +
        "源泉徴収票を登録・変更した後に、確定申告ページで計算し直していない時に起こります。"
    );
  }
  if (salaryInReturn > 8_500_000) {
    issues.push(
      "給与の収入が 850 万円を超えています。23 歳未満の扶養親族・特別障害者がいる時は、所得金額調整控除を受けられますが、" +
        "このアプリの計算と XTX には入っていません (e-Tax の作成コーナーで入れてください)。"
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

/** 貸借対照表の辻褄 (期末の貸借の一致・マイナスの残高・まとめた科目) */
function balanceSheetIssues(blue: BlueReturnData, agg?: BalanceSheetAggregate): string[] {
  const issues: string[] = [];
  const bs = blue.bs;
  if (!bs) return issues;

  const assets = Math.round(bs.shisan_goukei_kimatsu ?? 0);
  const liabilities = Math.round(bs.fusai_goukei_kimatsu ?? 0);
  if (assets !== liabilities) {
    const causes: string[] = [];
    if (agg && agg.unplaced.length > 0) {
      causes.push(
        `科目表に無い科目 (${agg.unplaced.map((u) => u.code).join("・")}) の仕訳があり、どこにも入れられません。` +
          "「帳簿の見直し → 未分類」で科目を付け替えてください"
      );
    }
    if (agg && agg.ledgerProfit !== agg.aoiroMae) {
      causes.push(
        `損益計算書の青色申告特別控除前の所得金額 (${yen(agg.aoiroMae)}) が、帳簿の損益 (${yen(agg.ledgerProfit)}) と違います`
      );
    }
    issues.push(
      `貸借対照表の期末の資産の合計 (${yen(assets)}) と、負債・資本の合計 (${yen(liabilities)}) が ` +
        `${yen(Math.abs(assets - liabilities))} 合いません。` +
        (causes.length > 0 ? causes.join("。") + "。" : "貸借の合っていない仕訳がないか、仕訳帳で確かめてください。")
    );
  }

  for (const n of agg?.negatives ?? []) {
    const when = n.when === "kishu" ? "期首" : "期末";
    if (n.code === "100" || n.code === "101") {
      issues.push(
        `貸借対照表の${when}の${n.name}が ${yen(n.amount)} (マイナス) です。現金は手元にあるお金なので、マイナスにはなりません。` +
          "個人のお金や事業用のカードで払った領収書が「現金」払いになっていないか、「帳簿の見直し → 支払元」で確かめてください。" +
          "事業用の口座から現金を引き出した仕訳の付け漏れでも起こります。"
      );
    } else if (n.code === "210") {
      issues.push(
        `貸借対照表の${when}の${n.name}が ${yen(n.amount)} (マイナス) です。カードの引き落としを未払金の支払いとして仕訳したのに、` +
          "カードで払った領収書の支払元が「現金」のままの時に起こります。「帳簿の見直し → 支払元」で、カード払いの領収書の支払元を" +
          "「未払金」にしてください。"
      );
    } else {
      issues.push(
        `貸借対照表の${when}の「${n.name}」が ${yen(n.amount)} (マイナス) です。仕訳の付け漏れ・科目の取り違えがないか確かめてください。`
      );
    }
  }

  if (agg && agg.mergedExtra.length > 0) {
    issues.push(
      `貸借対照表に専用の欄が無い科目が多く、追加の行 (7 行) に入りきらないので「その他」にまとめました: ${agg.mergedExtra.join("・")}。`
    );
  }
  if (agg && agg.capitalMovedInYear !== 0) {
    issues.push(
      `年の途中に「元入金」を動かす仕訳 (差し引き ${yen(agg.capitalMovedInYear)}) があります。元入金は年の途中では変わらないので、` +
        "貸借対照表では事業主借 (事業に入れたお金)・事業主貸 (事業から出したお金) として書きました。" +
        "開始残高のつもりなら、仕訳の日付をその年の 1 月 1 日にしてください。"
    );
  }
  return issues;
}
