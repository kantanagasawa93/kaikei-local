/**
 * 確定申告書 (KOA020) 第一表・第二表 - 令和7年分 (v23.0) の帳票を作る。
 *
 * スキーマ: specs/etax/e-tax19/19XMLスキーマ/shotoku/KOA020-023.xsd
 *
 * KOA020 は XTX のルートではなく、所得税の手続き (RKO0010) の中の帳票。このファイルは帳票の要素だけを返す。
 *
 * XSD の決まり (以前の出力が合っていなかった点):
 *   - 年分・申告の種類・税務署・氏名などは、IT 部への参照 (IDREF) で書く。値を直接は書かない
 *   - 金額は、帳票の区画ごとの入れ物の中に入れる (例: 営業等の収入 ABB00030 は ABB00010 > ABB00020 の中)
 *   - 「第 3 期分の税額」ABB00740 は入れ物で、金額は ABB00750 (納める税金) / ABB00760 (還付される税金) に入れる
 *   - ○ を付ける欄 (障害者・年調・16 歳未満など) は区分の要素 (<kubun_CD>1</kubun_CD>)
 *   - 年月日・個人番号は、general の名前空間の子に分ける (parts.ts)
 *   - 第二表の繰り返しは、1 枚あたりの行数が決まっている (所得の内訳 4 / 専従者 2 / 社会保険料 3 / 親族 4)。
 *     超える分は次葉 (KOA020-2 をもう 1 つ) に回す
 */

import type { EtaxContext, WarekiDate } from "./types";
import { EMBEDDED_FORM_VERSIONS } from "./codes";
import { type XmlNode, el, elc, ref } from "./xml-builder";
import { itRef } from "./it-section";
import { chunk, etaxText, formAttrs, genYymmdd, group, isValidWareki, kojinBango, kubun, yen } from "./parts";

// ──────────────────────────────────────────────────────────
// 第二表 用のサブ構造
// ──────────────────────────────────────────────────────────

/**
 * 所得の内訳 (ABD00010 繰り返し)。給与所得者は支払者ごと、
 * 雑所得 (業務・その他) も支払者ごとに明細行を作る。
 */
export interface IncomeBreakdownItem {
  kind: string; // 所得の種類 (例: "給与", "雑(業務)", "配当")。10 文字まで
  shumoku?: string; // 種目 (例: "給料", "賞与", "報酬")。10 文字まで
  payer_name: string; // 支払者の名称
  payer_identifier?: string; // 法人番号または所在地 (100 文字まで)
  income: number; // 収入金額
  withholding: number; // 源泉徴収税額
}

/**
 * 社会保険料の内訳 (ABH00120 繰り返し)
 */
export interface ShakaiHokenMeisai {
  kind: string; // "国民健康保険", "国民年金", "国民年金基金" など (10 文字まで)
  amount: number; // 支払保険料額
  excl_yearend_adjust?: number; // うち年末調整等以外
}

/**
 * 配偶者情報 (ABY00010)
 */
export interface HaigushaInfo {
  name: string;
  mynumber?: string; // 個人番号 12桁
  birthday: WarekiDate;
  shogaisha?: boolean; // 障 (ABY00060)
  tokubetsu_shogaisha?: boolean; // 特障 (ABY00070)
  kokugai_kyoju?: boolean; // 国外居住 (ABY00090)
  nencho?: boolean; // 年末調整済 (ABY00100)
  douikyo?: boolean; // 住民税 同一生計 (ABY00120)
  bekkyo?: boolean; // 住民税 別居 (ABY00130)
}

/**
 * 扶養親族 (ABY00150 繰り返し)
 *
 * 「特定扶養親族 (19〜22 歳)」「老人扶養親族」に当たるかを書く欄は、申告書に無い (生年月日から決まる)。
 */
export interface FuyoShinzokuInfo {
  name: string;
  mynumber?: string;
  zokugara: string; // 続柄 (5 文字まで)
  birthday: WarekiDate;
  shogaisha?: boolean; // 障 (ABY00210)
  tokubetsu_shogaisha?: boolean; // 特障 (ABY00220)
  /**
   * 国外居住の区分 (ABY00235)。XSD と項目の仕様書は「1〜5 の数字」としか定めていない。
   * 数字の意味は、確定申告の手引きの「国外居住」欄の説明に従って利用者が決める (アプリからは入れていない)。
   */
  kokugai_kubun?: 1 | 2 | 3 | 4 | 5;
  nencho?: boolean; // 年調 (ABY00250)
  /**
   * 「特親」欄 (ABY00253) = この親族についての特定親族特別控除の額 (万円単位・0〜63)。
   * 根拠: e-Tax 仕様書 (所得税 留意事項) の検算「ABB00548 ≦ Σ (ABY00253 × 10,000)」。○ を付ける欄ではない。
   */
  tokutei_shinzoku_man?: number;
  under16?: boolean; // 16歳未満 (ABY00270)
  bekkyo_roshin?: boolean; // 別居 (ABY00280)
  /**
   * 同居の老人扶養親族 (70 歳以上かつ同居) かどうか。申告書に対応する欄が無いので XTX には出ない
   * (控除額を計算する側の参考)。
   */
  rojin_fuyo_dokyo?: boolean;
}

/**
 * 事業専従者 (ABE00010 繰り返し)
 */
export interface SenjushaInfo {
  name: string;
  mynumber?: string;
  zokugara: string;
  birthday: WarekiDate;
  jiyu_jokyo?: string; // 従事月数・程度・仕事の内容 (40 文字まで)
  kyuyo: number; // 専従者給与(控除)額
}

/**
 * 確定申告書の入力データ (金額は円単位整数)。
 *
 * 作るのは確定申告 (申告の種類 = 確定) だけ。修正申告・分離課税・損失申告の欄は出していない。
 */
export interface IncomeReturnData {
  /** 青色 → 第一表「種類」の青色に ○ (ABA00240)。白色は何も付けない */
  shinkoku_shurui: "青色" | "白色";

  // 収入金額等 (第一表 ア〜サ)。利子は「収入金額等」に欄が無い
  eigyo_income?: number;
  nogyo_income?: number;
  fudosan_income?: number;
  haito_income?: number;
  kyuyo_income?: number;
  koteki_nenkin?: number;
  gyomu_zatsu?: number;
  sonota_zatsu?: number;
  soku_jouto_tanki?: number;
  soku_jouto_choki?: number;
  ichiji?: number;

  // 所得金額等 (第一表 ①〜⑫)
  eigyo_shotoku?: number;
  nogyo_shotoku?: number;
  fudosan_shotoku?: number;
  rishi_shotoku?: number;
  haito_shotoku?: number;
  kyuyo_shotoku?: number;
  /** 雑所得の計 (⑩ = 公的年金等 + 業務 + その他)。内訳の欄 (⑦〜⑨) は出していない */
  zatsu_shotoku?: number;
  soku_jouto_ichiji?: number;
  goukei_shotoku?: number;

  // 所得から差し引かれる金額 (第一表 ⑬〜㉚)
  zason_kojo?: number;
  iryo_kojo?: number;
  shakaihoken_kojo?: number;
  shokibo_kojo?: number;
  seimei_kojo?: number;
  jishin_kojo?: number;
  kifu_kojo?: number;
  kafu_hitori_kojo?: number;
  kinro_shogai_kojo?: number;
  haigu_kojo?: number;
  fuyou_kojo?: number;
  /** 特定親族特別控除の額 (ABB00548) */
  tokutei_shinzoku_kojo?: number;
  kiso_kojo: number;
  /** 所得控除の合計 (㉚)。省くと、出した控除の合計を入れる */
  kojo_goukei?: number;

  // 税金の計算
  kazei_shotoku: number;
  shotokuzei: number;
  haito_zeigaku_kojo?: number;
  jutaku_kojo?: number;
  /** 差引所得税額。省くと「税額 − 配当控除 − 住宅借入金等特別控除」(赤字は 0) を入れる */
  sashihiki_shotokuzei?: number;
  /** 再差引所得税額 (基準所得税額)。省くと差引所得税額と同じ (災害減免額を扱っていないため) */
  saisashihiki_shotokuzei?: number;
  fukkou_tokubetsu?: number;
  shotokuzei_no_gaku?: number;
  gensen_choshu?: number;
  /** 申告納税額 (ABB00720)。還付の時はマイナス */
  shinkoku_nouzei?: number;
  /** 予定納税額 (第 1 期分 + 第 2 期分) (ABB00730) */
  yotei_nouzei?: number;
  /** 第 3 期分の税額: 納める税金 (ABB00750) */
  osameru_zeikin?: number;
  /** 第 3 期分の税額: 還付される税金 (ABB00760)。正の数で持つ */
  kanpu_zeikin?: number;

  // その他
  senjusha_kyuyo?: number;
  aoiro_tokubetsu_kojo?: number;
  zatsu_gensen?: number;

  /**
   * 還付先の口座。**まだ XTX に出していない** (IT 部の KANPU_KINYUKIKAN と ABB00950 が要る。入力する画面も無い)。
   */
  kanpu_ginko?: string;
  kanpu_shiten?: string;
  kanpu_yokin_shubetsu?: "普通" | "当座" | "納税準備";
  kanpu_koza_bango?: string;

  // ──── 第二表 ────
  /** 所得の内訳 (ABD): 給与/雑所得の源泉徴収明細 */
  income_details?: IncomeBreakdownItem[];
  /** 社会保険料の内訳 (ABH00110/00120) */
  shakaihoken_meisai?: ShakaiHokenMeisai[];
  /** 配偶者情報 (ABY00010) */
  haigusha?: HaigushaInfo;
  /** 扶養親族 (ABY00150 繰り返し) */
  fuyo_shinzoku?: FuyoShinzokuInfo[];
  /** 事業専従者 (ABE00010 繰り返し) */
  senjusha?: SenjushaInfo[];
}

/** 第二表 1 枚あたりの行数 (XSD の繰り返し回数) */
const ROWS_PER_PAGE = { incomeDetails: 4, senjusha: 2, shakaihoken: 3, fuyo: 4 } as const;

const sum = (...values: Array<number | undefined>): number =>
  values.reduce<number>((a, v) => a + (v ?? 0), 0);

/**
 * 第 3 期分の税額 (納める税金 / 還付される税金) を、申告納税額と予定納税額から求める。
 *
 * 根拠 (KOA020 項目の仕様書):
 *   ABB00750 納める税金     = ABB00720 − ABB00730。黒字の時だけ・百円未満切捨て
 *   ABB00760 還付される税金 = 同じ式。赤字の時だけ・絶対値
 */
export function settleThirdPeriod(
  shinkokuNouzei: number,
  yoteiNouzei: number
): { osameru_zeikin?: number; kanpu_zeikin?: number } {
  const diff = Math.round(shinkokuNouzei) - Math.round(yoteiNouzei);
  if (diff < 0) return { kanpu_zeikin: -diff };
  return { osameru_zeikin: Math.floor(diff / 100) * 100 };
}

// ──────────────────────────────────────────────────────────
// 第一表
// ──────────────────────────────────────────────────────────

function buildKOA020_1(ctx: EtaxContext, d: IncomeReturnData): XmlNode {
  // 申告書見出し部。年分・申告の種類は IT 部の NENBUN・SHINKOKU_KBN を指す
  const header = elc("ABA00000", [
    ref("ABA00010", "NENBUN"),
    ref("ABA00020", "SHINKOKU_KBN"),
    ref("ABA00030", "ZEIMUSHO"),
    itRef(ctx, "ABA00040", "TEISYUTSU_DAY"),
    elc("ABA00050", [
      elc("ABA00060", [itRef(ctx, "ABA00080", "NOZEISHA_ZIP"), ref("ABA00090", "NOZEISHA_ADR")]),
      itRef(ctx, "ABA00130", "NOZEISHA_NM_KN"),
      ref("ABA00140", "NOZEISHA_NM"),
      itRef(ctx, "ABA00160", "SHOKUGYO"),
      itRef(ctx, "ABA00170", "NOZEISHA_YAGO"),
      itRef(ctx, "ABA00200", "BIRTHDAY"),
      itRef(ctx, "ABA00220", "NOZEISHA_TEL"),
      // 種類: 青色区分 (1 = 該当)
      d.shinkoku_shurui === "青色" ? elc("ABA00230", [kubun("ABA00240", 1)]) : null,
    ]),
  ]);

  // 収入金額等
  const shunyu = group("ABB00010", [
    group("ABB00020", [yen("ABB00030", d.eigyo_income), yen("ABB00040", d.nogyo_income)]),
    yen("ABB00050", d.fudosan_income),
    yen("ABB00070", d.haito_income),
    yen("ABB00080", d.kyuyo_income),
    group("ABB00090", [
      yen("ABB00100", d.koteki_nenkin),
      yen("ABB00105", d.gyomu_zatsu),
      yen("ABB00110", d.sonota_zatsu),
    ]),
    group("ABB00120", [yen("ABB00130", d.soku_jouto_tanki), yen("ABB00180", d.soku_jouto_choki)]),
    yen("ABB00230", d.ichiji),
  ]);

  // 所得金額等
  const shotoku = group("ABB00270", [
    group("ABB00280", [yen("ABB00300", d.eigyo_shotoku), yen("ABB00320", d.nogyo_shotoku)]),
    yen("ABB00340", d.fudosan_shotoku),
    yen("ABB00350", d.rishi_shotoku),
    yen("ABB00360", d.haito_shotoku),
    yen("ABB00370", d.kyuyo_shotoku),
    group("ABB01050", [yen("ABB01130", d.zatsu_shotoku)]),
    yen("ABB00400", d.soku_jouto_ichiji),
    yen("ABB00410", d.goukei_shotoku),
  ]);

  // 所得から差し引かれる金額。
  // ABB00555「(13) から (25) までの計」と ABB00560「合計」は、項目の仕様書の計算式どおりに求める:
  //   ABB00555 = ABB00450 + 460 + 470 + 480 + 500 + 510 + 520 + 540 + 548 + 550
  //   ABB00560 = ABB00430 + ABB00440 + ABB00490 + ABB00555
  const kojoShokei = sum(
    d.shakaihoken_kojo,
    d.shokibo_kojo,
    d.seimei_kojo,
    d.jishin_kojo,
    d.kafu_hitori_kojo,
    d.kinro_shogai_kojo,
    d.haigu_kojo,
    d.fuyou_kojo,
    d.tokutei_shinzoku_kojo,
    d.kiso_kojo
  );
  const kojoGoukei = d.kojo_goukei ?? sum(d.zason_kojo, d.iryo_kojo, d.kifu_kojo, kojoShokei);
  const kojo = group("ABB00420", [
    yen("ABB00430", d.zason_kojo),
    yen("ABB00440", d.iryo_kojo),
    yen("ABB00450", d.shakaihoken_kojo),
    yen("ABB00460", d.shokibo_kojo),
    yen("ABB00470", d.seimei_kojo),
    yen("ABB00480", d.jishin_kojo),
    yen("ABB00490", d.kifu_kojo),
    yen("ABB00500", d.kafu_hitori_kojo),
    yen("ABB00510", d.kinro_shogai_kojo),
    yen("ABB00520", d.haigu_kojo),
    yen("ABB00540", d.fuyou_kojo),
    group("ABB00542", [yen("ABB00548", d.tokutei_shinzoku_kojo)]),
    yen("ABB00550", d.kiso_kojo),
    yen("ABB00555", kojoShokei),
    yen("ABB00560", kojoGoukei),
  ]);

  // 税金の計算。差引所得税額・再差引所得税額は、項目の仕様書の計算式どおり:
  //   ABB00670 差引所得税額   = ABB00590 − 配当控除 − (その他の税額控除) − 住宅借入金等特別控除 … (赤字は 0)
  //   ABB01010 再差引所得税額 = ABB00670 − 災害減免額 (赤字は 0)
  // (復興特別所得税額 ABB01020 は ABB01010 × 2.1% なので、ABB01010 が空だと辻褄が合わない)
  const sashihiki =
    d.sashihiki_shotokuzei ?? Math.max(0, d.shotokuzei - (d.haito_zeigaku_kojo ?? 0) - (d.jutaku_kojo ?? 0));
  const saisashihiki = d.saisashihiki_shotokuzei ?? sashihiki;
  const zeikin = group("ABB00570", [
    yen("ABB00580", d.kazei_shotoku),
    yen("ABB00590", d.shotokuzei),
    yen("ABB00600", d.haito_zeigaku_kojo),
    yen("ABB00650", d.jutaku_kojo),
    yen("ABB00670", sashihiki),
    yen("ABB01010", saisashihiki),
    yen("ABB01020", d.fukkou_tokubetsu),
    yen("ABB01030", d.shotokuzei_no_gaku),
    yen("ABB00710", d.gensen_choshu),
    yen("ABB00720", d.shinkoku_nouzei),
    yen("ABB00730", d.yotei_nouzei),
    // 第 3 期分の税額 (入れ物)。納める税金か、還付される税金のどちらか
    group("ABB00740", [yen("ABB00750", d.osameru_zeikin), yen("ABB00760", d.kanpu_zeikin)]),
  ]);

  // その他
  const sonota = group("ABB00770", [
    yen("ABB00790", d.senjusha_kyuyo),
    yen("ABB00800", d.aoiro_tokubetsu_kojo),
    yen("ABB00810", d.zatsu_gensen),
  ]);

  const body = group("ABB00000", [shunyu, shotoku, kojo, zeikin, sonota]);
  return elc("KOA020-1", [header, body], { page: 1 });
}

// ──────────────────────────────────────────────────────────
// 第二表
// ──────────────────────────────────────────────────────────

/** 文字の要素。空なら出さない */
function text(tag: string, value: string | undefined, maxLength?: number): XmlNode | undefined {
  const v = etaxText(value, maxLength);
  return v ? el(tag, v) : undefined;
}

/** 生年月日 (gen:yymmdd)。範囲の外なら出さない */
function birthday(tag: string, w: WarekiDate): XmlNode | undefined {
  return isValidWareki(w) ? elc(tag, genYymmdd(w)) : undefined;
}

/** ○ を付ける欄 (区分 1 = 該当)。付けない時は出さない */
function mark(tag: string, on: boolean | undefined): XmlNode | undefined {
  return on ? kubun(tag, 1) : undefined;
}

/**
 * 所得の内訳 (ABD00000)。
 *
 * 1 枚に 4 行まで。行が多い時は次葉に回し、初葉には「次葉合計」(ABD00062) を書く。
 * 合計 (ABD00070) は項目の仕様書の式どおり「その葉の源泉徴収税額の計 + 次葉合計」。
 * 初葉の合計は全体の源泉徴収税額になり、第一表の源泉徴収税額 (ABB00710) と一致する (e-Tax が照合する)。
 */
function buildABD(rows: IncomeBreakdownItem[], laterPages: IncomeBreakdownItem[][]): XmlNode | undefined {
  if (rows.length === 0 && laterPages.length === 0) return undefined;
  const withholdingOf = (items: IncomeBreakdownItem[]) => items.reduce((a, r) => a + Math.round(r.withholding), 0);
  const later = laterPages.reduce((a, p) => a + withholdingOf(p), 0);
  return elc("ABD00000", [
    ...rows.map((item) =>
      elc("ABD00010", [
        text("ABD00020", item.kind, 10),
        text("ABD00025", item.shumoku, 10),
        text("ABD00030", item.payer_identifier, 100),
        text("ABD00040", item.payer_name),
        yen("ABD00050", item.income),
        yen("ABD00060", item.withholding),
      ])
    ),
    laterPages.length > 0 ? elc("ABD00062", [el("ABD00064", "次葉合計"), yen("ABD00066", later)!]) : null,
    yen("ABD00070", withholdingOf(rows) + later)!,
  ]);
}

/** 事業専従者 (ABE00000)。1 枚に 2 人まで */
function buildABE(rows: SenjushaInfo[]): XmlNode | undefined {
  if (rows.length === 0) return undefined;
  return elc(
    "ABE00000",
    rows.map((s) =>
      elc("ABE00010", [
        text("ABE00020", s.name),
        kojinBango("ABE00025", s.mynumber),
        birthday("ABE00030", s.birthday),
        text("ABE00040", s.zokugara, 5),
        text("ABE00060", s.jiyu_jokyo, 40),
        yen("ABE00070", s.kyuyo),
      ])
    )
  );
}

/** 明細 (ABH00000) のうち、社会保険料控除の内訳 (ABH00110)。1 枚に 3 行まで */
function buildABH(rows: ShakaiHokenMeisai[]): XmlNode | undefined {
  if (rows.length === 0) return undefined;
  return elc("ABH00000", [
    elc(
      "ABH00110",
      rows.map((item) =>
        elc("ABH00120", [
          text("ABH00130", item.kind, 10),
          yen("ABH00140", item.amount),
          yen("ABH00580", item.excl_yearend_adjust),
        ])
      )
    ),
  ]);
}

/** 配偶者や親族に関する事項 (ABY00000)。配偶者は初葉だけ・親族は 1 枚に 4 人まで */
function buildABY(haigusha: HaigushaInfo | undefined, fuyo: FuyoShinzokuInfo[]): XmlNode | undefined {
  const children: XmlNode[] = [];

  if (haigusha) {
    const h = haigusha;
    children.push(
      elc("ABY00010", [
        text("ABY00020", h.name),
        kojinBango("ABY00030", h.mynumber),
        birthday("ABY00040", h.birthday),
        group("ABY00050", [mark("ABY00060", h.shogaisha), mark("ABY00070", h.tokubetsu_shogaisha)]),
        group("ABY00080", [mark("ABY00090", h.kokugai_kyoju), mark("ABY00100", h.nencho)]),
        group("ABY00110", [mark("ABY00120", h.douikyo), mark("ABY00130", h.bekkyo)]),
      ])
    );
  }

  for (const f of fuyo) {
    const kokugai =
      f.kokugai_kubun !== undefined && Number.isInteger(f.kokugai_kubun) && f.kokugai_kubun >= 1 && f.kokugai_kubun <= 5
        ? el("ABY00235", f.kokugai_kubun)
        : undefined;
    const tokushin =
      f.tokutei_shinzoku_man !== undefined &&
      Number.isInteger(f.tokutei_shinzoku_man) &&
      f.tokutei_shinzoku_man >= 0 &&
      f.tokutei_shinzoku_man <= 63
        ? el("ABY00253", f.tokutei_shinzoku_man)
        : undefined;
    children.push(
      elc("ABY00150", [
        text("ABY00160", f.name),
        kojinBango("ABY00170", f.mynumber),
        text("ABY00180", f.zokugara, 5),
        birthday("ABY00190", f.birthday),
        group("ABY00200", [mark("ABY00210", f.shogaisha), mark("ABY00220", f.tokubetsu_shogaisha)]),
        group("ABY00230", [kokugai, mark("ABY00250", f.nencho)]),
        tokushin,
        group("ABY00260", [mark("ABY00270", f.under16), mark("ABY00280", f.bekkyo_roshin)]),
      ])
    );
  }

  return children.length > 0 ? elc("ABY00000", children) : undefined;
}

/** 第二表 (初葉 + 行が収まらない時の次葉) */
function buildKOA020_2(ctx: EtaxContext, d: IncomeReturnData): XmlNode[] {
  const detailPages = chunk(d.income_details ?? [], ROWS_PER_PAGE.incomeDetails);
  const senjushaPages = chunk(d.senjusha ?? [], ROWS_PER_PAGE.senjusha);
  const shahoPages = chunk(d.shakaihoken_meisai ?? [], ROWS_PER_PAGE.shakaihoken);
  const fuyoPages = chunk(d.fuyo_shinzoku ?? [], ROWS_PER_PAGE.fuyo);
  const pageCount = Math.max(1, detailPages.length, senjushaPages.length, shahoPages.length, fuyoPages.length);

  const pages: XmlNode[] = [];
  for (let i = 0; i < pageCount; i++) {
    // 申告書見出し部 (どの葉にも書く)
    const header = elc("ABC00000", [
      ref("ABC00010", "NENBUN"),
      ref("ABC00015", "SHINKOKU_KBN"),
      elc("ABC00020", [
        ref("ABC00040", "NOZEISHA_ADR"),
        itRef(ctx, "ABC00050", "NOZEISHA_YAGO"),
        itRef(ctx, "ABC00060", "NOZEISHA_NM_KN"),
        ref("ABC00070", "NOZEISHA_NM"),
      ]),
    ]);
    pages.push(
      elc(
        "KOA020-2",
        [
          header,
          buildABD(detailPages[i] ?? [], i === 0 ? detailPages.slice(1) : []),
          buildABE(senjushaPages[i] ?? []),
          buildABH(shahoPages[i] ?? []),
          buildABY(i === 0 ? d.haigusha : undefined, fuyoPages[i] ?? []),
        ],
        { page: i + 1 }
      )
    );
  }
  return pages;
}

/**
 * KOA020 (申告書) の帳票を返す。RKO0010 (所得税の申告) の XTX に入れる。
 */
export function buildKOA020Part(ctx: EtaxContext, data: IncomeReturnData): XmlNode {
  return elc(
    "KOA020",
    [buildKOA020_1(ctx, data), ...buildKOA020_2(ctx, data)],
    formAttrs(ctx, EMBEDDED_FORM_VERSIONS.KOA020, "KOA020")
  );
}
