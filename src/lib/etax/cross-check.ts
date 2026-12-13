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
 *   - 申告書の公的年金等の収入 (ABB00100) = 公的年金等の源泉徴収票の支払金額の合計
 *   - 所得金額調整控除・住宅借入金等特別控除・損失申告 (第四表) は、このファイルに入れていない書類・欄があるので案内する
 *   - 決算書の減価償却費 (AMF00290) = 減価償却費の計算 (3 ページ目) の本年分の必要経費算入額の合計
 *   - 貸借対照表の期末: 資産の合計 (AMG00440) = 負債・資本の合計 (AMG00760)
 *   - 現金・預金・未払金などの残高がマイナスになっていない (帳簿の付け漏れ・支払元の取り違えのしるし)
 *   - 固定資産台帳の年末の残りと、帳簿の資産の科目の残高 (crossCheckFixedAssets)
 *
 * 見つけても、ファイルは作る (止めない)。利用者に見せて、元のデータを直してもらう。
 */

import { needsLossForm, type IncomeReturnData } from "./koa020";
import { INCOME_DETAIL_KIND } from "./mapping";
import { INCOME_ADJUSTMENT_SALARY_THRESHOLD } from "@/lib/tax-calculator";
import { type BlueReturnData, computeBlueProfitLoss } from "./koa210";
import type { BalanceSheetAggregate } from "./mapping";
import type { SubsidyStatement } from "./kob210";
import { compareLedgerWithBooks, subsidyReceivedLater } from "@/lib/fixed-assets";
import type { FixedAsset } from "@/types";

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
  const pensionFromSlips = details
    .filter((r) => r.kind === INCOME_DETAIL_KIND.pension)
    .reduce((a, r) => a + Math.round(r.income), 0);
  const pensionInReturn = Math.round(income.koteki_nenkin ?? 0);
  if (pensionFromSlips !== pensionInReturn) {
    issues.push(
      `公的年金等の源泉徴収票の支払金額の合計 (${yen(pensionFromSlips)}) と、申告書の公的年金等の収入 (${yen(pensionInReturn)}) が` +
        "違います。源泉徴収票を登録・変更した後に、確定申告ページで計算し直していない時に起こります。"
    );
  }
  const adjustment = Math.round(income.shotoku_kingaku_chosei ?? 0);
  if (adjustment > 0) {
    issues.push(
      `給与所得から所得金額調整控除 (${yen(adjustment)}) を差し引いています。e-Tax で読み込んだ後、第一表の給与の「区分」欄と、` +
        "第二表の扶養親族・特別障害者の欄 (子ども・特別障害者等の分の時) を確かめてください (このファイルには区分を入れていません)。"
    );
  } else if (salaryInReturn > INCOME_ADJUSTMENT_SALARY_THRESHOLD) {
    issues.push(
      "給与の収入が 850 万円を超えています。本人が特別障害者か、23 歳未満の扶養親族・特別障害者の同一生計配偶者や扶養親族が" +
        "いる時は、所得金額調整控除を受けられます。確定申告ページで「所得金額調整控除」に印を付けて計算し直してください。"
    );
  }
  if ((income.jutaku_kojo ?? 0) > 0) {
    issues.push(
      `住宅借入金等特別控除 (${yen(income.jutaku_kojo ?? 0)}) を入れています。e-Tax で「住宅借入金等特別控除額の計算明細書」` +
        "(住み始めた年月日・控除の区分など) を作って付けてください。このファイルには明細書を入れていません。"
    );
  }
  if (needsLossForm(income.sonshitsu) && (income.jouto_ichiji ?? []).length > 0) {
    issues.push(
      "総合課税の譲渡所得がある年の第四表 (損失申告用) は、譲渡所得を経常所得の欄に含めて書いています (「総合譲渡」の欄は空)。" +
        "e-Tax で読み込んだ後、第四表の「総合譲渡」の欄を確かめて直してください。"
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

/**
 * 固定資産台帳と帳簿の辻褄・補助金の明細書の案内 (純関数)。
 *   - 資産の科目ごとに、台帳の年末の残りと帳簿の残高が合うか (買った時・補助金・償却の仕訳の付け漏れ)
 *   - 補助金を受けた日が、取得した年の翌年以後の資産
 *   - 補助金の明細書 (KOB210) を付けた時は、アプリが書かない欄を e-Tax の画面で入れてもらう
 */
export function crossCheckFixedAssets(
  assets: FixedAsset[],
  lines: Array<{ date: string; account_code: string; debit_amount: number; credit_amount: number }>,
  year: number,
  subsidies: SubsidyStatement[] = [],
): string[] {
  const issues: string[] = [];
  for (const m of compareLedgerWithBooks(assets, lines, year)) {
    issues.push(
      `${m.name}: 固定資産台帳の年末の残り (${yen(m.ledger)}) と、帳簿の残高 (${yen(m.books)}) が違います。` +
        "買った時の仕訳・補助金の入金の仕訳・償却の仕訳 (固定資産台帳の「仕訳化」) のどれかが足りないか、二重になっています" +
        (m.ledger === 0 ? " (台帳に登録していない資産があるかもしれません)。" : "。"),
    );
  }
  for (const a of assets) {
    if (subsidyReceivedLater(a) && Number(a.acquisition_date.slice(0, 4)) <= year && Number(a.subsidy_received_on?.slice(0, 4)) >= year) {
      issues.push(
        `「${a.name}」の補助金は、取得した年の翌年以後に受けています。台帳は取得した年から補助金を差し引いて償却しているので、` +
          "取得した年の償却費が少なく出ます。どの年からどう差し引くかは、税務署か税理士に確かめてください。",
      );
    }
  }
  for (const s of subsidies) {
    issues.push(
      `補助金「${s.name}」の「国庫補助金等の総収入金額不算入に関する明細書」を付けました。` +
        "交付した者の区分と、補助金の返還を要しないことが確定した日は、e-Tax の画面で入れてください" +
        (s.receivedOn ? "。" : " (補助金を受けた日も入っていません。固定資産台帳の「直す」で入れられます)。"),
    );
  }
  return issues;
}
