export interface ParsedTransaction {
  date: string;
  description: string;
  amount: number;
  is_income: boolean;
  balance_after: number | null;
  suggested_account_code: string | null;
  suggested_account_name: string | null;
}

/**
 * CSV の文字列を行・列に分ける (引用符の中のカンマは区切りにしない)。
 * 銀行・カードの明細の読み取りは bank-csv.ts (列の見つけ方・金額・日付の読み方)
 */
export function parseCSV(csvText: string): string[][] {
  const lines = csvText.split(/\r?\n/).filter((l) => l.trim());
  return lines.map((line) => {
    const result: string[] = [];
    let current = "";
    let inQuotes = false;
    for (const char of line) {
      if (char === '"') {
        inQuotes = !inQuotes;
      } else if (char === "," && !inQuotes) {
        result.push(current.trim());
        current = "";
      } else {
        current += char;
      }
    }
    result.push(current.trim());
    return result;
  });
}
