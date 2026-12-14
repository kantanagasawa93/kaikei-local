/**
 * 家族の情報から求める所得控除 (純関数): 配偶者控除・配偶者特別控除・扶養控除・特定親族特別控除・障害者控除・
 * 寡婦控除・ひとり親控除。確定申告ページで家族を登録すると、本人の合計所得金額とあわせて自動で計算する。
 *
 * 金額と所得の要件の出所 (国税庁タックスアンサー。令和 8 年 4 月 1 日現在の法令):
 *   No.1191 配偶者控除 / No.1195 配偶者特別控除 / No.1180 扶養控除 / No.1177 特定親族特別控除 /
 *   No.1160 障害者控除 / No.1170 寡婦控除 / No.1171 ひとり親控除
 *
 * 年分で変わるもの:
 *   配偶者・扶養親族の合計所得金額の要件: 2019 年分まで 38 万円 / 2020〜2024 年分 48 万円 / 2025 年分 58 万円 /
 *   2026 年分から 62 万円
 *   特定親族特別控除: 2025 年分から (19 歳以上 23 歳未満で、合計所得金額が要件を超え 123 万円以下の親族)
 *
 * 扱っていないもの: 国外に住む親族 (送金の書類・年齢の制限)・勤労学生控除・事実婚の判定 (寡婦・ひとり親)。
 */

export type DisabilityKind = "none" | "general" | "special";

export interface FamilySpouse {
  name: string;
  /** 生年月日 (YYYY-MM-DD) */
  birthday: string;
  /** その年の合計所得金額 (給与だけの人は「給与の収入 − 給与所得控除」) */
  income: number;
  disability: DisabilityKind;
  /** 同居している (特別障害者の時は同居特別障害者になる) */
  livesTogether: boolean;
  /** 青色事業専従者として給与を受けている・白色申告の事業専従者 (控除の対象にならない) */
  businessEmployee?: boolean;
}

export interface FamilyDependent {
  name: string;
  /** 続柄 (子・父・母など。申告書には 5 文字まで) */
  relation: string;
  birthday: string;
  income: number;
  disability: DisabilityKind;
  livesTogether: boolean;
  /** 本人か配偶者の父母・祖父母など (直系尊属)。70 歳以上で同居なら「同居老親等」 */
  linealAscendant?: boolean;
  businessEmployee?: boolean;
}

/** 本人の区分: 寡婦 (夫と死別・離婚した後、婚姻していない) / ひとり親 (婚姻しておらず、生計を一にする子がいる) */
export type SelfStatus = "none" | "widow" | "single_parent";

/** 寡婦の原因 (申告書第二表「本人に関する事項」): 1 死別 / 2 離婚 / 3 生死不明 / 4 未帰還 */
export type WidowCause = 1 | 2 | 3 | 4;

export interface FamilyInfo {
  self: {
    disability: DisabilityKind;
    status: SelfStatus;
    widowCause?: WidowCause;
  };
  spouse: FamilySpouse | null;
  dependents: FamilyDependent[];
}

export const EMPTY_FAMILY: FamilyInfo = { self: { disability: "none", status: "none" }, spouse: null, dependents: [] };

/** 家族の情報が何も入っていない (本人の区分なし・配偶者なし・親族なし) */
export function isEmptyFamily(f: FamilyInfo | null | undefined): boolean {
  if (!f) return true;
  return f.self.disability === "none" && f.self.status === "none" && !f.spouse && f.dependents.length === 0;
}

/** 同一生計配偶者・扶養親族の合計所得金額の上限 */
export function dependentIncomeLimit(year: number): number {
  if (year >= 2026) return 620_000;
  if (year >= 2025) return 580_000;
  if (year >= 2020) return 480_000;
  return 380_000;
}

/** 配偶者特別控除・特定親族特別控除を受けられる、配偶者・親族の合計所得金額の上限 */
export const SPOUSE_SPECIAL_INCOME_MAX = 1_330_000;
export const SPECIFIC_RELATIVE_INCOME_MAX = 1_230_000;
/** 配偶者控除・配偶者特別控除を受けられる、本人の合計所得金額の上限 */
export const SPOUSE_OWN_INCOME_MAX = 10_000_000;
/** 寡婦控除・ひとり親控除を受けられる、本人の合計所得金額の上限 */
export const WIDOW_OWN_INCOME_MAX = 5_000_000;
export const WIDOW_DEDUCTION = 270_000;
export const SINGLE_PARENT_DEDUCTION = 350_000;
/** 特定親族特別控除が始まった年分 */
export const SPECIFIC_RELATIVE_FROM_YEAR = 2025;

/**
 * その年の 12 月 31 日の年齢。生年月日が読めない時は null。
 * 年齢は誕生日の前の日の終わりに 1 つ増える (年齢計算ニ関スル法律) ので、1 月 1 日生まれの人は
 * 12 月 31 日に次の年齢になっている (例: 1956-01-01 生まれは、2025 年分で 70 歳)
 */
export function ageAtYearEnd(birthday: string | null | undefined, year: number): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(birthday ?? "");
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (y < 1880 || mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  const age = year - y + (mo === 1 && d === 1 ? 1 : 0);
  return age >= 0 ? age : null;
}

/** 本人の合計所得金額の区分: 0 = 900 万円以下 / 1 = 950 万円以下 / 2 = 1,000 万円以下 / null = 1,000 万円超 */
function ownBand(totalIncome: number): 0 | 1 | 2 | null {
  if (totalIncome > SPOUSE_OWN_INCOME_MAX) return null;
  if (totalIncome > 9_500_000) return 2;
  if (totalIncome > 9_000_000) return 1;
  return 0;
}

const SPOUSE_GENERAL = [380_000, 260_000, 130_000] as const;
const SPOUSE_ELDERLY = [480_000, 320_000, 160_000] as const;

/**
 * 配偶者特別控除: 配偶者の合計所得金額の上限ごとの額 (本人の合計所得金額 900 万円以下 / 950 万円以下 / 1,000 万円以下)。
 * 2020 年分からの表。2018・2019 年分は、上限がどれも 10 万円低い (38 万円超 85 万円以下 〜 123 万円以下)
 */
const SPOUSE_SPECIAL_TABLE: ReadonlyArray<{ upTo: number; amounts: readonly [number, number, number] }> = [
  { upTo: 950_000, amounts: [380_000, 260_000, 130_000] },
  { upTo: 1_000_000, amounts: [360_000, 240_000, 120_000] },
  { upTo: 1_050_000, amounts: [310_000, 210_000, 110_000] },
  { upTo: 1_100_000, amounts: [260_000, 180_000, 90_000] },
  { upTo: 1_150_000, amounts: [210_000, 140_000, 70_000] },
  { upTo: 1_200_000, amounts: [160_000, 110_000, 60_000] },
  { upTo: 1_250_000, amounts: [110_000, 80_000, 40_000] },
  { upTo: 1_300_000, amounts: [60_000, 40_000, 20_000] },
  { upTo: SPOUSE_SPECIAL_INCOME_MAX, amounts: [30_000, 20_000, 10_000] },
];

/** 特定親族特別控除: 親族の合計所得金額の上限ごとの額 */
const SPECIFIC_RELATIVE_TABLE: ReadonlyArray<{ upTo: number; amount: number }> = [
  { upTo: 850_000, amount: 630_000 },
  { upTo: 900_000, amount: 610_000 },
  { upTo: 950_000, amount: 510_000 },
  { upTo: 1_000_000, amount: 410_000 },
  { upTo: 1_050_000, amount: 310_000 },
  { upTo: 1_100_000, amount: 210_000 },
  { upTo: 1_150_000, amount: 110_000 },
  { upTo: 1_200_000, amount: 60_000 },
  { upTo: SPECIFIC_RELATIVE_INCOME_MAX, amount: 30_000 },
];

const yenInt = (v: number | null | undefined): number => Math.max(0, Math.round(Number(v) || 0));

export type SpouseDeductionKind = "spouse" | "special";

/**
 * 配偶者控除・配偶者特別控除の額。
 *   配偶者の合計所得金額が要件以下 → 配偶者控除 (70 歳以上は老人控除対象配偶者)
 *   要件を超え 133 万円以下     → 配偶者特別控除
 * どちらも、本人の合計所得金額が 1,000 万円以下の年だけ
 */
export function spouseDeductionOf(
  year: number,
  ownTotalIncome: number,
  spouseIncome: number,
  spouseAge: number | null,
): { kind: SpouseDeductionKind | null; amount: number; elderly: boolean } {
  const band = ownBand(ownTotalIncome);
  const income = yenInt(spouseIncome);
  if (band === null) return { kind: null, amount: 0, elderly: false };
  if (income <= dependentIncomeLimit(year)) {
    const elderly = spouseAge !== null && spouseAge >= 70;
    return { kind: "spouse", amount: (elderly ? SPOUSE_ELDERLY : SPOUSE_GENERAL)[band], elderly };
  }
  const shift = year >= 2020 ? 0 : 100_000;
  const row = SPOUSE_SPECIAL_TABLE.find((r) => income <= r.upTo - shift);
  if (!row) return { kind: null, amount: 0, elderly: false };
  return { kind: "special", amount: row.amounts[band], elderly: false };
}

export type DependentKind =
  /** 16 歳未満 (扶養控除は無い。障害者控除・住民税の非課税の判定には数える) */
  | "under16"
  /** 一般の控除対象扶養親族 (16〜18 歳・23〜69 歳): 38 万円 */
  | "general"
  /** 特定扶養親族 (19〜22 歳): 63 万円 */
  | "specific"
  /** 老人扶養親族 (70 歳以上): 48 万円 */
  | "elderly"
  /** 同居老親等 (70 歳以上の直系尊属で同居): 58 万円 */
  | "elderly_cohabiting"
  /** 特定親族 (19〜22 歳で、所得が扶養親族の要件を超え 123 万円以下): 特定親族特別控除 */
  | "specific_relative";

/** 扶養控除の額 (扶養親族の年齢と同居から)。16 歳未満は 0 */
export function dependentDeductionOf(age: number, cohabitingAscendant: boolean): { kind: DependentKind; amount: number } {
  if (age < 16) return { kind: "under16", amount: 0 };
  if (age >= 70) {
    return cohabitingAscendant ? { kind: "elderly_cohabiting", amount: 580_000 } : { kind: "elderly", amount: 480_000 };
  }
  if (age >= 19 && age <= 22) return { kind: "specific", amount: 630_000 };
  return { kind: "general", amount: 380_000 };
}

/** 特定親族特別控除の額 (19〜22 歳・合計所得金額が扶養親族の要件を超え 123 万円以下)。当てはまらなければ 0 */
export function specificRelativeDeductionOf(year: number, age: number | null, income: number): number {
  if (year < SPECIFIC_RELATIVE_FROM_YEAR || age === null || age < 19 || age > 22) return 0;
  const v = yenInt(income);
  if (v <= dependentIncomeLimit(year)) return 0;
  return SPECIFIC_RELATIVE_TABLE.find((r) => v <= r.upTo)?.amount ?? 0;
}

/** 障害者控除の額: 障害者 27 万円 / 特別障害者 40 万円 / 同居特別障害者 (配偶者・扶養親族だけ) 75 万円 */
export function disabilityDeductionOf(kind: DisabilityKind, cohabitingFamily: boolean): number {
  if (kind === "special") return cohabitingFamily ? 750_000 : 400_000;
  if (kind === "general") return 270_000;
  return 0;
}

export interface DependentResult {
  /** 扶養親族・特定親族のどれにも当たらない時は null */
  kind: DependentKind | null;
  age: number | null;
  /** 扶養控除の額 */
  deduction: number;
  /** 特定親族特別控除の額 */
  specificRelative: number;
  /** 障害者控除の額 */
  disability: number;
}

export interface FamilyDeductions {
  /** 配偶者控除・配偶者特別控除 */
  spouseKind: SpouseDeductionKind | null;
  spouse: number;
  /** 70 歳以上の配偶者 (老人控除対象配偶者) */
  spouseElderly: boolean;
  /** 配偶者が同一生計配偶者 (所得が要件以下・事業専従者でない)。本人の所得が 1,000 万円を超えても、障害者控除は受けられる */
  spouseSameLivelihood: boolean;
  /** 親族ごとの結果 (FamilyInfo.dependents と同じ並び) */
  dependentResults: DependentResult[];
  /** 扶養控除の合計 */
  dependents: number;
  /** 特定親族特別控除の合計 */
  specificRelative: number;
  /** 障害者控除の合計 (本人 + 配偶者 + 扶養親族) */
  disability: number;
  disabilityDetail: { self: number; spouse: number; dependents: number };
  /** 寡婦控除・ひとり親控除 */
  widowKind: "widow" | "single_parent" | null;
  widow: number;
  /** 所得金額調整控除 (子ども・特別障害者等) の要件に当てはまる */
  incomeAdjustmentEligible: boolean;
  /** 控除を受けられなかった理由 (決まりどおりで、このまま申告できる) */
  notes: string[];
  /** 入力が足りない・食い違っていること (直すと額が変わるかもしれないので、利用者が確かめる) */
  problems: string[];
}

const yen = (v: number) => `${v.toLocaleString("ja-JP")} 円`;

/**
 * 家族の情報と本人の合計所得金額から、家族に関する所得控除を求める。
 * @param ownTotalIncome 本人の合計所得金額 (損益通算の後・繰越損失を差し引く前)
 */
export function computeFamilyDeductions(family: FamilyInfo, year: number, ownTotalIncome: number): FamilyDeductions {
  const notes: string[] = [];
  const problems: string[] = [];
  const limit = dependentIncomeLimit(year);
  const own = Math.max(0, Math.round(ownTotalIncome));

  // ── 配偶者 ──
  let spouseKind: SpouseDeductionKind | null = null;
  let spouse = 0;
  let spouseElderly = false;
  let spouseSameLivelihood = false;
  let spouseDisability = 0;
  const sp = family.spouse;
  if (sp) {
    const age = ageAtYearEnd(sp.birthday, year);
    const income = yenInt(sp.income);
    if (sp.businessEmployee) {
      notes.push("配偶者が事業専従者 (青色事業専従者として給与を受けている・白色申告の事業専従者) の年は、配偶者控除・配偶者特別控除を受けられません。");
    } else {
      spouseSameLivelihood = income <= limit;
      const r = spouseDeductionOf(year, own, income, age);
      spouseKind = r.kind;
      spouse = r.amount;
      spouseElderly = r.elderly;
      if (r.kind === null) {
        notes.push(
          own > SPOUSE_OWN_INCOME_MAX
            ? `合計所得金額 (${yen(own)}) が 1,000 万円を超えるので、配偶者控除・配偶者特別控除は受けられません。`
            : `配偶者の合計所得金額 (${yen(income)}) が 133 万円を超えるので、配偶者控除・配偶者特別控除は受けられません。`,
        );
      }
      if (age === null && r.kind === "spouse") {
        problems.push("配偶者の生年月日が入っていません。70 歳以上の時は控除額が増えるので、入れてください。");
      }
      if (spouseSameLivelihood) spouseDisability = disabilityDeductionOf(sp.disability, sp.livesTogether);
      else if (sp.disability !== "none") {
        notes.push(`配偶者の合計所得金額が ${yen(limit)} を超えるので、配偶者の障害者控除は受けられません。`);
      }
    }
  }

  // ── 扶養親族・特定親族 ──
  const dependentResults: DependentResult[] = family.dependents.map((d) => {
    const age = ageAtYearEnd(d.birthday, year);
    const income = yenInt(d.income);
    const label = d.name.trim() || "親族";
    if (d.businessEmployee) {
      notes.push(`${label}: 事業専従者の年は、扶養控除を受けられません。`);
      return { kind: null, age, deduction: 0, specificRelative: 0, disability: 0 };
    }
    if (age === null) {
      problems.push(`${label}: 生年月日が入っていないので、扶養控除を計算していません。`);
      return { kind: null, age, deduction: 0, specificRelative: 0, disability: 0 };
    }
    if (income <= limit) {
      const r = dependentDeductionOf(age, Boolean(d.linealAscendant) && d.livesTogether);
      return {
        kind: r.kind,
        age,
        deduction: r.amount,
        specificRelative: 0,
        disability: disabilityDeductionOf(d.disability, d.livesTogether),
      };
    }
    const specific = specificRelativeDeductionOf(year, age, income);
    if (specific > 0) {
      return { kind: "specific_relative", age, deduction: 0, specificRelative: specific, disability: 0 };
    }
    notes.push(
      `${label}: 合計所得金額 (${yen(income)}) が ${yen(limit)} を超えるので、扶養控除は受けられません` +
        (year >= SPECIFIC_RELATIVE_FROM_YEAR && age >= 19 && age <= 22
          ? " (123 万円以下なら特定親族特別控除を受けられます)。"
          : "。"),
    );
    return { kind: null, age, deduction: 0, specificRelative: 0, disability: 0 };
  });
  const dependents = dependentResults.reduce((a, r) => a + r.deduction, 0);
  const specificRelative = dependentResults.reduce((a, r) => a + r.specificRelative, 0);
  const dependentsDisability = dependentResults.reduce((a, r) => a + r.disability, 0);
  // 扶養親族 (所得が要件以下で、事業専従者でない人。16 歳未満も含む)
  const qualifying = family.dependents.filter((_, i) => {
    const k = dependentResults[i].kind;
    return k !== null && k !== "specific_relative";
  });

  // ── 本人 ──
  const selfDisability = disabilityDeductionOf(family.self.disability, false);
  let widowKind: "widow" | "single_parent" | null = null;
  let widow = 0;
  if (family.self.status !== "none") {
    const name = family.self.status === "widow" ? "寡婦控除" : "ひとり親控除";
    if (own > WIDOW_OWN_INCOME_MAX) {
      notes.push(`合計所得金額 (${yen(own)}) が 500 万円を超えるので、${name}は受けられません。`);
    } else if (sp) {
      problems.push(
        `配偶者を登録している年は、${name}を受けられません (その年の 12 月 31 日に婚姻している時)。` +
          "配偶者か、本人の区分のどちらかを直してください。",
      );
    } else if (family.self.status === "single_parent") {
      // 生計を一にする子 (総所得金額等が要件以下)。続柄は自由に書けるので、直系尊属でない扶養親族がいるかで見る
      if (qualifying.some((d) => !d.linealAscendant)) {
        widowKind = "single_parent";
        widow = SINGLE_PARENT_DEDUCTION;
      } else {
        problems.push(`ひとり親控除は、生計を一にする子 (所得が ${yen(limit)} 以下) がいる時だけです。親族に子を登録してください。`);
      }
    } else if (family.self.widowCause === 2 && qualifying.length === 0) {
      notes.push("離婚した後の寡婦控除は、扶養親族がいる時だけです (死別・生死不明の時は、扶養親族がいなくても受けられます)。");
    } else {
      widowKind = "widow";
      widow = WIDOW_DEDUCTION;
      // 生計を一にする子がいる人は、寡婦ではなく「ひとり親」(控除額が多い)。続柄は自由に書けるので、決めつけずに知らせる
      if (qualifying.some((d) => !d.linealAscendant)) {
        problems.push(
          "扶養親族に、生計を一にする子がいる時は、寡婦控除 (27 万円) ではなくひとり親控除 (35 万円) です。" +
            "当てはまる時は、本人の区分を「ひとり親」にしてください。",
        );
      }
    }
  }

  const specialInFamily =
    (spouseSameLivelihood && sp?.disability === "special") || qualifying.some((d) => d.disability === "special");
  const under23 = family.dependents.some((d, i) => {
    const r = dependentResults[i];
    return qualifying.includes(d) && r.age !== null && r.age < 23;
  });

  return {
    spouseKind,
    spouse,
    spouseElderly,
    spouseSameLivelihood,
    dependentResults,
    dependents,
    specificRelative,
    disability: selfDisability + spouseDisability + dependentsDisability,
    disabilityDetail: { self: selfDisability, spouse: spouseDisability, dependents: dependentsDisability },
    widowKind,
    widow,
    incomeAdjustmentEligible: family.self.disability === "special" || specialInFamily || under23,
    notes,
    problems,
  };
}

/** 所得金額調整控除 (子ども・特別障害者等) の要件に当てはまるか (本人の所得には関係しない) */
export function incomeAdjustmentEligible(family: FamilyInfo | null | undefined, year: number): boolean {
  return family ? computeFamilyDeductions(family, year, 0).incomeAdjustmentEligible : false;
}

/** 保存した家族の情報 (JSON) を読む。壊れた値・足りない欄は空の値で補う */
export function parseFamilyInfo(value: unknown): FamilyInfo | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Partial<FamilyInfo>;
  const disability = (x: unknown): DisabilityKind => (x === "general" || x === "special" ? x : "none");
  const person = (p: Partial<FamilyDependent>) => ({
    name: String(p.name ?? ""),
    birthday: /^\d{4}-\d{2}-\d{2}$/.test(String(p.birthday ?? "")) ? String(p.birthday) : "",
    income: yenInt(p.income),
    disability: disability(p.disability),
    livesTogether: p.livesTogether !== false,
    businessEmployee: Boolean(p.businessEmployee),
  });
  const status = v.self?.status === "widow" || v.self?.status === "single_parent" ? v.self.status : "none";
  const cause = Number(v.self?.widowCause);
  return {
    self: {
      disability: disability(v.self?.disability),
      status,
      ...(status === "widow" && [1, 2, 3, 4].includes(cause) ? { widowCause: cause as WidowCause } : {}),
    },
    spouse: v.spouse && typeof v.spouse === "object" ? person(v.spouse) : null,
    dependents: Array.isArray(v.dependents)
      ? v.dependents
          .filter((d) => d && typeof d === "object")
          .map((d) => ({
            ...person(d),
            relation: String(d.relation ?? ""),
            linealAscendant: Boolean(d.linealAscendant),
          }))
      : [],
  };
}
