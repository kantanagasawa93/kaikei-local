/**
 * e-Tax で使うコード・列挙値をまとめる。
 *
 * 税務署コードは膨大 (全国 500 以上) あるので、
 * 実データは別途 e-tax07 (手続一覧) や国税庁の公開 CSV から取り込む。
 * ここでは型定義とユーティリティを用意する。
 */

import type { EraName, WarekiDate } from "./types";

/**
 * 暦年 → 和暦の年。**年分 (2019 年分 = 令和元年分) に使う**。
 *   2019 → {era:"令和", yy:1}
 *   2025 → {era:"令和", yy:7}
 *
 * 日付・年月には使わない (2019 年 4 月 30 日までは平成 31 年)。日付は isoToWareki、年月は yearMonthToWareki。
 */
export function yearToWareki(ce: number): { era: EraName; yy: number } {
  if (ce >= 2019) return { era: "令和", yy: ce - 2018 };
  if (ce >= 1989) return { era: "平成", yy: ce - 1988 };
  if (ce >= 1926) return { era: "昭和", yy: ce - 1925 };
  if (ce >= 1912) return { era: "大正", yy: ce - 1911 };
  return { era: "明治", yy: ce - 1867 };
}

/**
 * 日付 → 元号と年。元号の変わり目を日付で見る。
 *   令和: 2019-05-01 〜 / 平成: 1989-01-08 〜 / 昭和: 1926-12-25 〜 / 大正: 1912-07-30 〜 / それより前は明治 (1868 年から)
 */
function eraOfDate(y: number, mm: number, dd: number): { era: EraName; yy: number } | null {
  const key = y * 10_000 + mm * 100 + dd;
  if (key >= 2019_05_01) return { era: "令和", yy: y - 2018 };
  if (key >= 1989_01_08) return { era: "平成", yy: y - 1988 };
  if (key >= 1926_12_25) return { era: "昭和", yy: y - 1925 };
  if (key >= 1912_07_30) return { era: "大正", yy: y - 1911 };
  if (y < 1868) return null;
  return { era: "明治", yy: y - 1867 };
}

/**
 * YYYY-MM-DD → WarekiDate 変換。元号は日付で決まる (2019-04-30 は平成 31 年)。
 * 月日が読めない時だけ、年で決める (呼ぶ側が isValidWareki で弾く)。
 */
export function isoToWareki(iso: string): WarekiDate {
  const [y, m, d] = iso.split("-").map((s) => parseInt(s, 10));
  const byDate = m >= 1 && m <= 12 && d >= 1 && d <= 31 ? eraOfDate(y, m, d) : null;
  const { era, yy } = byDate ?? yearToWareki(y);
  return { era, yy, mm: m, dd: d };
}

/**
 * 年月 → 和暦の年 (その月の末日の元号)。2019 年 4 月は平成 31 年、5 月から令和元年。1989 年 1 月は平成元年。
 * 減価償却資産の取得年月のように、日が無い欄に使う。
 */
export function yearMonthToWareki(y: number, m: number): { era: EraName; yy: number } {
  return (m >= 1 && m <= 12 ? eraOfDate(y, m, 31) : null) ?? yearToWareki(y);
}

/**
 * 生年月日 (YYYY-MM-DD) → 和暦。元号の変わり目を日付で見る (生年月日は、元号と年の組で年齢を計算される)。
 *   令和: 2019-05-01 〜 / 平成: 1989-01-08 〜 / 昭和: 1926-12-25 〜 / 大正: 1912-07-30 〜 / それより前は明治
 * 読めない日付は null (isoToWareki は、読めない月日でも値を返す)
 */
export function birthdayToWareki(iso: string | null | undefined): WarekiDate | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso ?? "");
  if (!m) return null;
  const y = Number(m[1]);
  const mm = Number(m[2]);
  const dd = Number(m[3]);
  if (mm < 1 || mm > 12 || dd < 1 || dd > 31) return null;
  const e = eraOfDate(y, mm, dd);
  return e ? { ...e, mm, dd } : null;
}

/**
 * 数値を日本語形式の金額文字列 (カンマ区切り) に。プレビュー用。
 */
export function formatYen(amount: number): string {
  return amount.toLocaleString("ja-JP");
}

/**
 * 和暦を「令和7年1月1日」形式に。プレビュー用。
 */
export function formatWareki(d: WarekiDate): string {
  return `${d.era}${d.yy}年${d.mm}月${d.dd}日`;
}

/**
 * 手続 ID 一覧。XTX のルート要素 (DATA の子) 名として使う。
 *
 * 注意: 所得税関係は「申告書」「青色決算書」等の帳票が別々ではなく、
 * RKO0010 (所得税及び復興特別所得税申告) という1つの手続の中に
 * KOA020 (申告書) / KOA210 (青色決算書) / KOA140 (収支内訳書) 等が
 * 兄弟要素として入る。
 *
 * 消費税は RSH0010 (一般) と RSH0030 (簡易) が別手続き。
 */
export const PROCEDURE_CODES = {
  /** 所得税及び復興特別所得税申告 (確定申告書・青色申告決算書を包含する大枠) */
  SHOTOKU_SHINKOKU: "RKO0010",
  /** 消費税及び地方消費税申告 (一般・個人) */
  SHOHI_KOJIN_IPPAN: "RSH0010",
  /** 消費税及び地方消費税申告 (簡易課税・個人) */
  SHOHI_KOJIN_KANI: "RSH0030",
  /** 純損失の金額の繰戻しによる所得税の還付請求 (確定申告とは別の手続き。請求書 KOZ090 が 1 枚) */
  KURIMODOSHI_KANPU: "PKO0220",
} as const;

export type ProcedureCode = (typeof PROCEDURE_CODES)[keyof typeof PROCEDURE_CODES];

/**
 * 手続きの名称。IT 部の TETSUZUKI (procedure_NM) に書く。
 * 手続きの XSD (RKO0010-250.xsd など) の冒頭に書かれている名称そのまま。
 */
export const PROCEDURE_NAMES: Record<ProcedureCode, string> = {
  RKO0010: "所得税及び復興特別所得税申告",
  RSH0010: "消費税及び地方消費税申告(一般・個人)",
  RSH0030: "消費税及び地方消費税申告(簡易課税・個人)",
  PKO0220: "純損失の金額の繰戻しによる所得税の還付請求",
};

/**
 * 令和7年分 (2025年分) で使う帳票バージョン。
 *
 * 手続:
 *   - RKO0010: 25.0.0 (2025-08-15) 所得税申告 手続ID wrapper (令和7年分)
 *   - RSH0010: 23.2.0 (2023-11-27) 消費税 (一般・個人) ※令和7年分未公開、最新流用
 *   - RSH0030: 23.2.0 (2023-11-27) 消費税 (簡易・個人) ※同上
 *   - PKO0220: 23.1.0 (2023-10-05) 純損失の金額の繰戻しによる所得税の還付請求
 *
 * 内包帳票:
 *   - KOA020: 23.0 (2025-08-15) 申告書第一表・第二表 (令和7年分)
 *   - KOA210: 11.0 (2023-09-27) 青色申告決算書 (一般用) ※安定版
 */
export const FORM_VERSIONS = {
  [PROCEDURE_CODES.SHOTOKU_SHINKOKU]: "25.0.0",
  [PROCEDURE_CODES.SHOHI_KOJIN_IPPAN]: "23.2.0",
  [PROCEDURE_CODES.SHOHI_KOJIN_KANI]: "23.2.0",
  [PROCEDURE_CODES.KURIMODOSHI_KANPU]: "23.1.0",
} as const;

/**
 * 帳票個別部分のバージョン (RKO0010 内に埋め込むサブ帳票用)
 */
export const EMBEDDED_FORM_VERSIONS = {
  KOA020: "23.0",
  KOA210: "11.0",
  /** 国庫補助金等の総収入金額不算入に関する明細書 (固定資産を買うための補助金) */
  KOB210: "3.0",
  /** 譲渡所得の内訳書 (確定申告書付表)【総合譲渡用】 (車・機械などを売った年。資産ごとに 1 枚) */
  KOC020: "8.0",
  /** 純損失の金額の繰戻しによる所得税の還付請求書 — PKO0220 の中 */
  KOZ090: "7.0",
  /** 消費税の申告書 (一般用) 第一表・第二表 — RSH0010 の中 */
  SHA010: "10.0",
  /** 消費税の申告書 (簡易課税用) 第一表・第二表 — RSH0030 の中 */
  SHA020: "9.0",
  /** 付表 1-3 (税率別消費税額計算表・本則課税) — RSH0010 の中 */
  SHB017: "2.0",
  /** 付表 2-3 (課税売上割合・控除対象仕入税額等の計算表) — RSH0010 の中 */
  SHB033: "2.0",
  /** 付表 4-3 (税率別消費税額計算表・簡易課税) — RSH0030 の中 */
  SHB047: "1.0",
  /** 付表 5-3 (控除対象仕入税額等の計算表・簡易課税) — RSH0030 の中 */
  SHB067: "1.0",
  /** 付表 6 (税率別消費税額計算表 [小規模事業者に係る税額控除に関する経過措置を適用する課税期間用] = 2 割特例) */
  SHB070: "1.0",
} as const;

/**
 * XTX 名前空間 URI。
 */
export const NAMESPACES = {
  general: "http://xml.e-tax.nta.go.jp/XSD/general",
  shotoku: "http://xml.e-tax.nta.go.jp/XSD/shotoku",
  shohi: "http://xml.e-tax.nta.go.jp/XSD/shohi",
  kyotsu: "http://xml.e-tax.nta.go.jp/XSD/kyotsu",
  somu: "http://xml.e-tax.nta.go.jp/XSD/somu",
  dsig: "http://www.w3.org/2000/09/xmldsig#",
  rdf: "http://www.w3.org/1999/02/22-rdf-syntax-ns#",
} as const;

/**
 * softNM 属性値を構築。仕様上は "ソフト名△会社名" で △ は半角スペース。
 */
export function buildSoftNM(softName: string, vendor: string): string {
  return `${softName} ${vendor}`;
}

/**
 * 推奨ファイル名を生成。e-Tax Web版でアップロードしやすい形式。
 *   KOA020_令和7年分_20260220.xtx
 */
export function buildXtxFileName(
  procedureCode: string,
  fiscalYear: number,
  sakuseiDay: string
): string {
  const wy = yearToWareki(fiscalYear);
  const d = sakuseiDay.replace(/-/g, "");
  return `${procedureCode}_${wy.era}${wy.yy}年分_${d}.xtx`;
}
