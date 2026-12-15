/**
 * 確定申告書 (KOA020) 第一表・第二表・第三表 (分離課税用)・第四表 (損失申告用) - 令和7年分 (v23.0) の帳票を作る。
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
 *   - 第三表 (KOA020-3) は、土地・建物の譲渡 (分離課税の短期・長期の一般分) だけを書く。第三表を付ける年は、
 *     第一表の「課税される所得金額」(㉛) を空欄にして、「税額」(㉜) に第三表の (94) を書く (国税庁「譲渡所得の申告のしかた」)
 *   - 第四表を付ける年は、第三表を出さない (損失申告用の手引き)。土地・建物の譲渡は、第四表 (一) の「分離譲渡」の行に書く
 *   - 第四表は (一) が KOA020-4、(二) が KOA020-5。申告の種類は第一表と同じ「確定」(損失申告の区分コードは無い)
 *   - 第一表の「区分」の欄 (給与・寡婦/ひとり親・配偶者・特定親族の人数) は、数字をそのまま書く (kubun_CD で包まない)。
 *     第二表の ○ を付ける欄 (寡婦・ひとり親・障害者・調整など) は区分の要素 (1 = 該当)
 */

import type { EtaxContext, WarekiDate } from "./types";
import { EMBEDDED_FORM_VERSIONS } from "./codes";
import { type XmlNode, el, elc, ref } from "./xml-builder";
import { itRef } from "./it-section";
import { refundAccountRef } from "./refund-account";
import {
  chunk,
  etaxText,
  formAttrs,
  genYymmdd,
  genYyOfYear,
  group,
  isValidWareki,
  kojinBango,
  kubun,
  yen,
} from "./parts";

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
  /** その他「調整」(ABY00133): 所得金額調整控除の対象になる特別障害者の配偶者で、配偶者控除を受けない時 */
  chosei?: boolean;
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
   * その他「調整」(ABY00283): 所得金額調整控除の対象になるだけで、扶養控除は受けない親族。
   * e-Tax の検算は、この印のある親族を扶養控除・特定親族特別控除の計算から外す
   */
  chosei?: boolean;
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
 * 作るのは確定申告 (申告の種類 = 確定) だけ。修正申告・分離課税の欄は出していない。
 * 損失申告用 (第四表) は、純損失の年・前の年の損失を差し引く年に、経常所得 (事業・給与・公的年金等) の分だけ出す。
 */
export interface IncomeReturnData {
  /** 青色 → 第一表「種類」の青色に ○ (ABA00240)。白色は何も付けない */
  shinkoku_shurui: "青色" | "白色";

  // 収入金額等 (第一表 ア〜サ)。利子は「収入金額等」に欄が無い
  eigyo_income?: number;
  nogyo_income?: number;
  fudosan_income?: number;
  haito_income?: number;
  /**
   * 給与の「区分」(ABB00075) = 所得金額調整控除を受ける時の区分:
   * 1 子ども・特別障害者等 / 2 給与と年金の両方 / 3 どちらも (確定申告の手引き)
   */
  kyuyo_kubun?: 1 | 2 | 3;
  kyuyo_income?: number;
  koteki_nenkin?: number;
  gyomu_zatsu?: number;
  sonota_zatsu?: number;
  /**
   * 総合譲渡の短期 (ケ)・長期 (コ)。**収入ではなく、特別控除の後の所得の額** (第一表の ⑪ = ケ + (コ + サ) × 1/2)。
   * 経常所得の赤字を差し引く年は、差し引いた後の額 (国税庁「損益の通算の計算書」の「申告書への転記」)
   */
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
  /** 雑所得のうち公的年金等 (⑦ ABB01060) */
  koteki_nenkin_shotoku?: number;
  /** 雑所得の計 (⑩ = 公的年金等 + 業務 + その他)。業務・その他の欄 (⑧・⑨) は出していない */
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
  /** 寡婦控除・ひとり親控除の額 (ABB00500) */
  kafu_hitori_kojo?: number;
  /** ひとり親控除を受ける (寡婦、ひとり親控除の区分 ABB00495 = 1)。寡婦控除の時は付けない */
  hitorioya?: boolean;
  kinro_shogai_kojo?: number;
  haigu_kojo?: number;
  /** 配偶者特別控除を受ける (配偶者(特別)控除の区分 1 ABB00515 = 1)。配偶者控除の時は付けない */
  haigu_tokubetsu?: boolean;
  fuyou_kojo?: number;
  /** 特定親族特別控除の額 (ABB00548) */
  tokutei_shinzoku_kojo?: number;
  /** 特定親族特別控除を受ける親族の人数 (ABB00546) */
  tokutei_shinzoku_ninzu?: number;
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
  /** 公的年金等以外の合計所得金額 (ABB00775)。公的年金等の収入がある年だけ */
  koteki_igai_goukei?: number;
  /** 配偶者の合計所得金額 (ABB00780)。配偶者控除・配偶者特別控除を受ける年だけ */
  haigusha_shotoku?: number;
  senjusha_kyuyo?: number;
  aoiro_tokubetsu_kojo?: number;
  /** 雑所得・一時所得等の源泉徴収税額の合計額 (ABB00810。公的年金等の源泉徴収税額) */
  zatsu_gensen?: number;
  /** 本年分で差し引く繰越損失額 (ABB00830) */
  kurikoshi_sonshitsu?: number;
  /**
   * 所得金額調整控除の額 (給与所得から差し引いた額)。**金額は XTX に書かない** (給与所得の欄はこれを引いた後の額)。
   * 受けたことは、第一表の給与の「区分」(kyuyo_kubun) に書く
   */
  shotoku_kingaku_chosei?: number;

  /**
   * 純損失のうち、前の年に繰り戻して還付を受ける額。**XTX には書かない** (繰戻し還付請求書は別の手続き)。
   * 第四表の「翌年以後に繰り越す損失額」は、これを除いた額
   */
  kurimodoshi?: number;

  /** 第四表 (損失申告用)。純損失の年・前の年の損失を差し引く年だけ */
  sonshitsu?: LossReturnData;

  /**
   * 土地・建物の譲渡 (分離課税)。益がある年だけ。第三表に書く (第四表を付ける年は、第四表 (一) の分離譲渡の行に書く)。
   * これがある年は、kazei_shotoku (第一表の ㉛) を書かず、shotokuzei (㉜) は総合課税と分離課税の税額の合計
   */
  bunri?: SeparateReturnData;

  // 還付される税金の受取口座は、納税者情報 (TaxpayerInfo.refund_account) から出す (refund-account.ts)。ここには持たない

  // ──── 第二表 ────
  /** 所得の内訳 (ABD): 給与/雑所得の源泉徴収明細 */
  income_details?: IncomeBreakdownItem[];
  /** 総合課税の譲渡所得、一時所得に関する事項 (ABX00000)。短期・長期の 2 行まで */
  jouto_ichiji?: TransferIncomeRow[];
  /** 社会保険料の内訳 (ABH00110/00120) */
  shakaihoken_meisai?: ShakaiHokenMeisai[];
  /** 寄附金控除に関する事項 (ABH00270)。欄は 1 つなので、寄附先が複数の時は「○○ ほか 2 件」と合計を書く */
  kifu?: KifuInfo;
  /** 本人に関する事項 (ABH00320): 寡婦・ひとり親・障害者 */
  honnin?: HonninInfo;
  /** 住民税: 都道府県、市区町村への寄附 (特例控除対象) = ふるさと納税の額 (ABI00240) */
  furusato_kifu?: number;
  /** 配偶者情報 (ABY00010) */
  haigusha?: HaigushaInfo;
  /** 扶養親族 (ABY00150 繰り返し) */
  fuyo_shinzoku?: FuyoShinzokuInfo[];
  /** 事業専従者 (ABE00010 繰り返し) */
  senjusha?: SenjushaInfo[];
}

/** 第二表「寄附金控除に関する事項」 */
export interface KifuInfo {
  /** 寄附先の名称 */
  name: string;
  /** 寄附先の所在地 */
  address?: string;
  /** 寄附金 (その年に払った額の合計。2,000 円を引く前) */
  amount: number;
}

/** 第二表「本人に関する事項」 */
export interface HonninInfo {
  /** 寡婦控除を受ける */
  kafu?: boolean;
  /** 寡婦の原因: 1 死別 / 2 離婚 / 3 生死不明 / 4 未帰還 */
  kafu_genin?: 1 | 2 | 3 | 4;
  /** ひとり親控除を受ける */
  hitorioya?: boolean;
  /** 本人が障害者 / 特別障害者 */
  shogaisha?: boolean;
  tokubetsu_shogaisha?: boolean;
}

/** 第二表「総合課税の譲渡所得、一時所得に関する事項」の 1 行 */
export interface TransferIncomeRow {
  /** 所得の種類 (例: 譲渡（短期）)。10 文字まで */
  kind: string;
  /** 収入金額 */
  income: number;
  /** 必要経費等 (取得費 + 譲渡費用) */
  expense: number;
}

/** 前の年から繰り越してきた純損失 (青色申告の年に生じたもの) */
export interface CarriedLossRow {
  /** 損失の生じた年 (西暦) */
  year: number;
  /** 前年分までに引ききれなかった損失額 */
  available: number;
  /** 本年分で差し引く損失額 */
  used: number;
}

/**
 * 第四表 (一) の総合課税の譲渡 (短期・長期)。赤字はマイナス。
 * 並びは国税庁「損益の通算の計算書」と同じ: 差引金額 → 特別控除額 → 損失額又は所得金額 → 経常所得との通算
 */
export interface LossTransferData {
  /** 差引金額 = 収入 − (取得費 + 譲渡費用)。短期と長期を通算した後 (上段に書く額) */
  short_net: number;
  long_net: number;
  /** 特別控除額 (短期 → 長期の順に、合わせて 50 万円まで) */
  short_deduction: number;
  long_deduction: number;
  /** 特別控除の後 = 「1 損失額又は所得金額」の額・「2 損益の通算」の通算前 */
  short: number;
  long: number;
  /** 経常所得と通算した後 (第 1 次通算後。山林・退職は扱わないので、第 2 次・第 3 次通算後も同じ) */
  short_after: number;
  long_after: number;
}

/** 土地・建物の譲渡 (分離課税) の、短期・長期 (どちらも一般分) の 1 区分 */
export interface SeparateReturnTerm {
  /** 収入金額 (譲渡価額の合計) */
  income: number;
  /** 必要経費 (取得費 + 譲渡費用) */
  expense: number;
  /** 差引金額 = 収入 − 必要経費 (短期と長期を通算する前。赤字はマイナス) */
  gross: number;
  /** 通算した後の差引金額 (0 以上。特別控除の前) */
  net: number;
  /** 特別控除額 */
  special: number;
  /** 課税される所得金額 (千円未満切捨て。第三表の (79)・(80)) */
  kazei: number;
  /** 税額 (第三表の (87)・(88)) */
  zei: number;
  /** 所得の生ずる場所 (土地・建物の所在地) */
  place?: string;
}

/** 特例適用条文 (租税特別措置法)。35 条の 2 第 1 項 → { jo: 35, no: 2, ko: 1 } */
export interface SeparateArticle {
  jo: number;
  no?: number;
  ko?: number;
}

/** 土地・建物の譲渡 (分離課税の短期・長期譲渡所得)。軽減・特定・軽課の区分、株式・先物・山林・退職は扱わない */
export interface SeparateReturnData {
  /** 短期 (譲渡した年の 1 月 1 日で 5 年以下) の一般分。譲渡が無ければ省く */
  short?: SeparateReturnTerm;
  /** 長期 (5 年超) の一般分 */
  long?: SeparateReturnTerm;
  /** 総合課税の課税される所得金額 (第三表の (78)。千円未満切捨て) */
  kazei_sogo: number;
  /** (78) に対する税額 (第三表の (86)) */
  zei_sogo: number;
  /** 特例適用条文 (受ける特別控除の条文。第三表に書けるのは 3 つまで) */
  articles?: SeparateArticle[];
}

/**
 * 第四表 (損失申告用) の入力。経常所得 (事業・給与・公的年金等) と総合課税の譲渡を扱う。
 * 土地・建物の譲渡 (分離課税) は IncomeReturnData.bunri から書く
 * (一時・山林・退職・株式・先物・雑損失・被災事業用資産・変動所得の欄は出さない)。
 */
export interface LossReturnData {
  /** 経常所得 (損益通算の前。赤字はマイナス)。譲渡が無い年は、第一表の合計 (⑫) と同じ */
  keijo_shotoku: number;
  /** 総合課税の譲渡所得がある年だけ */
  jouto?: LossTransferData;
  /** 経常所得のうち、譲渡と通算した後の額。省くと keijo_shotoku */
  keijo_after?: number;
  /**
   * 翌年以後に繰り越す、青色申告者の損失の金額 (その年の純損失から、前の年に繰り戻して還付を受ける分を除いた額)
   */
  aoiro_sonshitsu?: number;
  /**
   * その年の純損失 (繰り戻す分も含む)。全額を繰り戻す年も損失申告なので、第四表を付ける
   * (「翌年以後に繰り越す損失額」は 0 と書く)。省くと aoiro_sonshitsu と同じ
   */
  junsonshitsu?: number;
  /** 前の年から繰り越してきた損失 (3 年前・2 年前・前年。ほかの年は無視する) */
  carried?: CarriedLossRow[];
  /** 繰越損失を差し引いた後の所得 (雑損控除・医療費控除・寄附金控除の計算に使う所得金額の合計額) */
  income_after_carryforward?: number;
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

/** 税金が戻る申告か (還付される税金がある)。IT 部に還付先の口座を出すか・第一表から口座を指すかを、これで決める */
export function incomeReturnHasRefund(d: Pick<IncomeReturnData, "kanpu_zeikin">): boolean {
  return (d.kanpu_zeikin ?? 0) > 0;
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
    d.kyuyo_kubun ? el("ABB00075", d.kyuyo_kubun) : undefined,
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
    group("ABB01050", [yen("ABB01060", d.koteki_nenkin_shotoku), yen("ABB01130", d.zatsu_shotoku)]),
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
    d.hitorioya && (d.kafu_hitori_kojo ?? 0) > 0 ? el("ABB00495", 1) : undefined,
    yen("ABB00500", d.kafu_hitori_kojo),
    yen("ABB00510", d.kinro_shogai_kojo),
    d.haigu_tokubetsu && (d.haigu_kojo ?? 0) > 0 ? el("ABB00515", 1) : undefined,
    yen("ABB00520", d.haigu_kojo),
    yen("ABB00540", d.fuyou_kojo),
    group("ABB00542", [
      (d.tokutei_shinzoku_kojo ?? 0) > 0 && (d.tokutei_shinzoku_ninzu ?? 0) > 0
        ? el("ABB00546", Math.min(9, Math.round(d.tokutei_shinzoku_ninzu!)))
        : undefined,
      yen("ABB00548", d.tokutei_shinzoku_kojo),
    ]),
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
    // 土地・建物の譲渡 (分離課税) がある年は、㉛ を空欄にして、㉜ に総合課税と分離課税の税額の合計 (第三表の (94)) を書く
    d.bunri ? undefined : yen("ABB00580", d.kazei_shotoku),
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
    yen("ABB00775", d.koteki_igai_goukei),
    yen("ABB00780", d.haigusha_shotoku),
    yen("ABB00790", d.senjusha_kyuyo),
    yen("ABB00800", d.aoiro_tokubetsu_kojo),
    yen("ABB00810", d.zatsu_gensen),
    yen("ABB00830", d.kurikoshi_sonshitsu),
  ]);

  // 還付される税金の受取場所 (税金が戻る申告の時だけ。口座は納税者情報から・IT 部の KANPU_KINYUKIKAN を指す)
  const uketori = incomeReturnHasRefund(d)
    ? group("ABB00940", [refundAccountRef(ctx.taxpayer, "ABB00950")])
    : undefined;

  const body = group("ABB00000", [shunyu, shotoku, kojo, zeikin, sonota, uketori]);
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

/**
 * 総合課税の譲渡所得、一時所得に関する事項 (ABX00000)。初葉だけ・2 行まで。
 * 差引金額は「収入金額 − 必要経費等」(特別控除の前。赤字はマイナス)
 */
function buildABX(rows: TransferIncomeRow[] | undefined): XmlNode[] {
  return (rows ?? []).slice(0, 2).map((r) => {
    const income = Math.round(r.income);
    const expense = Math.max(0, Math.round(r.expense));
    return elc("ABX00000", [
      text("ABX00250", r.kind, 10),
      yen("ABX00260", income),
      group("ABX00270", [yen("ABX00290", expense)]),
      group("ABX00300", [yen("ABX00310", income - expense)]),
    ]);
  });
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

/**
 * 明細 (ABH00000): 社会保険料控除の内訳 (ABH00110。1 枚に 3 行まで)・寄附金控除に関する事項 (ABH00270)・
 * 本人に関する事項 (ABH00320)。寄附金と本人は初葉だけ
 */
function buildABH(
  rows: ShakaiHokenMeisai[],
  kifu: KifuInfo | undefined,
  honnin: HonninInfo | undefined
): XmlNode | undefined {
  const shaho =
    rows.length > 0
      ? elc(
          "ABH00110",
          rows.map((item) =>
            elc("ABH00120", [
              text("ABH00130", item.kind, 10),
              yen("ABH00140", item.amount),
              yen("ABH00580", item.excl_yearend_adjust),
            ])
          )
        )
      : undefined;
  const kifuNode =
    kifu && kifu.amount > 0
      ? group("ABH00270", [text("ABH00280", kifu.address), text("ABH00290", kifu.name), yen("ABH00300", kifu.amount)])
      : undefined;
  const honninNode = honnin
    ? group("ABH00320", [
        honnin.kafu
          ? group("ABH00340", [
              mark("ABH00350", true),
              honnin.kafu_genin && [1, 2, 3, 4].includes(honnin.kafu_genin)
                ? kubun("ABH00360", honnin.kafu_genin)
                : undefined,
            ])
          : undefined,
        mark("ABH00365", honnin.hitorioya),
        mark("ABH00610", honnin.shogaisha && !honnin.tokubetsu_shogaisha),
        mark("ABH00620", honnin.tokubetsu_shogaisha),
      ])
    : undefined;
  return group("ABH00000", [shaho, kifuNode, honninNode]);
}

/** 住民税・事業税に関する事項 (ABI00000) のうち、ふるさと納税の額 (ABI00240)。初葉だけ */
function buildABI(furusato: number | undefined): XmlNode | undefined {
  if (!furusato || furusato <= 0) return undefined;
  return elc("ABI00000", [elc("ABI00080", [elc("ABI00230", [yen("ABI00240", furusato)!])])]);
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
        mark("ABY00133", h.chosei),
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
        mark("ABY00283", f.chosei),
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
          ...(i === 0 ? buildABX(d.jouto_ichiji) : []),
          buildABE(senjushaPages[i] ?? []),
          buildABH(shahoPages[i] ?? [], i === 0 ? d.kifu : undefined, i === 0 ? d.honnin : undefined),
          buildABY(i === 0 ? d.haigusha : undefined, fuyoPages[i] ?? []),
          i === 0 ? buildABI(d.furusato_kifu) : undefined,
        ],
        { page: i + 1 }
      )
    );
  }
  return pages;
}

// ──────────────────────────────────────────────────────────
// 第三表 (分離課税用)
// ──────────────────────────────────────────────────────────

/** 所得から差し引かれる金額の合計 (第一表の ㉚ と同じ求め方) */
function deductionTotalOf(d: IncomeReturnData): number {
  return (
    d.kojo_goukei ??
    sum(
      d.zason_kojo,
      d.iryo_kojo,
      d.kifu_kojo,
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
    )
  );
}

/** 短期と長期の損益を通算した区分の、通算する前の額 (下の段に括弧書きする。「(△1,000,000)」) */
export function bracketedAmount(amount: number): string {
  const v = Math.round(amount);
  return etaxText(`(${v < 0 ? "△" : ""}${Math.abs(v).toLocaleString("en-US")})`, 20);
}

const SEPARATE_TERMS = [
  { key: "short", label: "短期・一般" },
  { key: "long", label: "長期・一般" },
] as const;

/** 第三表の (94): 総合課税の税額 + 分離課税の税額 */
export function separateTaxTotal(b: SeparateReturnData): number {
  return Math.round(b.zei_sogo) + Math.round(b.short?.zei ?? 0) + Math.round(b.long?.zei ?? 0);
}

/**
 * 第三表 (KOA020-3)。土地・建物の譲渡 (分離課税の短期・長期。どちらも一般分) を書く。
 *
 *   収入金額 (シ・セ) / 所得金額 (67)・(69) = 通算した後の差引金額 − 特別控除額
 *   税金の計算: ⑫・㉚ は第一表と同じ額 / (78) 総合課税・(79) 短期・(80) 長期の課税される所得金額 / (86)〜(88) 税額 / (94) 合計
 *   特例適用条文: 受ける特別控除の条文 (措法 = 2)
 *   分離課税の短期・長期譲渡所得に関する事項: 区分ごとに 1 行。差引金額は通算した後の額で、通算した区分は、
 *     通算する前の額を下の段に括弧書きする。(100) = 差引金額の合計 / (101) = 特別控除額の合計
 */
function buildKOA020_3(ctx: EtaxContext, d: IncomeReturnData, b: SeparateReturnData): XmlNode {
  const header = elc("ABK00000", [
    ref("ABK00010", "NENBUN"),
    ref("ABK00020", "SHINKOKU_KBN"),
    elc("ABK00030", [
      elc("ABK00040", [ref("ABK00060", "NOZEISHA_ADR")]),
      itRef(ctx, "ABK00066", "NOZEISHA_YAGO"),
      itRef(ctx, "ABK00070", "NOZEISHA_NM_KN"),
      ref("ABK00080", "NOZEISHA_NM"),
    ]),
  ]);

  const shotokuOf = (t: SeparateReturnTerm | undefined) => (t ? Math.round(t.net) - Math.round(t.special) : undefined);
  const rows = SEPARATE_TERMS.flatMap(({ key, label }) => {
    const t = b[key];
    if (!t) return [];
    const netted = Math.round(t.net) !== Math.round(t.gross);
    return [
      elc("ABL00730", [
        el("ABL00740", label),
        text("ABL00750", t.place),
        yen("ABL00780", t.expense),
        yen("ABL00790", t.net),
        netted ? el("ABL00800", bracketedAmount(t.gross)) : undefined,
        Math.round(t.special) > 0 ? yen("ABL00850", t.special) : undefined,
      ]),
    ];
  });
  const specialTotal = Math.round(b.short?.special ?? 0) + Math.round(b.long?.special ?? 0);

  const body = elc("ABL00000", [
    group("ABL00010", [
      group("ABL00020", [
        group("ABL00030", [yen("ABL00040", b.short?.income)]),
        group("ABL00060", [yen("ABL00070", b.long?.income)]),
      ]),
    ]),
    group("ABL00190", [
      group("ABL00200", [
        group("ABL00210", [yen("ABL00220", shotokuOf(b.short))]),
        group("ABL00240", [yen("ABL00250", shotokuOf(b.long))]),
      ]),
    ]),
    elc("ABL00430", [
      yen("ABL00440", d.goukei_shotoku),
      yen("ABL00450", deductionTotalOf(d)),
      elc("ABL00460", [yen("ABL00470", b.kazei_sogo), yen("ABL00480", b.short?.kazei), yen("ABL00490", b.long?.kazei)]),
      elc("ABL00540", [yen("ABL00550", b.zei_sogo), yen("ABL00560", b.short?.zei), yen("ABL00570", b.long?.zei)]),
      yen("ABL00620", separateTaxTotal(b)),
    ]),
    group(
      "ABL00640",
      (b.articles ?? []).slice(0, 3).map((a) =>
        elc("ABL00650", [
          kubun("ABL00660", 2), // 措法
          el("ABL00670", a.jo),
          a.no ? el("ABL00680", a.no) : undefined,
          a.ko ? el("ABL00700", a.ko) : undefined,
        ])
      )
    ),
    group("ABL00720", [
      ...rows,
      rows.length > 0 ? yen("ABL00860", Math.round(b.short?.net ?? 0) + Math.round(b.long?.net ?? 0)) : undefined,
      specialTotal > 0 ? yen("ABL00863", specialTotal) : undefined,
    ]),
  ]);
  return elc("KOA020-3", [header, body], { page: 1 });
}

/** 第四表の「特例適用条文」に書く文字 (「措法35条の2第1項」) */
export function separateArticleText(a: SeparateArticle): string {
  return `措法${a.jo}条${a.no ? `の${a.no}` : ""}${a.ko ? `第${a.ko}項` : ""}`;
}

// ──────────────────────────────────────────────────────────
// 第四表 (損失申告用)
// ──────────────────────────────────────────────────────────

/** 長期の総合譲渡は、通算した後に黒字なら 1/2 を合計に入れる */
const halfIfPositive = (v: number): number => (v > 0 ? Math.floor(v / 2) : v);

/** 第四表 (一) に書く金額 (損益の通算の各段階)。譲渡が無い年は、経常所得がそのまま合計になる */
export function lossFormAmounts(loss: LossReturnData): {
  keijo: number;
  keijoAfter: number;
  short: number;
  long: number;
  shortAfter: number;
  longAfter: number;
  /** 「損失額又は所得金額」の「総合譲渡・一時」(長期の通算後。黒字なら 1/2) */
  longFinal: number;
  /** 損失額又は所得金額の合計額 (第一表の合計 ⑫ と同じ) */
  total: number;
} {
  const keijo = Math.round(loss.keijo_shotoku);
  const j = loss.jouto;
  if (!j) {
    return { keijo, keijoAfter: keijo, short: 0, long: 0, shortAfter: 0, longAfter: 0, longFinal: 0, total: keijo };
  }
  const keijoAfter = Math.round(loss.keijo_after ?? keijo);
  const shortAfter = Math.round(j.short_after);
  const longAfter = Math.round(j.long_after);
  const longFinal = halfIfPositive(longAfter);
  return {
    keijo,
    keijoAfter,
    short: Math.round(j.short),
    long: Math.round(j.long),
    shortAfter,
    longAfter,
    longFinal,
    total: keijoAfter + shortAfter + longFinal,
  };
}

/**
 * 第四表 (一) (KOA020-4): 1. 損失額又は所得金額 / 2. 損益の通算。
 *
 * 経常所得 (A) と総合課税の譲渡 (B の短期・長期) を書く。並びは国税庁「損益の通算の計算書」と同じ:
 *   1 の譲渡: 差引金額 (短期と長期を通算した後) − 特別控除額 = 損失額又は所得金額
 *   2 の通算前 = 1 の額 → 第 1 次通算後 (経常所得の赤字を 短期 → 長期の順に差し引く・譲渡の赤字を経常所得から差し引く)
 *   → 第 2 次 (山林)・第 3 次 (退職) は扱わないので第 1 次と同じ → 損失額又は所得金額 (長期は、黒字なら 1/2)
 * 差引金額・損失額又は所得金額の下段 (かっこ書きの文字の欄) は出していない。
 */
function buildKOA020_4(ctx: EtaxContext, loss: LossReturnData, bunri?: SeparateReturnData): XmlNode {
  const header = elc("ABM00000", [
    ref("ABM00010", "NENBUN"),
    ref("ABM00020", "SHINKOKU_KBN"),
    elc("ABM00030", [
      elc("ABM00040", [ref("ABM00060", "NOZEISHA_ADR")]),
      itRef(ctx, "ABM00070", "NOZEISHA_NM_KN"),
      ref("ABM00080", "NOZEISHA_NM"),
    ]),
  ]);
  const v = lossFormAmounts(loss);
  const j = loss.jouto;
  const hasShort = !!j && (j.short_net !== 0 || j.short !== 0 || j.short_after !== 0);
  const hasLong = !!j && (j.long_net !== 0 || j.long !== 0 || j.long_after !== 0);

  // 1. 損失額又は所得金額
  const transferRow = (row: string, net: string, deduction: string, result: string, kind: "short" | "long") =>
    elc(row, [
      yen(net, kind === "short" ? j!.short_net : j!.long_net)!,
      yen(deduction, kind === "short" ? j!.short_deduction : j!.long_deduction)!,
      yen(result, kind === "short" ? j!.short : j!.long)!,
    ]);
  // 土地・建物の譲渡 (分離譲渡の行)。差引金額は、短期と長期を通算した後の額 (通算した区分は、通算する前の額を
  // 下の段に括弧書き)。損失額又は所得金額は、特別控除を差し引く前 (特別控除は、下の「特別控除額の合計額」に書く)
  const separateRow = (
    t: SeparateReturnTerm,
    tags: { row: string; kubunWrap: string; kubun: string; place: string; income: string; expense: string; net: string; before: string; result: string }
  ) =>
    elc(tags.row, [
      elc(tags.kubunWrap, [kubun(tags.kubun, 1)]),
      text(tags.place, t.place),
      yen(tags.income, t.income),
      yen(tags.expense, t.expense),
      yen(tags.net, t.net),
      Math.round(t.net) !== Math.round(t.gross) ? el(tags.before, bracketedAmount(t.gross)) : undefined,
      yen(tags.result, t.net),
    ]);
  const shortSeparate = bunri?.short
    ? separateRow(bunri.short, { row: "ABN00070", kubunWrap: "ABN00083", kubun: "ABN00086", place: "ABN00090", income: "ABN00100", expense: "ABN00115", net: "ABN00120", before: "ABN00130", result: "ABN00140" })
    : null;
  const longSeparate = bunri?.long
    ? separateRow(bunri.long, { row: "ABN00230", kubunWrap: "ABN00242", kubun: "ABN00244", place: "ABN00250", income: "ABN00260", expense: "ABN00275", net: "ABN00280", before: "ABN00290", result: "ABN00300" })
    : null;
  const shortGeneral = hasShort ? transferRow("ABN00160", "ABN00170", "ABN00190", "ABN00200", "short") : null;
  const longGeneral = hasLong ? transferRow("ABN00320", "ABN00330", "ABN00350", "ABN00360", "long") : null;
  const separateSpecial = Math.round(bunri?.short?.special ?? 0) + Math.round(bunri?.long?.special ?? 0);
  const articles = (bunri?.articles ?? []).map(separateArticleText).join("、");
  const section1 = elc("ABN00010", [
    elc("ABN00020", [yen("ABN00030", v.keijo)!]),
    group("ABN00040", [
      group("ABN00050", [
        group("ABN00060", [shortSeparate, shortGeneral]),
        group("ABN00220", [longSeparate, longGeneral]),
      ]),
    ]),
  ]);

  // 2. 損益の通算 (通算前・第 1〜3 次通算後)
  const stage = (
    tags: { outer: string; a: string; keijo: string; b: string; jouto: string; short: string; shortLeaf: string; long: string; longLeaf: string },
    keijo: number,
    short: number,
    long: number
  ) =>
    elc(tags.outer, [
      elc(tags.a, [yen(tags.keijo, keijo)!]),
      hasShort || hasLong
        ? elc(tags.b, [
            elc(tags.jouto, [
              hasShort ? elc(tags.short, [yen(tags.shortLeaf, short)!]) : null,
              hasLong ? elc(tags.long, [yen(tags.longLeaf, long)!]) : null,
            ]),
          ])
        : null,
    ]);
  const body = elc("ABN00000", [
    section1,
    separateSpecial > 0 ? yen("ABN00693", separateSpecial) : undefined,
    articles ? el("ABN00700", etaxText(articles, 100)) : undefined,
    elc("ABN00780", [
      stage(
        { outer: "ABN00790", a: "ABN00800", keijo: "ABN00810", b: "ABN00820", jouto: "ABN00830", short: "ABN00840", shortLeaf: "ABN00860", long: "ABN00870", longLeaf: "ABN00890" },
        v.keijo,
        v.short,
        v.long
      ),
      stage(
        { outer: "ABN00910", a: "ABN00920", keijo: "ABN00930", b: "ABN00940", jouto: "ABN00950", short: "ABN00960", shortLeaf: "ABN00980", long: "ABN00990", longLeaf: "ABN01010" },
        v.keijoAfter,
        v.shortAfter,
        v.longAfter
      ),
      stage(
        { outer: "ABN01050", a: "ABN01060", keijo: "ABN01070", b: "ABN01080", jouto: "ABN01090", short: "ABN01100", shortLeaf: "ABN01120", long: "ABN01130", longLeaf: "ABN01150" },
        v.keijoAfter,
        v.shortAfter,
        v.longAfter
      ),
      stage(
        { outer: "ABN01210", a: "ABN01220", keijo: "ABN01230", b: "ABN01240", jouto: "ABN01250", short: "ABN01260", shortLeaf: "ABN01280", long: "ABN01290", longLeaf: "ABN01310" },
        v.keijoAfter,
        v.shortAfter,
        v.longAfter
      ),
      // 損失額又は所得金額: 短期はそのまま、長期は「総合譲渡・一時」の欄に (黒字なら 1/2)
      elc("ABN01370", [
        elc("ABN01380", [yen("ABN01390", v.keijoAfter)!]),
        hasShort || hasLong
          ? elc("ABN01400", [
              hasShort ? elc("ABN01410", [elc("ABN01420", [yen("ABN01440", v.shortAfter)!])]) : null,
              hasLong ? yen("ABN01470", v.longFinal)! : null,
            ])
          : null,
      ]),
      yen("ABN01520", v.total)!, // 損失額又は所得金額の合計額 (第一表の合計 ⑫ と同じ)
    ]),
  ]);
  return elc("KOA020-4", [header, body], { page: 1 });
}

/** 繰越損失の年 (A = 3 年前 / B = 2 年前 / C = 前年) ごとの要素名 */
const CARRY_SLOTS = [
  // 年分・青色の年、前年分までに引ききれなかった損失額、本年分で差し引く損失額、翌年分以後に繰り越す損失額
  { offset: 3, year: "ABP00320", blueWrap: "ABP00330", blueYear: "ABP00340", avail: ["ABP00470", "ABP00480", "ABP00490", "ABP00500"], used: ["ABP00840", "ABP00850", "ABP00860", "ABP00870"], rest: null },
  { offset: 2, year: "ABP00360", blueWrap: "ABP00370", blueYear: "ABP00380", avail: ["ABP00590", "ABP00600", "ABP00610", "ABP00620"], used: ["ABP00960", "ABP00970", "ABP00980", "ABP00990"], rest: ["ABP01210", "ABP01220", "ABP01230", "ABP01240"] },
  { offset: 1, year: "ABP00400", blueWrap: "ABP00410", blueYear: "ABP00420", avail: ["ABP00710", "ABP00720", "ABP00730", "ABP00740"], used: ["ABP01080", "ABP01090", "ABP01100", "ABP01110"], rest: ["ABP01330", "ABP01340", "ABP01350", "ABP01360"] },
] as const;

/** 入れ物を 3 段重ねて、いちばん内側に金額を置く */
function nested(tags: readonly string[], amount: number): XmlNode {
  let node = yen(tags[tags.length - 1], amount)!;
  for (let i = tags.length - 2; i >= 0; i--) node = elc(tags[i], [node]);
  return node;
}

/**
 * 第四表 (二) (KOA020-5): 3. 翌年以後に繰り越す損失額 / 4. 繰越損失を差し引く計算。
 *   (c) 翌年分以後に繰り越す額 = (a) 前年分までに引ききれなかった損失額 − (b) 本年分で差し引く損失額
 *   3 年前 (A) の残りは繰り越せないので、(c) の欄は B・C だけ (項目の仕様書の計算式)
 */
function buildKOA020_5(year: number, loss: LossReturnData, withSeparate = false): XmlNode {
  const header = elc("ABO00000", [ref("ABO00010", "NENBUN"), ref("ABO00020", "SHINKOKU_KBN")]);
  const rows = CARRY_SLOTS.map((slot) => {
    const row = (loss.carried ?? []).find((c) => c.year === year - slot.offset);
    const available = Math.max(0, Math.round(row?.available ?? 0));
    const used = Math.min(available, Math.max(0, Math.round(row?.used ?? 0)));
    return { slot, origin: year - slot.offset, available, used, present: available > 0 };
  }).filter((r) => r.present);

  // 「雑損控除、医療費控除及び寄附金控除の計算で使用する所得金額の合計額」(93): 繰越損失を差し引く年と、
  // 土地・建物の譲渡 (分離課税) がある年に書く (損失申告用の手引き: 第一表の合計 (赤字は 0) + 分離課税の所得
  // (特別控除の前) − 本年分で差し引く損失額。分離課税の税額の計算でも、この額を使う)
  const incomeTotal = rows.length > 0 || withSeparate ? yen("ABP01445", loss.income_after_carryforward) : undefined;
  const carryCalc =
    rows.length > 0
      ? elc("ABP00310", [
          ...rows.flatMap((r) => [
            elc(r.slot.year, genYyOfYear(r.origin)),
            elc(r.slot.blueWrap, [elc(r.slot.blueYear, genYyOfYear(r.origin))]),
          ]),
          elc("ABP00460", rows.map((r) => nested(r.slot.avail, r.available))),
          elc("ABP00830", rows.map((r) => nested(r.slot.used, r.used))),
          group("ABP01200", [
            ...rows.filter((r) => r.slot.rest).map((r) => nested(r.slot.rest!, r.available - r.used)),
            incomeTotal,
          ]),
        ])
      : incomeTotal
        ? elc("ABP00310", [elc("ABP01200", [incomeTotal])])
        : undefined;

  const aoiro = Math.max(0, Math.round(loss.aoiro_sonshitsu ?? 0));
  // 純損失の全額を前の年に繰り戻す年は、繰り越す額が無いことを 0 で書く
  const hasNetLoss = aoiro > 0 || Math.round(loss.junsonshitsu ?? 0) > 0;
  const body = group("ABP00000", [hasNetLoss ? elc("ABP00010", [yen("ABP00020", aoiro)!]) : undefined, carryCalc]);
  return elc("KOA020-5", body ? [header, body] : [header], { page: 1 });
}

/** 第四表を付ける年か (純損失がある・前の年の損失を差し引く) */
export function needsLossForm(loss: LossReturnData | undefined): loss is LossReturnData {
  if (!loss) return false;
  return (
    (loss.aoiro_sonshitsu ?? 0) > 0 ||
    (loss.junsonshitsu ?? 0) > 0 ||
    (loss.carried ?? []).some((c) => c.available > 0)
  );
}

/**
 * KOA020 (申告書) の帳票を返す。RKO0010 (所得税の申告) の XTX に入れる。
 */
export function buildKOA020Part(ctx: EtaxContext, data: IncomeReturnData): XmlNode {
  const withLossForm = needsLossForm(data.sonshitsu);
  // 第四表を付ける年は、第三表を出さない (土地・建物の譲渡は、第四表 (一) の分離譲渡の行に書く)
  const separatePages = data.bunri && !withLossForm ? [buildKOA020_3(ctx, data, data.bunri)] : [];
  const lossPages = withLossForm
    ? [buildKOA020_4(ctx, data.sonshitsu!, data.bunri), buildKOA020_5(ctx.fiscalYear, data.sonshitsu!, !!data.bunri)]
    : [];
  return elc(
    "KOA020",
    [buildKOA020_1(ctx, data), ...buildKOA020_2(ctx, data), ...separatePages, ...lossPages],
    formAttrs(ctx, EMBEDDED_FORM_VERSIONS.KOA020, "KOA020")
  );
}
