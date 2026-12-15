/**
 * e-Tax の XML を組み立てるテスト用の架空データ。
 *
 * 実在の個人情報は書かない (山田太郎 / 東京都千代田区千代田1-1-1 / 1234567890123456)。
 * 金額は、欄ごとの対応が追いやすいように全部違う値にしてある (税額の計算として正しい必要は無い)。
 */

import type { EtaxContext, TaxpayerInfo } from "./types";
import type { IncomeReturnData, SeparateReturnData } from "./koa020";
import type { BlueReturnData } from "./koa210";
import type { ConsumptionTaxStandardData } from "./rsh0010";
import type { ConsumptionTaxSimplifiedData } from "./rsh0030";
import type { JournalLike } from "./mapping";
import type { FixedAsset, FixedAssetDepreciation, TaxReturn, WithholdingSlip } from "@/types";
import { computeIncomeTaxReturn, taxReturnColumns, type IncomeTaxReturnInput } from "@/lib/income-tax-return";

/** 必須の項目だけを入れた納税者 */
export const TAXPAYER_MINIMAL: TaxpayerInfo = {
  zeimusho_cd: "01101",
  zeimusho_nm: "麹町",
  name: "山田 太郎",
  name_kana: "ヤマダ タロウ",
  birthday_wareki: { era: "昭和", yy: 60, mm: 1, dd: 1 },
  postal_code: "1000001",
  address: "東京都千代田区千代田1-1-1",
  phone: "03-1234-5678",
  riyosha_shikibetsu_bango: "1234567890123456",
};

/** 任意の項目も全部入れた納税者 */
export const TAXPAYER_FULL: TaxpayerInfo = {
  ...TAXPAYER_MINIMAL,
  address_kana: "トウキョウトチヨダクチヨダ1-1-1",
  yago: "サンプル商店",
  shokugyo: "個人事業主",
  jigyo_naiyo: "ソフトウェア開発",
  jigyosho_nm: "サンプル商店 千代田事務所",
  jigyosho_postal: "100-0001",
  jigyosho_address: "東京都千代田区千代田1-1-1 サンプルビル2階",
  jigyosho_phone: "0312345679",
  // 還付金の受取口座 (架空)。税金が戻る申告書・請求書にだけ出る
  refund_account: {
    kind: "bank",
    bank_name: "サンプル銀行",
    bank_kind: "1",
    branch_name: "千代田支店",
    branch_kind: "2",
    deposit_kind: "1",
    account_number: "1234567",
  },
};

export function fixtureContext(taxpayer: TaxpayerInfo = TAXPAYER_FULL, fiscalYear = 2025): EtaxContext {
  return {
    fiscalYear,
    taxpayer,
    sakuseiDay: `${fiscalYear + 1}-02-20`,
    softName: "kaikei",
    vendorName: "Personal",
  };
}

/** 画面 (taxReturnToIncomeReturnData) が作るのと同じ範囲の、最小の申告書 */
export const INCOME_MINIMAL: IncomeReturnData = {
  shinkoku_shurui: "青色",
  eigyo_income: 8_000_000,
  eigyo_shotoku: 4_350_000,
  goukei_shotoku: 4_350_000,
  kiso_kojo: 580_000,
  kojo_goukei: 580_000,
  kazei_shotoku: 3_770_000,
  shotokuzei: 326_500,
  fukkou_tokubetsu: 6_856,
  shotokuzei_no_gaku: 333_356,
  gensen_choshu: 0,
  shinkoku_nouzei: 333_300,
  osameru_zeikin: 333_300,
  aoiro_tokubetsu_kojo: 650_000,
};

/**
 * 土地・建物の譲渡 (分離課税) の欄を全部埋めたもの: 短期と長期の両方・損益の通算 (下の段の括弧書き)・
 * 特別控除・条文 3 つ (条の 2・条の 4 のある条文)・長い所在地と使えない文字。金額の辻褄は合わせていない (XSD の形だけを見る)
 */
export const SEPARATE_FULL: SeparateReturnData = {
  short: {
    income: 8_000_001,
    expense: 9_000_002,
    gross: -1_000_001,
    net: 0,
    special: 0,
    kazei: 0,
    zei: 0,
    place: "東京都千代田区千代田1-1-1 サンプルビルディング弐番館 🏢 の敷地の一部と、その上の建物の持分 (架空の所在地)",
  },
  long: {
    income: 60_000_003,
    expense: 20_000_004,
    gross: 39_999_999,
    net: 38_999_998,
    special: 30_000_000,
    kazei: 8_999_000,
    zei: 1_349_850,
    place: "東京都千代田区千代田2-2",
  },
  kazei_sogo: 3_770_000,
  zei_sogo: 326_500,
  articles: [
    { jo: 33, no: 4, ko: 1 },
    { jo: 35, ko: 1 },
    { jo: 35, no: 2, ko: 1 },
  ],
};

/** 型にある欄を全部埋めた申告書 (第一表 + 第二表) */
export const INCOME_FULL: IncomeReturnData = {
  shinkoku_shurui: "青色",

  eigyo_income: 8_000_001,
  nogyo_income: 100_002,
  fudosan_income: 600_003,
  haito_income: 20_005,
  kyuyo_income: 1_200_006,
  koteki_nenkin: 30_007,
  gyomu_zatsu: 40_008,
  sonota_zatsu: 50_009,
  soku_jouto_tanki: 60_010,
  soku_jouto_choki: 70_011,
  ichiji: 80_012,

  eigyo_shotoku: 4_350_013,
  nogyo_shotoku: 50_014,
  fudosan_shotoku: 300_015,
  rishi_shotoku: 1_016,
  haito_shotoku: 20_017,
  kyuyo_shotoku: 650_018,
  koteki_nenkin_shotoku: 20_034,
  zatsu_shotoku: 90_019,
  soku_jouto_ichiji: 100_020,
  goukei_shotoku: 5_561_099,

  zason_kojo: 10_021,
  iryo_kojo: 20_022,
  shakaihoken_kojo: 400_023,
  shokibo_kojo: 240_024,
  seimei_kojo: 40_025,
  jishin_kojo: 15_026,
  kifu_kojo: 8_027,
  kafu_hitori_kojo: 350_028,
  kinro_shogai_kojo: 270_029,
  haigu_kojo: 380_030,
  fuyou_kojo: 630_031,
  tokutei_shinzoku_kojo: 630_033,
  kiso_kojo: 580_032,

  kazei_shotoku: 2_617_000,
  shotokuzei: 164_200,
  haito_zeigaku_kojo: 2_001,
  jutaku_kojo: 30_002,
  sashihiki_shotokuzei: 132_197,
  saisashihiki_shotokuzei: 132_197,
  fukkou_tokubetsu: 2_776,
  shotokuzei_no_gaku: 134_973,
  gensen_choshu: 50_004,
  shinkoku_nouzei: 84_900,
  yotei_nouzei: 40_000,
  osameru_zeikin: 44_900,

  koteki_igai_goukei: 5_541_065,
  senjusha_kyuyo: 960_005,
  aoiro_tokubetsu_kojo: 650_000,
  zatsu_gensen: 4_006,
  kurikoshi_sonshitsu: 300_036,
  shotoku_kingaku_chosei: 50_000,

  // 土地・建物の譲渡 (分離課税)。第四表を付ける申告書なので、第三表ではなく第四表 (一) の分離譲渡の行に出る
  bunri: SEPARATE_FULL,

  // 第四表: 3 年前・2 年前・前年の損失 (金額の辻褄は合わせていない。XSD の形だけを見る)
  sonshitsu: {
    keijo_shotoku: 5_561_099,
    aoiro_sonshitsu: 100_039,
    carried: [
      { year: 2022, available: 300_036, used: 300_036 },
      { year: 2023, available: 400_037, used: 0 },
      { year: 2024, available: 500_038, used: 0 },
    ],
    income_after_carryforward: 5_261_063,
  },


  income_details: [
    {
      kind: "給与",
      shumoku: "給料・賞与",
      payer_name: "株式会社サンプル",
      payer_identifier: "東京都千代田区千代田1-1-1",
      income: 1_200_006,
      withholding: 46_000,
    },
    {
      kind: "雑(業務)",
      shumoku: "原稿料",
      payer_name: "サンプル出版株式会社",
      income: 40_008,
      withholding: 4_004,
    },
  ],
  shakaihoken_meisai: [
    { kind: "国民健康保険", amount: 200_011 },
    { kind: "国民年金", amount: 200_012, excl_yearend_adjust: 200_012 },
  ],
  haigusha: {
    name: "山田 花子",
    mynumber: "123456789012",
    birthday: { era: "昭和", yy: 62, mm: 3, dd: 3 },
    shogaisha: true,
    tokubetsu_shogaisha: true,
    bekkyo: true,
    kokugai_kyoju: true,
    nencho: true,
    douikyo: true,
  },
  fuyo_shinzoku: [
    {
      name: "山田 一郎",
      zokugara: "子",
      birthday: { era: "平成", yy: 18, mm: 4, dd: 2 },
      tokutei_shinzoku_man: 63,
      mynumber: "123456789012",
    },
    {
      name: "山田 次郎",
      zokugara: "子",
      birthday: { era: "平成", yy: 25, mm: 5, dd: 5 },
      under16: true,
    },
    {
      name: "山田 梅",
      zokugara: "母",
      birthday: { era: "昭和", yy: 25, mm: 12, dd: 31 },
      shogaisha: true,
      tokubetsu_shogaisha: true,
      kokugai_kubun: 1,
      nencho: true,
      bekkyo_roshin: true,
      rojin_fuyo_dokyo: false,
    },
  ],
  senjusha: [
    {
      name: "山田 花子",
      mynumber: "123456789012",
      zokugara: "妻",
      birthday: { era: "昭和", yy: 62, mm: 3, dd: 3 },
      jiyu_jokyo: "12月・毎日・経理事務",
      kyuyo: 960_005,
    },
  ],
};

/**
 * 第二表の行が 1 枚に収まらない申告書 (所得の内訳 6 / 専従者 3 / 社会保険料 4 / 親族 5 → 次葉が要る)。
 * 長い文字・半角カナ・改行・使えない文字も混ぜてある。
 */
export const INCOME_MANY_ROWS: IncomeReturnData = {
  ...INCOME_MINIMAL,
  gensen_choshu: 21_000,
  income_details: [1, 2, 3, 4, 5, 6].map((n) => ({
    kind: n === 1 ? "給与所得の種類が長い場合の文字列" : "給与",
    shumoku: "給料・賞与",
    payer_name: n === 2 ? "ｻﾝﾌﾟﾙ商事\n株式会社 😀" : `サンプル商事${n}`,
    payer_identifier: "東京都千代田区千代田1-1-1",
    income: 100_000 * n,
    withholding: 1_000 * n,
  })),
  shakaihoken_meisai: [1, 2, 3, 4].map((n) => ({ kind: `保険料${n}`, amount: 10_000 * n })),
  senjusha: [1, 2, 3].map((n) => ({
    name: `山田 専従${n}`,
    zokugara: "子",
    birthday: { era: "平成" as const, yy: 10 + n, mm: n, dd: n },
    kyuyo: 500_000,
  })),
  fuyo_shinzoku: [1, 2, 3, 4, 5].map((n) => ({
    name: `山田 扶養${n}`,
    zokugara: "子の配偶者の父母",
    birthday: { era: "平成" as const, yy: 20 + n, mm: n, dd: n },
    under16: true,
  })),
};

/** 土地・建物を売った年の申告書 (第一表・第二表・第三表。第四表は無い) */
export const INCOME_SEPARATE: IncomeReturnData = {
  ...INCOME_MINIMAL,
  shotokuzei: 326_500 + 1_349_850,
  bunri: SEPARATE_FULL,
};

/** 還付になる申告書 (納める税金ではなく、還付される税金の欄を使う) */
export const INCOME_REFUND: IncomeReturnData = {
  ...INCOME_MINIMAL,
  gensen_choshu: 400_000,
  shinkoku_nouzei: -66_644,
  osameru_zeikin: undefined,
  kanpu_zeikin: 66_644,
};

/** 画面 (aggregateBlueReturnData) が作るのと同じ範囲の、最小の決算書 */
export const BLUE_MINIMAL: BlueReturnData = {
  jigyo_kikan_jiko_from: "2025-01-01",
  jigyo_kikan_itaru_to: "2025-12-31",
  uriage: 8_000_000,
  shiire: 0,
  aoiro_tokubetsu_kojo: 650_000,
};

/** 型にある欄を全部埋めた決算書 (損益計算書・月別・減価償却・貸借対照表) */
export const BLUE_FULL: BlueReturnData = {
  jigyo_kikan_jiko_from: "2025-01-01",
  jigyo_kikan_itaru_to: "2025-12-31",
  uriage: 8_000_001,
  kishu_tanaoroshi: 100_002,
  shiire: 1_000_003,
  kimatsu_tanaoroshi: 120_004,

  sozeikoka: 10_001,
  nitsukuriunchin: 20_002,
  suidokonetsu: 30_003,
  ryohikotsu: 40_004,
  tsushin: 50_005,
  kokoku: 60_006,
  settai: 70_007,
  songai_hoken: 80_008,
  shuzen: 90_009,
  shomohin: 100_010,
  genka_shokyaku: 110_011,
  fukuri_kosei: 120_012,
  kyuryo_chinkin: 130_013,
  gaichu_kochin: 140_014,
  rishi_waribiki: 150_015,
  chidai_yachin: 160_016,
  kashidaore: 170_017,
  zappi: 180_018,

  senjusha_kyuyo: 960_005,
  kashidaore_hikiate_kuriire: 5_006,
  aoiro_tokubetsu_kojo: 650_000,

  monthly: Array.from({ length: 12 }, (_, i) => ({
    income: 600_000 + i * 1_000,
    cost: 80_000 + i * 100,
  })),
  kaji_shohi: 12_345,
  zatsu_shunyu: 23_456,

  depreciation: [
    {
      name: "普通自動車",
      quantity: "1台",
      acquired: "2025-06",
      acquired_price: 6_000_000,
      depreciation_base: 6_000_000,
      method: "定額",
      useful_years: 6,
      rate: 0.167,
      months: 7,
      depreciation_year: 584_500,
      business_use_ratio: 80,
      expense_amount: 467_600,
      book_value_kimatsu: 5_415_500,
      note: "事業専用割合 80%",
    },
    {
      name: "ノートパソコン",
      acquired: "2024-03",
      acquired_price: 300_000,
      depreciation_base: 300_000,
      method: "定額",
      useful_years: 4,
      rate: 0.25,
      months: 12,
      depreciation_year: 75_000,
      business_use_ratio: 100,
      expense_amount: 75_000,
      book_value_kimatsu: 162_500,
    },
  ],

  bs: {
    kimatsu_date: "2025-12-31",
    // 追加科目 (専用の欄が無い科目) は、資産・負債それぞれ 7 行まで。科目名は 10 文字まで
    extra_assets: [
      { name: "仮払金", kishu: 1_001, kimatsu: 1_002 },
      { name: "ソフトウェア", kimatsu: 2_002 },
      { name: "敷金", kishu: 3_001 },
      { name: "差入保証金", kishu: 4_001, kimatsu: 4_002 },
      { name: "仮払消費税", kimatsu: -5_002 },
      { name: "未収入金", kishu: 6_001, kimatsu: 6_002 },
      { name: "その他", kishu: 7_001, kimatsu: 7_002 },
    ],
    extra_liabilities: [
      { name: "未払消費税", kishu: 1_101, kimatsu: 1_102 },
      { name: "仮受消費税", kimatsu: 2_102 },
      { name: "仮受金", kishu: 3_101 },
      { name: "未払費用（とても長い科目の名前）", kishu: 4_101, kimatsu: 4_102 },
      { name: "源泉所得税預り", kimatsu: 5_102 },
      { name: "長期未払金", kishu: 6_101, kimatsu: 6_102 },
      { name: "その他", kishu: 7_101, kimatsu: 7_102 },
    ],
    genkin_kishu: 100_001,
    genkin_kimatsu: 110_002,
    toza_kishu: 200_003,
    toza_kimatsu: 210_004,
    teiki_kishu: 300_005,
    teiki_kimatsu: 310_006,
    sonota_yokin_kishu: 400_007,
    sonota_yokin_kimatsu: 410_008,
    uketori_tegata_kishu: 500_009,
    uketori_tegata_kimatsu: 510_010,
    urikake_kishu: 600_011,
    urikake_kimatsu: 610_012,
    yuka_shoken_kishu: 700_013,
    yuka_shoken_kimatsu: 710_014,
    tanaoroshi_kishu: 100_002,
    tanaoroshi_kimatsu: 120_004,
    maebarai_kishu: 800_015,
    maebarai_kimatsu: 810_016,
    kashitsuke_kishu: 900_017,
    kashitsuke_kimatsu: 910_018,
    tatemono_kishu: 1_000_019,
    tatemono_kimatsu: 1_010_020,
    tatemono_fuzoku_kishu: 1_100_021,
    tatemono_fuzoku_kimatsu: 1_110_022,
    kikai_kishu: 1_200_023,
    kikai_kimatsu: 1_210_024,
    sharyo_kishu: 1_300_025,
    sharyo_kimatsu: 1_310_026,
    kogu_kishu: 1_400_027,
    kogu_kimatsu: 1_410_028,
    tochi_kishu: 1_500_029,
    tochi_kimatsu: 1_510_030,
    jigyonushi_kashi_kimatsu: 1_600_031,
    shisan_goukei_kishu: 12_200_207,
    shisan_goukei_kimatsu: 13_960_247,

    shiharai_tegata_kishu: 10_001,
    shiharai_tegata_kimatsu: 11_002,
    kaikake_kishu: 20_003,
    kaikake_kimatsu: 21_004,
    kariirekin_kishu: 30_005,
    kariirekin_kimatsu: 31_006,
    miharaikin_kishu: 40_007,
    miharaikin_kimatsu: 41_008,
    maeuke_kishu: 50_009,
    maeuke_kimatsu: 51_010,
    azukari_kishu: 60_011,
    azukari_kimatsu: 61_012,
    kashidaore_hikiate_kishu: 70_013,
    kashidaore_hikiate_kimatsu: 71_014,
    motoire_kishu: 11_919_958,
    motoire_kimatsu: 11_919_958,
    jigyonushi_kari_kimatsu: 800_015,
    aoiro_mae_shotoku_kimatsu: 953_024,
    fusai_goukei_kishu: 12_200_207,
    fusai_goukei_kimatsu: 13_960_247,
  },
};

/** 第一表の欄だけの、本則課税の申告 (税率ごとの内訳なし) */
export const SHOHI_STANDARD: ConsumptionTaxStandardData = {
  kazei_from: "2025-01-01",
  kazei_to: "2025-12-31",
  kazei_hyojun: 8_000_000,
  shohizei: 624_000,
  kojo_zeigaku: 234_000,
  sashihiki_zeigaku: 390_000,
  nofu_zeigaku: 390_000,
  chihou_kazei_hyojun: 390_000,
  jouto_wari_gaku: 110_000,
  nofu_jouto_wari: 110_000,
  total_nofu: 500_000,
};

/** 型にある欄を全部埋めた、本則課税の申告 (軽減税率の売上・中間納付あり) */
export const SHOHI_STANDARD_FULL: ConsumptionTaxStandardData = {
  ...SHOHI_STANDARD,
  taika_by_rate: { reduced: 1_000_500, standard: 7_000_900 },
  shohizei: 608_400,
  shohizei_by_rate: { reduced: 62_400, standard: 546_000 },
  kojo_kadai_chosei: 1_001,
  kojo_fusoku_kanpu: 0,
  sashihiki_zeigaku: 375_400,
  chukan_nofu: 100_000,
  nofu_zeigaku: 275_400,
  chihou_kazei_hyojun: 375_400,
  jouto_wari_gaku: 105_800,
  jouto_wari_kanpu: 0,
  chukan_jouto_wari: 28_200,
  nofu_jouto_wari: 77_600,
  total_nofu: 353_000,
  kojo_keisan_hoho: "ikkatsu",
  kazei_shisan_taika: 8_001_400,
  shisan_taika: 8_501_400,
};

/** 控除の方が多く、還付になる本則課税の申告 */
export const SHOHI_STANDARD_REFUND: ConsumptionTaxStandardData = {
  kazei_from: "2025-01-01",
  kazei_to: "2025-12-31",
  kazei_hyojun: 1_000_000,
  taika_by_rate: { reduced: 0, standard: 1_000_300 },
  shohizei: 78_000,
  shohizei_by_rate: { reduced: 0, standard: 78_000 },
  kojo_zeigaku: 150_000,
  kojo_fusoku_kanpu: 72_000,
  sashihiki_zeigaku: 0,
  nofu_zeigaku: 0,
  chihou_kazei_hyojun: 0,
  jouto_wari_gaku: 0,
  jouto_wari_kanpu: 20_307,
  nofu_jouto_wari: 0,
  total_nofu: -92_307,
  kojo_keisan_hoho: "zengaku",
  kazei_shisan_taika: 1_000_300,
  shisan_taika: 1_000_300,
};

/** 第一表の欄だけの、簡易課税の申告 (第 5 種) */
export const SHOHI_SIMPLIFIED: ConsumptionTaxSimplifiedData = {
  kazei_from: "2025-01-01",
  kazei_to: "2025-12-31",
  jigyo_kubun: 5,
  kazei_hyojun: 8_000_000,
  shohizei: 624_000,
  kojo_zeigaku: 312_000,
  sashihiki_zeigaku: 312_000,
  nofu_zeigaku: 312_000,
  chihou_kazei_hyojun: 312_000,
  jouto_wari_gaku: 88_000,
  nofu_jouto_wari: 88_000,
  total_nofu: 400_000,
};

/** 型にある欄を全部埋めた、簡易課税の申告 (軽減税率の売上・中間納付あり) */
export const SHOHI_SIMPLIFIED_FULL: ConsumptionTaxSimplifiedData = {
  ...SHOHI_SIMPLIFIED,
  taika_by_rate: { reduced: 1_000_500, standard: 7_000_900 },
  shohizei: 608_400,
  shohizei_by_rate: { reduced: 62_400, standard: 546_000 },
  kojo_zeigaku: 304_200,
  kojo_fusoku_kanpu: 0,
  sashihiki_zeigaku: 304_200,
  chukan_nofu: 100_000,
  nofu_zeigaku: 204_200,
  chihou_kazei_hyojun: 304_200,
  jouto_wari_gaku: 85_800,
  jouto_wari_kanpu: 0,
  chukan_jouto_wari: 28_200,
  nofu_jouto_wari: 57_600,
  total_nofu: 261_800,
  kazei_uriage: 8_001_400,
};

/**
 * 減価償却の明細が 1 枚 (7 行) に収まらない決算書 (9 行 → 次葉が要る)。
 * 桁の多い償却率・範囲の外の耐用年数と月数・昭和の取得年月・長い名前と摘要も混ぜてある。
 */
export const BLUE_MANY_ASSETS: BlueReturnData = {
  ...BLUE_MINIMAL,
  genka_shokyaku: 450_000,
  depreciation: Array.from({ length: 9 }, (_, i) => ({
    name: i === 0 ? "名前がとても長い減価償却資産 (事務所の内装工事一式)" : `資産${i + 1}`,
    quantity: i === 1 ? "1,234.56平方メートル相当の面積" : "1台",
    acquired: i === 2 ? "1988-04" : i === 3 ? "2019-04" : `2024-0${i + 1}`,
    acquired_price: 500_000 + i,
    depreciation_base: 500_000 + i,
    method: i === 4 ? "一括償却" : "定額",
    useful_years: i === 4 ? 0 : i === 5 ? 1 : 5,
    rate: i === 6 ? 0.3334 : 0.2,
    months: i === 7 ? 0 : 12,
    depreciation_year: 50_000 + i,
    business_use_ratio: i === 8 ? 33.333 : 100,
    expense_amount: 50_000,
    book_value_kimatsu: 300_000 - i,
    note: i === 0 ? "摘要がとても長い場合の文字列 (15 文字を超える)" : undefined,
  })),
};

/** 赤字の年の決算書 (青色申告特別控除は引けない → 所得金額はマイナスのまま) */
export const BLUE_LOSS: BlueReturnData = {
  jigyo_kikan_jiko_from: "2025-01-01",
  jigyo_kikan_itaru_to: "2025-12-31",
  uriage: 1_000_000,
  shiire: 0,
  chidai_yachin: 1_500_000,
  aoiro_tokubetsu_kojo: 650_000,
};

// ──────────────────────────────────────────────────────────
// 画面と同じ経路 (DB の行 → mapping.ts → XTX) を通すための、アプリの形のデータ
// ──────────────────────────────────────────────────────────

/** 給与の源泉徴収票 (2025 年分) */
export const APP_SLIP: WithholdingSlip = {
  id: "ws-1",
  user_id: "local-user",
  year: 2025,
  income_kind: "salary",
  shumoku: null,
  payer_name: "株式会社サンプル",
  payer_address: "東京都千代田区千代田1-1-1",
  payment_amount: 1_200_000,
  withholding_tax: 20_000,
  social_insurance: 0,
  life_insurance_deduction: 0,
  earthquake_insurance_deduction: 0,
  housing_loan_deduction: 0,
  dependents_count: 0,
  image_url: null,
  ocr_text: null,
  created_at: "",
};

/**
 * 確定申告ページの入力 (青色・2025 年分): 売上 8,000,000 / 経費 3,000,000 / 給与 1,200,000
 * (源泉徴収税額 20,000) / 国民年金など 600,000。
 *   事業所得 5,000,000 − 650,000 = 4,350,000 / 給与所得 1,200,000 − 650,000 = 550,000 / 合計 4,900,000
 *   基礎控除 630,000 (2025 年分・489 万円超) → 課税される所得 3,670,000 → 所得税 306,500 / 復興 6,436
 *   312,936 − 20,000 = 292,936 → 百円未満切捨て 292,900
 */
export const APP_RETURN_INPUT: IncomeTaxReturnInput = {
  year: 2025,
  returnType: "blue",
  revenue: 8_000_000,
  expense: 3_000_000,
  slips: [APP_SLIP],
  extraSocialInsurance: 600_000,
  extraWithholding: 0,
  lifeInsurance: 0,
  earthquakeInsurance: 0,
  spouse: 0,
  dependents: 0,
  medical: 0,
  smallBusiness: 0,
};

/** 確定申告ページが保存する行 (APP_RETURN_INPUT を計算した結果) */
export function appTaxReturn(input: IncomeTaxReturnInput = APP_RETURN_INPUT): TaxReturn {
  return {
    id: `tr-${input.year}`,
    user_id: "local-user",
    ...taxReturnColumns(input, computeIncomeTaxReturn(input)),
    consumption_tax_amount: 0,
    consumption_tax_type: "standard",
    my_number_encrypted: null,
    etax_submission_id: null,
    etax_submitted_at: null,
    created_at: "",
    updated_at: "",
  };
}

export const APP_TAX_RETURN: TaxReturn = appTaxReturn();

/** APP_TAX_RETURN と辻褄の合う仕訳 (売上 8,000,000 / 経費 3,000,000) */
export const APP_JOURNALS: JournalLike[] = [
  {
    id: "j-1",
    date: "2025-03-31",
    lines: [
      { account_code: "400", debit_amount: 0, credit_amount: 8_000_000 },
      { account_code: "110", debit_amount: 8_000_000, credit_amount: 0 },
    ],
  },
  {
    id: "j-2",
    date: "2025-11-30",
    lines: [
      { account_code: "621", debit_amount: 3_000_000, credit_amount: 0 },
      { account_code: "110", debit_amount: 0, credit_amount: 3_000_000 },
    ],
  },
];

export const APP_ASSET: FixedAsset = {
  id: "fa-1",
  user_id: "local-user",
  name: "普通自動車",
  asset_account_code: "162",
  acquisition_date: "2025-06-15",
  acquisition_cost: 6_000_000,
  useful_life_years: 6,
  depreciation_method: "straight_line",
  business_ratio: 80,
  residual_value: 0,
  status: "active",
  disposed_at: null,
  notes: null,
  created_at: "",
};

export const APP_DEPRECIATION: FixedAssetDepreciation = {
  id: "d-1",
  fixed_asset_id: "fa-1",
  fiscal_year: 2025,
  depreciation_amount: 584_500,
  book_value_after: 5_415_500,
  posted_journal_id: "j-9",
  created_at: "",
};
