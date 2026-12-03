"use client";

/**
 * 日付の見直し (帳簿の見直し → 日付)。
 *
 * AI 読み取りが年を読み違えた仕訳は、その年の集計から黙って消える。
 * 撮影日・本文と突き合わせて怪しいものを並べ、利用者が直す / そのままにする を選ぶ (date-review.ts)。
 */

import { useCallback, useEffect, useMemo, useState } from "react";
import { Image as ImageIcon, Undo2 } from "lucide-react";
import {
  IMPORTED_RECEIPT_MAX_AGE_DAYS,
  applyDateFixes,
  countDismissedDateReview,
  dismissDateReview,
  getLastDateFix,
  listDateReviewRows,
  resetDismissedDateReview,
  undoLastDateFix,
  type DateFixUndoInfo,
  type DateReviewRow,
} from "@/lib/date-review";
import { describeDateSuspicion } from "@/lib/receipt-date";
import { toast } from "@/lib/toast";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { ReceiptPreviewDialog } from "./ReceiptPreviewDialog";

const yen = (n: number) => `¥${n.toLocaleString("ja-JP")}`;
const errorMessage = (e: unknown) => (e instanceof Error ? e.message : String(e));

function suggestionNote(row: DateReviewRow): string {
  switch (row.suggestionSource) {
    case "text":
      return row.evidence ? `本文の「${row.evidence}」から` : "本文の日付から";
    case "year":
      return "年だけを直した候補 (本文に根拠なし)";
    case "taken":
      return "撮影日を候補にしています";
    default:
      return "候補なし。領収書を見て入力してください";
  }
}

export function DateReviewTab({ onChanged }: { onChanged?: () => void }) {
  const [rows, setRows] = useState<DateReviewRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [undo, setUndo] = useState<DateFixUndoInfo | null>(null);
  const [dismissedCount, setDismissedCount] = useState(0);
  /** 利用者が入力欄で変えた日付 (仕訳 id → 日付)。変えていない行は候補をそのまま使う */
  const [edits, setEdits] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState<{ receiptId: string; journalId: string } | null>(null);

  const load = useCallback(async () => {
    try {
      const [list, last, dismissed] = await Promise.all([
        listDateReviewRows(),
        getLastDateFix(),
        countDismissedDateReview(),
      ]);
      setRows(list);
      setUndo(last);
      setDismissedCount(dismissed);
      setError(null);
    } catch (e) {
      setError(errorMessage(e));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const confident = useMemo(() => (rows ?? []).filter((r) => r.confident && r.suggestion), [rows]);
  const valueOf = (r: DateReviewRow) => edits[r.journalId] ?? r.suggestion ?? "";
  /**
   * 「まとめて直す」で直す行と日付。画面の日付欄に見えている値で直す
   * (利用者が書き換えた行は、書き換えた日付で。欄を空にした行は直さない)。
   */
  const bulkTargets = useMemo(
    () =>
      confident
        .map((r) => ({ journalId: r.journalId, newDate: edits[r.journalId] ?? (r.suggestion as string) }))
        .filter((t) => t.newDate),
    [confident, edits],
  );

  /** 操作の後の片付け。入力途中の日付は、片付いた行の分だけ捨てる (ほかの行に打った日付は残す) */
  async function afterChange(doneIds: string[] = []) {
    if (doneIds.length > 0) {
      setEdits((prev) => {
        const next = { ...prev };
        for (const id of doneIds) delete next[id];
        return next;
      });
    }
    await load();
    onChanged?.();
  }

  async function fix(targets: { journalId: string; newDate: string }[], done: (n: number) => string) {
    if (busy || targets.length === 0) return;
    setBusy(true);
    try {
      const result = await applyDateFixes(targets);
      if (result.journals > 0) toast.success(done(result.journals));
      else toast.info("日付は変わりませんでした (すでにその日付になっています)");
      await afterChange(targets.map((t) => t.journalId));
    } catch (e) {
      toast.error(`日付を直せませんでした: ${errorMessage(e)}`);
      // 途中まで進んでいた時のために、一覧と「取り消す」をいまの状態に合わせ直す
      await load();
    } finally {
      setBusy(false);
    }
  }

  async function dismiss(r: DateReviewRow) {
    if (busy) return;
    setBusy(true);
    try {
      await dismissDateReview([{ journalId: r.journalId, date: r.date }]);
      await afterChange([r.journalId]);
    } catch (e) {
      toast.error(`保存できませんでした: ${errorMessage(e)}`);
    } finally {
      setBusy(false);
    }
  }

  async function handleUndo() {
    if (busy) return;
    setBusy(true);
    try {
      const restored = await undoLastDateFix();
      if (!restored) toast.info("取り消せる修正はありません");
      else if (restored.journals > 0) toast.success(`直前の日付の修正を取り消しました (${restored.journals} 件)`);
      else toast.info("元に戻すものはありませんでした (その後に、日付が変更されています)");
      await afterChange();
    } catch (e) {
      toast.error(`取り消せませんでした: ${errorMessage(e)}`);
      await load();
    } finally {
      setBusy(false);
    }
  }

  async function handleResetDismissed() {
    if (busy) return;
    setBusy(true);
    try {
      await resetDismissedDateReview();
      await afterChange();
    } catch (e) {
      toast.error(`戻せませんでした: ${errorMessage(e)}`);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-4">
      <p className="text-sm text-muted-foreground">
        領収書の日付を、写真を撮った日と本文に照らして確かめています。「26年4月14日」を平成 26 年
        (2014 年) と読むなど、年を読み違えた仕訳は、その年の集計に入りません。直すと、仕訳と領収書の両方の日付が変わります。
      </p>

      {undo && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/40 px-3 py-2 text-sm">
          <span>
            直前の修正: {undo.journals} 件の日付を直しました
            {undo.older > 0 && (
              <span className="ml-2 text-xs text-muted-foreground">
                (その前の {undo.older} 回分も、続けて取り消せます)
              </span>
            )}
          </span>
          <Button variant="outline" size="sm" onClick={handleUndo} disabled={busy}>
            <Undo2 />
            取り消す
          </Button>
        </div>
      )}

      {confident.length > 0 && (
        <Card>
          <CardContent className="flex flex-wrap items-center justify-between gap-3 py-3">
            <div className="text-sm">
              <p className="font-medium">本文に正しい日付が書かれているもの: {confident.length} 件</p>
              <p className="text-muted-foreground">
                下の一覧で「根拠あり」と付いている行です。日付欄に出ている日付へ、まとめて直せます。
              </p>
            </div>
            <Button
              onClick={() => fix(bulkTargets, (n) => `${n} 件の日付を直しました`)}
              disabled={busy || bulkTargets.length === 0}
            >
              {bulkTargets.length} 件をまとめて直す
            </Button>
          </CardContent>
        </Card>
      )}

      {error && <p className="text-sm text-destructive">読み込めませんでした: {error}</p>}

      {!rows ? (
        <p className="py-12 text-center text-sm text-muted-foreground">読み込み中…</p>
      ) : rows.length === 0 ? (
        <p className="py-12 text-center text-sm text-muted-foreground">日付が怪しい仕訳はありません。</p>
      ) : (
        <Card>
          <CardContent className="p-0">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>いまの日付</TableHead>
                  <TableHead>気になる点</TableHead>
                  <TableHead>内容</TableHead>
                  <TableHead>直す日付</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {rows.map((r) => {
                  const value = valueOf(r);
                  const referenceLabel = r.referenceKind === "taken" ? "撮影日" : "取り込んだ日";
                  return (
                    <TableRow key={r.journalId}>
                      <TableCell className="align-top">
                        <p className="font-medium tabular-nums text-destructive">{r.date}</p>
                        {r.confident && (
                          <Badge variant="outline" className="mt-1 border-emerald-200 bg-emerald-50 text-emerald-700">
                            根拠あり
                          </Badge>
                        )}
                      </TableCell>
                      <TableCell className="min-w-36 align-top text-sm whitespace-normal">
                        <p>
                          {describeDateSuspicion(
                            r.reason,
                            referenceLabel,
                            r.referenceKind === "taken" ? undefined : IMPORTED_RECEIPT_MAX_AGE_DAYS,
                          )}
                        </p>
                        <p className="text-xs text-muted-foreground">
                          {referenceLabel} {r.referenceDate}
                        </p>
                      </TableCell>
                      {/* 店名は切らずに折り返す (終わりの方でしか見分けられない店名がある)。幅は 16rem まで */}
                      <TableCell className="min-w-32 align-top text-sm whitespace-normal">
                        <p className="max-w-64 [overflow-wrap:anywhere] [word-break:break-word]">
                          {r.vendorName || r.description || "（店名なし）"}
                        </p>
                        <p className="text-xs tabular-nums text-muted-foreground">{yen(r.amount)}</p>
                        <button
                          type="button"
                          className="mt-0.5 inline-flex items-center gap-1 text-xs text-primary underline-offset-4 hover:underline"
                          onClick={() => setPreview({ receiptId: r.receiptId, journalId: r.journalId })}
                        >
                          <ImageIcon className="size-3.5" />
                          領収書を見る
                        </button>
                      </TableCell>
                      <TableCell className="align-top whitespace-normal">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Input
                            type="date"
                            aria-label="直す日付"
                            className="h-8 w-36"
                            value={value}
                            onChange={(e) => setEdits((prev) => ({ ...prev, [r.journalId]: e.target.value }))}
                          />
                          <Button
                            size="sm"
                            onClick={() =>
                              fix([{ journalId: r.journalId, newDate: value }], () => `日付を ${value} に直しました`)
                            }
                            disabled={busy || !value || value === r.date}
                          >
                            直す
                          </Button>
                          <Button variant="outline" size="sm" onClick={() => dismiss(r)} disabled={busy}>
                            このままでよい
                          </Button>
                        </div>
                        <p className="mt-1 text-xs text-muted-foreground">{suggestionNote(r)}</p>
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </CardContent>
        </Card>
      )}

      {dismissedCount > 0 && (
        <p className="text-sm text-muted-foreground">
          「このままでよい」にした仕訳が {dismissedCount} 件あります。
          <button
            type="button"
            className="ml-1 text-primary underline-offset-4 hover:underline"
            onClick={handleResetDismissed}
            disabled={busy}
          >
            もう一度すべて確かめる
          </button>
        </p>
      )}

      <ReceiptPreviewDialog
        receiptId={preview?.receiptId ?? null}
        journalId={preview?.journalId}
        onClose={() => setPreview(null)}
      />
    </div>
  );
}
