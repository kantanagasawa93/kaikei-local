"use client";

import { useEffect, useMemo, useRef, useState, useCallback } from "react";
import { supabase } from "@/lib/supabase";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  CreditCard,
  Image as ImageIcon,
  Info,
  Link2,
  Trash2,
  Undo2,
  Upload,
  X,
} from "lucide-react";
import { parseBankOrCardCsvBytes, type CsvDetectionResult } from "@/lib/bank-csv";
import { statementCheckNotes, summarizeStatement, type CheckNote } from "@/lib/statement-check";
import { toast } from "@/lib/toast";
import { confirmDialog } from "@/lib/confirm";
import { formatSqliteDate, todayLocal } from "@/lib/date-utils";
import { findMatchingRule, recordRuleApplication } from "@/lib/auto-rules";
import {
  BankTxAlreadyHandledError,
  deleteStatementRows,
  deleteUnrecordedStatementRows,
  importBankTransactions,
  journalizeBankTransaction,
  loadStatementImports,
  peekStatementDelete,
  undoStatementDelete,
  undoStatementImport,
  type StatementImportRow,
} from "@/lib/bank-journal";
import {
  LinkTargetChangedError,
  findReceiptCandidates,
  linkTransactionToReceiptJournal,
  loadLinkedReceiptJournals,
  unlinkTransactionFromReceipt,
  type ReceiptJournalRef,
} from "@/lib/statement-receipt-match";
import { ReceiptPreviewDialog } from "@/components/review/ReceiptPreviewDialog";
import { JournalizeDialog } from "@/components/transactions/JournalizeDialog";
import {
  loadImportSettlements,
  loadSettlementEvidence,
  looksLikeCardSettlement,
  settlementEvidenceText,
  type ImportSettlement,
  type SettlementEvidence,
} from "@/lib/card-settlement";
import type { BankAccount, BankTransaction } from "@/types";

const KIND_LABEL = { bank: "銀行口座", card: "クレジットカード" } as const;

/** 「取り込みの記録」に、初めから出す件数 (新しい方から) */
const IMPORTS_SHOWN = 3;

/** 取り込む前の検算の 1 行 (ok = 数字で確かめられた / info = 知らせるだけ / warn = 取り込む前に見比べてもらう) */
function CheckNoteLine({ note }: { note: CheckNote }) {
  const Icon = note.level === "ok" ? CheckCircle2 : note.level === "warn" ? AlertTriangle : Info;
  const color =
    note.level === "ok" ? "text-green-700" : note.level === "warn" ? "text-amber-800" : "text-muted-foreground";
  return (
    <li className={`flex items-start gap-1.5 text-xs ${color}`}>
      <Icon className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
      <span className="[overflow-wrap:anywhere]">{note.text}</span>
    </li>
  );
}

export default function TransactionsPage() {
  const [bankAccounts, setBankAccounts] = useState<BankAccount[]>([]);
  const [transactions, setTransactions] = useState<BankTransaction[]>([]);
  const [selectedAccountId, setSelectedAccountId] = useState<string>("");
  /** 選んだ CSV の読み取りの結果 (取り込む前に、読み方と検算を見せる) */
  const [reading, setReading] = useState<{ fileName: string; result: CsvDetectionResult } | null>(null);
  const [importing, setImporting] = useState(false);
  const [monthFilter, setMonthFilter] = useState("");
  // 仕訳作成の二重押し防止 (明細 id 単位)
  const busyIds = useRef<Set<string>>(new Set());
  /** いま開いている口座 (読み込みの途中で口座を切り替えた時に、前の口座の結果を出さない) */
  const currentAccountId = useRef("");
  /** 科目を選んで仕訳にする明細 (ダイアログ) */
  const [journalizing, setJournalizing] = useState<BankTransaction | null>(null);
  // Round 36: 同じ支払いと思われる領収書の仕訳 (未処理の明細 id → 領収書の仕訳)
  const [candidates, setCandidates] = useState<Map<string, ReceiptJournalRef>>(new Map());
  // Round 36: 領収書の仕訳に結び付けてある明細 (明細 id → その仕訳)
  const [linkedReceipts, setLinkedReceipts] = useState<
    Map<string, { journalId: string; date: string; description: string }>
  >(new Map());
  const [preview, setPreview] = useState<{ receiptId: string; journalId: string } | null>(null);
  // Round 41: 取り込みの記録 (CSV ごと)。取り消せる
  const [imports, setImports] = useState<StatementImportRow[]>([]);
  // 記録は新しい方から IMPORTS_SHOWN 件だけ出す (毎月取り込むと、数年で明細の表が画面のずっと下になる)
  const [showAllImports, setShowAllImports] = useState(false);
  // Round 41: カードの明細の取り込み → 同じ金額の、銀行口座からの引き落とし
  const [importSettlements, setImportSettlements] = useState<Map<string, ImportSettlement>>(new Map());
  // Round 41: 銀行口座の出金 → 同じ金額の、カードの請求 (明細 id → 根拠)
  const [settlementEvidence, setSettlementEvidence] = useState<Map<string, SettlementEvidence>>(new Map());
  // Round 42: 直前に消した明細 (「削除を取り消す」で戻るもの)
  const [lastDelete, setLastDelete] = useState<{ count: number; bankAccountIds: string[]; older: number } | null>(null);

  const selectedAccount = bankAccounts.find((a) => a.id === selectedAccountId);
  const isCardAccount = selectedAccount?.account_type === "credit_card";

  useEffect(() => {
    loadBankAccounts();
  }, []);

  useEffect(() => {
    currentAccountId.current = selectedAccountId;
    if (selectedAccountId) loadTransactions();
  }, [selectedAccountId]);

  async function loadBankAccounts() {
    const { data } = await supabase.from("bank_accounts").select("*").order("created_at");
    if (data) {
      setBankAccounts(data);
      if (data.length > 0 && !selectedAccountId) {
        setSelectedAccountId(data[0].id);
      }
    }
  }

  async function loadTransactions() {
    const accountId = selectedAccountId;
    const { data } = await supabase
      .from("bank_transactions")
      .select("*")
      .eq("bank_account_id", accountId)
      .order("date", { ascending: false });
    if (!data || currentAccountId.current !== accountId) return;
    const rows = data as BankTransaction[];
    setTransactions(rows);
    // 領収書との突き合わせ。読めなくても、明細の一覧はそのまま使える
    try {
      const [found, linked] = await Promise.all([findReceiptCandidates(rows), loadLinkedReceiptJournals(rows)]);
      if (currentAccountId.current !== accountId) return;
      setCandidates(found);
      setLinkedReceipts(linked);
    } catch (e) {
      console.warn("[transactions] 領収書との突き合わせに失敗:", e);
      setCandidates(new Map());
      setLinkedReceipts(new Map());
    }
    // 取り込みの記録と、カードの請求額 ↔ 引き落としの突き合わせ。読めなくても、明細の一覧はそのまま使える
    try {
      const account = bankAccounts.find((a) => a.id === accountId);
      const records = await loadStatementImports(accountId);
      const isCard = account?.account_type === "credit_card";
      const [byImport, byTx] = await Promise.all([
        isCard ? loadImportSettlements(records, account?.name ?? "") : Promise.resolve(new Map<string, ImportSettlement>()),
        isCard
          ? Promise.resolve(new Map<string, SettlementEvidence>())
          : loadSettlementEvidence(rows.filter((t) => t.status === "unmatched")),
      ]);
      if (currentAccountId.current !== accountId) return;
      setImports(records);
      setImportSettlements(byImport);
      setSettlementEvidence(byTx);
    } catch (e) {
      console.warn("[transactions] 取り込みの記録・引き落としの突き合わせに失敗:", e);
      setImports([]);
      setImportSettlements(new Map());
      setSettlementEvidence(new Map());
    }
    try {
      setLastDelete(await peekStatementDelete());
    } catch (e) {
      console.warn("[transactions] 取り消しの履歴を読めませんでした:", e);
      setLastDelete(null);
    }
  }

  const handleFileUpload = useCallback(async (e: React.ChangeEvent<HTMLInputElement>) => {
    const input = e.target;
    const file = input.files?.[0];
    if (!file) return;

    // Shift_JIS 対応のため ArrayBuffer で読み取って parseBankOrCardCsvBytes に渡す
    const bytes = await file.arrayBuffer();
    // 同じファイルを選び直せるようにする (口座を選び直した後など)
    input.value = "";
    const account = bankAccounts.find((a) => a.id === selectedAccountId);
    const kind: "bank" | "card" =
      account?.account_type === "credit_card" ? "card" : "bank";
    const result = parseBankOrCardCsvBytes(bytes, kind);
    setReading({ fileName: file.name, result });

    if (result.transactions.length > 0) {
      toast.success(`${result.transactions.length} 件を読み込みました。下の検算を確かめてから取り込んでください。`);
    } else if (result.mismatch) {
      toast.error(`この CSV は${KIND_LABEL[result.mismatch.category]}の明細に見えます。口座を選び直してください。`);
    } else {
      toast.error(
        result.skippedRows > 0
          ? `CSV の ${result.skippedRows} 行とも、日付か金額を読めませんでした。`
          : "CSV を解釈できませんでした。日付・摘要・金額の列がある CSV か確かめてください。",
      );
    }
  }, [bankAccounts, selectedAccountId]);

  const parsedData = reading?.result.transactions ?? [];
  const summary = useMemo(
    () => (reading ? summarizeStatement(reading.result.transactions, todayLocal()) : null),
    [reading],
  );
  const checkNotes = useMemo(
    () => (reading && summary ? statementCheckNotes(reading.result, summary) : []),
    [reading, summary],
  );

  async function handleImport() {
    if (!selectedAccountId || !reading || parsedData.length === 0 || importing) return;
    setImporting(true);
    try {
      const res = await importBankTransactions(selectedAccountId, parsedData, {
        fileName: reading.fileName,
        formatName: reading.result.bankName,
        statementTotal: reading.result.statementTotal,
        paymentDate: reading.result.paymentDate,
      });
      setReading(null);
      const updatedNote = res.updated > 0 ? `取込済みの ${res.updated} 件は、摘要に続きの欄を足しました。` : "";
      if (res.added === 0) {
        toast.info(`新しい明細はありませんでした（${res.skipped} 件とも取込済み）。${updatedNote}`);
      } else {
        toast.success(
          (res.skipped > 0
            ? `${res.added} 件を取り込みました（取込済みの ${res.skipped} 件は重複のため除外）。`
            : `${res.added} 件を取り込みました。`) + updatedNote,
        );
      }
    } catch (e) {
      toast.error(`取り込みに失敗しました: ${(e as Error)?.message || String(e)}`);
    } finally {
      setImporting(false);
      await loadTransactions();
    }
  }

  /** 取り込みを取り消す: その CSV で入った明細のうち、まだ何もしていないものを消す */
  async function handleUndoImport(record: StatementImportRow) {
    const removable = record.remaining - record.handled;
    if (removable <= 0) return;
    const ok = await confirmDialog(
      `「${record.file_name ?? "この取り込み"}」で入った明細のうち、まだ何もしていない ${removable} 件を消します。` +
        (record.handled > 0 ? `仕訳にした・領収書に結び付けた ${record.handled} 件は残ります。` : "") +
        "同じ CSV をもう一度取り込めば、消した明細は戻ります (「削除を取り消す」でも戻せます)。",
      "取り込みを取り消す",
    );
    if (!ok) return;
    try {
      const r = await undoStatementImport(record.id);
      toast.success(
        r.kept > 0
          ? `${r.removed} 件を消しました（仕訳にした・結び付けた ${r.kept} 件は残しました）`
          : `${r.removed} 件を消しました`,
      );
    } catch (e) {
      toast.error(`取り消せませんでした: ${(e as Error)?.message || String(e)}`);
    } finally {
      await loadTransactions();
    }
  }

  /** 除外した明細を 1 件消す (「削除を取り消す」で戻せる) */
  async function handleDeleteRow(transaction: BankTransaction) {
    if (busyIds.current.has(transaction.id)) return;
    busyIds.current.add(transaction.id);
    try {
      const r = await deleteStatementRows([transaction.id]);
      if (r.removed > 0) toast.success("明細を消しました（上の「削除を取り消す」で戻せます）");
      else toast.info("この明細は、仕訳にしたか領収書に結び付けてあるので消せません");
    } catch (e) {
      toast.error((e as Error)?.message || String(e));
    } finally {
      busyIds.current.delete(transaction.id);
      await loadTransactions();
    }
  }

  /** 取り込みの記録が無い明細 (前の版で取り込んだもの) のうち、まだ何もしていないものを、まとめて消す */
  async function handleDeleteUnrecorded(removable: number, handled: number) {
    if (!selectedAccountId || removable <= 0) return;
    const ok = await confirmDialog(
      `取り込みの記録が無い明細のうち、まだ何もしていない ${removable} 件を消します。` +
        (handled > 0 ? `仕訳にした・領収書に結び付けた ${handled} 件は残ります。` : "") +
        "消した後で、同じ CSV を取り込み直してください。消した明細は「削除を取り消す」でも戻せます。",
      "記録の無い明細を消す",
    );
    if (!ok) return;
    try {
      const r = await deleteUnrecordedStatementRows(selectedAccountId);
      toast.success(
        r.kept > 0 ? `${r.removed} 件を消しました（仕訳にした・結び付けた ${r.kept} 件は残しました）` : `${r.removed} 件を消しました`,
      );
    } catch (e) {
      toast.error((e as Error)?.message || String(e));
    } finally {
      await loadTransactions();
    }
  }

  /** 直前の削除 (1 件・まとめて・取り込みの取り消し) を取り消す */
  async function handleUndoDelete() {
    try {
      const r = await undoStatementDelete();
      if (!r) toast.info("取り消せる削除はありません");
      else if (r.restored === 0) {
        toast.info("戻す明細はありませんでした（同じ CSV を取り込み直してあるか、口座が削除されています）");
      } else {
        toast.success(
          r.skipped > 0
            ? `${r.restored} 件を戻しました（${r.skipped} 件は、取り込み直してあるので戻していません）`
            : `${r.restored} 件を戻しました`,
        );
      }
    } catch (e) {
      toast.error(`戻せませんでした: ${(e as Error)?.message || String(e)}`);
    } finally {
      await loadTransactions();
    }
  }

  /** カードの引き落とし: 未払金の支払いとして、科目を選ばずに仕訳する (ほかの明細は JournalizeDialog で科目を選ぶ) */
  async function handleSettleCard(transaction: BankTransaction) {
    if (busyIds.current.has(transaction.id)) return;
    const account = bankAccounts.find((a) => a.id === transaction.bank_account_id);
    busyIds.current.add(transaction.id);
    try {
      await journalizeBankTransaction(transaction, account, { asCardSettlement: true });
      toast.success("未払金の支払い (カードの引き落とし) として仕訳しました");
    } catch (e) {
      if (e instanceof BankTxAlreadyHandledError) toast.info(e.message);
      else toast.error(`仕訳を作成できませんでした: ${(e as Error)?.message || String(e)}`);
    } finally {
      busyIds.current.delete(transaction.id);
      await loadTransactions();
    }
  }

  /** 明細を、同じ支払いの領収書の仕訳に結び付ける (新しい仕訳は作らない) */
  async function handleLinkReceipt(transaction: BankTransaction, receipt: ReceiptJournalRef) {
    if (busyIds.current.has(transaction.id)) return;
    busyIds.current.add(transaction.id);
    try {
      const account = bankAccounts.find((a) => a.id === transaction.bank_account_id);
      const r = await linkTransactionToReceiptJournal(transaction, account, receipt);
      toast.success(
        r.changedLines > 0
          ? `領収書の仕訳に結び付けました (支払元を「${r.toName}」にしました)`
          : "領収書の仕訳に結び付けました",
      );
    } catch (e) {
      if (e instanceof LinkTargetChangedError) toast.info(e.message);
      else toast.error(`結び付けられませんでした: ${(e as Error)?.message || String(e)}`);
    } finally {
      busyIds.current.delete(transaction.id);
      await loadTransactions();
    }
  }

  /** 領収書の仕訳への結び付けを外す (明細を「未処理」に戻す) */
  async function handleUnlinkReceipt(transaction: BankTransaction) {
    if (busyIds.current.has(transaction.id)) return;
    busyIds.current.add(transaction.id);
    try {
      const r = await unlinkTransactionFromReceipt(transaction.id);
      toast.success(
        r.statementJournalRestored
          ? // 二重計上を 1 つにまとめた結び付け: まとめる前 (明細から作った仕訳がある状態) に戻る
            `結び付けを外して、1 つにまとめる前に戻しました (明細から作った仕訳を戻し、領収書の仕訳の支払元は「${r.creditAccountName}」です)`
          : r.creditRestored
            ? `結び付けを外しました (領収書の仕訳の支払元は「${r.creditAccountName}」に戻しました)`
            : `結び付けを外しました。領収書の仕訳の支払元は「${r.creditAccountName}」のままです (違う時は「帳簿の見直し → 支払元」で直せます)`,
      );
    } catch (e) {
      if (e instanceof LinkTargetChangedError) toast.info(e.message);
      else toast.error(`外せませんでした: ${(e as Error)?.message || String(e)}`);
    } finally {
      busyIds.current.delete(transaction.id);
      await loadTransactions();
    }
  }

  async function handleIgnoreWithRuleReject(tx: BankTransaction) {
    const matched = await findMatchingRule(tx);
    if (matched) {
      await recordRuleApplication(matched.id, tx.id, false);
    }
    await setStatus(tx.id, "unmatched", "ignored");
  }

  /** 明細の状態を変える (除外する・除外をやめる)。仕訳にした明細は変えない */
  async function setStatus(id: string, from: "unmatched" | "ignored", to: "unmatched" | "ignored") {
    const { error } = await supabase.from("bank_transactions").update({ status: to }).eq("id", id).eq("status", from);
    if (error) toast.error(`変更できませんでした: ${(error as Error)?.message || String(error)}`);
    await loadTransactions();
  }

  const formatCurrency = (amount: number) =>
    new Intl.NumberFormat("ja-JP", { style: "currency", currency: "JPY" }).format(amount);

  const filteredTransactions = transactions.filter(
    (t) => !monthFilter || t.date.startsWith(monthFilter)
  );
  // 取り込みの記録が無い明細 (記録を残すようになる前の版で取り込んだもの)
  const unrecorded = transactions.filter((t) => !t.import_id);
  const unrecordedHandled = unrecorded.filter((t) => t.status === "matched" || !!t.journal_id).length;
  const unrecordedRemovable = unrecorded.length - unrecordedHandled;
  // 直前の削除が、どの口座の明細か (いま開いている口座だけなら、名前は出さない)
  const lastDeleteAccounts = lastDelete
    ? lastDelete.bankAccountIds.filter((id) => id !== selectedAccountId).map((id) => bankAccounts.find((a) => a.id === id)?.name ?? "削除した口座")
    : [];

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <h1 className="text-2xl font-bold">明細取込</h1>
      </div>

      {/* 口座選択 + CSVインポート */}
      <Card>
        <CardHeader>
          <CardTitle className="text-lg">CSV取込</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="flex gap-4">
            <div className="flex-1">
              <Select
                value={selectedAccountId}
                onValueChange={(v) => {
                  if (!v || v === selectedAccountId) return;
                  setSelectedAccountId(v);
                  // 口座の種類 (銀行・カード) で読み方が変わるので、読み込んだ CSV は選び直してもらう
                  setReading(null);
                  setShowAllImports(false);
                }}
              >
                <SelectTrigger>
                  <SelectValue placeholder="口座を選択" />
                </SelectTrigger>
                <SelectContent>
                  {bankAccounts.map((a) => (
                    <SelectItem key={a.id} value={a.id}>
                      {a.name} ({a.bank_name})
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div>
              <Input
                type="file"
                accept=".csv"
                onChange={handleFileUpload}
                className="w-64"
                aria-label="取り込む CSV ファイル"
              />
            </div>
          </div>
          <p className="text-xs text-muted-foreground">
            銀行・カード会社のサイトからダウンロードした CSV を、そのまま選んでください。列の並びは見出しから読み取り、
            取り込む前に、CSV に書かれた数字 (銀行は残高・カードは請求額) で読み方を検算します。
          </p>

          {reading && parsedData.length === 0 && (
            <div className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900 [overflow-wrap:anywhere]">
              {reading.result.mismatch ? (
                <p>
                  「{reading.fileName}」は、{KIND_LABEL[reading.result.mismatch.category]}の明細
                  {reading.result.mismatch.bankName ? ` (${reading.result.mismatch.bankName})` : ""} に見えます。
                  いま選んでいる口座「{selectedAccount?.name ?? ""}」は{isCardAccount ? KIND_LABEL.card : KIND_LABEL.bank}です。
                  上で口座を選び直してから、もう一度 CSV を選んでください。
                </p>
              ) : reading.result.skippedRows > 0 ? (
                <p>
                  「{reading.fileName}」の {reading.result.skippedRows} 行とも、日付か金額を読めませんでした。
                  CSV を開いて、日付と金額の書き方を確かめてください。
                </p>
              ) : (
                <p>
                  「{reading.fileName}」から、日付・摘要・金額の列を見つけられませんでした。銀行・カード会社のサイトから
                  ダウンロードした明細の CSV か確かめてください。
                </p>
              )}
            </div>
          )}

          {reading && summary && parsedData.length > 0 && (
            <div className="space-y-3">
              <div className="space-y-1.5 rounded-md border bg-muted/30 px-3 py-2">
                <p className="text-sm [overflow-wrap:anywhere]">
                  {reading.result.fallback ? (
                    <>
                      「{reading.fileName}」を読みました: {reading.result.bankName}
                    </>
                  ) : (
                    <>
                      「{reading.fileName}」を、<span className="font-medium">{reading.result.bankName}</span> の明細として読みました
                    </>
                  )}
                  {reading.result.encoding === "shift_jis" ? " (Shift_JIS)" : ""}。
                </p>
                <p className="text-xs text-muted-foreground">
                  {summary.dateFrom}〜{summary.dateTo}
                  {" ・ "}
                  {isCardAccount ? "利用" : "出金"} {summary.outCount} 件 {formatCurrency(summary.totalOut)}
                  {" ・ "}
                  {isCardAccount ? "返金" : "入金"} {summary.inCount} 件 {formatCurrency(summary.totalIn)}
                  {isCardAccount && reading.result.statementTotal !== null
                    ? ` ・ 今回の請求額 ${formatCurrency(reading.result.statementTotal)}`
                    : ""}
                  {isCardAccount && reading.result.paymentDate ? ` ・ 支払日 ${reading.result.paymentDate}` : ""}
                </p>
                {checkNotes.length > 0 && (
                  <ul className="space-y-1 pt-0.5" aria-label="取り込む前の検算">
                    {checkNotes.map((n, i) => (
                      <CheckNoteLine key={i} note={n} />
                    ))}
                  </ul>
                )}
              </div>
              <div className="max-h-60 overflow-y-auto border rounded-lg">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>日付</TableHead>
                      <TableHead>摘要</TableHead>
                      <TableHead className="text-right">金額</TableHead>
                      {!isCardAccount && <TableHead className="text-right">残高</TableHead>}
                      <TableHead>推定科目</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {parsedData.slice(0, 20).map((t, i) => (
                      <TableRow key={i}>
                        <TableCell className="text-xs">{t.date}</TableCell>
                        <TableCell className="min-w-40 whitespace-normal text-sm [overflow-wrap:anywhere] [word-break:break-word]">
                          {t.description}
                        </TableCell>
                        <TableCell className={`text-right text-sm ${t.is_income ? "text-green-600" : ""}`}>
                          {t.is_income ? "+" : "-"}{formatCurrency(t.amount)}
                        </TableCell>
                        {!isCardAccount && (
                          <TableCell className="text-right text-xs text-muted-foreground">
                            {t.balance_after === null ? "" : formatCurrency(t.balance_after)}
                          </TableCell>
                        )}
                        <TableCell>
                          {t.suggested_account_name && (
                            <Badge variant="secondary" className="text-xs">
                              {t.suggested_account_name}
                            </Badge>
                          )}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
              {parsedData.length > 20 && (
                <p className="text-xs text-muted-foreground">
                  他 {parsedData.length - 20}件...
                </p>
              )}
              <div className="flex flex-wrap items-center gap-2">
                <Button onClick={handleImport} disabled={importing}>
                  <Upload className="h-4 w-4 mr-1" />
                  {importing ? "取込中..." : `${parsedData.length}件を取込`}
                </Button>
                <Button variant="ghost" onClick={() => setReading(null)} disabled={importing}>
                  やめる
                </Button>
                <span className="text-xs text-muted-foreground">
                  取込済みの明細と同じものは、自動で除きます。取り込んだ後で、下の「取り込みの記録」から取り消せます。
                </span>
              </div>
            </div>
          )}
        </CardContent>
      </Card>

      {/* 取り込みの記録 (CSV ごと) */}
      {(imports.length > 0 || unrecorded.length > 0) && (
        <Card>
          <CardHeader>
            <CardTitle className="text-lg">取り込みの記録</CardTitle>
          </CardHeader>
          <CardContent>
            {unrecorded.length > 0 && (
              <div
                className={`flex flex-wrap items-start justify-between gap-x-3 gap-y-1 ${imports.length > 0 ? "mb-2 border-b pb-2" : ""}`}
              >
                <div className="min-w-0 flex-1 basis-80 space-y-0.5">
                  <p className="text-sm">取り込みの記録が無い明細 {unrecorded.length} 件</p>
                  <p className="text-xs text-muted-foreground">
                    {unrecordedRemovable > 0 ? (
                      <>
                        記録を残すようになる前の版で取り込んだ明細です
                        {unrecordedHandled > 0 ? ` (うち ${unrecordedHandled} 件は、仕訳にしたか領収書に結び付けたもの)` : ""}。
                        金額や入金・出金が CSV と違っている時は、まだ何もしていない明細を消してから、同じ CSV を取り込み直してください。
                      </>
                    ) : (
                      <>
                        記録を残すようになる前の版で取り込んだ明細です。どれも、仕訳にしたか領収書に結び付けてあるので、
                        ここからは消せません。
                      </>
                    )}
                  </p>
                </div>
                <Button
                  size="sm"
                  variant="ghost"
                  className="h-7 shrink-0 text-xs"
                  disabled={unrecordedRemovable <= 0}
                  onClick={() => handleDeleteUnrecorded(unrecordedRemovable, unrecordedHandled)}
                  title={
                    unrecordedRemovable > 0
                      ? "取り込みの記録が無い明細のうち、まだ何もしていないものを消す"
                      : "取り込みの記録が無い明細は、すべて仕訳にしたか領収書に結び付けてあります"
                  }
                >
                  <Trash2 className="h-3 w-3 mr-1" />
                  {unrecordedRemovable > 0 ? `${unrecordedRemovable} 件を消す` : "消せる明細なし"}
                </Button>
              </div>
            )}
            <ul className="divide-y">
              {(showAllImports ? imports : imports.slice(0, IMPORTS_SHOWN)).map((m) => {
                const removable = m.remaining - m.handled;
                const settlement = importSettlements.get(m.id);
                return (
                  <li key={m.id} className="flex flex-wrap items-start justify-between gap-x-3 gap-y-1 py-2 first:pt-0 last:pb-0">
                    <div className="min-w-0 flex-1 basis-80 space-y-0.5">
                      <p className="text-sm [overflow-wrap:anywhere] [word-break:break-word]">
                        {m.file_name ?? "(ファイル名なし)"}
                        {m.format_name ? <span className="text-muted-foreground"> — {m.format_name}</span> : null}
                      </p>
                      <p className="text-xs text-muted-foreground">
                        {formatSqliteDate(m.created_at, { withTime: true })} に取り込み ・ {m.date_from}〜{m.date_to} ・{" "}
                        {m.added_count} 件を追加
                        {m.row_count !== m.added_count ? ` (CSV は ${m.row_count} 件。残りは取込済み)` : ""}
                        {m.remaining !== m.added_count ? ` ・ いま残っているのは ${m.remaining} 件` : ""}
                        {m.handled > 0 ? ` ・ うち ${m.handled} 件は仕訳済み` : ""}
                      </p>
                      {isCardAccount && (
                        <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
                          利用 {formatCurrency(m.total_out)}
                          {m.total_in > 0 ? ` − 返金 ${formatCurrency(m.total_in)}` : ""}
                          {m.statement_total !== null ? ` ・ 今回の請求額 ${formatCurrency(m.statement_total)}` : ""}
                          {m.payment_date ? ` ・ 支払日 ${m.payment_date}` : ""}
                        </p>
                      )}
                      {settlement?.match && (
                        <p className="flex items-start gap-1.5 text-xs text-green-700">
                          <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
                          <span className="[overflow-wrap:anywhere]">
                            引き落とし: {settlement.match.tx.date} {settlement.match.accountName}「{settlement.match.tx.description}」
                            {formatCurrency(settlement.match.tx.amount)} (
                            {settlement.match.basis === "statement_total"
                              ? "今回の請求額と同じ金額"
                              : settlement.match.basis === "combined"
                                ? `ほかの明細 (${[...new Set(settlement.match.others ?? [])].map((n) => `「${n}」`).join("・")}) と足した額と同じ金額`
                                : "利用の合計と同じ金額"}
                            ・
                            {settlement.match.tx.status === "matched"
                              ? "仕訳済み"
                              : settlement.match.tx.status === "ignored"
                                ? "除外"
                                : "未処理"}
                            )
                          </span>
                        </p>
                      )}
                      {settlement && !settlement.match && settlement.withdrawalsInWindow > 0 && (
                        <p className="flex items-start gap-1.5 text-xs text-muted-foreground">
                          <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
                          <span>
                            この明細の請求額 (か利用の合計) と同じ金額の引き落としは、取り込んである銀行の明細には見当たりません。
                            分割・リボ払い、前の月からの繰り越し、年会費などで、引き落としの額が違うことがあります。
                          </span>
                        </p>
                      )}
                      {settlement && !settlement.match && settlement.withdrawalsInWindow === 0 && (
                        <p className="text-xs text-muted-foreground">
                          引き落としの頃の銀行の明細を取り込むと、同じ金額の引き落としを探します。
                        </p>
                      )}
                    </div>
                    <Button
                      size="sm"
                      variant="ghost"
                      className="h-7 shrink-0 text-xs"
                      disabled={removable <= 0}
                      onClick={() => handleUndoImport(m)}
                      title={
                        removable > 0
                          ? "この CSV で入った明細のうち、まだ何もしていないものを消す"
                          : "この CSV で入った明細は、すべて仕訳にしたか領収書に結び付けてあります"
                      }
                    >
                      <Undo2 className="h-3 w-3 mr-1" />
                      取り消す
                    </Button>
                  </li>
                );
              })}
            </ul>
            {imports.length > IMPORTS_SHOWN && (
              <Button
                size="sm"
                variant="ghost"
                className="mt-2 h-7 text-xs text-muted-foreground"
                onClick={() => setShowAllImports((v) => !v)}
              >
                {showAllImports
                  ? `新しい ${IMPORTS_SHOWN} 件だけにする`
                  : `以前の取り込みも見る (あと ${imports.length - IMPORTS_SHOWN} 件)`}
              </Button>
            )}
          </CardContent>
        </Card>
      )}

      {/* 取込済み明細 */}
      {selectedAccount?.account_type === "bank" && (
        <p className="text-xs text-muted-foreground">
          カード会社への支払い (引き落とし) は、経費ではなく「未払金の支払い」として仕訳します。摘要からカード会社と読めた行と、
          取り込んだカードの明細の請求額と同じ金額の行には、案内を出します。
          どちらにも当たらない行は、自動登録ルールで科目を「未払金」にすると、次から同じように仕訳できます。
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Input
          type="month"
          value={monthFilter}
          onChange={(e) => setMonthFilter(e.target.value)}
          className="w-44"
          placeholder="月 (例: 2026-04)"
          aria-label="月で絞り込む"
          title="月で絞り込む (例: 2026-04)"
        />
        {lastDelete && lastDelete.count > 0 && (
          <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <span className="[overflow-wrap:anywhere]">
              直前に消した明細: {lastDelete.count} 件
              {lastDeleteAccounts.length > 0 ? ` (${[...new Set(lastDeleteAccounts)].map((n) => `「${n}」`).join("・")})` : ""}
              {lastDelete.older > 0 ? ` ・ その前の削除があと ${lastDelete.older} 回` : ""}
            </span>
            <Button size="sm" variant="outline" className="h-7 text-xs" onClick={handleUndoDelete}>
              <Undo2 className="h-3 w-3 mr-1" />
              削除を取り消す
            </Button>
          </div>
        )}
      </div>

      {filteredTransactions.length === 0 ? (
        <Card>
          <CardContent className="py-12 text-center">
            <CreditCard className="h-12 w-12 mx-auto text-muted-foreground mb-4" />
            <p className="text-muted-foreground">
              明細がありません。CSVファイルをアップロードして取り込んでください。
            </p>
          </CardContent>
        </Card>
      ) : (
        <Card>
          <CardContent className="p-0">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="w-28">日付</TableHead>
                  <TableHead>摘要</TableHead>
                  <TableHead className="text-right">金額</TableHead>
                  <TableHead>ステータス</TableHead>
                  <TableHead className="w-28">操作</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {filteredTransactions.map((t) => {
                  const candidate = t.status === "unmatched" ? candidates.get(t.id) : undefined;
                  const linked = t.status === "matched" ? linkedReceipts.get(t.id) : undefined;
                  const settlementByText =
                    t.status === "unmatched" &&
                    looksLikeCardSettlement(t, bankAccounts.find((a) => a.id === t.bank_account_id));
                  const settlementByAmount = t.status === "unmatched" ? settlementEvidence.get(t.id) : undefined;
                  return (
                  <TableRow key={t.id}>
                    <TableCell className="text-sm align-top">{t.date}</TableCell>
                    {/* 長い摘要・領収書の案内は折り返す (折り返せる列が無いと、右端の操作ボタンが枠の外に出る) */}
                    <TableCell className="min-w-40 whitespace-normal align-top">
                      <p className="text-sm [overflow-wrap:anywhere] [word-break:break-word]">{t.description}</p>
                      {t.category && (
                        <Badge variant="secondary" className="text-xs mt-1">
                          {t.category}
                        </Badge>
                      )}
                      {(settlementByText || settlementByAmount) && (
                        <div className="mt-1.5 space-y-1 rounded-md border border-amber-200 bg-amber-50 px-2 py-1.5 text-xs text-amber-900">
                          {settlementByAmount && (
                            <p className="[overflow-wrap:anywhere] [word-break:break-word]">
                              {settlementEvidenceText(settlementByAmount)}
                            </p>
                          )}
                          <p>
                            {settlementByText ? "カードの引き落としに見えます。" : "カードの引き落としなら、経費ではありません。"}
                            カードで使った分は、領収書やカードの明細で経費になっているので、
                            引き落としは「未払金の支払い」として仕訳します (経費には入れません)。
                          </p>
                          <Button
                            size="sm"
                            variant="outline"
                            className="h-6 bg-background text-xs"
                            onClick={() => handleSettleCard(t)}
                          >
                            <CreditCard className="h-3 w-3 mr-1" />
                            未払金の支払いとして仕訳
                          </Button>
                        </div>
                      )}
                      {candidate && (
                        <div className="mt-1.5 space-y-1 rounded-md border border-amber-200 bg-amber-50 px-2 py-1.5 text-xs text-amber-900">
                          <p className="[overflow-wrap:anywhere] [word-break:break-word]">
                            同じ金額の領収書を登録済みです: {candidate.date} {candidate.description}
                            {candidate.evidence ? `（領収書の印字:「${candidate.evidence}」）` : ""}
                          </p>
                          <div className="flex flex-wrap items-center gap-1.5">
                            <Button
                              size="sm"
                              variant="outline"
                              className="h-6 bg-background text-xs"
                              onClick={() => handleLinkReceipt(t, candidate)}
                            >
                              <Link2 className="h-3 w-3 mr-1" />
                              領収書に結び付ける
                            </Button>
                            <Button
                              size="sm"
                              variant="ghost"
                              className="h-6 text-xs"
                              onClick={() => setPreview({ receiptId: candidate.receiptId, journalId: candidate.journalId })}
                            >
                              <ImageIcon className="h-3 w-3 mr-1" />
                              領収書を見る
                            </Button>
                          </div>
                          <p className="text-amber-800">
                            同じ支払いなら、「仕訳」ではなく結び付けてください (「仕訳」にすると、経費が 2 回計上されます)。
                          </p>
                        </div>
                      )}
                      {linked && (
                        <p className="mt-1 text-xs text-muted-foreground [overflow-wrap:anywhere] [word-break:break-word]">
                          領収書の仕訳に結び付け済み: {linked.date} {linked.description}
                        </p>
                      )}
                    </TableCell>
                    <TableCell className={`text-right font-medium align-top ${t.is_income ? "text-green-600" : ""}`}>
                      {t.is_income ? "+" : "-"}{formatCurrency(t.amount)}
                    </TableCell>
                    <TableCell className="align-top">
                      <Badge
                        variant={
                          t.status === "matched" ? "default" :
                          t.status === "ignored" ? "outline" : "secondary"
                        }
                      >
                        {t.status === "matched" ? "仕訳済" :
                         t.status === "ignored" ? "除外" : "未処理"}
                      </Badge>
                    </TableCell>
                    <TableCell className="align-top">
                      {t.status === "unmatched" && (
                        <div className="flex gap-1">
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={() => setJournalizing(t)}
                            className="h-7 text-xs"
                            title="科目を確かめて仕訳にする"
                          >
                            <Check className="h-3 w-3 mr-1" />
                            仕訳
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() => handleIgnoreWithRuleReject(t)}
                            className="h-7 text-xs"
                            title="この明細を除外する (仕訳にしない)。除外した明細は、消すこともできます"
                            aria-label="除外する"
                          >
                            <X className="h-3 w-3" />
                          </Button>
                        </div>
                      )}
                      {t.status === "ignored" && (
                        <div className="flex gap-1">
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() => setStatus(t.id, "ignored", "unmatched")}
                            className="h-7 text-xs"
                            title="除外をやめて、未処理に戻す"
                          >
                            戻す
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() => handleDeleteRow(t)}
                            className="h-7 text-xs text-muted-foreground"
                            title="この明細を消す (「削除を取り消す」で戻せます)"
                            aria-label="この明細を消す"
                          >
                            <Trash2 className="h-3 w-3" />
                          </Button>
                        </div>
                      )}
                      {linked && (
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() => handleUnlinkReceipt(t)}
                          className="h-7 text-xs"
                          title="領収書の仕訳への結び付けを外して、未処理に戻す"
                        >
                          外す
                        </Button>
                      )}
                    </TableCell>
                  </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </CardContent>
        </Card>
      )}

      <JournalizeDialog
        tx={journalizing}
        account={journalizing ? bankAccounts.find((a) => a.id === journalizing.bank_account_id) : undefined}
        receiptHint={(() => {
          const c = journalizing ? candidates.get(journalizing.id) : undefined;
          return c ? `${c.date} ${c.description}` : null;
        })()}
        settlementHint={(() => {
          const e = journalizing ? settlementEvidence.get(journalizing.id) : undefined;
          return e ? settlementEvidenceText(e) : null;
        })()}
        onClose={() => setJournalizing(null)}
        onDone={() => {
          setJournalizing(null);
          void loadTransactions();
        }}
      />

      <ReceiptPreviewDialog
        receiptId={preview?.receiptId ?? null}
        journalId={preview?.journalId}
        onClose={() => setPreview(null)}
      />
    </div>
  );
}
