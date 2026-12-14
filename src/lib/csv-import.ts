export interface ParsedTransaction {
  date: string;
  description: string;
  amount: number;
  is_income: boolean;
  balance_after: number | null;
  suggested_account_code: string | null;
  suggested_account_name: string | null;
}

/** 1 行ずつ分ける読み方 (引用符の中の改行は扱えない)。引用符が閉じていないファイルの時だけ使う */
function parseCsvByLine(csvText: string): string[][] {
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

/**
 * CSV の文字列を行・列に分ける。
 *   - 引用符で囲んだ欄の中のカンマ・改行は区切りにしない (改行は空白にする)。`""` は引用符 1 文字
 *   - 引用符は、欄の先頭にある時だけ囲みの始まりとして扱う (摘要の途中の `"` はただの文字)
 *   - 空の行は捨てる。先頭の BOM は捨てる
 *   - 引用符が閉じないまま終わるファイルは、1 行ずつ分ける読み方でやり直す (残りの行を 1 つの欄に飲み込まない)
 * 銀行・カードの明細の読み取りは bank-csv.ts (列の見つけ方・金額・日付の読み方)
 */
export function parseCSV(csvText: string): string[][] {
  const text = csvText.replace(/^﻿/, "");
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  /** 引用符で囲んだ欄を閉じた後 (次のカンマ・改行までの文字は、欄の続きとして足す) */
  const pushField = () => {
    row.push(field.trim());
    field = "";
  };
  const pushRow = () => {
    pushField();
    if (row.some((c) => c !== "")) rows.push(row);
    row = [];
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else if (ch === "\n") {
        field += " ";
      } else if (ch !== "\r") {
        field += ch;
      }
    } else if (ch === '"' && field.trim() === "") {
      inQuotes = true;
      field = "";
    } else if (ch === ",") {
      pushField();
    } else if (ch === "\n") {
      pushRow();
    } else if (ch !== "\r") {
      field += ch;
    }
  }
  if (inQuotes) return parseCsvByLine(text);
  if (field !== "" || row.length > 0) pushRow();
  return rows;
}
