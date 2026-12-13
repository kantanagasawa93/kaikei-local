"use client";

/**
 * インボイスの見直し (帳簿の見直し → インボイス)。
 *
 * 登録番号 (T + 13 桁) が見当たらない領収書の仕訳を並べ、「インボイスなし」の税区分にするか、
 * そのままにするかを利用者が決める (invoice-review.ts)。本則課税では、インボイスの無い仕入は
 * 経過措置の割合 (80% → 2026-10 から 70%) しか控除できない。2 割特例・簡易課税では税額に影響しない。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { Image as ImageIcon, Undo2 } from "lucide-react";
import {
  countDismissedInvoiceReview,
  defaultInvoiceReviewYear,
  dismissInvoiceReview,
  estimateLostCredit,
  getLastInvoiceChange,
  invoiceReviewYears,
  listInvoiceReviewRows,
  markNoInvoice,
  resetDismissedInvoiceReview,
  undoLastInvoiceChange,
  type InvoiceChangeUndoInfo,
  type InvoiceReviewRow,
} from "@/lib/invoice-review";
import { loadConsumptionChoice, methodOfChoice, specialRuleFor, type ConsumptionMethod } from "@/lib/consumption-tax";
import { toast } from "@/lib/toast";
import { cn } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { ReceiptPreviewDialog } from "./ReceiptPreviewDialog";

const yen = (n: number) => `¥${n.toLocaleString("ja-JP")}`;
const errorMessage = (e: unknown) => (e instanceof Error ? e.message : String(e));
const nativeSelect =
  "h-8 rounded-lg border border-input bg-transparent px-2 text-sm outline-none focus-visible:border-ring dark:bg-input/30";

/** その年分の課税方式の説明 (仕入のインボイスが税額に効くかどうか) */
function methodNote(year: number, method: ConsumptionMethod | null | undefined): { text: string; matters: boolean } {
  if (method === undefined) return { text: "", matters: true };
  if (method === "standard") {
    return {
      text: `${year}年分は本則課税です。インボイスの無い仕入は、経過措置の割合 (2026 年 9 月までは 80%、10 月からは 70%) しか控除できません。`,
      matters: true,
    };
  }
  if (method === "special") {
    return {
      text: `${year}年分は${specialRuleFor(year)?.name ?? "特例"}で計算しています。仕入のインボイスの有無は税額に影響しないので、ここは急ぎません (本則課税に切り替える時に使います)。`,
      matters: false,
    };
  }
  if (method === "simplified") {
    return {
      text: `${year}年分は簡易課税です。仕入のインボイスの有無は税額に影響しないので、ここは急ぎません (本則課税に切り替える時に使います)。`,
      matters: false,
    };
  }
  return {
    text: `${year}年分の課税方式が決まっていません (免税事業者なら、ここは関係ありません)。本則課税で申告する時は、仕入のインボイスの有無で控除できる額が変わります。`,
    matters: true,
  };
}

export function InvoiceReviewTab({ onChanged }: { onChanged?: () => void }) {
  const years = useMemo(() => invoiceReviewYears(), []);
  const [year, setYear] = useState(() => defaultInvoiceReviewYear());
  const [rows, setRows] = useState<InvoiceReviewRow[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [method, setMethod] = useState<ConsumptionMethod | null | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const [undo, setUndo] = useState<InvoiceChangeUndoInfo | null>(null);
  const [dismissedCount, setDismissedCount] = useState(0);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState<{ receiptId: string; journalId: string } | null>(null);

  /** いちばん新しい読み込みの番号。年を切り替えた後に届いた、前の年の結果を捨てるために使う */
  const loadSeq = useRef(0);

  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
    try {
      const [list, last, dismissed, choice] = await Promise.all([
        listInvoiceReviewRows(year),
        getLastInvoiceChange(),
        countDismissedInvoiceReview(),
        loadConsumptionChoice(year),
      ]);
      if (seq !== loadSeq.current) return;
      setRows(list);
      setUndo(last);
      setDismissedCount(dismissed);
      setMethod(methodOfChoice(choice.type));
      // 一覧から消えた行の選択は外す (見えない行を、まとめて操作しないように)
      setSelected((prev) => new Set(list.filter((r) => prev.has(r.journalId)).map((r) => r.journalId)));
      setError(null);
    } catch (e) {
      if (seq !== loadSeq.current) return;
      setError(errorMessage(e));
    } finally {
      if (seq === loadSeq.current) setLoading(false);
    }
  }, [year]);

  useEffect(() => {
    void load();
  }, [load]);

  const list = useMemo(() => rows ?? [], [rows]);
  const total = useMemo(() => list.reduce((t, r) => t + r.amount, 0), [list]);
  const lost = useMemo(() => estimateLostCredit(list), [list]);
  const chosen = useMemo(() => list.filter((r) => selected.has(r.journalId)), [list, selected]);
  const allSelected = list.length > 0 && chosen.length === list.length;
  const note = methodNote(year, method);

  async function afterChange() {
    await load();
    onChanged?.();
  }

  async function mark(targets: InvoiceReviewRow[]) {
    if (busy || targets.length === 0) return;
    setBusy(true);
    try {
      const result = await markNoInvoice(targets.map((r) => r.journalId));
      if (result.journals > 0) toast.success(`${result.journals} 件をインボイスなしにしました`);
      else toast.info("変わった仕訳はありません (すでにインボイスなしの税区分です)");
      await afterChange();
    } catch (e) {
      toast.error(`税区分を変えられませんでした: ${errorMessage(e)}`);
      // 途中まで進んでいた時のために、一覧と「取り消す」をいまの状態に合わせ直す
      await load();
    } finally {
      setBusy(false);
    }
  }

  async function dismiss(targets: InvoiceReviewRow[]) {
    if (busy || targets.length === 0) return;
    setBusy(true);
    try {
      await dismissInvoiceReview(targets);
      await afterChange();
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
      const restored = await undoLastInvoiceChange();
      if (!restored) toast.info("取り消せる変更はありません");
      else if (restored.lines > 0) toast.success("直前の変更を取り消しました (インボイスありに戻しました)");
      else toast.info("元に戻すものはありませんでした (その後に、税区分が変更されています)");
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
      await resetDismissedInvoiceReview();
      await afterChange();
    } catch (e) {
      toast.error(`戻せませんでした: ${errorMessage(e)}`);
    } finally {
      setBusy(false);
    }
  }

  function toggle(id: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  return (
    <div className="space-y-4">
      <p className="text-sm text-muted-foreground">
        登録番号 (T + 13 桁) が見当たらない領収書の仕訳です。相手が免税事業者などでインボイスをもらえなかった仕入は、
        「インボイスなし」にすると、消費税の計算で控除する額が経過措置の割合になります。税込 1 万円未満の仕入
        (少額特例) と、2023 年 9 月までの仕入は出しません。
      </p>

      <details className="rounded-lg border border-border px-3 py-2 text-sm">
        <summary className="cursor-pointer select-none font-medium">インボイスが無くても全額を控除できる仕入</summary>
        <ul className="mt-2 list-disc space-y-1 pl-5 text-muted-foreground">
          <li>電車・バス・船の運賃 (1 回 3 万円未満)</li>
          <li>自動販売機・自動サービス機での買い物 (1 回 3 万円未満)</li>
          <li>切手を貼って郵便ポストに出した郵便</li>
          <li>入場券など、使う時に回収される券での買い物 (1 回 3 万円未満)</li>
        </ul>
        <p className="mt-2 text-muted-foreground">
          これらは「このままでよい」にしてください。帳簿に、どの特例に当たるかを書いておく必要があります (仕訳の摘要など)。
        </p>
      </details>

      <div className="flex flex-wrap items-center gap-2">
        <select
          aria-label="対象の年"
          className={nativeSelect}
          value={year}
          onChange={(e) => {
            setLoading(true);
            setSelected(new Set());
            setYear(Number(e.target.value));
          }}
        >
          {years.map((y) => (
            <option key={y} value={y}>
              {y} 年
            </option>
          ))}
        </select>
        {note.text && (
          <p className={cn("min-w-0 flex-1 text-sm", note.matters ? "text-foreground" : "text-muted-foreground")}>
            {note.text}{" "}
            <Link href="/consumption-tax" className="text-primary underline-offset-4 hover:underline">
              消費税のページ
            </Link>
          </p>
        )}
      </div>

      {undo && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/40 px-3 py-2 text-sm">
          <span>
            直前の変更: {undo.journals} 件をインボイスなしにしました
            {undo.older > 0 && (
              <span className="ml-2 text-xs text-muted-foreground">(その前の {undo.older} 回分も、続けて取り消せます)</span>
            )}
          </span>
          <Button variant="outline" size="sm" onClick={handleUndo} disabled={busy}>
            <Undo2 />
            取り消す
          </Button>
        </div>
      )}

      {error && <p className="text-sm text-destructive">読み込めませんでした: {error}</p>}

      {!rows ? (
        <p className="py-12 text-center text-sm text-muted-foreground">読み込み中…</p>
      ) : list.length === 0 ? (
        <p className="py-12 text-center text-sm text-muted-foreground">
          {year}年に、登録番号が見当たらない 1 万円以上の領収書はありません。
        </p>
      ) : (
        <>
          <Card>
            <CardContent className="flex flex-wrap items-center justify-between gap-3 py-3">
              <div className="text-sm">
                <p className="font-medium">
                  {list.length} 件・合計 {yen(total)}
                </p>
                <p className="text-muted-foreground">
                  全部をインボイスなしにすると、本則課税では控除できる消費税が約 {yen(lost)} 減ります (目安)。
                </p>
              </div>
              <div className="flex flex-wrap gap-2">
                <Button onClick={() => mark(chosen)} disabled={busy || chosen.length === 0}>
                  選んだ {chosen.length} 件をインボイスなしにする
                </Button>
                <Button variant="outline" onClick={() => dismiss(chosen)} disabled={busy || chosen.length === 0}>
                  選んだ {chosen.length} 件はこのままでよい
                </Button>
              </div>
            </CardContent>
          </Card>

          {/* 読み込み中 (年を切り替えた直後) は、前の年の一覧を押せないようにする */}
          <Card className={cn(loading && "pointer-events-none opacity-60")}>
            <CardContent className="p-0">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="w-10">
                      <input
                        type="checkbox"
                        className="h-4 w-4"
                        aria-label="すべての行を選ぶ"
                        checked={allSelected}
                        onChange={() =>
                          setSelected(allSelected ? new Set() : new Set(list.map((r) => r.journalId)))
                        }
                      />
                    </TableHead>
                    <TableHead>日付</TableHead>
                    <TableHead>内容</TableHead>
                    <TableHead>インボイスが無い時</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {list.map((r) => (
                    <TableRow key={r.journalId} data-state={selected.has(r.journalId) ? "selected" : undefined}>
                      <TableCell className="align-top">
                        <input
                          type="checkbox"
                          className="h-4 w-4"
                          aria-label={`${r.vendorName || r.description || "この行"}を選ぶ`}
                          checked={selected.has(r.journalId)}
                          onChange={() => toggle(r.journalId)}
                        />
                      </TableCell>
                      <TableCell className="align-top tabular-nums">{r.date}</TableCell>
                      {/* 店名は切らずに折り返す (終わりの方でしか見分けられない店名がある) */}
                      <TableCell className="min-w-40 align-top text-sm whitespace-normal">
                        <p className="max-w-72 [overflow-wrap:anywhere] [word-break:break-word]">
                          {r.vendorName || r.description || "（店名なし）"}
                        </p>
                        <p className="text-xs text-muted-foreground">
                          <span className="tabular-nums">{yen(r.amount)}</span>・{r.taxNames.join("・")}
                        </p>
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
                        <Badge variant="outline" className="mb-1">
                          {r.creditPercent}% を控除
                        </Badge>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Button size="sm" onClick={() => mark([r])} disabled={busy}>
                            インボイスなしにする
                          </Button>
                          <Button variant="outline" size="sm" onClick={() => dismiss([r])} disabled={busy}>
                            このままでよい
                          </Button>
                        </div>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </CardContent>
          </Card>
        </>
      )}

      {dismissedCount > 0 && (
        <p className="text-sm text-muted-foreground">
          「このままでよい」にした仕訳が {dismissedCount} 件あります (すべての年の合計)。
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
