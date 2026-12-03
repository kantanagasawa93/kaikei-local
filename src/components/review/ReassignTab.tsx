"use client";

/**
 * 科目のまとめ直し (帳簿の見直し → 取引先ごと / 未分類)。
 *
 * 自動で付いた科目は当て推量なので、利用者が「この店はこの科目」と決めていく画面。
 * 1 行 = 取引先 (または未分類の元の科目名) × いまの科目。選んで科目を指定すると、
 * その行の明細をまとめて付け替える (account-reassign.ts)。
 */

import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { Check, ChevronDown, ChevronRight, Image as ImageIcon, Search, Undo2 } from "lucide-react";
import {
  NON_BUSINESS_ACCOUNT_CODE,
  getLastReassign,
  listGroupLines,
  listPartnerGroups,
  listUnclassifiedGroups,
  reassignLines,
  undoLastReassign,
  type ReassignGroup,
  type ReassignLineDetail,
  type UndoInfo,
} from "@/lib/account-reassign";
import { partnerNameKey, resolveAccountByName } from "@/lib/accounts";
import { confirmDialog } from "@/lib/confirm";
import { todayLocal } from "@/lib/date-utils";
import { toast } from "@/lib/toast";
import { cn } from "@/lib/utils";
import { AccountSelect } from "@/components/account-select";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { ReceiptPreviewDialog } from "./ReceiptPreviewDialog";

/** この行数以上をまとめて変える時は、実行前に確かめる */
const CONFIRM_FROM_LINES = 30;
/** 中身を開いた時に並べる明細の上限 (それ以上は仕訳帳で見る) */
const DETAIL_LIMIT = 100;

const yen = (n: number) => `${n < 0 ? "-" : ""}¥${Math.abs(n).toLocaleString("ja-JP")}`;
const errorMessage = (e: unknown) => (e instanceof Error ? e.message : String(e));
const nativeSelect =
  "h-8 rounded-lg border border-input bg-transparent px-2 text-sm outline-none focus-visible:border-ring dark:bg-input/30";

function span(first: string, last: string): string {
  return first === last ? first : `${first} 〜 ${last}`;
}

export function ReassignTab({
  mode,
  onChanged,
}: {
  mode: "partner" | "unclassified";
  /** 付け替え・取り消しの後に呼ばれる (タブの件数の更新用) */
  onChanged?: () => void;
}) {
  const thisYear = Number(todayLocal().slice(0, 4));
  const [year, setYear] = useState<string>(mode === "partner" ? String(thisYear) : "all");
  const [groups, setGroups] = useState<ReassignGroup[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [undo, setUndo] = useState<UndoInfo | null>(null);

  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [filterAccount, setFilterAccount] = useState("");
  const [query, setQuery] = useState("");
  const [showDecided, setShowDecided] = useState(false);
  const [target, setTarget] = useState<{ code: string; name: string } | null>(null);
  const [remember, setRemember] = useState(true);
  const [busy, setBusy] = useState(false);

  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [details, setDetails] = useState<Record<string, ReassignLineDetail[]>>({});
  const [preview, setPreview] = useState<{ receiptId: string; journalId: string } | null>(null);

  /** いちばん新しい読み込みの番号。年を切り替えた後に届いた、前の年の結果を捨てるために使う */
  const loadSeq = useRef(0);

  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
    try {
      const range =
        year === "all"
          ? mode === "partner"
            ? { from: "0000-01-01", to: "9999-12-31" }
            : undefined
          : { from: `${year}-01-01`, to: `${year}-12-31` };
      const [list, last] = await Promise.all([
        mode === "partner"
          ? listPartnerGroups(range as { from: string; to: string })
          : listUnclassifiedGroups(range),
        getLastReassign(),
      ]);
      if (seq !== loadSeq.current) return;
      setGroups(list);
      // 絞り込んでいた科目の行が無くなった時は、絞り込みそのものを外す
      // (残しておくと、後で別の行をその科目へ付け替えた時に、一覧が突然その科目だけになる)
      setFilterAccount((f) => (f && !list.some((g) => g.accountCode === f) ? "" : f));
      setUndo(last);
      setError(null);
    } catch (e) {
      if (seq !== loadSeq.current) return;
      setError(errorMessage(e));
    } finally {
      if (seq === loadSeq.current) setLoading(false);
    }
  }, [mode, year]);

  useEffect(() => {
    void load();
  }, [load]);

  /** 「決めた科目」と「いまの科目」が同じ = もう確かめ終わった行 */
  const isDecided = (g: ReassignGroup) => !!g.decided && g.decided.code === g.accountCode;

  const accountOptions = useMemo(() => {
    const byCode = new Map<string, { name: string; lines: number }>();
    for (const g of groups ?? []) {
      const o = byCode.get(g.accountCode) ?? { name: g.accountName, lines: 0 };
      o.lines += g.lineIds.length;
      byCode.set(g.accountCode, o);
    }
    return [...byCode.entries()].sort((a, b) => b[1].lines - a[1].lines);
  }, [groups]);

  const decidedCount = useMemo(() => (groups ?? []).filter(isDecided).length, [groups]);

  /**
   * 絞り込みに使う科目。付け替えてその科目の行が無くなった時は、絞り込みを外す
   * (選択欄は「すべての科目」に戻るのに、一覧だけ空のままになるのを防ぐ)。
   */
  const activeFilter = accountOptions.some(([code]) => code === filterAccount) ? filterAccount : "";

  const visible = useMemo(() => {
    const q = partnerNameKey(query);
    return (groups ?? []).filter((g) => {
      if (mode === "partner" && !showDecided && isDecided(g)) return false;
      if (activeFilter && g.accountCode !== activeFilter) return false;
      if (q && !partnerNameKey(g.label).includes(q)) return false;
      return true;
    });
  }, [groups, mode, showDecided, activeFilter, query]);

  const chosen = useMemo(() => visible.filter((g) => selected.has(g.key)), [visible, selected]);
  const chosenLines = chosen.reduce((s, g) => s + g.lineIds.length, 0);
  const chosenAmount = chosen.reduce((s, g) => s + g.debit - g.credit, 0);
  const allVisibleSelected = visible.length > 0 && chosen.length === visible.length;

  function toggle(key: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  function toggleAllVisible() {
    setSelected(allVisibleSelected ? new Set() : new Set(visible.map((g) => g.key)));
  }

  async function toggleExpand(g: ReassignGroup) {
    const willOpen = !expanded.has(g.key);
    setExpanded((prev) => {
      const next = new Set(prev);
      if (willOpen) next.add(g.key);
      else next.delete(g.key);
      return next;
    });
    if (willOpen && !details[g.key]) {
      try {
        const lines = await listGroupLines(g.lineIds);
        setDetails((prev) => ({ ...prev, [g.key]: lines }));
      } catch (e) {
        toast.error(`明細を読めませんでした: ${errorMessage(e)}`);
      }
    }
  }

  /** 付け替えた後の片付け (選択と開いた中身は、行の構成が変わるので捨てる) */
  async function afterChange() {
    setSelected(new Set());
    setExpanded(new Set());
    setDetails({});
    await load();
    onChanged?.();
  }

  function rememberArg(targets: ReassignGroup[]) {
    return {
      partnerIds: [...new Set(targets.flatMap((g) => g.partnerIds))],
      vendorNames: [...new Set(targets.map((g) => g.vendorName).filter((v): v is string => !!v))],
    };
  }

  async function run(targets: ReassignGroup[], toCode: string, toName: string) {
    if (targets.length === 0 || busy || loading) return;
    const lineIds = targets.flatMap((g) => g.lineIds);
    if (lineIds.length >= CONFIRM_FROM_LINES) {
      const ok = await confirmDialog(
        `${targets.length} 件 (明細 ${lineIds.length} 行) を「${toName}」に付け替えます。\n\n直後なら「取り消す」で元に戻せます。`,
        "科目を付け替えますか？",
      );
      if (!ok) return;
    }
    setBusy(true);
    try {
      const result = await reassignLines({
        lineIds,
        toCode,
        remember: mode === "partner" && remember ? rememberArg(targets) : undefined,
      });
      const parts = [`${result.lines} 行を「${result.toName}」に付け替えました`];
      if (result.taxChanged > 0) parts.push(`税区分も直した明細 ${result.taxChanged} 行`);
      if (result.partners > 0) parts.push(`今後もこの科目にする取引先 ${result.partners} 件`);
      toast.success(parts.join("・"));
      await afterChange();
    } catch (e) {
      toast.error(`付け替えできませんでした: ${errorMessage(e)}`);
      // 途中まで進んでいた時のために、一覧と「取り消す」をいまの状態に合わせ直す
      await load();
    } finally {
      setBusy(false);
    }
  }

  /** いまの科目で合っている: 明細は変えず、取引先の既定科目として保存する */
  async function keep(g: ReassignGroup) {
    if (busy || loading) return;
    setBusy(true);
    try {
      const result = await reassignLines({ lineIds: g.lineIds, toCode: g.accountCode, remember: rememberArg([g]) });
      if (result.partners > 0) {
        toast.success(`「${g.label}」は今後も「${g.accountName}」にします`);
      } else {
        // 取引先として登録できない店名 (長すぎる・「不明」など) や、取引先が消されていた時
        toast.error(`「${g.label}」は取引先として登録できないため、科目を保存できませんでした`);
      }
      await afterChange();
    } catch (e) {
      toast.error(`保存できませんでした: ${errorMessage(e)}`);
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
      if (!restored) {
        toast.info("取り消せる操作はありません");
      } else if (restored.lines > 0) {
        toast.success(`直前の付け替えを取り消しました (${restored.lines} 行)`);
      } else if (restored.partners > 0) {
        toast.success(`直前の操作を取り消しました (取引先の既定科目 ${restored.partners} 件)`);
      } else {
        toast.info("元に戻すものはありませんでした (その後に、仕訳や取引先が変更されています)");
      }
      await afterChange();
    } catch (e) {
      toast.error(`取り消せませんでした: ${errorMessage(e)}`);
      await load();
    } finally {
      setBusy(false);
    }
  }

  const yearOptions = [thisYear, thisYear - 1, thisYear - 2, thisYear - 3, thisYear - 4];
  const totalLines = visible.reduce((s, g) => s + g.lineIds.length, 0);

  return (
    <div className="space-y-4">
      <p className="text-sm text-muted-foreground">
        {mode === "partner"
          ? "領収書から自動で付いた科目は、店名からの推定です。取引先ごとに確かめて、違うものは正しい科目へまとめて付け替えます。「今後もこの科目」にしておくと、次に同じ店の領収書を読んだ時もその科目になります。"
          : "ほかの会計ソフトから取り込んだ時に、科目表に無い名前だった明細です (集計では「未分類」になります)。元の科目名ごとに、正しい科目へ付け替えます。クレジットカードの名前は「未払金」、銀行口座の名前は「普通預金」が目安です。"}
      </p>

      {undo && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/40 px-3 py-2 text-sm">
          <span>
            {undo.lines > 0
              ? `直前の付け替え: 「${undo.toName}」へ ${undo.lines} 行` +
                (undo.partners > 0 ? `・取引先の既定科目 ${undo.partners} 件` : "")
              : `直前の操作: 取引先 ${undo.partners} 件を、今後も「${undo.toName}」にすると決めました`}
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

      {/* 絞り込み */}
      <div className="flex flex-wrap items-center gap-2">
        <select
          aria-label="対象の年"
          className={nativeSelect}
          value={year}
          onChange={(e) => {
            // 行の見出しに年は入っていないので、開いた中身 (前の年の明細) も捨てる。
            // 残すと、見ている明細と実際に付け替える明細が食い違う
            setLoading(true);
            setSelected(new Set());
            setExpanded(new Set());
            setDetails({});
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
        {mode === "partner" && (
          <select
            aria-label="いまの科目で絞り込む"
            className={nativeSelect}
            value={activeFilter}
            onChange={(e) => setFilterAccount(e.target.value)}
          >
            <option value="">すべての科目</option>
            {accountOptions.map(([code, o]) => (
              <option key={code} value={code}>
                {o.name} ({o.lines})
              </option>
            ))}
          </select>
        )}
        <div className="relative">
          <Search className="pointer-events-none absolute top-2 left-2 size-4 text-muted-foreground" />
          <Input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={mode === "partner" ? "取引先名で探す" : "科目名で探す"}
            className="h-8 w-52 pl-8"
          />
        </div>
        {mode === "partner" && decidedCount > 0 && (
          <label className="flex cursor-pointer items-center gap-1.5 text-sm select-none">
            <input
              type="checkbox"
              className="h-4 w-4"
              checked={showDecided}
              onChange={(e) => setShowDecided(e.target.checked)}
            />
            科目を決めた {decidedCount} 件も表示
          </label>
        )}
        <span className="ml-auto text-sm text-muted-foreground">
          {visible.length.toLocaleString("ja-JP")} 件・明細 {totalLines.toLocaleString("ja-JP")} 行
        </span>
      </div>

      {/* 付け替えの操作 (選んだ行があると有効になる) */}
      {/* Card の既定は overflow-hidden。科目ピッカーの一覧が枠の外へ出られるよう visible にする
          (hidden のままだと一覧が切れ、検索欄へのフォーカスで枠の中身が上へずれて操作できなくなる) */}
      <Card className="sticky top-2 z-20 overflow-visible shadow-sm">
        <CardContent className="flex flex-wrap items-center gap-x-3 gap-y-2 py-3">
          <span className="text-sm font-medium">
            {chosen.length > 0
              ? `${chosen.length} 件を選択 (明細 ${chosenLines} 行・${yen(chosenAmount)})`
              : "下の一覧から、付け替える行を選んでください"}
          </span>
          <div className="w-60">
            <AccountSelect
              value={target?.code}
              onValueChange={(code, name) => setTarget({ code, name })}
              placeholder="付け替え先の科目"
            />
          </div>
          <Button
            onClick={() => target && run(chosen, target.code, target.name)}
            disabled={busy || loading || chosen.length === 0 || !target}
          >
            付け替える
          </Button>
          {mode === "partner" && (
            <>
              <Button
                variant="outline"
                onClick={() => run(chosen, NON_BUSINESS_ACCOUNT_CODE, "事業主貸")}
                disabled={busy || loading || chosen.length === 0}
                title="経費から外して、事業主貸 (家事費) にします"
              >
                事業用でない
              </Button>
              <label className="flex cursor-pointer items-center gap-1.5 text-sm select-none">
                <input
                  type="checkbox"
                  className="h-4 w-4"
                  checked={remember}
                  onChange={(e) => setRemember(e.target.checked)}
                />
                今後もこの取引先はこの科目にする
              </label>
            </>
          )}
        </CardContent>
      </Card>

      {error && <p className="text-sm text-destructive">読み込めませんでした: {error}</p>}

      {loading && !groups ? (
        <p className="py-12 text-center text-sm text-muted-foreground">読み込み中…</p>
      ) : visible.length === 0 ? (
        <p className="py-12 text-center text-sm text-muted-foreground">
          {(groups?.length ?? 0) > 0
            ? mode === "partner" && !showDecided && !activeFilter && !query
              ? "この年の取引先は、すべて科目を決めてあります。"
              : "条件に合うものはありません。"
            : mode === "partner"
              ? "この年に、領収書から作った経費の仕訳はありません。"
              : "未分類の明細はありません。"}
        </p>
      ) : (
        // 読み込み中 (年を切り替えた直後) は、前の年の一覧を押せないようにする
        <Card className={cn(loading && "pointer-events-none opacity-60")}>
          <CardContent className="p-0">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="w-10">
                    <input
                      type="checkbox"
                      className="h-4 w-4"
                      aria-label="表示中の行をすべて選ぶ"
                      checked={allVisibleSelected}
                      onChange={toggleAllVisible}
                    />
                  </TableHead>
                  <TableHead>{mode === "partner" ? "取引先" : "元の科目名"}</TableHead>
                  {mode === "partner" && <TableHead>いまの科目</TableHead>}
                  <TableHead className="text-right">{mode === "partner" ? "件数" : "行数"}</TableHead>
                  {mode === "partner" ? (
                    <TableHead className="text-right">金額</TableHead>
                  ) : (
                    <>
                      <TableHead className="text-right">借方</TableHead>
                      <TableHead className="text-right">貸方</TableHead>
                    </>
                  )}
                  <TableHead className="text-right">操作</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {visible.map((g) => {
                  const isOpen = expanded.has(g.key);
                  const isSelected = selected.has(g.key);
                  const hint = mode === "unclassified" ? resolveAccountByName(g.label) : null;
                  const lines = details[g.key];
                  return (
                    <Fragment key={g.key}>
                      <TableRow className={cn(isSelected && "bg-primary/5")}>
                        <TableCell>
                          <input
                            type="checkbox"
                            className="h-4 w-4"
                            aria-label={`${g.label} を選ぶ`}
                            checked={isSelected}
                            onChange={() => toggle(g.key)}
                          />
                        </TableCell>
                        {/* 名前は切らずに折り返す (同じチェーンの店は、名前の終わりの方でしか見分けられない)。
                            折り返せる列にしておくと、窓が狭い時はこの列が縮み、右端の操作ボタンが隠れない。
                            overflow-wrap: anywhere は Safari 15.4 から。それより古い WebKit 向けに word-break も付ける */}
                        <TableCell className="min-w-40 whitespace-normal">
                          <button
                            type="button"
                            className="flex items-start gap-1 text-left"
                            onClick={() => toggleExpand(g)}
                            title="中身を見る"
                          >
                            {isOpen ? (
                              <ChevronDown className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                            ) : (
                              <ChevronRight className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                            )}
                            <span className="min-w-0 font-medium [overflow-wrap:anywhere] [word-break:break-word]">{g.label}</span>
                          </button>
                          <p className="pl-5 text-xs tabular-nums text-muted-foreground">
                            {span(g.firstDate, g.lastDate)}
                          </p>
                        </TableCell>
                        {mode === "partner" && (
                          <TableCell>
                            {g.accountName}
                            {isDecided(g) ? (
                              <Badge
                                variant="outline"
                                className="ml-2 border-emerald-200 bg-emerald-50 text-emerald-700"
                              >
                                決定済み
                              </Badge>
                            ) : g.decided ? (
                              <p className="mt-0.5">
                                <Badge
                                  variant="outline"
                                  className="border-amber-200 bg-amber-50 text-amber-800"
                                  title="この取引先に決めた科目と、この行のいまの科目が違います"
                                >
                                  決めた科目: {g.decided.name}
                                </Badge>
                              </p>
                            ) : null}
                          </TableCell>
                        )}
                        <TableCell className="text-right tabular-nums">
                          {mode === "partner" ? g.journalCount : g.lineIds.length}
                        </TableCell>
                        {mode === "partner" ? (
                          <TableCell className="text-right tabular-nums">{yen(g.debit - g.credit)}</TableCell>
                        ) : (
                          <>
                            <TableCell className="text-right tabular-nums">{g.debit ? yen(g.debit) : "-"}</TableCell>
                            <TableCell className="text-right tabular-nums">{g.credit ? yen(g.credit) : "-"}</TableCell>
                          </>
                        )}
                        <TableCell className="text-right whitespace-nowrap">
                          {mode === "partner" && !g.decided && (
                            <Button
                              variant="ghost"
                              size="sm"
                              onClick={() => keep(g)}
                              disabled={busy}
                              title={`この取引先は今後も「${g.accountName}」にする`}
                            >
                              <Check />
                              このままでよい
                            </Button>
                          )}
                          {/* この取引先の科目は決めてあるのに、違う科目のまま残っている行 → 決めた科目にそろえる */}
                          {mode === "partner" && g.decided && !isDecided(g) && (
                            <Button
                              variant="outline"
                              size="sm"
                              onClick={() => g.decided && run([g], g.decided.code, g.decided.name)}
                              disabled={busy}
                              title="この取引先に決めた科目へ付け替えます"
                            >
                              「{g.decided.name}」にする
                            </Button>
                          )}
                          {hint && (
                            <Button
                              variant="outline"
                              size="sm"
                              onClick={() => run([g], hint.code, hint.name)}
                              disabled={busy}
                            >
                              「{hint.name}」にする
                            </Button>
                          )}
                        </TableCell>
                      </TableRow>
                      {isOpen && (
                        <TableRow className="bg-muted/30 hover:bg-muted/30">
                          <TableCell />
                          <TableCell colSpan={5} className="py-2">
                            {!lines ? (
                              <span className="text-sm text-muted-foreground">読み込み中…</span>
                            ) : (
                              <div className="space-y-1">
                                {lines.slice(0, DETAIL_LIMIT).map((l) => (
                                  <div key={l.lineId} className="flex items-center gap-3 text-sm">
                                    <span className="w-24 shrink-0 tabular-nums text-muted-foreground">{l.date}</span>
                                    <span className="min-w-0 flex-1 truncate">
                                      {l.description}
                                      {l.memo ? <span className="text-muted-foreground">（{l.memo}）</span> : null}
                                    </span>
                                    <span className="w-24 shrink-0 text-right tabular-nums">{yen(l.amount)}</span>
                                    {l.receiptId ? (
                                      <Button
                                        variant="ghost"
                                        size="xs"
                                        onClick={() =>
                                          setPreview({ receiptId: l.receiptId as string, journalId: l.journalId })
                                        }
                                      >
                                        <ImageIcon />
                                        領収書
                                      </Button>
                                    ) : (
                                      <span className="w-[4.5rem]" />
                                    )}
                                    <Link
                                      href={`/journals/edit/?id=${l.journalId}`}
                                      className="text-xs text-primary underline-offset-4 hover:underline"
                                    >
                                      仕訳を開く
                                    </Link>
                                  </div>
                                ))}
                                {lines.length > DETAIL_LIMIT && (
                                  <p className="text-xs text-muted-foreground">
                                    ほか {lines.length - DETAIL_LIMIT} 行 (仕訳帳で確認できます)
                                  </p>
                                )}
                              </div>
                            )}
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

      <ReceiptPreviewDialog
        receiptId={preview?.receiptId ?? null}
        journalId={preview?.journalId}
        onClose={() => setPreview(null)}
      />
    </div>
  );
}
