import { describe, it, expect } from "vitest";
import { birthdayToWareki, isoToWareki, yearMonthToWareki, yearToWareki } from "@/lib/etax/codes";

describe("生年月日を和暦に (元号は年ではなく日付で決まる)", () => {
  it("元号の変わり目の前の日・その日", () => {
    expect(birthdayToWareki("1912-07-29")).toEqual({ era: "明治", yy: 45, mm: 7, dd: 29 });
    expect(birthdayToWareki("1912-07-30")).toEqual({ era: "大正", yy: 1, mm: 7, dd: 30 });
    expect(birthdayToWareki("1926-12-24")).toEqual({ era: "大正", yy: 15, mm: 12, dd: 24 });
    expect(birthdayToWareki("1926-12-25")).toEqual({ era: "昭和", yy: 1, mm: 12, dd: 25 });
    expect(birthdayToWareki("1989-01-07")).toEqual({ era: "昭和", yy: 64, mm: 1, dd: 7 });
    expect(birthdayToWareki("1989-01-08")).toEqual({ era: "平成", yy: 1, mm: 1, dd: 8 });
    expect(birthdayToWareki("2019-04-30")).toEqual({ era: "平成", yy: 31, mm: 4, dd: 30 });
    expect(birthdayToWareki("2019-05-01")).toEqual({ era: "令和", yy: 1, mm: 5, dd: 1 });
  });

  it("ふつうの日付", () => {
    expect(birthdayToWareki("1985-04-02")).toEqual({ era: "昭和", yy: 60, mm: 4, dd: 2 });
    expect(birthdayToWareki("2010-05-01")).toEqual({ era: "平成", yy: 22, mm: 5, dd: 1 });
    expect(birthdayToWareki("2026-12-31")).toEqual({ era: "令和", yy: 8, mm: 12, dd: 31 });
  });

  it("読めない日付は null", () => {
    expect(birthdayToWareki("")).toBeNull();
    expect(birthdayToWareki(null)).toBeNull();
    expect(birthdayToWareki("1985/04/02")).toBeNull();
    expect(birthdayToWareki("1985-13-02")).toBeNull();
    expect(birthdayToWareki("1867-12-31")).toBeNull();
  });
});

describe("日付・年月・年分を和暦に (isoToWareki・yearMonthToWareki・yearToWareki)", () => {
  it("日付は、元号の変わり目を日付で見る", () => {
    expect(isoToWareki("2019-04-30")).toEqual({ era: "平成", yy: 31, mm: 4, dd: 30 });
    expect(isoToWareki("2019-05-01")).toEqual({ era: "令和", yy: 1, mm: 5, dd: 1 });
    expect(isoToWareki("1989-01-07")).toEqual({ era: "昭和", yy: 64, mm: 1, dd: 7 });
    expect(isoToWareki("1989-01-08")).toEqual({ era: "平成", yy: 1, mm: 1, dd: 8 });
    expect(isoToWareki("2026-12-31")).toEqual({ era: "令和", yy: 8, mm: 12, dd: 31 });
  });

  it("年月は、その月の末日の元号 (減価償却資産の取得年月)", () => {
    expect(yearMonthToWareki(2019, 4)).toEqual({ era: "平成", yy: 31 });
    expect(yearMonthToWareki(2019, 5)).toEqual({ era: "令和", yy: 1 });
    expect(yearMonthToWareki(1989, 1)).toEqual({ era: "平成", yy: 1 });
    expect(yearMonthToWareki(1988, 12)).toEqual({ era: "昭和", yy: 63 });
    expect(yearMonthToWareki(2026, 6)).toEqual({ era: "令和", yy: 8 });
  });

  it("年分は年で決める (2019 年分は令和元年分)", () => {
    expect(yearToWareki(2019)).toEqual({ era: "令和", yy: 1 });
    expect(yearToWareki(2018)).toEqual({ era: "平成", yy: 30 });
  });
});
