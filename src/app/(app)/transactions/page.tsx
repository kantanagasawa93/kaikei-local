"use client";

import { useEffect, useRef, useState, useCallback } from "react";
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
import { Upload, Check, X, CreditCard, Link2, Image as ImageIcon } from "lucide-react";
import { type ParsedTransaction } from "@/lib/csv-import";
import { parseBankOrCardCsvBytes } from "@/lib/bank-csv";
import { toast } from "@/lib/toast";
import { findMatchingRule, recordRuleApplication } from "@/lib/auto-rules";
import {
  BankTxAlreadyHandledError,
  importBankTransactions,
  journalizeBankTransaction,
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
import { looksLikeCardSettlement } from "@/lib/card-settlement";
import type { BankAccount, BankTransaction } from "@/types";

export default function TransactionsPage() {
  const [bankAccounts, setBankAccounts] = useState<BankAccount[]>([]);
  const [transactions, setTransactions] = useState<BankTransaction[]>([]);
  const [selectedAccountId, setSelectedAccountId] = useState<string>("");
  const [parsedData, setParsedData] = useState<ParsedTransaction[]>([]);
  const [importing, setImporting] = useState(false);
  const [monthFilter, setMonthFilter] = useState("");
  // 仕訳作成の二重押し防止 (明細 id 単位)
  const busyIds = useRef<Set<string>>(new Set());
  /** 科目を選んで仕訳にする明細 (ダイアログ) */
  const [journalizing, setJournalizing] = useState<BankTransaction | null>(null);
  // Round 36: 同じ支払いと思われる領収書の仕訳 (未処理の明細 id → 領収書の仕訳)
  const [candidates, setCandidates] = useState<Map<string, ReceiptJournalRef>>(new Map());
  // Round 36: 領収書の仕訳に結び付けてある明細 (明細 id → その仕訳)
  const [linkedReceipts, setLinkedReceipts] = useState<
    Map<string, { journalId: string; date: string; description: string }>
  >(new Map());
  const [preview, setPreview] = useState<{ receiptId: string; journalId: string } | null>(null);

  useEffect(() => {
    loadBankAccounts();
  }, []);

  useEffect(() => {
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
    const { data } = await supabase
      .from("bank_transactions")
      .select("*")
      .eq("bank_account_id", selectedAccountId)
      .order("date", { ascending: false });
    if (!data) return;
    setTransactions(data);
    // 領収書との突き合わせ。読めなくても、明細の一覧はそのまま使える
    try {
      const [found, linked] = await Promise.all([findReceiptCandidates(data), loadLinkedReceiptJournals(data)]);
      setCandidates(found);
      setLinkedReceipts(linked);
    } catch (e) {
      console.warn("[transactions] 領収書との突き合わせに失敗:", e);
      setCandidates(new Map());
      setLinkedReceipts(new Map());
    }
  }

  const handleFileUpload = useCallback(async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    // Shift_JIS 対応のため ArrayBuffer で読み取って parseBankOrCardCsvBytes に渡す
    const bytes = await file.arrayBuffer();
    const account = bankAccounts.find((a) => a.id === selectedAccountId);
    const kind: "bank" | "card" =
      account?.account_type === "credit_card" ? "card" : "bank";
    const result = parseBankOrCardCsvBytes(bytes, kind);
    setParsedData(result.transactions);

    const encLabel = result.encoding === "shift_jis" ? " [Shift_JIS 自動変換]" : "";
    const skippedNote =
      result.skippedRows > 0
        ? ` 日付か金額を読めなかった ${result.skippedRows} 行は取り込みません (CSV の該当の行を確かめてください)。`
        : "";
    if (result.transactions.length === 0) {
      toast.error(
        result.skippedRows > 0
          ? `CSV の ${result.skippedRows} 行とも、日付か金額を読めませんでした。`
          : "CSV を解釈できませんでした。日付・摘要・金額の列がある CSV か確かめてください。",
      );
    } else if (result.fallback) {
      toast.info(
        `列の名前から判別して ${result.transactions.length} 件を読み込みました${encLabel}。入金・出金の向きと金額を、取り込む前に確かめてください。${skippedNote}`
      );
    } else if (result.skippedRows > 0) {
      toast.info(`${result.bankName} として ${result.transactions.length} 件を読み込みました${encLabel}。${skippedNote}`);
    } else {
      toast.success(
        `${result.bankName} として ${result.transactions.length} 件を読み込みました${encLabel}。`
      );
    }
  }, [bankAccounts, selectedAccountId]);

  async function handleImport() {
    if (!selectedAccountId || parsedData.length === 0 || importing) return;
    setImporting(true);
    try {
      const res = await importBankTransactions(selectedAccountId, parsedData);
      setParsedData([]);
      toast.success(
        res.skipped > 0
          ? `${res.added} 件を取り込みました（取込済みの ${res.skipped} 件は重複のため除外）`
          : `${res.added} 件を取り込みました`,
      );
    } catch (e) {
      toast.error(`取り込みに失敗しました: ${(e as Error)?.message || String(e)}`);
    } finally {
      setImporting(false);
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
    await handleIgnore(tx.id);
  }

  async function handleIgnore(id: string) {
    await supabase.from("bank_transactions").update({ status: "ignored" }).eq("id", id);
    loadTransactions();
  }

  const formatCurrency = (amount: number) =>
    new Intl.NumberFormat("ja-JP", { style: "currency", currency: "JPY" }).format(amount);

  const filteredTransactions = transactions.filter(
    (t) => !monthFilter || t.date.startsWith(monthFilter)
  );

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
              <Select value={selectedAccountId} onValueChange={(v) => v && setSelectedAccountId(v)}>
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
              />
            </div>
          </div>

          {parsedData.length > 0 && (
            <div className="space-y-3">
              <p className="text-sm text-muted-foreground">
                {parsedData.length}件の取引を検出しました
              </p>
              <div className="max-h-60 overflow-y-auto border rounded-lg">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>日付</TableHead>
                      <TableHead>摘要</TableHead>
                      <TableHead className="text-right">金額</TableHead>
                      <TableHead>推定科目</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {parsedData.slice(0, 20).map((t, i) => (
                      <TableRow key={i}>
                        <TableCell className="text-xs">{t.date}</TableCell>
                        <TableCell className="text-sm">{t.description}</TableCell>
                        <TableCell className={`text-right text-sm ${t.is_income ? "text-green-600" : ""}`}>
                          {t.is_income ? "+" : "-"}{formatCurrency(t.amount)}
                        </TableCell>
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
              <Button onClick={handleImport} disabled={importing}>
                <Upload className="h-4 w-4 mr-1" />
                {importing ? "取込中..." : `${parsedData.length}件を取込`}
              </Button>
            </div>
          )}
        </CardContent>
      </Card>

      {/* 取込済み明細 */}
      {bankAccounts.find((a) => a.id === selectedAccountId)?.account_type === "bank" && (
        <p className="text-xs text-muted-foreground">
          カード会社への支払い (引き落とし) は、経費ではなく「未払金の支払い」として仕訳します。摘要からカード会社と読めた行には案内を出します。
          読めなかった行は、自動登録ルールで科目を「未払金」にすると、次から同じように仕訳できます。
        </p>
      )}
      <div className="flex gap-2">
        <Input
          type="month"
          value={monthFilter}
          onChange={(e) => setMonthFilter(e.target.value)}
          className="w-44"
          placeholder="月 (例: 2026-04)"
          aria-label="月で絞り込む"
          title="月で絞り込む (例: 2026-04)"
        />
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
                  const settlement =
                    t.status === "unmatched" &&
                    looksLikeCardSettlement(t, bankAccounts.find((a) => a.id === t.bank_account_id));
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
                      {settlement && (
                        <div className="mt-1.5 space-y-1 rounded-md border border-amber-200 bg-amber-50 px-2 py-1.5 text-xs text-amber-900">
                          <p>
                            カードの引き落としに見えます。カードで使った分は、領収書やカードの明細で経費になっているので、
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
                            title="この明細を除外する (仕訳にしない)"
                            aria-label="除外する"
                          >
                            <X className="h-3 w-3" />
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
