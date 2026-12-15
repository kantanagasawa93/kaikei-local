/**
 * e-Tax XTX 生成内容の確認用PDF。
 *
 * 目的:
 *   - XTX に書き出す項目の一覧を人間可読な形で PDF 化する
 *   - 電子申告前に目視チェックできるようにする
 *   - 印刷して紙提出するフォーマットではない (公式OCRレイアウトではない)
 *
 * 構成:
 *   page 1: 確定申告書第一表 (KOA020-1)
 *   page 2: 確定申告書第二表 (KOA020-2) + 納税者情報
 *   (土地・建物を売った年) 第三表 (KOA020-3)。第四表を付ける年は、第四表のページに分離譲渡の行を出す
 *   (純損失の年・繰越損失を差し引く年) 第四表 (KOA020-4・5)
 *   page 3: 青色申告決算書 損益計算書 (KOA210-1)
 *   page 4: 月別売上仕入 + 貸借対照表 (KOA210-2, 4)
 *   page 5: 減価償却明細 (KOA210-3)
 */

import { PDFDocument, PDFFont, PDFPage, rgb } from "pdf-lib";
import { embedJapaneseFonts } from "@/lib/pdf-fonts";
import type {
  IncomeReturnData,
  BlueReturnData,
  TaxpayerInfo,
} from "./index";
import {
  bracketedAmount,
  lossFormAmounts,
  needsLossForm,
  separateArticleText,
  separateTaxTotal,
  type LossReturnData,
  type SeparateReturnData,
  type SeparateReturnTerm,
} from "./koa020";
import { yearToWareki, formatWareki } from "./codes";

interface PageCtx {
  pdf: PDFDocument;
  page: PDFPage;
  font: PDFFont;
  bold: PDFFont;
  y: number;
  width: number;
  height: number;
}

function addPage(pdf: PDFDocument, font: PDFFont, bold: PDFFont): PageCtx {
  const page = pdf.addPage([595, 842]); // A4
  const { width, height } = page.getSize();
  return { pdf, page, font, bold, y: height - 50, width, height };
}

function text(
  ctx: PageCtx,
  str: string,
  x: number,
  opts: { size?: number; bold?: boolean; color?: [number, number, number] } = {}
) {
  const col = opts.color ?? [0, 0, 0];
  ctx.page.drawText(str, {
    x,
    y: ctx.y,
    size: opts.size ?? 10,
    font: opts.bold ? ctx.bold : ctx.font,
    color: rgb(col[0], col[1], col[2]),
  });
}

/**
 * 幅 (pt) に収まるところで切って「…」を付ける。表の列に長い名前 (支払者・親族・寄附先) を書く時に、
 * 隣の列へ重ならないようにする (文字数で切ると、全角と半角で幅が倍違う)
 */
function fitText(ctx: PageCtx, str: string, maxWidth: number, opts: { size?: number; bold?: boolean } = {}): string {
  const font = opts.bold ? ctx.bold : ctx.font;
  const size = opts.size ?? 10;
  const widthOf = (t: string): number => {
    try {
      return font.widthOfTextAtSize(t, size);
    } catch {
      // フォントに無い文字があっても止めない (幅は全角として見積もる)
      return t.length * size;
    }
  };
  if (widthOf(str) <= maxWidth) return str;
  const chars = Array.from(str);
  let lo = 0;
  let hi = chars.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (widthOf(`${chars.slice(0, mid).join("")}…`) <= maxWidth) lo = mid;
    else hi = mid - 1;
  }
  return `${chars.slice(0, lo).join("")}…`;
}

function hr(ctx: PageCtx) {
  ctx.page.drawLine({
    start: { x: 40, y: ctx.y - 3 },
    end: { x: ctx.width - 40, y: ctx.y - 3 },
    thickness: 0.5,
    color: rgb(0.7, 0.7, 0.7),
  });
}

function heading(ctx: PageCtx, title: string, size = 13) {
  // 前の行のすぐ下に見出しが付かないように、少し空ける
  ctx.y -= 6;
  text(ctx, title, 40, { size, bold: true });
  // 線は見出しのすぐ下に引く (最初の行の近くに引くと、行の文字の上端に線が掛かる)。
  // 見出しから最初の行までの高さ (size + 16) は変えない
  ctx.y -= 6;
  hr(ctx);
  ctx.y -= size + 10;
}

function row(
  ctx: PageCtx,
  label: string,
  value: string | number,
  opts: { indent?: number; valueX?: number; bold?: boolean } = {}
) {
  const indent = opts.indent ?? 60;
  const valueX = opts.valueX ?? 400;
  text(ctx, label, indent, { bold: opts.bold });
  const s =
    typeof value === "number"
      ? `¥${value.toLocaleString("ja-JP")}`
      : value;
  text(ctx, s, valueX, { bold: opts.bold });
  ctx.y -= 14;
}

function nextPageIfNeeded(ctx: PageCtx, required: number): PageCtx {
  if (ctx.y - required > 50) return ctx;
  return addPage(ctx.pdf, ctx.font, ctx.bold);
}

function fmtYen(v: number | undefined): string {
  if (v == null) return "-";
  return `¥${Math.round(v).toLocaleString("ja-JP")}`;
}

// ──────────────────────────────────────────────────────────
// Page 1: 確定申告書第一表
// ──────────────────────────────────────────────────────────

function drawIncomeReturnFirst(
  ctx: PageCtx,
  taxpayer: TaxpayerInfo,
  year: number,
  d: IncomeReturnData
) {
  const wy = yearToWareki(year);

  // タイトル
  text(ctx, `確定申告書 第一表 — ${wy.era}${wy.yy}年分`, 40, {
    size: 16,
    bold: true,
  });
  ctx.y -= 24;
  text(ctx, `申告種類: ${d.shinkoku_shurui}`, 40);
  text(ctx, `納税者: ${taxpayer.name} (${taxpayer.name_kana})`, 260);
  ctx.y -= 14;
  text(ctx, `税務署: ${taxpayer.zeimusho_nm}`, 40);
  text(
    ctx,
    `利用者識別番号: ****${taxpayer.riyosha_shikibetsu_bango.slice(-4)}`,
    260
  );
  ctx.y -= 20;

  heading(ctx, "1. 収入金額等");
  if (d.eigyo_income != null) row(ctx, "営業等", d.eigyo_income);
  if (d.nogyo_income) row(ctx, "農業", d.nogyo_income);
  if (d.fudosan_income) row(ctx, "不動産", d.fudosan_income);
  if (d.haito_income) row(ctx, "配当", d.haito_income);
  if (d.kyuyo_income) row(ctx, "給与", d.kyuyo_income);
  if (d.koteki_nenkin) row(ctx, "公的年金等", d.koteki_nenkin);
  if (d.gyomu_zatsu) row(ctx, "雑 (業務)", d.gyomu_zatsu);
  if (d.sonota_zatsu) row(ctx, "雑 (その他)", d.sonota_zatsu);
  // 総合譲渡の欄は、収入ではなく特別控除の後の所得 (申告書の書き方どおり)
  if (d.soku_jouto_tanki) row(ctx, "総合譲渡 短期 (特別控除後の所得)", d.soku_jouto_tanki);
  if (d.soku_jouto_choki) row(ctx, "総合譲渡 長期 (特別控除後の所得)", d.soku_jouto_choki);

  ctx.y -= 4;
  heading(ctx, "2. 所得金額等");
  if (d.eigyo_shotoku != null) row(ctx, "営業等所得", d.eigyo_shotoku);
  if (d.fudosan_shotoku) row(ctx, "不動産所得", d.fudosan_shotoku);
  if (d.kyuyo_shotoku) row(ctx, "給与所得", d.kyuyo_shotoku);
  if (d.koteki_nenkin_shotoku) row(ctx, "雑所得 (公的年金等)", d.koteki_nenkin_shotoku);
  if (d.zatsu_shotoku && d.zatsu_shotoku !== d.koteki_nenkin_shotoku) row(ctx, "雑所得", d.zatsu_shotoku);
  if (d.soku_jouto_ichiji) row(ctx, "総合譲渡・一時 (長期は 1/2)", d.soku_jouto_ichiji);
  if (d.goukei_shotoku != null)
    row(ctx, "合計所得金額", d.goukei_shotoku, { bold: true });

  // 行が多い年 (家族の控除・譲渡・住宅ローンなど) は、ページの下にはみ出さないよう次のページへ送る
  ctx = nextPageIfNeeded(ctx, 250);
  ctx.y -= 4;
  heading(ctx, "3. 所得から差し引かれる金額 (控除)");
  if (d.iryo_kojo) row(ctx, "医療費控除", d.iryo_kojo);
  if (d.shakaihoken_kojo) row(ctx, "社会保険料控除", d.shakaihoken_kojo);
  if (d.shokibo_kojo) row(ctx, "小規模企業共済等掛金控除", d.shokibo_kojo);
  if (d.seimei_kojo) row(ctx, "生命保険料控除", d.seimei_kojo);
  if (d.jishin_kojo) row(ctx, "地震保険料控除", d.jishin_kojo);
  if (d.kifu_kojo) row(ctx, "寄附金控除", d.kifu_kojo);
  if (d.kafu_hitori_kojo) row(ctx, d.hitorioya ? "ひとり親控除" : "寡婦控除", d.kafu_hitori_kojo);
  if (d.kinro_shogai_kojo) row(ctx, "障害者控除", d.kinro_shogai_kojo);
  if (d.haigu_kojo) row(ctx, d.haigu_tokubetsu ? "配偶者特別控除" : "配偶者控除", d.haigu_kojo);
  if (d.fuyou_kojo) row(ctx, "扶養控除", d.fuyou_kojo);
  if (d.tokutei_shinzoku_kojo) row(ctx, "特定親族特別控除", d.tokutei_shinzoku_kojo);
  row(ctx, "基礎控除", d.kiso_kojo);
  if (d.kojo_goukei != null)
    row(ctx, "控除合計", d.kojo_goukei, { bold: true });

  ctx = nextPageIfNeeded(ctx, 220);
  ctx.y -= 4;
  heading(ctx, "4. 税金の計算");
  if (d.bunri) {
    // 土地・建物を売った年: 第一表の課税される所得金額は空欄で、税額は総合課税と分離課税の合計
    row(ctx, "課税される所得金額 (分離課税がある年は書かない)", "(空欄)");
    row(ctx, "税額 (総合課税と分離課税の合計)", d.shotokuzei);
  } else {
    row(ctx, "課税される所得金額", d.kazei_shotoku);
    row(ctx, "上記に対する税額", d.shotokuzei);
  }
  if (d.jutaku_kojo) row(ctx, "住宅借入金等特別控除", d.jutaku_kojo);
  if (d.sashihiki_shotokuzei != null)
    row(ctx, "差引所得税額", d.sashihiki_shotokuzei);
  if (d.fukkou_tokubetsu != null)
    row(ctx, "復興特別所得税", d.fukkou_tokubetsu);
  if (d.shotokuzei_no_gaku != null)
    row(ctx, "所得税等の額", d.shotokuzei_no_gaku, { bold: true });
  if (d.gensen_choshu != null)
    row(ctx, "源泉徴収税額", d.gensen_choshu);
  if (d.shinkoku_nouzei != null)
    row(ctx, "申告納税額", d.shinkoku_nouzei);
  if (d.yotei_nouzei)
    row(ctx, "予定納税額 (第1期分・第2期分)", d.yotei_nouzei);
  // 第 3 期分の税額。納める税金は 0 円でも書く (予定納税額と申告納税額が同じ時)
  if (d.osameru_zeikin != null)
    row(ctx, "納める税金", d.osameru_zeikin, { bold: true });
  if (d.kanpu_zeikin)
    row(ctx, "還付される税金", d.kanpu_zeikin, { bold: true });

  ctx = nextPageIfNeeded(ctx, 140);
  ctx.y -= 4;
  heading(ctx, "5. その他");
  if (d.koteki_igai_goukei != null) row(ctx, "公的年金等以外の合計所得金額", d.koteki_igai_goukei);
  if (d.haigusha_shotoku != null) row(ctx, "配偶者の合計所得金額", d.haigusha_shotoku);
  if (d.senjusha_kyuyo) row(ctx, "専従者給与合計", d.senjusha_kyuyo);
  if (d.aoiro_tokubetsu_kojo)
    row(ctx, "青色申告特別控除額", d.aoiro_tokubetsu_kojo);
  if (d.zatsu_gensen)
    row(ctx, "雑所得等の源泉徴収税額合計", d.zatsu_gensen);
  if (d.kurikoshi_sonshitsu) row(ctx, "本年分で差し引く繰越損失額", d.kurikoshi_sonshitsu);
  if (d.shotoku_kingaku_chosei)
    row(
      ctx,
      `所得金額調整控除 (給与所得から差し引いた額${d.kyuyo_kubun ? `・区分 ${d.kyuyo_kubun}` : ""})`,
      d.shotoku_kingaku_chosei,
    );
  if (d.kurimodoshi)
    row(ctx, "前の年に繰り戻す純損失 (還付請求書は別に出す)", d.kurimodoshi);
}

// ──────────────────────────────────────────────────────────
// 第三表 (分離課税用)・第四表の分離譲渡の行
// ──────────────────────────────────────────────────────────

const SEPARATE_TERM_LABELS: Array<{ key: "short" | "long"; label: string }> = [
  { key: "short", label: "短期・一般" },
  { key: "long", label: "長期・一般" },
];

/** 土地・建物の譲渡の、区分ごとの行 (所在地・収入・必要経費・差引金額・特別控除額) */
function drawSeparateTerm(ctx: PageCtx, label: string, t: SeparateReturnTerm) {
  text(ctx, label, 60, { bold: true });
  text(ctx, fitText(ctx, `所得の生ずる場所: ${t.place?.trim() || "(入っていません)"}`, ctx.width - 190), 140);
  ctx.y -= 14;
  row(ctx, "収入金額", t.income, { indent: 80 });
  row(ctx, "必要経費 (取得費 + 譲渡費用)", t.expense, { indent: 80 });
  const netted = Math.round(t.net) !== Math.round(t.gross);
  row(ctx, netted ? `差引金額 (短期と長期を通算した後。通算する前 ${bracketedAmount(t.gross)})` : "差引金額", t.net, {
    indent: 80,
  });
  if (t.special > 0) row(ctx, "特別控除額", t.special, { indent: 80 });
}

/** 特例適用条文の行。条文が 3 つあると金額の列には収まらないので、名前のすぐ右から書く */
function drawSeparateArticles(ctx: PageCtx, b: SeparateReturnData) {
  const articles = (b.articles ?? []).map(separateArticleText).join("、");
  if (!articles) return;
  text(ctx, "特例適用条文", 60);
  text(ctx, fitText(ctx, articles, ctx.width - 200), 150);
  ctx.y -= 14;
}

function drawSeparateReturn(ctx: PageCtx, d: IncomeReturnData, b: SeparateReturnData) {
  text(ctx, "確定申告書 第三表 (分離課税用)", 40, { size: 16, bold: true });
  ctx.y -= 24;
  heading(ctx, "1. 分離課税の短期・長期譲渡所得に関する事項 (土地・建物)");
  for (const { key, label } of SEPARATE_TERM_LABELS) {
    const t = b[key];
    if (t) drawSeparateTerm(ctx, label, t);
  }
  const special = Math.round(b.short?.special ?? 0) + Math.round(b.long?.special ?? 0);
  row(ctx, "差引金額の合計額 (合計所得金額に足す額)", Math.round(b.short?.net ?? 0) + Math.round(b.long?.net ?? 0), {
    bold: true,
  });
  if (special > 0) row(ctx, "特別控除額の合計額", special, { bold: true });
  drawSeparateArticles(ctx, b);

  ctx.y -= 4;
  heading(ctx, "2. 所得金額 (差引金額 − 特別控除額)");
  if (b.short) row(ctx, "短期譲渡 一般分", Math.round(b.short.net) - Math.round(b.short.special));
  if (b.long) row(ctx, "長期譲渡 一般分", Math.round(b.long.net) - Math.round(b.long.special));

  ctx.y -= 4;
  heading(ctx, "3. 税金の計算");
  if (d.goukei_shotoku != null) row(ctx, "総合課税の合計額 (第一表の合計)", d.goukei_shotoku);
  if (d.kojo_goukei != null) row(ctx, "所得から差し引かれる金額 (第一表の控除合計)", d.kojo_goukei);
  row(ctx, "課税される所得金額: 総合課税", b.kazei_sogo);
  if (b.short) row(ctx, "課税される所得金額: 短期譲渡", b.short.kazei);
  if (b.long) row(ctx, "課税される所得金額: 長期譲渡", b.long.kazei);
  row(ctx, "税額: 総合課税", b.zei_sogo);
  if (b.short) row(ctx, "税額: 短期譲渡 (30%)", b.short.zei);
  if (b.long) row(ctx, "税額: 長期譲渡 (15%)", b.long.zei);
  row(ctx, "税額の合計 (第一表の税額に書く)", separateTaxTotal(b), { bold: true });
  ctx.y -= 6;
  text(ctx, "※ 譲渡所得の内訳書【土地・建物用】は、このファイルに入っていません (e-Tax の画面で追加します)。", 60, {
    size: 9,
    color: [0.35, 0.35, 0.35],
  });
  ctx.y -= 14;
}

// ──────────────────────────────────────────────────────────
// 第四表 (損失申告用)
// ──────────────────────────────────────────────────────────

function drawLossReturn(ctx: PageCtx, year: number, loss: LossReturnData, bunri?: SeparateReturnData) {
  text(ctx, "確定申告書 第四表 (損失申告用)", 40, { size: 16, bold: true });
  ctx.y -= 24;
  const v = lossFormAmounts(loss);
  if (bunri) {
    // 第四表を付ける年は、第三表を出さない。土地・建物の譲渡は、第四表 (一) の分離譲渡の行に書く
    heading(ctx, "分離譲渡 (土地・建物。ほかの所得とは通算しない)");
    for (const { key, label } of SEPARATE_TERM_LABELS) {
      const t = bunri[key];
      if (t) drawSeparateTerm(ctx, label, t);
    }
    const special = Math.round(bunri.short?.special ?? 0) + Math.round(bunri.long?.special ?? 0);
    if (special > 0) row(ctx, "分離課税の譲渡所得の特別控除額の合計額", special, { bold: true });
    drawSeparateArticles(ctx, bunri);
    row(ctx, "税額: 総合課税", bunri.zei_sogo);
    if (bunri.short) row(ctx, "税額: 短期譲渡 (課税される所得金額 × 30%)", bunri.short.zei);
    if (bunri.long) row(ctx, "税額: 長期譲渡 (課税される所得金額 × 15%)", bunri.long.zei);
    row(ctx, "税額の合計 (第一表の税額に書く)", separateTaxTotal(bunri), { bold: true });
    ctx.y -= 4;
  }
  if (loss.jouto) {
    heading(ctx, "1. 損失額又は所得金額 (損益の通算の前)");
    row(ctx, "経常所得 (事業・給与・公的年金等)", v.keijo, { bold: true });
    row(ctx, "総合譲渡 短期: 差引金額 (短期と長期の通算後)", loss.jouto.short_net);
    row(ctx, "総合譲渡 短期: 特別控除額", loss.jouto.short_deduction);
    row(ctx, "総合譲渡 短期: 損失額又は所得金額", v.short, { bold: true });
    row(ctx, "総合譲渡 長期: 差引金額 (短期と長期の通算後)", loss.jouto.long_net);
    row(ctx, "総合譲渡 長期: 特別控除額", loss.jouto.long_deduction);
    row(ctx, "総合譲渡 長期: 損失額又は所得金額", v.long, { bold: true });
    ctx.y -= 4;
    heading(ctx, "2. 損益の通算 (経常所得と総合譲渡)");
    row(ctx, "経常所得 (通算後)", v.keijoAfter);
    row(ctx, "総合譲渡 短期 (通算後)", v.shortAfter);
    row(ctx, "総合譲渡 長期 (通算後。黒字なら 1/2 にして合計へ)", v.longAfter);
    row(ctx, "損失額又は所得金額の合計額 (第一表の合計と同じ)", v.total, { bold: true });
  } else {
    heading(ctx, "1・2. 損失額又は所得金額 (損益の通算の後)");
    row(ctx, "経常所得 (事業・給与・公的年金等)", v.keijo, { bold: true });
  }
  ctx.y -= 4;
  heading(ctx, "3. 翌年以後に繰り越す損失額");
  row(ctx, "青色申告者の損失の金額", loss.aoiro_sonshitsu ?? 0, { bold: true });
  const carried = (loss.carried ?? []).filter((c) => c.year >= year - 3 && c.year < year && c.available > 0);
  if (carried.length > 0) {
    ctx.y -= 4;
    heading(ctx, "4. 繰越損失を差し引く計算 (青色申告の純損失)");
    for (const c of [...carried].sort((a, b) => a.year - b.year)) {
      const w = yearToWareki(c.year);
      text(ctx, `${c.year}年分 (${w.era}${w.yy}年分)`, 60, { bold: true });
      ctx.y -= 14;
      row(ctx, "前年分までに引ききれなかった損失額", c.available);
      row(ctx, "本年分で差し引く損失額", c.used);
      row(
        ctx,
        c.year === year - 3 ? "翌年分以後に繰り越す損失額 (期限切れ)" : "翌年分以後に繰り越す損失額",
        c.year === year - 3 ? 0 : c.available - c.used
      );
    }
  }
  // 繰越損失を差し引く年と、土地・建物の譲渡 (分離課税) がある年に書く
  if ((carried.length > 0 || bunri) && loss.income_after_carryforward != null) {
    if (carried.length === 0) ctx.y -= 4;
    row(ctx, "医療費控除などの計算に使う所得金額", loss.income_after_carryforward, { bold: true });
  }
}

// ──────────────────────────────────────────────────────────
// Page 2: 第二表
// ──────────────────────────────────────────────────────────

function drawIncomeReturnSecond(ctx: PageCtx, d: IncomeReturnData) {
  text(ctx, "確定申告書 第二表 — 明細", 40, { size: 16, bold: true });
  ctx.y -= 24;

  if (d.income_details && d.income_details.length > 0) {
    heading(ctx, "所得の内訳");
    text(ctx, "種類", 60, { bold: true });
    text(ctx, "支払者", 150, { bold: true });
    text(ctx, "収入", 320, { bold: true });
    text(ctx, "源泉徴収税額", 420, { bold: true });
    ctx.y -= 14;
    let totalW = 0;
    for (const it of d.income_details) {
      text(ctx, fitText(ctx, it.kind, 84), 60);
      text(ctx, fitText(ctx, it.payer_name, 162), 150);
      text(ctx, fmtYen(it.income), 320);
      text(ctx, fmtYen(it.withholding), 420);
      totalW += it.withholding;
      ctx.y -= 14;
    }
    ctx.y -= 4;
    text(ctx, "源泉徴収税額合計", 60, { bold: true });
    text(ctx, fmtYen(totalW), 420, { bold: true });
    ctx.y -= 18;
  }

  if (d.jouto_ichiji && d.jouto_ichiji.length > 0) {
    ctx = nextPageIfNeeded(ctx, 60 + d.jouto_ichiji.length * 14);
    heading(ctx, "総合課税の譲渡所得、一時所得に関する事項");
    text(ctx, "種類", 60, { bold: true });
    text(ctx, "収入金額", 200, { bold: true });
    text(ctx, "必要経費等", 310, { bold: true });
    text(ctx, "差引金額", 420, { bold: true });
    ctx.y -= 14;
    for (const r of d.jouto_ichiji) {
      text(ctx, r.kind, 60);
      text(ctx, fmtYen(r.income), 200);
      text(ctx, fmtYen(r.expense), 310);
      text(ctx, fmtYen(r.income - r.expense), 420);
      ctx.y -= 14;
    }
    ctx.y -= 4;
  }

  if (d.shakaihoken_meisai && d.shakaihoken_meisai.length > 0) {
    ctx = nextPageIfNeeded(ctx, 100);
    heading(ctx, "社会保険料の内訳");
    for (const s of d.shakaihoken_meisai) {
      row(ctx, fitText(ctx, s.kind, 330), s.amount);
    }
  }

  if (d.kifu && d.kifu.amount > 0) {
    ctx = nextPageIfNeeded(ctx, 80);
    heading(ctx, "寄附金控除に関する事項");
    row(ctx, "寄附先の名称", fitText(ctx, d.kifu.name, 350), { valueX: 200 });
    if (d.kifu.address) row(ctx, "寄附先の所在地", fitText(ctx, d.kifu.address, 350), { valueX: 200 });
    row(ctx, "寄附金", d.kifu.amount);
    if (d.furusato_kifu) row(ctx, "うち 都道府県、市区町村への寄附 (住民税の特例控除対象)", d.furusato_kifu);
  }

  if (d.honnin) {
    const marks = [
      d.honnin.kafu ? `寡婦${d.honnin.kafu_genin ? ` (${["死別", "離婚", "生死不明", "未帰還"][d.honnin.kafu_genin - 1]})` : ""}` : null,
      d.honnin.hitorioya ? "ひとり親" : null,
      d.honnin.tokubetsu_shogaisha ? "特別障害者" : d.honnin.shogaisha ? "障害者" : null,
    ].filter(Boolean);
    if (marks.length > 0) {
      ctx = nextPageIfNeeded(ctx, 50);
      heading(ctx, "本人に関する事項");
      row(ctx, "該当するもの", marks.join("・"), { valueX: 200 });
    }
  }

  if (d.haigusha) {
    ctx = nextPageIfNeeded(ctx, 74);
    heading(ctx, "配偶者");
    row(ctx, "氏名", fitText(ctx, d.haigusha.name, 340), { valueX: 200 });
    row(ctx, "生年月日", formatWareki(d.haigusha.birthday), { valueX: 200 });
    const marks = [
      d.haigusha.tokubetsu_shogaisha ? "特別障害者" : d.haigusha.shogaisha ? "障害者" : null,
      d.haigusha.douikyo ? "同一生計 (控除は受けない)" : null,
    ].filter(Boolean);
    if (marks.length > 0) row(ctx, "該当するもの", marks.join("・"), { valueX: 200 });
    if (d.haigusha.mynumber)
      row(ctx, "個人番号", `****${d.haigusha.mynumber.slice(-4)}`, { valueX: 200 });
  }

  if (d.fuyo_shinzoku && d.fuyo_shinzoku.length > 0) {
    ctx = nextPageIfNeeded(ctx, 40 + d.fuyo_shinzoku.length * 14);
    heading(ctx, "扶養親族");
    text(ctx, "氏名", 60, { bold: true });
    text(ctx, "続柄", 220, { bold: true });
    text(ctx, "生年月日", 280, { bold: true });
    text(ctx, "該当するもの", 390, { bold: true });
    ctx.y -= 14;
    for (const f of d.fuyo_shinzoku) {
      text(ctx, fitText(ctx, f.name, 152), 60);
      text(ctx, fitText(ctx, f.zokugara, 52), 220);
      text(ctx, formatWareki(f.birthday), 280);
      const marks = [
        f.under16 ? "16歳未満" : null,
        f.tokutei_shinzoku_man ? `特定親族 ${f.tokutei_shinzoku_man}万円` : null,
        f.tokubetsu_shogaisha ? "特別障害者" : f.shogaisha ? "障害者" : null,
      ].filter(Boolean);
      text(ctx, fitText(ctx, marks.join("・"), 160), 390);
      ctx.y -= 14;
    }
  }

  if (d.senjusha && d.senjusha.length > 0) {
    ctx = nextPageIfNeeded(ctx, 40 + d.senjusha.length * 14);
    heading(ctx, "事業専従者");
    text(ctx, "氏名", 60, { bold: true });
    text(ctx, "続柄", 180, { bold: true });
    text(ctx, "給与額", 360, { bold: true });
    ctx.y -= 14;
    for (const s of d.senjusha) {
      text(ctx, fitText(ctx, s.name, 112), 60);
      text(ctx, fitText(ctx, s.zokugara, 170), 180);
      text(ctx, fmtYen(s.kyuyo), 360);
      ctx.y -= 14;
    }
  }
}

// ──────────────────────────────────────────────────────────
// Page 3+: 青色申告決算書
// ──────────────────────────────────────────────────────────

function drawBlueReturn(ctx: PageCtx, year: number, b: BlueReturnData) {
  const wy = yearToWareki(year);
  text(ctx, `青色申告決算書 — ${wy.era}${wy.yy}年分`, 40, {
    size: 16,
    bold: true,
  });
  ctx.y -= 24;

  heading(ctx, "損益計算書");
  row(ctx, "売上 (収入) 金額", b.uriage, { bold: true });
  if (b.kishu_tanaoroshi)
    row(ctx, "期首商品棚卸高", b.kishu_tanaoroshi);
  row(ctx, "仕入金額", b.shiire);
  if (b.kimatsu_tanaoroshi)
    row(ctx, "期末商品棚卸高", b.kimatsu_tanaoroshi);

  const expenseFields: Array<[string, number | undefined]> = [
    ["租税公課", b.sozeikoka],
    ["荷造運賃", b.nitsukuriunchin],
    ["水道光熱費", b.suidokonetsu],
    ["旅費交通費", b.ryohikotsu],
    ["通信費", b.tsushin],
    ["広告宣伝費", b.kokoku],
    ["接待交際費", b.settai],
    ["損害保険料", b.songai_hoken],
    ["修繕費", b.shuzen],
    ["消耗品費", b.shomohin],
    ["減価償却費", b.genka_shokyaku],
    ["福利厚生費", b.fukuri_kosei],
    ["給料賃金", b.kyuryo_chinkin],
    ["外注工賃", b.gaichu_kochin],
    ["利子割引料", b.rishi_waribiki],
    ["地代家賃", b.chidai_yachin],
    ["貸倒金", b.kashidaore],
    ["雑費", b.zappi],
  ];

  ctx.y -= 4;
  text(ctx, "— 経費内訳 —", 50);
  ctx.y -= 14;
  let expenseTotal = 0;
  for (const [label, val] of expenseFields) {
    if (val && val > 0) {
      row(ctx, label, val);
      expenseTotal += val;
      ctx = nextPageIfNeeded(ctx, 20);
    }
  }
  row(ctx, "経費合計", expenseTotal, { bold: true });

  if (b.senjusha_kyuyo)
    row(ctx, "専従者給与", b.senjusha_kyuyo);
  if (b.aoiro_tokubetsu_kojo)
    row(ctx, "青色申告特別控除", b.aoiro_tokubetsu_kojo, { bold: true });

  // 月別売上仕入
  if (b.monthly && b.monthly.length === 12) {
    ctx = nextPageIfNeeded(ctx, 300);
    ctx.y -= 10;
    heading(ctx, "月別売上・仕入");
    text(ctx, "月", 60, { bold: true });
    text(ctx, "売上", 150, { bold: true });
    text(ctx, "仕入", 320, { bold: true });
    ctx.y -= 14;
    let tI = 0;
    let tC = 0;
    for (let i = 0; i < 12; i++) {
      const m = b.monthly[i];
      text(ctx, `${i + 1}月`, 60);
      text(ctx, fmtYen(m.income), 150);
      text(ctx, fmtYen(m.cost), 320);
      tI += m.income || 0;
      tC += m.cost || 0;
      ctx.y -= 14;
    }
    if (b.kaji_shohi)
      row(ctx, "家事消費等", b.kaji_shohi);
    if (b.zatsu_shunyu)
      row(ctx, "雑収入", b.zatsu_shunyu);
    text(ctx, "計", 60, { bold: true });
    text(ctx, fmtYen(tI + (b.kaji_shohi || 0) + (b.zatsu_shunyu || 0)), 150, {
      bold: true,
    });
    text(ctx, fmtYen(tC), 320, { bold: true });
    ctx.y -= 14;
  }

  // 貸借対照表
  if (b.bs) {
    ctx = nextPageIfNeeded(ctx, 500);
    ctx.y -= 10;
    heading(ctx, "貸借対照表 (" + (b.bs.kimatsu_date || `${year}-12-31`) + ")");
    text(ctx, "科目", 50, { bold: true });
    text(ctx, "期首", 260, { bold: true });
    text(ctx, "期末", 420, { bold: true });
    ctx.y -= 14;
    const bs = b.bs;
    // 決算書 4 ページ目と同じ並び。専用の欄が無い科目 (追加科目) は、資産・負債それぞれの最後に科目名で出す
    const bsRows: Array<[string, number | undefined, number | undefined]> = [
      ["現金", bs.genkin_kishu, bs.genkin_kimatsu],
      ["当座預金", bs.toza_kishu, bs.toza_kimatsu],
      ["定期預金", bs.teiki_kishu, bs.teiki_kimatsu],
      ["その他の預金", bs.sonota_yokin_kishu, bs.sonota_yokin_kimatsu],
      ["受取手形", bs.uketori_tegata_kishu, bs.uketori_tegata_kimatsu],
      ["売掛金", bs.urikake_kishu, bs.urikake_kimatsu],
      ["有価証券", bs.yuka_shoken_kishu, bs.yuka_shoken_kimatsu],
      ["棚卸資産", bs.tanaoroshi_kishu, bs.tanaoroshi_kimatsu],
      ["前払金", bs.maebarai_kishu, bs.maebarai_kimatsu],
      ["貸付金", bs.kashitsuke_kishu, bs.kashitsuke_kimatsu],
      ["建物", bs.tatemono_kishu, bs.tatemono_kimatsu],
      ["建物附属設備", bs.tatemono_fuzoku_kishu, bs.tatemono_fuzoku_kimatsu],
      ["機械装置", bs.kikai_kishu, bs.kikai_kimatsu],
      ["車両運搬具", bs.sharyo_kishu, bs.sharyo_kimatsu],
      ["工具・器具・備品", bs.kogu_kishu, bs.kogu_kimatsu],
      ["土地", bs.tochi_kishu, bs.tochi_kimatsu],
      ...(bs.extra_assets ?? []).map((r): [string, number | undefined, number | undefined] => [r.name, r.kishu, r.kimatsu]),
      ["事業主貸", undefined, bs.jigyonushi_kashi_kimatsu],
    ];
    for (const [lbl, ki, km] of bsRows) {
      if (ki || km) {
        text(ctx, fitText(ctx, lbl, 200), 50);
        text(ctx, fmtYen(ki), 260);
        text(ctx, fmtYen(km), 420);
        ctx.y -= 14;
      }
    }
    if (bs.shisan_goukei_kishu || bs.shisan_goukei_kimatsu) {
      text(ctx, "資産合計", 50, { bold: true });
      text(ctx, fmtYen(bs.shisan_goukei_kishu), 260, { bold: true });
      text(ctx, fmtYen(bs.shisan_goukei_kimatsu), 420, { bold: true });
      ctx.y -= 18;
    }
    // 負債・資本
    ctx = nextPageIfNeeded(ctx, 260);
    const fusaiRows: Array<[string, number | undefined, number | undefined]> = [
      ["支払手形", bs.shiharai_tegata_kishu, bs.shiharai_tegata_kimatsu],
      ["買掛金", bs.kaikake_kishu, bs.kaikake_kimatsu],
      ["借入金", bs.kariirekin_kishu, bs.kariirekin_kimatsu],
      ["未払金", bs.miharaikin_kishu, bs.miharaikin_kimatsu],
      ["前受金", bs.maeuke_kishu, bs.maeuke_kimatsu],
      ["預り金", bs.azukari_kishu, bs.azukari_kimatsu],
      ...(bs.extra_liabilities ?? []).map((r): [string, number | undefined, number | undefined] => [
        r.name,
        r.kishu,
        r.kimatsu,
      ]),
      ["貸倒引当金", bs.kashidaore_hikiate_kishu, bs.kashidaore_hikiate_kimatsu],
      ["事業主借", undefined, bs.jigyonushi_kari_kimatsu],
      ["元入金", bs.motoire_kishu, bs.motoire_kimatsu],
      ["青色申告特別控除前の所得金額", undefined, bs.aoiro_mae_shotoku_kimatsu],
    ];
    for (const [lbl, ki, km] of fusaiRows) {
      if (ki || km) {
        text(ctx, fitText(ctx, lbl, 200), 50);
        text(ctx, fmtYen(ki), 260);
        text(ctx, fmtYen(km), 420);
        ctx.y -= 14;
      }
    }
    if (bs.fusai_goukei_kishu || bs.fusai_goukei_kimatsu) {
      text(ctx, "負債・資本合計", 50, { bold: true });
      text(ctx, fmtYen(bs.fusai_goukei_kishu), 260, { bold: true });
      text(ctx, fmtYen(bs.fusai_goukei_kimatsu), 420, { bold: true });
      ctx.y -= 14;
    }
  }

  // 減価償却
  if (b.depreciation && b.depreciation.length > 0) {
    ctx = nextPageIfNeeded(ctx, 200);
    ctx.y -= 10;
    heading(ctx, "減価償却明細");
    for (const a of b.depreciation) {
      ctx = nextPageIfNeeded(ctx, 80);
      text(ctx, fitText(ctx, a.name, 500, { bold: true }), 50, { bold: true });
      ctx.y -= 14;
      row(ctx, "取得年月", a.acquired);
      row(ctx, "取得価額", a.acquired_price);
      row(ctx, "償却方法 / 耐用年数", `${a.method} / ${a.useful_years}年`);
      row(ctx, "本年分償却費", a.depreciation_year);
      row(ctx, "本年分必要経費算入額", a.expense_amount);
      row(ctx, "未償却残高", a.book_value_kimatsu);
      ctx.y -= 6;
    }
  }
}

// ──────────────────────────────────────────────────────────
// 公開 API
// ──────────────────────────────────────────────────────────

export interface EtaxPdfInput {
  taxpayer: TaxpayerInfo;
  year: number;
  income: IncomeReturnData;
  blue?: BlueReturnData;
}

/**
 * 確定申告 (+青色決算書) の内容確認用PDFを生成。Uint8Array を返す。
 */
export async function buildEtaxConfirmationPdf(
  input: EtaxPdfInput
): Promise<Uint8Array> {
  const pdf = await PDFDocument.create();
  const { regular: font, bold } = await embedJapaneseFonts(pdf);

  // Page 1: 第一表
  let ctx = addPage(pdf, font, bold);
  drawIncomeReturnFirst(ctx, input.taxpayer, input.year, input.income);

  // Page 2: 第二表
  ctx = addPage(pdf, font, bold);
  drawIncomeReturnSecond(ctx, input.income);

  // 第四表 (損失申告用): 純損失の年・前の年の損失を差し引く年
  const withLossForm = needsLossForm(input.income.sonshitsu);
  // 第三表 (分離課税用): 土地・建物を売った年。第四表を付ける年は出さない
  if (input.income.bunri && !withLossForm) {
    ctx = addPage(pdf, font, bold);
    drawSeparateReturn(ctx, input.income, input.income.bunri);
  }
  if (withLossForm) {
    ctx = addPage(pdf, font, bold);
    drawLossReturn(ctx, input.year, input.income.sonshitsu!, input.income.bunri);
  }

  // Page 3+: 青色申告決算書
  if (input.blue) {
    ctx = addPage(pdf, font, bold);
    drawBlueReturn(ctx, input.year, input.blue);
  }

  return pdf.save();
}
