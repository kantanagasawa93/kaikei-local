"use client";

/**
 * 支払元の見直し (帳簿の見直し → 支払元)。
 *
 * 領収書から作った仕訳の貸方 (どこから払ったか) は、これまで必ず「現金」だった。
 * 上で「今後の支払元」を選び、下で登録済みの仕訳を「読み取れた支払方法 × いまの支払元」ごとに
 * まとめて付け替える。付け替えは科目のまとめ直しと同じ仕組み (account-reassign.ts) で、
 * 取り消しの履歴も共通。
 *
 * 選ぶのは明細の単位: まとまりを開くと 1 件ずつ外せる (同じ支払方法と読めても、
 * 中に例外が混ざっていることがあるため)。
 *
 * 下には、明細取込と二重になっている支払い (領収書の仕訳と、明細から作った仕訳の両方がある) を出す
 * (statement-receipt-match.ts)。同じ支払いかどうかは利用者が 1 件ずつ決める。
 * その下に、経費で仕訳したカードの引き落とし (card-settlement.ts) を出し、未払金の支払いに直せるようにする。
 */

import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { ChevronDown, ChevronRight, Image as ImageIcon, Undo2 } from "lucide-react";
import {
  describeUndo,
  describeUndone,
  getLastReassign,
  reassignLines,
  undoLastReassign,
  type UndoInfo,
} from "@/lib/account-reassign";
import { counterAccountOf } from "@/lib/bank-journal";
import {
  CARD_PAYABLE,
  findSettlementsBookedAsExpense,
  type SettlementBookedAsExpense,
} from "@/lib/card-settlement";
import { confirmDialog } from "@/lib/confirm";
import { todayLocal } from "@/lib/date-utils";
import {
  PAYMENT_SOURCE_CHOICES,
  listPaymentGroups,
  type DetectedPayment,
  type PaymentGroup,
  type PaymentGroupsResult,
} from "@/lib/payment-source";
import {
  LinkTargetChangedError,
  findDoubleCountedPayments,
  mergeDoubleCounted,
  type DoubleCounted,
} from "@/lib/statement-receipt-match";
import { toast } from "@/lib/toast";
import { cn } from "@/lib/utils";
import { PaymentSourceSettings } from "@/components/payment-source-settings";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { ReceiptPreviewDialog } from "./ReceiptPreviewDialog";

/** この行数以上をまとめて変える時は、実行前に確かめる */
const CONFIRM_FROM_LINES = 30;
/** 中身を開いた時に並べる明細の上限 */
const DETAIL_LIMIT = 200;

const yen = (n: number) => `${n < 0 ? "-" : ""}¥${Math.abs(n).toLocaleString("ja-JP")}`;
const errorMessage = (e: unknown) => (e instanceof Error ? e.message : String(e));
const nativeSelect =
  "h-8 rounded-lg border border-input bg-transparent px-2 text-sm outline-none focus-visible:border-ring dark:bg-input/30";

const METHOD_ROW_LABEL: Record<DetectedPayment, string> = {
  cash: "現金で払ったと読める領収書",
  card: "クレジットカードで払ったと読める領収書",
  emoney: "電子マネー・QR 決済で払ったと読める領収書",
  unknown: "支払方法が読み取れない領収書",
};

function span(first: string, last: string): string {
  return first === last ? first : `${first} 〜 ${last}`;
}

export function PaymentSourceTab({
  onChanged,
}: {
  /** 付け替え・取り消し・設定の変更の後に呼ばれる */
  onChanged?: () => void;
}) {
  const thisYear = Number(todayLocal().slice(0, 4));
  const [year, setYear] = useState<string>(String(thisYear));
  const [data, setData] = useState<PaymentGroupsResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [undo, setUndo] = useState<UndoInfo | null>(null);
  /** 明細取込と二重になっている支払い */
  const [doubles, setDoubles] = useState<DoubleCounted[]>([]);
  /** 経費で仕訳したカードの引き落とし */
  const [settlements, setSettlements] = useState<SettlementBookedAsExpense[]>([]);

  /** 選んだ明細 (貸方の行) */
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [showMatching, setShowMatching] = useState(false);
  const [target, setTarget] = useState("");
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState<{ receiptId: string; journalId: string } | null>(null);

  /** いちばん新しい読み込みの番号 (年を切り替えた後に届いた、前の年の結果を捨てる) */
  const loadSeq = useRef(0);

  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
    try {
      const range =
        year === "all" ? { from: "0000-01-01", to: "9999-12-31" } : { from: `${year}-01-01`, to: `${year}-12-31` };
      const [result, last, doubled, settled] = await Promise.all([
        listPaymentGroups(range),
        getLastReassign(),
        // 二重計上の一覧が読めなくても、支払元の一覧は使えるようにする
        findDoubleCountedPayments(year === "all" ? undefined : range).catch((e) => {
          console.warn("[payment-source] 二重計上の一覧を読めませんでした:", e);
          return [] as DoubleCounted[];
        }),
        findSettlementsBookedAsExpense(year === "all" ? undefined : range).catch((e) => {
          console.warn("[payment-source] カードの引き落としの一覧を読めませんでした:", e);
          return [] as SettlementBookedAsExpense[];
        }),
      ]);
      if (seq !== loadSeq.current) return;
      setData(result);
      setUndo(last);
      setDoubles(doubled);
      setSettlements(settled);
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

  const configured = data?.source.configured ?? false;
  const isMatching = (g: PaymentGroup) => g.accountCode === g.expected.code;

  const groups = useMemo(() => data?.groups ?? [], [data]);
  const matchingCount = useMemo(() => groups.filter((g) => g.accountCode === g.expected.code).length, [groups]);
  // 支払元を選ぶ前は、全部を見せる (どの支払方法が何件あるかが、選ぶ材料になる)
  const visible = useMemo(
    () => groups.filter((g) => !configured || showMatching || g.accountCode !== g.expected.code),
    [groups, configured, showMatching],
  );

  const visibleLineIds = useMemo(() => new Set(visible.flatMap((g) => g.lines.map((l) => l.lineId))), [visible]);
  const chosenLines = useMemo(
    () => visible.flatMap((g) => g.lines.filter((l) => selected.has(l.lineId))),
    [visible, selected],
  );
  const chosenAmount = chosenLines.reduce((s, l) => s + l.amount, 0);
  const allVisibleSelected = visibleLineIds.size > 0 && chosenLines.length === visibleLineIds.size;

  function setLines(lineIds: string[], on: boolean) {
    setSelected((prev) => {
      const next = new Set(prev);
      for (const id of lineIds) {
        if (on) next.add(id);
        else next.delete(id);
      }
      return next;
    });
  }

  function toggleExpand(key: string) {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  /** 付け替えた後の片付け (行の構成が変わるので、選択と開いた中身は捨てる) */
  async function afterChange() {
    setSelected(new Set());
    setExpanded(new Set());
    await load();
    onChanged?.();
  }

  async function run(lineIds: string[], toCode: string) {
    if (lineIds.length === 0 || busy || loading) return;
    const toName = PAYMENT_SOURCE_CHOICES.find((c) => c.code === toCode)?.name ?? toCode;
    if (lineIds.length >= CONFIRM_FROM_LINES) {
      const ok = await confirmDialog(
        `領収書の仕訳 ${lineIds.length} 件の支払元を「${toName}」に付け替えます。\n\n直後なら「取り消す」で元に戻せます。`,
        "支払元を付け替えますか？",
      );
      if (!ok) return;
    }
    setBusy(true);
    try {
      const result = await reassignLines({ lineIds, toCode });
      toast.success(`${result.lines} 件の支払元を「${result.toName}」に付け替えました`);
      await afterChange();
    } catch (e) {
      toast.error(`付け替えできませんでした: ${errorMessage(e)}`);
      // 途中まで進んでいた時のために、一覧と「取り消す」をいまの状態に合わせ直す
      await load();
    } finally {
      setBusy(false);
    }
  }

  async function handleUndo() {
    if (busy) return;
    setBusy(true);
    try {
      const restored = await undoLastReassign();
      const message = restored ? describeUndone(restored) : null;
      if (!restored) toast.info("取り消せる操作はありません");
      else if (message) toast.success(message);
      else toast.info("元に戻すものはありませんでした (その後に、仕訳が変更されています)");
      await afterChange();
    } catch (e) {
      toast.error(`取り消せませんでした: ${errorMessage(e)}`);
      await load();
    } finally {
      setBusy(false);
    }
  }

  /** 二重になっている支払いを 1 つにする (明細から作った仕訳を消して、領収書の仕訳に結び付ける) */
  async function handleMerge(d: DoubleCounted) {
    if (busy || loading) return;
    const counter = counterAccountOf(d.account ?? undefined);
    const ok = await confirmDialog(
      `明細から作った仕訳 (${d.tx.date} ${yen(d.tx.amount)}${d.statementAccountName ? ` ${d.statementAccountName}` : ""}) を削除して、` +
        `この明細を領収書の仕訳に結び付けます。領収書の仕訳の支払元は「${counter.name}」になります。\n\n` +
        "この画面の「取り消す」で、削除した仕訳ごと元に戻せます。",
      "同じ支払いとして、1 つにまとめますか？",
    );
    if (!ok) return;
    setBusy(true);
    try {
      const r = await mergeDoubleCounted(d);
      toast.success(`1 つにまとめました (領収書の仕訳の支払元は「${r.toName}」です)`);
      await afterChange();
    } catch (e) {
      if (e instanceof LinkTargetChangedError) toast.info(e.message);
      else toast.error(`まとめられませんでした: ${errorMessage(e)}`);
      await load();
    } finally {
      setBusy(false);
    }
  }

  /** 経費で仕訳したカードの引き落としを、未払金の支払いに直す (取り消しの履歴は支払元の付け替えと共通) */
  async function fixSettlements(items: SettlementBookedAsExpense[]) {
    if (items.length === 0 || busy || loading) return;
    const total = items.reduce((s, i) => s + i.amount, 0);
    const ok = await confirmDialog(
      `カードの引き落とし ${items.length} 件 (${yen(total)}) の科目を、経費から「${CARD_PAYABLE.name}」に付け替えます。` +
        "経費は、カードで使った時の仕訳 (領収書・カードの明細) の側にだけ残ります。\n\n" +
        "カードで使った分をまだ記帳していない時は、経費が減るだけになります (領収書やカードの明細を先に登録してください)。" +
        "直後なら「取り消す」で元に戻せます。",
      "未払金の支払いに直しますか？",
    );
    if (!ok) return;
    setBusy(true);
    try {
      const result = await reassignLines({ lineIds: items.flatMap((i) => i.lineIds), toCode: CARD_PAYABLE.code });
      toast.success(`${result.lines} 件を「${result.toName}」の支払いに直しました`);
      await afterChange();
    } catch (e) {
      toast.error(`直せませんでした: ${errorMessage(e)}`);
      await load();
    } finally {
      setBusy(false);
    }
  }

  const yearOptions = [thisYear, thisYear - 1, thisYear - 2, thisYear - 3, thisYear - 4];
  const totalJournals = visible.reduce((s, g) => s + g.journalCount, 0);

  return (
    <div className="space-y-4">
      <p className="text-sm text-muted-foreground">
        領収書から作った仕訳は、これまで必ず「現金」で払ったことになっていました。カードや個人の財布で払ったものは、
        ここで正しい支払元に直します。どこから払ったかは、あなたが決めます。
      </p>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">今後の領収書の支払元</CardTitle>
        </CardHeader>
        <CardContent>
          <PaymentSourceSettings
            inReview
            onSaved={() => {
              setLoading(true);
              void load();
              onChanged?.();
            }}
          />
        </CardContent>
      </Card>

      <h2 className="pt-2 text-base font-semibold">登録済みの領収書の支払元</h2>

      {undo && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/40 px-3 py-2 text-sm">
          <span>
            {/* 取り消しの履歴は、科目の付け替え (ほかのタブ)・明細の結び付けと共通。直前がどの操作でも、ここから取り消せる */}
            {describeUndo(undo)}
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

      <div className="flex flex-wrap items-center gap-2">
        <select
          aria-label="対象の年"
          className={nativeSelect}
          value={year}
          onChange={(e) => {
            // 年を切り替えたら、前の年の選択と開いた中身は捨てる
            // (残すと、見ている明細と実際に付け替える明細が食い違う)
            setLoading(true);
            setSelected(new Set());
            setExpanded(new Set());
            setYear(e.target.value);
          }}
        >
          {yearOptions.map((y) => (
            <option key={y} value={String(y)}>
              {y} 年
            </option>
          ))}
          <option value="all">すべての年</option>
        </select>
        {configured && matchingCount > 0 && (
          <label className="flex cursor-pointer items-center gap-1.5 text-sm select-none">
            <input
              type="checkbox"
              className="h-4 w-4"
              checked={showMatching}
              onChange={(e) => setShowMatching(e.target.checked)}
            />
            設定どおりの {matchingCount} 件も表示
          </label>
        )}
        <span className="ml-auto text-sm text-muted-foreground">
          {visible.length.toLocaleString("ja-JP")} 件・仕訳 {totalJournals.toLocaleString("ja-JP")} 件
        </span>
      </div>

      <Card className="sticky top-2 z-20 shadow-sm">
        <CardContent className="flex flex-wrap items-center gap-x-3 gap-y-2 py-3">
          <span className="text-sm font-medium">
            {chosenLines.length > 0
              ? `${chosenLines.length} 件を選択 (${yen(chosenAmount)})`
              : "下の一覧から、支払元を付け替える領収書を選んでください"}
          </span>
          <select
            aria-label="付け替え先の支払元"
            className={nativeSelect}
            value={target}
            onChange={(e) => setTarget(e.target.value)}
          >
            <option value="">付け替え先の支払元</option>
            {PAYMENT_SOURCE_CHOICES.map((c) => (
              <option key={c.code} value={c.code}>
                {c.name}（{c.hint}）
              </option>
            ))}
          </select>
          <Button
            onClick={() =>
              run(
                chosenLines.map((l) => l.lineId),
                target,
              )
            }
            disabled={busy || loading || chosenLines.length === 0 || !target}
          >
            付け替える
          </Button>
        </CardContent>
      </Card>

      {error && <p className="text-sm text-destructive">読み込めませんでした: {error}</p>}

      {loading && !data ? (
        <p className="py-12 text-center text-sm text-muted-foreground">読み込み中…</p>
      ) : visible.length === 0 ? (
        <p className="py-12 text-center text-sm text-muted-foreground">
          {groups.length > 0
            ? "この年の領収書の支払元は、すべて設定どおりです。"
            : "この年に、領収書から作った仕訳はありません。"}
        </p>
      ) : (
        // 読み込み中 (年・設定を変えた直後) は、前の一覧を押せないようにする
        <Card className={cn(loading && "pointer-events-none opacity-60")}>
          <CardContent className="p-0">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="w-10">
                    <input
                      type="checkbox"
                      className="h-4 w-4"
                      aria-label="表示中の領収書をすべて選ぶ"
                      checked={allVisibleSelected}
                      onChange={() => setLines([...visibleLineIds], !allVisibleSelected)}
                    />
                  </TableHead>
                  <TableHead>読み取れた支払方法</TableHead>
                  <TableHead>いまの支払元</TableHead>
                  <TableHead className="text-right">件数</TableHead>
                  <TableHead className="text-right">金額</TableHead>
                  <TableHead className="text-right">操作</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {visible.map((g) => {
                  const isOpen = expanded.has(g.key);
                  const lineIds = g.lines.map((l) => l.lineId);
                  const picked = lineIds.filter((id) => selected.has(id)).length;
                  const all = picked === lineIds.length;
                  return (
                    <Fragment key={g.key}>
                      <TableRow className={cn(picked > 0 && "bg-primary/5")}>
                        <TableCell>
                          <input
                            type="checkbox"
                            className="h-4 w-4"
                            aria-label={`${METHOD_ROW_LABEL[g.method]} (${g.accountName}) を選ぶ`}
                            checked={all}
                            ref={(el) => {
                              // 一部だけ選んでいる時は「−」の表示にする
                              if (el) el.indeterminate = picked > 0 && !all;
                            }}
                            onChange={() => setLines(lineIds, !all)}
                          />
                        </TableCell>
                        <TableCell className="min-w-40 whitespace-normal">
                          <button
                            type="button"
                            className="flex items-start gap-1 text-left"
                            onClick={() => toggleExpand(g.key)}
                            title="中身を見る (1 件ずつ選べます)"
                          >
                            {isOpen ? (
                              <ChevronDown className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                            ) : (
                              <ChevronRight className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                            )}
                            <span className="min-w-0 font-medium">{METHOD_ROW_LABEL[g.method]}</span>
                          </button>
                          <p className="pl-5 text-xs tabular-nums text-muted-foreground">
                            {span(g.firstDate, g.lastDate)}
                            {picked > 0 && !all ? `・${picked} 件を選択中` : ""}
                          </p>
                        </TableCell>
                        <TableCell className="whitespace-normal">
                          {g.accountName}
                          {configured &&
                            (isMatching(g) ? (
                              <Badge
                                variant="outline"
                                className="ml-2 border-emerald-200 bg-emerald-50 text-emerald-700"
                              >
                                設定どおり
                              </Badge>
                            ) : (
                              <p className="mt-0.5">
                                <Badge
                                  variant="outline"
                                  className="border-amber-200 bg-amber-50 text-amber-800"
                                  title="いまの設定では、この支払方法の領収書は別の支払元になります"
                                >
                                  設定では: {g.expected.name}
                                </Badge>
                              </p>
                            ))}
                        </TableCell>
                        <TableCell className="text-right tabular-nums">{g.journalCount}</TableCell>
                        <TableCell className="text-right tabular-nums">{yen(g.amount)}</TableCell>
                        <TableCell className="text-right whitespace-nowrap">
                          {configured && !isMatching(g) && (
                            <Button
                              variant="outline"
                              size="sm"
                              onClick={() => run(lineIds, g.expected.code)}
                              disabled={busy}
                              title="このまとまりの全件を、設定の支払元に付け替えます"
                            >
                              「{g.expected.name}」にする
                            </Button>
                          )}
                        </TableCell>
                      </TableRow>
                      {isOpen && (
                        <TableRow className="bg-muted/30 hover:bg-muted/30">
                          <TableCell />
                          <TableCell colSpan={5} className="py-2 whitespace-normal">
                            <div className="space-y-1">
                              {g.lines.slice(0, DETAIL_LIMIT).map((l) => (
                                <div key={l.lineId} className="flex items-start gap-3 text-sm">
                                  <input
                                    type="checkbox"
                                    className="mt-0.5 h-4 w-4 shrink-0"
                                    aria-label={`${l.date} ${l.description} を選ぶ`}
                                    checked={selected.has(l.lineId)}
                                    onChange={(e) => setLines([l.lineId], e.target.checked)}
                                  />
                                  <span className="w-24 shrink-0 tabular-nums text-muted-foreground">{l.date}</span>
                                  {/* 店名は終わりの方でしか見分けられないことが多いので、切らずに折り返す */}
                                  <span className="min-w-0 flex-1">
                                    <span className="block [overflow-wrap:anywhere] [word-break:break-word]">
                                      {l.description}
                                    </span>
                                    {l.evidence && (
                                      <span className="block text-xs text-muted-foreground [overflow-wrap:anywhere] [word-break:break-word]">
                                        領収書の印字: 「{l.evidence}」
                                      </span>
                                    )}
                                  </span>
                                  <span className="w-24 shrink-0 text-right tabular-nums">{yen(l.amount)}</span>
                                  <Button
                                    variant="ghost"
                                    size="xs"
                                    className="shrink-0"
                                    onClick={() => setPreview({ receiptId: l.receiptId, journalId: l.journalId })}
                                  >
                                    <ImageIcon />
                                    領収書
                                  </Button>
                                  <Link
                                    href={`/journals/edit/?id=${l.journalId}`}
                                    className="mt-0.5 shrink-0 text-xs text-primary underline-offset-4 hover:underline"
                                  >
                                    仕訳を開く
                                  </Link>
                                </div>
                              ))}
                              {g.lines.length > DETAIL_LIMIT && (
                                <p className="text-xs text-muted-foreground">
                                  ほか {g.lines.length - DETAIL_LIMIT} 件 (まとまりごと選ぶと、これらも含まれます)
                                </p>
                              )}
                            </div>
                          </TableCell>
                        </TableRow>
                      )}
                    </Fragment>
                  );
                })}
              </TableBody>
            </Table>
          </CardContent>
        </Card>
      )}

      <p className="text-xs text-muted-foreground">
        支払方法は、領収書の「クレジット」「お預り」「交通系 IC」などの印字から読んだ推定です。
        まとまりを開くと、根拠にした行と領収書の画像を 1 件ずつ確かめられます。
        {(data?.linkedJournals ?? 0) > 0 &&
          ` 明細取込で口座・カードの明細に結び付けた領収書 ${data?.linkedJournals.toLocaleString("ja-JP")} 件は、その口座が支払元なので、ここには出しません。`}
      </p>

      {doubles.length > 0 && (
        <Card className={cn("border-amber-300", loading && "pointer-events-none opacity-60")}>
          <CardHeader>
            <CardTitle className="text-base">
              明細取込と二重になっているかもしれない支払い ({doubles.length.toLocaleString("ja-JP")} 件)
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-3">
            <p className="text-sm text-muted-foreground">
              同じ金額・近い日付で、領収書から作った仕訳と、明細取込で作った仕訳の両方があります。
              同じ支払いなら、経費が 2 回計上されています。「1 つにする」を押すと、明細から作った仕訳を削除して、
              その明細を領収書の仕訳に結び付けます (残るのは領収書の仕訳で、科目もそちらのものになります)。
              別の支払いなら、そのままで構いません。
            </p>
            <ul className="divide-y divide-border">
              {doubles.map((d) => (
                <li key={d.tx.id} className="flex flex-wrap items-start justify-between gap-x-3 gap-y-2 py-2 text-sm">
                  <div className="min-w-0 flex-1 space-y-1">
                    <p className="font-medium tabular-nums">
                      {d.tx.date}・{yen(d.tx.amount)}
                      {d.account && <span className="ml-2 font-normal text-muted-foreground">{d.account.name}</span>}
                    </p>
                    <p className="text-xs text-muted-foreground [overflow-wrap:anywhere] [word-break:break-word]">
                      明細から作った仕訳: {d.tx.description}
                      {d.statementAccountName ? `（${d.statementAccountName}）` : ""}{" "}
                      <Link
                        href={`/journals/edit/?id=${d.statementJournalId}`}
                        className="whitespace-nowrap text-primary underline-offset-4 hover:underline"
                      >
                        仕訳を開く
                      </Link>
                    </p>
                    <p className="text-xs text-muted-foreground [overflow-wrap:anywhere] [word-break:break-word]">
                      領収書から作った仕訳: {d.receipt.date} {d.receipt.description}
                      {d.receipt.debitAccountName && !d.receipt.description.includes(d.receipt.debitAccountName)
                        ? `（${d.receipt.debitAccountName}）`
                        : ""}{" "}
                      <button
                        type="button"
                        className="whitespace-nowrap text-primary underline-offset-4 hover:underline"
                        onClick={() => setPreview({ receiptId: d.receipt.receiptId, journalId: d.receipt.journalId })}
                      >
                        領収書を見る
                      </button>{" "}
                      <Link
                        href={`/journals/edit/?id=${d.receipt.journalId}`}
                        className="whitespace-nowrap text-primary underline-offset-4 hover:underline"
                      >
                        仕訳を開く
                      </Link>
                    </p>
                  </div>
                  <Button variant="outline" size="sm" onClick={() => handleMerge(d)} disabled={busy}>
                    1 つにする
                  </Button>
                </li>
              ))}
            </ul>
          </CardContent>
        </Card>
      )}

      {settlements.length > 0 && (
        <Card className={cn("border-amber-300", loading && "pointer-events-none opacity-60")}>
          <CardHeader>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <CardTitle className="text-base">
                経費で仕訳したカードの引き落とし ({settlements.length.toLocaleString("ja-JP")} 件)
              </CardTitle>
              {settlements.length > 1 && (
                <Button variant="outline" size="sm" onClick={() => fixSettlements(settlements)} disabled={busy}>
                  まとめて未払金の支払いに直す
                </Button>
              )}
            </div>
          </CardHeader>
          <CardContent className="space-y-3">
            <p className="text-sm text-muted-foreground">
              銀行口座の明細と仕訳帳の仕訳のうち、摘要からカードの引き落としと読めたものを、経費の科目で仕訳しています。
              カードで使った分を領収書やカードの明細で記帳していれば、同じ支払いが経費に 2 回入っています。
              引き落としは「未払金の支払い」(借方 未払金 / 貸方 普通預金) にします。カードの引き落としでないものは、そのままで構いません。
            </p>
            <ul className="divide-y divide-border">
              {settlements.map((item) => (
                <li key={item.journalId} className="flex flex-wrap items-start justify-between gap-x-3 gap-y-2 py-2 text-sm">
                  <div className="min-w-0 flex-1 space-y-1">
                    <p className="font-medium tabular-nums">
                      {item.date}・{yen(item.amount)}
                      {item.account ? (
                        <span className="ml-2 font-normal text-muted-foreground">{item.account.name}</span>
                      ) : (
                        <span className="ml-2 font-normal text-muted-foreground">仕訳帳で入れた仕訳</span>
                      )}
                    </p>
                    <p className="text-xs text-muted-foreground [overflow-wrap:anywhere] [word-break:break-word]">
                      {item.description}（いまの科目: {item.accountNames.join("・")}）{" "}
                      <Link
                        href={`/journals/edit/?id=${item.journalId}`}
                        className="whitespace-nowrap text-primary underline-offset-4 hover:underline"
                      >
                        仕訳を開く
                      </Link>
                    </p>
                  </div>
                  <Button variant="outline" size="sm" onClick={() => fixSettlements([item])} disabled={busy}>
                    未払金の支払いに直す
                  </Button>
                </li>
              ))}
            </ul>
          </CardContent>
        </Card>
      )}

      <ReceiptPreviewDialog
        receiptId={preview?.receiptId ?? null}
        journalId={preview?.journalId}
        onClose={() => setPreview(null)}
      />
    </div>
  );
}
