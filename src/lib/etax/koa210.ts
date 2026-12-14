/**
 * 青色申告決算書 (一般用) KOA210 - 令和7年分 (v11.0) 帳票個別部分。
 *
 * スキーマ: specs/etax/e-tax19/19XMLスキーマ/shotoku/KOA210-011.xsd
 *
 * 4ページ構成:
 *   KOA210-1: 表紙 + 損益計算書
 *   KOA210-2: 月別売上 + 給料内訳等
 *   KOA210-3: 減価償却 等
 *   KOA210-4: 貸借対照表
 *
 * XTX 全体ではなく、RKO0010 手続内の帳票個別部分として出現する。
 *
 * XSD の決まり (以前の出力が合っていなかった点):
 *   - 年分 (AMA00000)・提出年月日 (AME00000) は、その要素自体が IT 部への参照 (子を持たない)
 *   - 納税者等部 (AMB00000) は v11.0 でタグの割り当てが変わっている。住所 (AMB00010)・事業所所在地 (AMB00050)・
 *     電話番号 (AMB00070 / AMB00080) は参照ではなく値を直接書く。氏名は AMB00020 の中、業種名は AMB00090、屋号は AMB00100
 *   - 事業期間 (AMF00030 / AMF00040) は月日だけ (gen:mmdd)
 *   - 専従者給与・貸倒引当金の繰入額 (AMF00450) は「各種引当金・準備金等」(AMF00400) の中
 *   - 償却率は AMF01680 の中の AMF01690 に、小数 3 桁までで書く
 *   - 減価償却費の明細は 1 枚に 7 行まで。超える分は次葉 (KOA210-3 をもう 1 つ) に回す
 */

import type { EtaxContext } from "./types";
import { EMBEDDED_FORM_VERSIONS, isoToWareki, yearMonthToWareki } from "./codes";
import { type XmlNode, el, elc, ref } from "./xml-builder";
import { itRef } from "./it-section";
import { chunk, etaxText, formAttrs, genMmdd, genTel, genYymm, genYymmdd, group, isValidWareki, yen } from "./parts";

export interface MonthlyAmount {
  income?: number;
  cost?: number;
}

export interface BlueReturnData {
  jigyo_kikan_jiko_from: string;
  jigyo_kikan_itaru_to: string;

  uriage: number;
  kishu_tanaoroshi?: number;
  shiire: number;
  kimatsu_tanaoroshi?: number;

  sozeikoka?: number;
  nitsukuriunchin?: number;
  suidokonetsu?: number;
  ryohikotsu?: number;
  tsushin?: number;
  kokoku?: number;
  settai?: number;
  songai_hoken?: number;
  shuzen?: number;
  shomohin?: number;
  genka_shokyaku?: number;
  fukuri_kosei?: number;
  kyuryo_chinkin?: number;
  gaichu_kochin?: number;
  rishi_waribiki?: number;
  chidai_yachin?: number;
  kashidaore?: number;
  zappi?: number;

  senjusha_kyuyo?: number;
  kashidaore_hikiate_kuriire?: number;

  aoiro_tokubetsu_kojo?: number;

  monthly?: MonthlyAmount[];
  kaji_shohi?: number;
  zatsu_shunyu?: number;

  /**
   * 貸借対照表の明細。期首 (事業年度の1/1) / 期末 (12/31) の値をそれぞれ保持。
   * 金額欄は円単位整数。空値はゼロ扱い。
   */
  bs?: BalanceSheetData;

  /**
   * 減価償却費の明細 (AMF01600 繰り返し)
   */
  depreciation?: DepreciationItem[];
}

/**
 * 減価償却資産 1 件分。
 */
export interface DepreciationItem {
  /** 資産名称 (例: "ノートPC (MacBook Pro)") */
  name: string;
  /** 面積又は数量 (例: "1台") */
  quantity?: string;
  /** 取得年月 ISO (YYYY-MM) */
  acquired: string;
  /** 取得価額 */
  acquired_price: number;
  /** 償却の基礎になる金額 */
  depreciation_base: number;
  /** 償却方法 ("定額" / "定率" など) */
  method: string;
  /** 耐用年数 */
  useful_years: number;
  /** 償却率 */
  rate: number;
  /** 本年中の償却期間 (月数) */
  months: number;
  /** 本年分の普通償却費 */
  depreciation_year: number;
  /** 事業専用割合 (%) */
  business_use_ratio: number;
  /** 本年分の必要経費算入額 */
  expense_amount: number;
  /** 未償却残高 (期末) */
  book_value_kimatsu: number;
  /** 摘要 */
  note?: string;
}

/**
 * 貸借対照表データ。勘定科目のうち主要なものを網羅する。
 * 追加科目は未対応 (必要になれば BalanceSheetData を拡張)。
 */
/**
 * 貸借対照表の「追加科目」の行 (決算書の空欄に書く科目)。決算書に専用の欄が無い科目
 * (未収入金・仮払金・ソフトウェア・未払消費税など) を、科目名と期首・期末の金額で書く。
 * 科目名は 10 文字まで (XSD)。資産・負債それぞれ 7 行まで
 */
export interface BalanceSheetExtraRow {
  name: string;
  kishu?: number;
  kimatsu?: number;
}

/** 貸借対照表の追加科目の行数の上限 (資産の部・負債の部それぞれ。XSD の maxOccurs) */
export const BS_EXTRA_ROWS_MAX = 7;

export interface BalanceSheetData {
  /** 期末年月日 (ISO) */
  kimatsu_date?: string;

  /** 資産の部の追加科目 (AMG00025。7 行まで) */
  extra_assets?: BalanceSheetExtraRow[];
  /** 負債・資本の部の追加科目 (AMG00465「追加科目１」= 預り金の下の空欄。7 行まで) */
  extra_liabilities?: BalanceSheetExtraRow[];

  // 資産の部
  genkin_kishu?: number;
  genkin_kimatsu?: number;
  toza_kishu?: number;
  toza_kimatsu?: number;
  teiki_kishu?: number;
  teiki_kimatsu?: number;
  sonota_yokin_kishu?: number;
  sonota_yokin_kimatsu?: number;
  uketori_tegata_kishu?: number;
  uketori_tegata_kimatsu?: number;
  urikake_kishu?: number;
  urikake_kimatsu?: number;
  yuka_shoken_kishu?: number;
  yuka_shoken_kimatsu?: number;
  tanaoroshi_kishu?: number;
  tanaoroshi_kimatsu?: number;
  maebarai_kishu?: number;
  maebarai_kimatsu?: number;
  kashitsuke_kishu?: number;
  kashitsuke_kimatsu?: number;
  tatemono_kishu?: number;
  tatemono_kimatsu?: number;
  tatemono_fuzoku_kishu?: number;
  tatemono_fuzoku_kimatsu?: number;
  kikai_kishu?: number;
  kikai_kimatsu?: number;
  sharyo_kishu?: number;
  sharyo_kimatsu?: number;
  kogu_kishu?: number;
  kogu_kimatsu?: number;
  tochi_kishu?: number;
  tochi_kimatsu?: number;
  /** 事業主貸 (期末のみ) */
  jigyonushi_kashi_kimatsu?: number;
  /** 資産合計 */
  shisan_goukei_kishu?: number;
  shisan_goukei_kimatsu?: number;

  // 負債・資本の部
  shiharai_tegata_kishu?: number;
  shiharai_tegata_kimatsu?: number;
  kaikake_kishu?: number;
  kaikake_kimatsu?: number;
  kariirekin_kishu?: number;
  kariirekin_kimatsu?: number;
  miharaikin_kishu?: number;
  miharaikin_kimatsu?: number;
  maeuke_kishu?: number;
  maeuke_kimatsu?: number;
  azukari_kishu?: number;
  azukari_kimatsu?: number;
  kashidaore_hikiate_kishu?: number;
  kashidaore_hikiate_kimatsu?: number;
  /** 元入金 */
  motoire_kishu?: number;
  motoire_kimatsu?: number;
  /** 事業主借 (期末のみ) */
  jigyonushi_kari_kimatsu?: number;
  /** 青色申告特別控除前の所得金額 (期末のみ) */
  aoiro_mae_shotoku_kimatsu?: number;
  /** 負債・資本合計 */
  fusai_goukei_kishu?: number;
  fusai_goukei_kimatsu?: number;
}

/** 損益計算書の、計算で決まる欄 */
export interface BlueProfitLoss {
  /** 小計 (期首棚卸高 + 仕入金額) AMF00140 */
  genka_shokei: number;
  /** 差引原価 AMF00160 */
  sashihiki_genka: number;
  /** 差引金額 (売上 − 差引原価) AMF00170 */
  sashihiki_kingaku: number;
  /** 経費の計 AMF00380 */
  keihi_kei: number;
  /** 差引金額 (経費を引いた後) AMF00390 */
  sashihiki_after: number;
  /** 繰入額等の計 (専従者給与 + 貸倒引当金) AMF00490 */
  kuriire_kei: number;
  /** 青色申告特別控除前の所得金額 AMF00500 */
  aoiro_mae: number;
  /** 青色申告特別控除額 AMF00510 (控除前の所得金額を上限にした後) */
  aoiro_kojo: number;
  /** 所得金額 AMF00530 */
  shotoku: number;
}

const EXPENSE_TAGS: Array<[string, keyof BlueReturnData]> = [
  ["AMF00190", "sozeikoka"],
  ["AMF00200", "nitsukuriunchin"],
  ["AMF00210", "suidokonetsu"],
  ["AMF00220", "ryohikotsu"],
  ["AMF00230", "tsushin"],
  ["AMF00240", "kokoku"],
  ["AMF00250", "settai"],
  ["AMF00260", "songai_hoken"],
  ["AMF00270", "shuzen"],
  ["AMF00280", "shomohin"],
  ["AMF00290", "genka_shokyaku"],
  ["AMF00300", "fukuri_kosei"],
  ["AMF00310", "kyuryo_chinkin"],
  ["AMF00320", "gaichu_kochin"],
  ["AMF00330", "rishi_waribiki"],
  ["AMF00340", "chidai_yachin"],
  ["AMF00350", "kashidaore"],
  ["AMF00370", "zappi"],
];

const round = (n: number | undefined | null): number => Math.round(Number(n) || 0);

/**
 * 損益計算書の小計・差引・所得金額を、項目の仕様書の計算式どおりに求める。
 *
 *   AMF00140 = AMF00120 + AMF00130 / AMF00160 = AMF00140 − AMF00150 / AMF00170 = AMF00100 − AMF00160
 *   AMF00380 = 経費の合計 / AMF00390 = AMF00170 − AMF00380
 *   AMF00490 = AMF00460 + AMF00470 / AMF00500 = AMF00390 − AMF00490 (繰戻額は扱っていない)
 *   AMF00530 = AMF00500 − AMF00510
 *
 * 青色申告特別控除額 (AMF00510) は、控除前の所得金額 (AMF00500) を上限にする。決算書の ㊹ 欄は ㊸ が限度で、
 * 赤字・少額の黒字の年に満額を引くと、所得金額がマイナスになり、申告書 第一表の営業等の所得 (ABB00300) と
 * 合わなくなる (e-Tax は ABB00300 = AMF00530 を照合する)。
 */
export function computeBlueProfitLoss(d: BlueReturnData): BlueProfitLoss {
  const genka_shokei = round(d.kishu_tanaoroshi) + round(d.shiire);
  const sashihiki_genka = genka_shokei - round(d.kimatsu_tanaoroshi);
  const sashihiki_kingaku = round(d.uriage) - sashihiki_genka;
  const keihi_kei = EXPENSE_TAGS.reduce((a, [, key]) => a + round(d[key] as number | undefined), 0);
  const sashihiki_after = sashihiki_kingaku - keihi_kei;
  const kuriire_kei = round(d.senjusha_kyuyo) + round(d.kashidaore_hikiate_kuriire);
  const aoiro_mae = sashihiki_after - kuriire_kei;
  const aoiro_kojo = Math.min(Math.max(0, round(d.aoiro_tokubetsu_kojo)), Math.max(0, aoiro_mae));
  return {
    genka_shokei,
    sashihiki_genka,
    sashihiki_kingaku,
    keihi_kei,
    sashihiki_after,
    kuriire_kei,
    aoiro_mae,
    aoiro_kojo,
    shotoku: aoiro_mae - aoiro_kojo,
  };
}

/** ISO の日付 (YYYY-MM-DD) → 月日 (gen:mmdd)。読めなければ undefined */
function mmddOf(tag: string, iso: string | undefined): XmlNode | undefined {
  const [, m, d] = (iso ?? "").split("-").map((v) => parseInt(v, 10));
  if (!(m >= 1 && m <= 12 && d >= 1 && d <= 31)) return undefined;
  return elc(tag, genMmdd(m, d));
}

/** 文字の要素。空なら出さない */
function text(tag: string, value: string | undefined, maxLength?: number): XmlNode | undefined {
  const v = etaxText(value, maxLength);
  return v ? el(tag, v) : undefined;
}

function buildPage1(ctx: EtaxContext, d: BlueReturnData): XmlNode {
  const t = ctx.taxpayer;
  const pl = computeBlueProfitLoss(d);

  const jitakuTel = genTel(t.phone);
  const jigyoshoTel = genTel(t.jigyosho_phone);
  const nozeisha = elc("AMB00000", [
    text("AMB00010", t.address),
    elc("AMB00020", [itRef(ctx, "AMB00030", "NOZEISHA_NM_KN"), ref("AMB00040", "NOZEISHA_NM")]),
    text("AMB00050", t.jigyosho_address),
    group("AMB00060", [
      jitakuTel ? elc("AMB00070", jitakuTel) : undefined,
      jigyoshoTel ? elc("AMB00080", jigyoshoTel) : undefined,
    ]),
    itRef(ctx, "AMB00090", "SHOKUGYO"),
    itRef(ctx, "AMB00100", "NOZEISHA_YAGO"),
  ]);

  const keihi = elc("AMF00180", [
    ...EXPENSE_TAGS.map(([tag, key]) => yen(tag, d[key] as number | undefined)),
    yen("AMF00380", pl.keihi_kei)!,
  ]);

  const kuriire =
    d.senjusha_kyuyo || d.kashidaore_hikiate_kuriire
      ? elc("AMF00400", [
          elc("AMF00450", [
            d.senjusha_kyuyo ? yen("AMF00460", d.senjusha_kyuyo) : undefined,
            d.kashidaore_hikiate_kuriire ? yen("AMF00470", d.kashidaore_hikiate_kuriire) : undefined,
            yen("AMF00490", pl.kuriire_kei)!,
          ]),
        ])
      : undefined;

  const kingaku = elc("AMF00090", [
    yen("AMF00100", d.uriage)!,
    elc("AMF00110", [
      yen("AMF00120", d.kishu_tanaoroshi),
      yen("AMF00130", d.shiire),
      yen("AMF00140", pl.genka_shokei),
      yen("AMF00150", d.kimatsu_tanaoroshi),
      yen("AMF00160", pl.sashihiki_genka),
    ]),
    yen("AMF00170", pl.sashihiki_kingaku)!,
    keihi,
    yen("AMF00390", pl.sashihiki_after)!,
    kuriire,
    yen("AMF00500", pl.aoiro_mae)!,
    pl.aoiro_kojo > 0 ? yen("AMF00510", pl.aoiro_kojo) : undefined,
    yen("AMF00530", pl.shotoku)!,
  ]);

  return elc(
    "KOA210-1",
    [
      ref("AMA00000", "NENBUN"),
      nozeisha,
      itRef(ctx, "AME00000", "TEISYUTSU_DAY"),
      elc("AMF00000", [
        elc("AMF00010", [
          group("AMF00020", [
            mmddOf("AMF00030", d.jigyo_kikan_jiko_from),
            mmddOf("AMF00040", d.jigyo_kikan_itaru_to),
          ]),
          kingaku,
        ]),
      ]),
    ],
    { page: 1 }
  );
}

/** 月別の売上・仕入のタグ (入れ物 / 売上 / 仕入) — 1 月〜12 月 */
const MONTH_TAGS: Array<[string, string, string]> = [
  ["AMF00590", "AMF00600", "AMF00610"],
  ["AMF00620", "AMF00630", "AMF00640"],
  ["AMF00650", "AMF00660", "AMF00670"],
  ["AMF00680", "AMF00690", "AMF00700"],
  ["AMF00710", "AMF00720", "AMF00730"],
  ["AMF00740", "AMF00750", "AMF00760"],
  ["AMF00770", "AMF00780", "AMF00790"],
  ["AMF00800", "AMF00810", "AMF00820"],
  ["AMF00830", "AMF00840", "AMF00850"],
  ["AMF00860", "AMF00870", "AMF00880"],
  ["AMF00890", "AMF00900", "AMF00910"],
  ["AMF00920", "AMF00930", "AMF00940"],
];

function buildPage2(ctx: EtaxContext, d: BlueReturnData): XmlNode {
  // 2 ページ目の右上にも「年分」「氏名」の欄がある (IT 部を参照)
  const children: Array<XmlNode | undefined> = [
    ref("AMF00538", "NENBUN"),
    elc("AMF00540", [itRef(ctx, "AMF00550", "NOZEISHA_NM_KN"), ref("AMF00560", "NOZEISHA_NM")]),
  ];

  if (d.monthly && d.monthly.length === 12) {
    const months = d.monthly.map((m, i) => {
      const [wrapTag, incomeTag, costTag] = MONTH_TAGS[i];
      return group(wrapTag, [yen(incomeTag, m.income), yen(costTag, m.cost)]);
    });
    // 計 (AMF00980 = 月別の売上の計 + 家事消費等 + 雑収入 / AMF00990 = 月別の仕入の計)
    const totalIncome = d.monthly.reduce((a, m) => a + round(m.income), 0) + round(d.kaji_shohi) + round(d.zatsu_shunyu);
    const totalCost = d.monthly.reduce((a, m) => a + round(m.cost), 0);
    children.push(
      elc("AMF00580", [
        ...months,
        d.kaji_shohi ? yen("AMF00950", d.kaji_shohi) : undefined,
        d.zatsu_shunyu ? yen("AMF00960", d.zatsu_shunyu) : undefined,
        elc("AMF00970", [yen("AMF00980", totalIncome)!, yen("AMF00990", totalCost)!]),
      ])
    );
  }

  return elc("KOA210-2", children, { page: 1 });
}

/** 減価償却費の明細: 1 枚あたりの行数 (XSD の繰り返し回数) */
const DEPRECIATION_ROWS_PER_PAGE = 7;

/** 小数を、決められた桁数までの文字にする (末尾の 0 は付けない) */
function decimal(value: number, digits: number): string {
  const f = 10 ** digits;
  return String(Math.round(value * f) / f);
}

function depreciationRow(item: DepreciationItem): XmlNode {
  // 取得年月 (gen:yymm)。XSD が受け付ける元号は昭和・平成・令和だけ。元号は年ではなく年月で決める (2019 年 4 月は平成 31 年)
  const [y, m] = item.acquired.split("-").map((v) => parseInt(v, 10));
  const acquired = y && m >= 1 && m <= 12 ? { ...yearMonthToWareki(y, m), mm: m } : null;
  const acquiredOk = acquired && ["昭和", "平成", "令和"].includes(acquired.era) && acquired.yy >= 1 && acquired.yy <= 99;

  const usefulYears = Math.round(item.useful_years);
  const months = Math.round(item.months);
  const ratio = item.business_use_ratio;

  return elc("AMF01600", [
    text("AMF01610", item.name, 16),
    text("AMF01620", item.quantity, 13),
    acquiredOk ? elc("AMF01630", genYymm(acquired)) : undefined,
    yen("AMF01640", item.acquired_price),
    yen("AMF01650", item.depreciation_base),
    text("AMF01660", item.method, 10),
    // 耐用年数は 2〜100 の整数だけが書ける (一括償却資産など、範囲の外は空欄にする)
    usefulYears >= 2 && usefulYears <= 100 ? el("AMF01670", usefulYears) : undefined,
    // 償却率は小数 3 桁まで (書式 Z.ZZZ)
    Number.isFinite(item.rate) && item.rate > 0 && item.rate < 10
      ? elc("AMF01680", [el("AMF01690", decimal(item.rate, 3))])
      : undefined,
    months >= 1 && months <= 12 ? el("AMF01720", months) : undefined,
    yen("AMF01730", item.depreciation_year),
    // 割増 (特別) 償却は扱っていないので、償却費合計 = 普通償却費
    yen("AMF01750", item.depreciation_year),
    // 事業専用割合は % で、小数 2 桁まで (書式 ZZZ.ZZ)
    Number.isFinite(ratio) && ratio >= 0 && ratio <= 100 ? el("AMF01760", decimal(ratio, 2)) : undefined,
    yen("AMF01770", item.expense_amount),
    yen("AMF01780", item.book_value_kimatsu),
    text("AMF01790", item.note, 15),
  ]);
}

/**
 * KOA210-3 (3 ページ目): 減価償却費の計算。
 *
 * 1 枚に 7 行まで。行が多い時は次葉に回し、初葉には「次葉合計」(AMF01791) を書く。
 * 計 (AMF01800) は項目の仕様書の式どおり「その葉の明細の計 + 次葉合計」なので、初葉の計が全体の合計になる
 * (損益計算書の減価償却費と見比べるのは、初葉の「必要経費算入額の計」)。
 */
function buildPage3(d: BlueReturnData): XmlNode[] {
  const pages = chunk(d.depreciation ?? [], DEPRECIATION_ROWS_PER_PAGE);
  if (pages.length === 0) return [elc("KOA210-3", [], { page: 1 })];

  const totalsOf = (items: DepreciationItem[]) => ({
    normal: items.reduce((a, r) => a + round(r.depreciation_year), 0),
    expense: items.reduce((a, r) => a + round(r.expense_amount), 0),
    book: items.reduce((a, r) => a + round(r.book_value_kimatsu), 0),
  });

  return pages.map((rows, i) => {
    const own = totalsOf(rows);
    const later = i === 0 && pages.length > 1 ? totalsOf(pages.slice(1).flat()) : null;
    const carried = later ?? { normal: 0, expense: 0, book: 0 };
    return elc(
      "KOA210-3",
      [
        elc("AMF01590", [
          ...rows.map(depreciationRow),
          later
            ? elc("AMF01791", [
                el("AMF01792", "次葉合計"),
                yen("AMF01793", later.normal)!,
                yen("AMF01795", later.normal)!,
                yen("AMF01796", later.expense)!,
                yen("AMF01797", later.book)!,
              ])
            : undefined,
          elc("AMF01800", [
            yen("AMF01810", own.normal + carried.normal)!,
            yen("AMF01830", own.normal + carried.normal)!,
            yen("AMF01840", own.expense + carried.expense)!,
            yen("AMF01850", own.book + carried.book)!,
          ]),
        ]),
      ],
      { page: i + 1 }
    );
  });
}

/** 貸借対照表の科目: [期首のタグ, 期末のタグ, BalanceSheetData のキーの頭] */
const ASSET_TAGS: Array<[string, string, string]> = [
  ["AMG00060", "AMG00260", "genkin"],
  ["AMG00070", "AMG00270", "toza"],
  ["AMG00080", "AMG00280", "teiki"],
  ["AMG00090", "AMG00290", "sonota_yokin"],
  ["AMG00100", "AMG00300", "uketori_tegata"],
  ["AMG00110", "AMG00310", "urikake"],
  ["AMG00120", "AMG00320", "yuka_shoken"],
  ["AMG00130", "AMG00330", "tanaoroshi"],
  ["AMG00140", "AMG00340", "maebarai"],
  ["AMG00150", "AMG00350", "kashitsuke"],
  ["AMG00160", "AMG00360", "tatemono"],
  ["AMG00170", "AMG00370", "tatemono_fuzoku"],
  ["AMG00180", "AMG00380", "kikai"],
  ["AMG00190", "AMG00390", "sharyo"],
  ["AMG00200", "AMG00400", "kogu"],
  ["AMG00210", "AMG00410", "tochi"],
];
const LIABILITY_TAGS: Array<[string, string, string]> = [
  ["AMG00510", "AMG00640", "shiharai_tegata"],
  ["AMG00520", "AMG00650", "kaikake"],
  ["AMG00530", "AMG00660", "kariirekin"],
  ["AMG00540", "AMG00670", "miharaikin"],
  ["AMG00550", "AMG00680", "maeuke"],
  ["AMG00560", "AMG00690", "azukari"],
  ["AMG00580", "AMG00710", "kashidaore_hikiate"],
];

/**
 * KOA210-4 (4 ページ目): 貸借対照表 (AMG00000)。
 *
 *   資産 期首: AMG00050 月日、AMG00060〜AMG00210 (科目)、AMG00230 合計
 *   資産 期末: AMG00250 月日、AMG00260〜AMG00410 (科目)、AMG00430 事業主貸、AMG00440 合計
 *   負債 期首: AMG00500 月日、AMG00510〜AMG00580 (科目)、AMG00600 元入金、AMG00610 合計
 *   負債 期末: AMG00630 月日、AMG00640〜AMG00710 (科目)、AMG00730 事業主借、AMG00740 元入金、
 *              AMG00750 青色申告特別控除前の所得金額、AMG00760 合計
 *   追加科目 (専用の欄が無い科目): 資産 AMG00025 (科目名 AMG00030・期首 AMG00220・期末 AMG00420)、
 *              負債 AMG00460 > AMG00465 (科目名 AMG00470・期首 AMG00570・期末 AMG00700)
 */
function buildPage4(d: BlueReturnData): XmlNode {
  if (!d.bs) return elc("KOA210-4", [], { page: 1 });
  const bs = d.bs;
  const amount = (key: string): number | undefined => (bs as Record<string, number | string | undefined>)[key] as
    | number
    | undefined;

  // 期末年月日 (gen:yymmdd)。期首・期末の月日は、事業期間から
  const kimatsuIso = bs.kimatsu_date || d.jigyo_kikan_itaru_to;
  const kimatsu = kimatsuIso ? isoToWareki(kimatsuIso) : null;
  const kishuDay = (tag: string) => mmddOf(tag, d.jigyo_kikan_jiko_from);
  const kimatsuDay = (tag: string) => mmddOf(tag, kimatsuIso);

  // 追加科目 (専用の欄が無い科目) の行。科目名は 10 文字まで
  const extraRow = (tag: string, nameTag: string, kishuTag: string, kimatsuTag: string, r: BalanceSheetExtraRow) =>
    group(tag, [text(nameTag, r.name, 10), yen(kishuTag, r.kishu), yen(kimatsuTag, r.kimatsu)]);
  const extraAssets = (bs.extra_assets ?? [])
    .slice(0, BS_EXTRA_ROWS_MAX)
    .map((r) => extraRow("AMG00025", "AMG00030", "AMG00220", "AMG00420", r));
  const extraLiabilities = (bs.extra_liabilities ?? [])
    .slice(0, BS_EXTRA_ROWS_MAX)
    .map((r) => extraRow("AMG00465", "AMG00470", "AMG00570", "AMG00700", r));

  const shisan = group("AMG00020", [
    ...extraAssets,
    group("AMG00040", [
      kishuDay("AMG00050"),
      ...ASSET_TAGS.map(([kishuTag, , key]) => yen(kishuTag, amount(`${key}_kishu`))),
      yen("AMG00230", bs.shisan_goukei_kishu),
    ]),
    group("AMG00240", [
      kimatsuDay("AMG00250"),
      ...ASSET_TAGS.map(([, kimatsuTag, key]) => yen(kimatsuTag, amount(`${key}_kimatsu`))),
      yen("AMG00430", bs.jigyonushi_kashi_kimatsu),
      yen("AMG00440", bs.shisan_goukei_kimatsu),
    ]),
  ]);

  const fusai = group("AMG00450", [
    group("AMG00460", extraLiabilities),
    group("AMG00490", [
      kishuDay("AMG00500"),
      ...LIABILITY_TAGS.map(([kishuTag, , key]) => yen(kishuTag, amount(`${key}_kishu`))),
      yen("AMG00600", bs.motoire_kishu),
      yen("AMG00610", bs.fusai_goukei_kishu),
    ]),
    group("AMG00620", [
      kimatsuDay("AMG00630"),
      ...LIABILITY_TAGS.map(([, kimatsuTag, key]) => yen(kimatsuTag, amount(`${key}_kimatsu`))),
      yen("AMG00730", bs.jigyonushi_kari_kimatsu),
      yen("AMG00740", bs.motoire_kimatsu),
      yen("AMG00750", bs.aoiro_mae_shotoku_kimatsu),
      yen("AMG00760", bs.fusai_goukei_kimatsu),
    ]),
  ]);

  // 期末年月日の元号は、XSD では平成・令和だけ
  const kimatsuOk = isValidWareki(kimatsu) && (kimatsu.era === "平成" || kimatsu.era === "令和");
  const body = group("AMG00000", [kimatsuOk ? elc("AMG00010", genYymmdd(kimatsu)) : undefined, shisan, fusai]);
  return elc("KOA210-4", [body], { page: 1 });
}

/**
 * KOA210 (青色申告決算書) の帳票を返す。RKO0010 (所得税の申告) の XTX に入れる。
 */
export function buildKOA210Part(ctx: EtaxContext, data: BlueReturnData): XmlNode {
  return elc(
    "KOA210",
    [buildPage1(ctx, data), buildPage2(ctx, data), ...buildPage3(data), buildPage4(data)],
    formAttrs(ctx, EMBEDDED_FORM_VERSIONS.KOA210, "KOA210")
  );
}
