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
 *   - 所得金額調整控除 (第一表の「区分」と、第二表の対象の人)・住宅借入金等特別控除・家族のマイナンバー・寄附金は、
 *     このファイルに入れていない書類・欄があるので案内する
 *   - 純損失の繰戻し還付: 還付請求書は別の手続きのファイル (e-Tax ページで作る) なので、出し忘れないよう案内する
 *   - 税金が戻る申告で、還付金の受取口座が登録されていない時は案内する
 *   - 総合課税の譲渡所得: 譲渡所得の内訳書【総合譲渡用】を付けた時は、アプリが書かない欄を案内する
 *   - 土地・建物の譲渡 (分離課税): 第三表に入れたこと・内訳書【土地・建物用】は入っていないこと・所在地の入れ忘れ・
 *     e-Tax がエラーにする組み合わせ (居住用の特別控除と住宅借入金等特別控除)・台帳が計算の後で変わっていないか
 *   - 第四表 (損失申告用) を付ける年: 第四表 (一) の合計 = 第一表の合計 (⑫)
 *   - 決算書の減価償却費 (AMF00290) = 減価償却費の計算 (3 ページ目) の本年分の必要経費算入額の合計
 *   - 貸借対照表の期末: 資産の合計 (AMG00440) = 負債・資本の合計 (AMG00760)
 *   - 現金・預金・未払金などの残高がマイナスになっていない (帳簿の付け漏れ・支払元の取り違えのしるし)
 *   - 固定資産台帳の年末の残りと、帳簿の資産の科目の残高 (crossCheckFixedAssets)
 *
 * 見つけても、ファイルは作る (止めない)。利用者に見せて、元のデータを直してもらう。
 */

import { lossFormAmounts, needsLossForm, separateTaxTotal, type IncomeReturnData } from "./koa020";
import { INCOME_DETAIL_KIND } from "./mapping";
import { INCOME_ADJUSTMENT_SALARY_THRESHOLD } from "@/lib/tax-calculator";
import { type BlueReturnData, computeBlueProfitLoss } from "./koa210";
import type { BalanceSheetAggregate } from "./mapping";
import type { SubsidyStatement } from "./kob210";
import type { GeneralTransferStatement } from "./koc020";
import { compareLedgerWithBooks, separateTransferPartsForYear, subsidyReceivedLater } from "@/lib/fixed-assets";
import { parseSeparateDetail } from "@/lib/separate-transfer";
import { carriedLossMismatches, parseLossDetail } from "@/lib/income-tax-return";
import type { FixedAsset, TaxReturn } from "@/types";

const yen = (n: number): string => `${Math.round(n).toLocaleString("ja-JP")} 円`;

/**
 * 繰越損失: この年の申告で計算に入れた額と、前の年までの申告 (このアプリの計算) から求めた額の食い違い。
 * 前の年の申告を後から直した (赤字の額が変わった・前の年へ繰り戻すことにした) のに、この年を計算し直していない時に起こる。
 * そのまま出すと、繰り戻して還付を受けた赤字を、第四表でもう一度差し引くことになる
 *
 * @param priors 前の 3 年の申告 (tax_returns)。アプリに申告の無い年は比べない
 */
export function crossCheckCarriedLosses(
  taxReturn: Pick<TaxReturn, "year" | "loss_carryforward_detail">,
  priors: Array<
    Pick<TaxReturn, "year" | "return_type" | "net_loss" | "loss_carryforward_detail"> &
      Partial<Pick<TaxReturn, "loss_carryback">>
  >,
): string[] {
  const year = Number(taxReturn.year);
  return carriedLossMismatches(year, parseLossDetail(taxReturn.loss_carryforward_detail), priors).map(
    (m) =>
      `前の年から繰り越した赤字 (${m.year}年分) を、${year}年分の申告では ${yen(m.entered)} として計算していますが、` +
      `前の年までの申告 (このアプリの計算) で残っているのは ${yen(m.fromReturns)} です。` +
      "前の年の申告を後から直した時 (赤字の額が変わった・前の年へ繰り戻すことにした) は、確定申告ページの" +
      "「前の年から繰り越した赤字」で「前の年の申告の額にする」を押して、計算し直してください。" +
      "確定申告書の控えの第四表を見て入れた額なら、このままでかまいません。",
  );
}

/**
 * 土地・建物の譲渡 (分離課税): 固定資産台帳のいまの内容と、確定申告ページで計算した時の内容の食い違い。
 * 台帳で土地・建物を手放した (取り消した・金額を直した) 後に計算し直していないと、申告書に入る額が古いままになる。
 * この機能が入る前に計算した申告 (列が空) で、その年に土地・建物を手放している時も、ここで分かる
 */
export function crossCheckSeparateTransfers(
  taxReturn: Pick<TaxReturn, "year" | "separate_detail">,
  assets: FixedAsset[],
): string[] {
  const signature = (ps: { id: string; term: string; revenue: number; cost: number | null; expense: number }[]) =>
    ps
      .map((p) => `${p.id}:${p.term}:${p.revenue}:${p.cost}:${p.expense}`)
      .sort()
      .join("|");
  const now = separateTransferPartsForYear(assets, Number(taxReturn.year)).filter((p) => p.gain !== null);
  const saved = parseSeparateDetail(taxReturn.separate_detail).result?.parts ?? [];
  if (signature(now) === signature(saved)) return [];
  return [
    `${taxReturn.year}年に手放した土地・建物 (固定資産台帳) の内容が、確定申告ページで計算した時と違います` +
      (saved.length === 0 ? " (土地・建物の譲渡が、まだ計算に入っていません)" : "") +
      "。土地・建物の譲渡は、ほかの所得と分けて税額を計算し、申告書第三表に書きます。確定申告ページで計算し直してから、" +
      "もう一度ファイルを作ってください。",
  ];
}

/** 辻褄が合わない点を、利用者に見せる文で返す。空なら問題なし */
export function crossCheckShotoku(
  income: IncomeReturnData,
  blue?: BlueReturnData,
  opts: {
    /** 貸借対照表を作った時の情報 (buildBalanceSheet)。合わない時の原因を示すのに使う */
    balanceSheet?: BalanceSheetAggregate;
    /** このファイルに付ける譲渡所得の内訳書【総合譲渡用】(資産ごと) */
    transfers?: GeneralTransferStatement[];
    /** 還付金の受取口座を書けるか (hasRefundAccount)。false の時だけ、税金が戻る申告で案内する */
    refundAccount?: boolean;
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
  const hasFamilyRows = Boolean(income.haigusha) || (income.fuyo_shinzoku ?? []).length > 0;
  if (adjustment > 0) {
    const kubunText = income.kyuyo_kubun ? `第一表の給与の「区分」に ${income.kyuyo_kubun} を入れました` : "第一表の給与の「区分」欄を確かめてください";
    // 区分 1・3 (子ども・特別障害者等) は、第二表に対象の人 (23 歳未満の扶養親族・特別障害者) が要る
    const needsPerson = income.kyuyo_kubun === 1 || income.kyuyo_kubun === 3;
    const personText = !needsPerson
      ? ""
      : hasFamilyRows || income.honnin?.tokubetsu_shogaisha
        ? "第二表に、対象の人 (23 歳未満の扶養親族・特別障害者) が入っているか確かめてください。" +
          "扶養控除を受けていない親族 (配偶者が扶養している子など) で受ける時は、e-Tax の画面でその人を足して「調整」に印を付けます。"
        : "第二表に対象の人 (23 歳未満の扶養親族・特別障害者) が入っていません。確定申告ページで家族を登録して計算し直すか、" +
          "e-Tax の画面で「配偶者や親族に関する事項」に入れてください。";
    issues.push(`給与所得から所得金額調整控除 (${yen(adjustment)}) を差し引いています。${kubunText}。${personText}`);
  } else if (salaryInReturn > INCOME_ADJUSTMENT_SALARY_THRESHOLD) {
    issues.push(
      "給与の収入が 850 万円を超えています。本人が特別障害者か、23 歳未満の扶養親族・特別障害者の同一生計配偶者や扶養親族が" +
        "いる時は、所得金額調整控除を受けられます。確定申告ページで家族を登録するか「所得金額調整控除」に印を付けて、計算し直してください。"
    );
  }
  if (hasFamilyRows) {
    issues.push(
      "配偶者・親族のマイナンバーは、このファイルに入っていません (アプリに保存していないため)。e-Tax で読み込んだ後、" +
        "第二表の「配偶者や親族に関する事項」に入れてください。別居している親族・国外に住む親族の欄も、そこで確かめます。"
    );
  }
  if (income.kifu) {
    issues.push(
      `寄附金控除 (寄附金 ${yen(income.kifu.amount)}) を入れています。第二表の「寄附金控除に関する事項」には欄が 1 つしか無いので、` +
        "寄附先が複数ある時は 1 件目の名前に「ほか N 件」を付けて、合計額を書いています。" +
        "寄附金の受領書 (または寄附金控除に関する証明書) は、提出は省けますが 5 年間保存します。" +
        ((income.furusato_kifu ?? 0) > 0
          ? ` ふるさと納税 ${yen(income.furusato_kifu ?? 0)} は、住民税の「都道府県、市区町村への寄附 (特例控除対象)」にも入れました。`
          : "")
    );
  }
  const statements = opts.transfers ?? [];
  if (statements.length > 0) {
    const noBuyer = statements.filter((s) => !(s.buyer ?? "").trim()).map((s) => s.name);
    issues.push(
      `総合課税の譲渡所得 (手放した資産) の「譲渡所得の内訳書（確定申告書付表）【総合譲渡用】」を ${statements.length} 枚付けました (資産ごとに 1 枚)。` +
        "売買契約の日・売った相手の住所・購入先・代金の受領状況は入っていません。e-Tax で読み込んだ後、内容を確かめて、要るものを足してください。" +
        (noBuyer.length > 0
          ? ` 売った相手が入っていない資産があります (${noBuyer.join("・")})。固定資産台帳の「直す」で入れて、確定申告ページで計算し直すと入ります。`
          : "")
    );
  } else if ((income.jouto_ichiji ?? []).length > 0) {
    issues.push(
      "総合課税の譲渡所得 (手放した資産) があります。「譲渡所得の内訳書（確定申告書付表）【総合譲渡用】」は、このファイルに入っていません" +
        "(資産ごとの内訳が保存されていないため)。確定申告ページで計算し直してから、もう一度ファイルを作ってください。"
    );
  }
  const bunri = income.bunri;
  if (bunri) {
    const withLossForm = needsLossForm(income.sonshitsu);
    const terms = [
      { label: "短期", t: bunri.short },
      { label: "長期", t: bunri.long },
    ].filter((r): r is { label: string; t: NonNullable<typeof bunri.short> } => !!r.t);
    const total = separateTaxTotal(bunri);
    if (Math.round(income.shotokuzei) !== total) {
      issues.push(
        `申告書第一表の税額 (${yen(income.shotokuzei)}) と、総合課税・分離課税の税額の合計 (${yen(total)}) が違います。` +
          "確定申告ページで計算し直してください。"
      );
    }
    issues.push(
      (withLossForm
        ? "土地・建物の譲渡 (分離課税) を、第四表 (一) の「分離譲渡」の行に書きました (第四表を付ける年は、第三表を出しません)。" +
          "この組み合わせは、e-Tax の「内容確認」でまだ確かめていません。読み込んだ後、第四表 (一) の分離譲渡の行と、第一表の税額 (㉜) を確かめてください。"
        : "土地・建物の譲渡 (分離課税) を、申告書第三表に書きました。第一表の「課税される所得金額」(㉛) は空欄で、" +
          "「税額」(㉜) に第三表の合計 (94) を書いています。") +
        "「譲渡所得の内訳書（確定申告書付表兼計算明細書）【土地・建物用】」は、このファイルに入っていません。" +
        "e-Tax で読み込んだ後に帳票を追加して、確定申告ページの「資産ごとの内訳」の内容 (と、土地の面積・買主の住所・" +
        "代金を受け取った日など) を入れてください。"
    );
    const noPlace = terms.filter((r) => !(r.t.place ?? "").trim()).map((r) => r.label);
    if (noPlace.length > 0) {
      issues.push(
        `土地・建物の所在地 (「所得の生ずる場所」) が入っていません (${noPlace.join("・")})。確定申告ページの「土地・建物の譲渡」で` +
          "所在地を入れて計算し直すか、e-Tax で読み込んだ後に画面で入れてください。"
      );
    }
    if (terms.some((r) => Math.round(r.t.net) !== Math.round(r.t.gross))) {
      issues.push(
        "短期と長期の譲渡の損益を通算しています。「差引金額」には通算した後の額を、その下の段に通算する前の額を括弧書きで" +
          "書いています。e-Tax で読み込んだ後、表示を確かめてください。"
      );
    }
    const articles = bunri.articles ?? [];
    if (articles.length > 3) {
      issues.push(
        `特例適用条文が ${articles.length} つあります。申告書第三表に書けるのは 3 つまでなので、4 つ目からは e-Tax の画面で確かめてください。`
      );
    }
    if (articles.length > 0) {
      issues.push(
        "土地・建物の譲渡の特別控除を受ける時は、特例ごとに決められた書類 (収用証明書・住民票の写しなど) を付けます。" +
          "このファイルには入っていません。e-Tax の画面で添付するか、別に出してください。"
      );
    }
    // 住宅借入金等特別控除は、住み始めた年・その前の 2 年・後の 3 年に、居住用財産の 3,000 万円控除 (措法 35 条 1 項) を
    // 受けると使えない。e-Tax は、内訳書【土地・建物用】にこの条文を書いて、住宅借入金等特別控除も入れた申告をエラーにする
    if ((income.jutaku_kojo ?? 0) > 0 && articles.some((a) => a.jo === 35 && !a.no)) {
      issues.push(
        "住宅借入金等特別控除と、居住用財産の 3,000 万円の特別控除 (措法 35 条 1 項) の両方が入っています。" +
          "同じ年には受けられません (e-Tax も、内訳書【土地・建物用】にこの条文を書くとエラーにします)。" +
          "確定申告ページで、どちらかを外して計算し直してください。"
      );
    }
  }
  if ((income.kurimodoshi ?? 0) > 0) {
    issues.push(
      `純損失のうち ${yen(income.kurimodoshi ?? 0)} を、前の年に繰り戻す計算にしています。「純損失の金額の繰戻しによる所得税の還付請求書」は、` +
        "確定申告とは別の手続きなので、このファイルには入りません。このページの「繰戻し還付請求書を作る」で請求書のファイルを作り、" +
        "確定申告書と同じ時 (期限内) に出してください" +
        "(出さないと、この分は還付も繰越しもされません。第四表の「翌年以後に繰り越す損失額」から除いています)。"
    );
  }
  if (opts.refundAccount === false && (income.kanpu_zeikin ?? 0) > 0) {
    issues.push(
      `還付される税金 (${yen(income.kanpu_zeikin ?? 0)}) がありますが、還付金の受取口座が入っていません。` +
        "納税者情報の設定で口座を登録して作り直すか、e-Tax で読み込んだ後に画面で入れてください。"
    );
  }
  if ((income.jutaku_kojo ?? 0) > 0) {
    issues.push(
      `住宅借入金等特別控除 (${yen(income.jutaku_kojo ?? 0)}) を入れています。e-Tax で「住宅借入金等特別控除額の計算明細書」` +
        "(住み始めた年月日・控除の区分など) を作って付けてください。このファイルには明細書を入れていません。"
    );
  }
  if (needsLossForm(income.sonshitsu)) {
    // 第四表 (一) の「損失額又は所得金額の合計額」は、第一表の合計 (⑫) と同じ額になる
    const lossTotal = lossFormAmounts(income.sonshitsu).total;
    const goukei = Math.round(income.goukei_shotoku ?? 0);
    if (lossTotal !== goukei) {
      issues.push(
        `第四表 (損失申告用) の合計 (${yen(lossTotal)}) と、第一表の所得金額の合計 (${yen(goukei)}) が違います。` +
          "仕訳・源泉徴収票・手放した資産を変えた後に、確定申告ページで計算し直していない時に起こります。"
      );
    }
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
    // 台帳に入っていない項目だけを案内する (交付した者の区分・確定した日は、固定資産台帳の「直す」で入れられる)
    const missing = [
      s.grantorKind ? null : "交付した者の区分",
      s.receivedOn ? null : "補助金を受けた日",
      s.fixedOn ? null : "補助金の返還を要しないことが確定した日",
    ].filter((v): v is string => v !== null);
    issues.push(
      `補助金「${s.name}」の「国庫補助金等の総収入金額不算入に関する明細書」を付けました。` +
        (missing.length > 0
          ? `${missing.join("・")}が入っていません。固定資産台帳の「直す」で入れて作り直すか、e-Tax の画面で入れてください。`
          : "e-Tax で読み込んだ後、内容を確かめてください。"),
    );
  }
  return issues;
}
