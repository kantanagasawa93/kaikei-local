"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { supabase } from "@/lib/supabase";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Plus, BookOpen, Trash2, Pencil, Image as ImageIcon, Undo2, RotateCcw, Download, Tag, X as XIcon, CheckSquare, Square } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import {
  reverseJournalToInbox,
  receiptIdsFromInbox,
  NotFromInboxError,
  undoLastReverse,
  getReverseUndoCount,
  bulkDeleteJournals,
  undoBulkDelete,
  getBulkDeleteUndoCount,
} from "@/lib/auto-journal";
import {
  buildJournalsCsv,
  downloadCsv,
  buildFiscalYearSummary,
  buildFreeeJournalsCsv,
  buildMoneyForwardJournalsCsv,
  summarizeByDateRange,
  shiftYear,
} from "@/lib/journal-export";
import { exportFiscalYearSummaryPdf, downloadBlob } from "@/lib/pdf-export";
import {
  parseTags,
  setJournalTags,
  bulkUpdateJournalTags,
  SUGGESTED_TAGS,
} from "@/lib/journal-tags";
import { toast } from "@/lib/toast";
import type { Journal, JournalLine } from "@/types";
import { confirmDialog } from "@/lib/confirm";

import { todayLocal } from "@/lib/date-utils";
interface JournalWithLines extends Journal {
  journal_lines: JournalLine[];
  // receipt_id は Journal 側で string | null と宣言されている前提。
  // 受信箱(写真自動取込) → 自動仕訳の経路で作られた仕訳にバッジを出す。
}

const PAGE_SIZE = 50;

/**
 * 一覧に出す明細行。明細が 1 行も無い仕訳 (保存途中の失敗などで残ったもの) は、
 * 行を描かないと一覧から完全に見えなくなり、編集も削除もできなくなる。
 * 「(明細なし)」の行を 1 つ出して、開いて直す・削除する入口を残す。
 */
function displayLines(journal: JournalWithLines): JournalLine[] {
  if (journal.journal_lines && journal.journal_lines.length > 0) return journal.journal_lines;
  return [
    {
      id: "__no_lines__",
      journal_id: journal.id,
      account_code: "",
      account_name: "(明細なし)",
      debit_amount: 0,
      credit_amount: 0,
    } as JournalLine,
  ];
}

export default function JournalsPage() {
  // Round 22 ⓓ: ?month=YYYY-MM クエリで dashboard ドリルダウンから飛んで来た時の初期値.
  // Next 16 static export では useSearchParams() に Suspense boundary が要るため
  // window.location.search を直接読む (Tauri の static export ではこれで十分).
  const [journals, setJournals] = useState<JournalWithLines[]>([]);
  // 受信箱の写真から作られた領収書の ID。「受信箱に戻す」はこれに当たる仕訳だけに出す。
  // (領収書登録ページから作った仕訳にも receipt_id は付くので、receipt_id の有無だけで
  //  判定してはいけない)
  const [inboxReceiptIds, setInboxReceiptIds] = useState<Set<string>>(new Set());
  const [monthFilter, setMonthFilter] = useState("");
  // Round 25 ⓒ: from/to レンジを URL クエリで受ける (dashboard ドリルダウン用)
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");
  // Round 28 ⓐ: from/to レンジ時に「当期 vs 前年同期」の売上/経費を上部に表示
  const [rangeCompare, setRangeCompare] = useState<{
    cur: { income: number; expense: number };
    prev: { income: number; expense: number };
  } | null>(null);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const params = new URLSearchParams(window.location.search);
    const m = params.get("month");
    if (m && /^\d{4}-\d{2}$/.test(m)) {
      setMonthFilter(m);
    }
    // Round 24 ㊟: ?incomplete=1 で「要確認のみ」フィルタ ON で開く
    if (params.get("incomplete") === "1") {
      setIncompleteOnly(true);
    }
    // Round 25 ⓒ: ?from=YYYY-MM-DD&to=YYYY-MM-DD レンジ
    const f = params.get("from");
    const t = params.get("to");
    if (f && /^\d{4}-\d{2}-\d{2}$/.test(f)) setDateFrom(f);
    if (t && /^\d{4}-\d{2}-\d{2}$/.test(t)) setDateTo(t);
  }, []);

  // Round 28 ⓐ: from/to レンジ時に当期 + 前年同期の売上/経費を集計
  useEffect(() => {
    if (!dateFrom || !dateTo) {
      setRangeCompare(null);
      return;
    }
    let cancelled = false;
    void (async () => {
      const [cur, prev] = await Promise.all([
        summarizeByDateRange(dateFrom, dateTo),
        summarizeByDateRange(shiftYear(dateFrom, -1), shiftYear(dateTo, -1)),
      ]);
      if (!cancelled) setRangeCompare({ cur, prev });
    })();
    return () => {
      cancelled = true;
    };
  }, [dateFrom, dateTo]);
  const [tagFilter, setTagFilter] = useState("");
  // Round 23 ⓒ: 摘要検索 + 金額レンジ
  const [descSearch, setDescSearch] = useState("");
  const [amountMin, setAmountMin] = useState("");
  const [amountMax, setAmountMax] = useState("");
  // Round 23 ⓓ: 不完全な仕訳のみ表示
  const [incompleteOnly, setIncompleteOnly] = useState(false);
  const [page, setPage] = useState(0);
  // ㊍ Round 6: 直近の差し戻しを取り消せる件数 (0 なら button 非表示)
  const [undoCount, setUndoCount] = useState(0);
  // Round 26 ⓓ: bulk delete の undo 可能件数
  const [bulkUndoCount, setBulkUndoCount] = useState(0);
  // Round 21 ⓒ: タグ編集モーダル対象の仕訳 ID
  const [tagEditFor, setTagEditFor] = useState<string | null>(null);
  // Round 22 ㊛: 仕訳の bulk select 状態 (id Set) + bulk タグ追加モーダル
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [bulkTagModalOpen, setBulkTagModalOpen] = useState(false);

  function toggleSelected(id: string) {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function selectAllVisible(ids: string[]) {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      for (const id of ids) next.add(id);
      return next;
    });
  }

  function clearSelection() {
    setSelectedIds(new Set());
  }

  async function handleBulkAddTags(tagsToAdd: string[]) {
    if (tagsToAdd.length === 0 || selectedIds.size === 0) return;
    const ids = Array.from(selectedIds);
    const updated = await bulkUpdateJournalTags(ids, tagsToAdd, "add");
    // ローカル state も即時反映
    setJournals((prev) =>
      prev.map((j) => {
        if (!selectedIds.has(j.id)) return j;
        const cur = parseTags(j.tags ?? null);
        const next = Array.from(new Set([...cur, ...tagsToAdd]));
        return { ...j, tags: next.length === 0 ? null : JSON.stringify(next) };
      }),
    );
    toast.success(`${updated} 件にタグを追加しました`);
    setBulkTagModalOpen(false);
    clearSelection();
  }

  async function handleBulkRemoveTag(tag: string) {
    if (selectedIds.size === 0) return;
    const ids = Array.from(selectedIds);
    const updated = await bulkUpdateJournalTags(ids, [tag], "remove");
    setJournals((prev) =>
      prev.map((j) => {
        if (!selectedIds.has(j.id)) return j;
        const cur = parseTags(j.tags ?? null).filter((t) => t !== tag);
        return { ...j, tags: cur.length === 0 ? null : JSON.stringify(cur) };
      }),
    );
    toast.success(`${updated} 件から「${tag}」を外しました`);
  }

  // Round 26 ⓓ: bulk delete + Undo
  async function handleBulkDelete() {
    if (selectedIds.size === 0) return;
    const ids = Array.from(selectedIds);
    if (
      !(await confirmDialog(
        `${ids.length} 件の仕訳を削除します。\n\n` +
          `(直後なら「直近の一括削除を取り消す」で復元できます)`,
      ))
    )
      return;
    try {
      const deleted = await bulkDeleteJournals(ids);
      setSelectedIds(new Set());
      await loadJournals(); // 消せなかった仕訳が画面から消えたように見えないよう、実際の状態を読み直す
      setBulkUndoCount(await getBulkDeleteUndoCount());
      if (deleted === ids.length) {
        toast.success(`${deleted} 件の仕訳を削除しました (取消可能)`);
      } else {
        toast.error(`${ids.length} 件中 ${deleted} 件を削除しました (${ids.length - deleted} 件は削除できませんでした)`);
      }
    } catch (e) {
      toast.error(`削除に失敗しました: ${(e as Error).message}`);
    }
  }

  async function handleUndoBulkDelete() {
    try {
      const r = await undoBulkDelete();
      if (r.restored === 0) {
        toast.info("取り消せる削除がありません");
      } else {
        toast.success(`${r.restored} 件の仕訳を復元しました`);
      }
      await loadJournals();
    } catch (e) {
      toast.error(`取り消しに失敗しました: ${(e as Error).message}`);
    }
    setBulkUndoCount(await getBulkDeleteUndoCount());
  }

  useEffect(() => {
    loadJournals();
    void getReverseUndoCount().then(setUndoCount);
    void getBulkDeleteUndoCount().then(setBulkUndoCount);
  }, []);

  // Round 28 ⓔ: verify-app.sh demo-scenario から "demo-bulk-delete-undo" を受けたら
  // 先頭 1 件の仕訳を一括削除 → 即 Undo して、両方の動線を E2E で踏む。
  // 1 行だけ + 必ず Undo するので blast radius は最小。
  useEffect(() => {
    const handler = async (e: Event) => {
      const action = (e as CustomEvent<string>).detail;
      if (action !== "demo-bulk-delete-undo") return;
      const target = journals[0];
      if (!target) {
        toast.info("[demo] 削除対象の仕訳がありません");
        return;
      }
      try {
        const deleted = await bulkDeleteJournals([target.id]);
        setBulkUndoCount(await getBulkDeleteUndoCount());
        toast.info(`[demo] ${deleted} 件削除 — 取り消します`);
        const r = await undoBulkDelete();
        setBulkUndoCount(await getBulkDeleteUndoCount());
        await loadJournals();
        toast.success(`[demo] bulk delete + Undo OK (復元 ${r.restored} 件)`);
      } catch (err) {
        toast.error(`[demo] bulk delete/undo に失敗: ${(err as Error).message}`);
      }
    };
    window.addEventListener("kaikei:demo-action", handler as EventListener);
    return () => window.removeEventListener("kaikei:demo-action", handler as EventListener);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [journals]);

  async function loadJournals() {
    const { data, error } = await supabase
      .from("journals")
      .select("*, journal_lines(*)")
      .order("date", { ascending: false });
    if (error || !data) return; // 読み込み失敗時は今の表示を残す (エラーは localDb がトースト済み)
    const rows = data as JournalWithLines[];
    setJournals(rows);
    try {
      setInboxReceiptIds(
        await receiptIdsFromInbox(rows.map((j) => j.receipt_id).filter((x): x is string => !!x)),
      );
    } catch {
      /* 判定できない時はボタンを出さないだけ */
    }
  }

  // ㊒ Round 7: 仕訳 CSV エクスポート (画像 URL コラム + 受信箱由来フラグ込み)
  // Round 21 ⓔ: yearOverride を受けると会計年度 (1/1〜12/31) で出力する
  async function handleExportCsv(yearOverride?: number) {
    try {
      let from: string | null = null;
      let to: string | null = null;
      let suffix = "";
      if (yearOverride) {
        from = `${yearOverride}-01-01`;
        to = `${yearOverride}-12-31`;
        suffix = `_FY${yearOverride}`;
      } else if (monthFilter) {
        from = `${monthFilter}-01`;
        const [y, m] = monthFilter.split("-").map(Number);
        const last = new Date(y, m, 0).getDate();
        to = `${monthFilter}-${String(last).padStart(2, "0")}`;
        suffix = `_${monthFilter}`;
      } else if (dateFrom || dateTo) {
        // 画面で期間を絞っている時は、書き出しも同じ期間にする
        // (以前は期間指定を無視して全期間を書き出していた)
        from = dateFrom || null;
        to = dateTo || null;
        suffix = `_${dateFrom || "start"}_${dateTo || "end"}`;
      }
      const csv = await buildJournalsCsv({ fromDate: from, toDate: to });
      const fname = `kaikei_journals${suffix}_${todayLocal()}.csv`;
      downloadCsv(csv, fname);
      toast.success(`CSV を書き出しました (${fname})`);
    } catch (e) {
      toast.error(`CSV 書き出しに失敗: ${(e as Error).message}`);
    }
  }

  // Round 28 ㊧: 他社会計ソフト形式 (freee / マネーフォワード) でエクスポート
  async function handleExportVendorCsv(vendor: "freee" | "mf") {
    try {
      let from: string | null = null;
      let to: string | null = null;
      let suffix = "";
      if (monthFilter) {
        from = `${monthFilter}-01`;
        const [y, m] = monthFilter.split("-").map(Number);
        const last = new Date(y, m, 0).getDate();
        to = `${monthFilter}-${String(last).padStart(2, "0")}`;
        suffix = `_${monthFilter}`;
      } else if (dateFrom || dateTo) {
        from = dateFrom || null;
        to = dateTo || null;
        suffix = `_${dateFrom || "start"}_${dateTo || "end"}`;
      }
      const csv =
        vendor === "freee"
          ? await buildFreeeJournalsCsv({ fromDate: from, toDate: to })
          : await buildMoneyForwardJournalsCsv({ fromDate: from, toDate: to });
      const label = vendor === "freee" ? "freee" : "moneyforward";
      const fname = `kaikei_journals_${label}${suffix}_${todayLocal()}.csv`;
      downloadCsv(csv, fname);
      toast.success(`${vendor === "freee" ? "freee" : "マネーフォワード"} 形式で書き出しました (${fname})`);
    } catch (e) {
      toast.error(`CSV 書き出しに失敗: ${(e as Error).message}`);
    }
  }

  // Round 21 ⓔ: 利用可能な会計年度の集合 (journals.date の先頭 4 文字)
  const availableYears = (() => {
    const set = new Set<number>();
    for (const j of journals) {
      const y = parseInt(j.date.slice(0, 4), 10);
      if (Number.isFinite(y)) set.add(y);
    }
    return Array.from(set).sort((a, b) => b - a);
  })();

  // ㊍ undo: app_settings に積んでおいた直近の差し戻しスナップショットから
  // 仕訳・明細・領収書・受信箱状態をまとめて復元する。
  async function handleUndoReverse() {
    try {
      const r = await undoLastReverse();
      if (!r.restored) {
        toast.info("取り消せる差し戻しがありません");
      } else {
        toast.success(`差し戻しを取り消し、仕訳を復元しました (#${r.journalId})`);
        await loadJournals();
      }
      setUndoCount(await getReverseUndoCount());
    } catch (e) {
      toast.error(`取り消しに失敗: ${(e as Error).message}`);
    }
  }

  async function handleDelete(id: string) {
    const target = journals.find((j) => j.id === id);
    const fromInbox = !!target?.receipt_id && inboxReceiptIds.has(target.receipt_id);
    if (
      !(await confirmDialog(
        "この仕訳を削除しますか？\n" +
          (fromInbox
            ? "受信箱の写真から作った仕訳なので、写真は「未判定」として受信箱に戻ります。\n"
            : "") +
          "(直後なら「直近の一括削除を取り消す」で復元できます)",
      ))
    )
      return;
    try {
      // 以前は journals を直接 DELETE していたため、明細取込の行が「仕訳済」のまま
      // 操作不能になる・減価償却の年が二度と仕訳化できなくなる・受信箱の写真が
      // 「取り込み済み」のまま取り残される、といった不整合が残っていた。
      const deleted = await bulkDeleteJournals([id]);
      if (deleted === 0) {
        toast.error("仕訳を削除できませんでした");
      } else {
        toast.success("仕訳を削除しました (取消可能)");
      }
      await loadJournals();
      setBulkUndoCount(await getBulkDeleteUndoCount());
    } catch (e) {
      toast.error(`削除に失敗しました: ${(e as Error).message}`);
    }
  }

  // Round 4 ㊂ 差し戻し:
  // 受信箱由来 (receipt_id 紐付き) の仕訳を取り消して photo_inbox を candidate に戻す。
  // 自動仕訳の結果が誤読だった時のリカバリー動線。
  // Round 6 ㊍: 削除前にスナップショットを undo stack に積むので、押した直後でも
  //              取り消せる (上の handleUndoReverse から復元)。
  async function handleReverseToInbox(id: string) {
    const ok = await confirmDialog(
      "この仕訳と紐付く領収書レコードを削除して、写真を「未判定」状態の受信箱に戻します。\n\n" +
        "戻したあと、受信箱の「いますぐ仕訳化」または「領収書として登録」から再仕訳できます。\n\n" +
        "(押した直後なら「直近の差し戻しを取り消す」ボタンで復元可能)\n\n" +
        "続行しますか?",
    );
    if (!ok) return;
    try {
      await reverseJournalToInbox(id);
      toast.success("仕訳を取り消して受信箱に戻しました");
      setJournals((prev) => prev.filter((j) => j.id !== id));
      setUndoCount(await getReverseUndoCount());
    } catch (e) {
      if (e instanceof NotFromInboxError) {
        // 何も削除されていない
        toast.info(e.message);
      } else {
        toast.error(`差し戻しに失敗: ${(e as Error).message}`);
      }
    }
  }

  // Round 23 ⓓ: 不完全な仕訳の判定
  // - 借方・貸方すべて 0 円
  // - 摘要が「不明 - 雑費」(autoJournalize の fallback)
  // - 行が 0 件
  const isIncomplete = (j: JournalWithLines): boolean => {
    if (!j.journal_lines || j.journal_lines.length === 0) return true;
    const total = j.journal_lines.reduce(
      (acc, ln) => acc + (ln.debit_amount || 0) + (ln.credit_amount || 0),
      0,
    );
    if (total === 0) return true;
    if (
      j.description &&
      (j.description.startsWith("不明 - ") || j.description === "不明")
    ) {
      return true;
    }
    return false;
  };

  const filteredJournals = journals.filter((j) => {
    if (monthFilter && !j.date.startsWith(monthFilter)) return false;
    // Round 25 ⓒ: from/to レンジフィルタ
    if (dateFrom && j.date < dateFrom) return false;
    if (dateTo && j.date > dateTo) return false;
    if (tagFilter) {
      const ts = parseTags(j.tags ?? null);
      if (!ts.includes(tagFilter)) return false;
    }
    // Round 23 ⓒ: 摘要検索 (description + 各行 account_name + memo を OR で部分一致)
    if (descSearch.trim()) {
      const q = descSearch.trim().toLowerCase();
      const hay = [
        j.description?.toLowerCase() ?? "",
        ...(j.journal_lines ?? []).map(
          (ln) =>
            (ln.account_name ?? "").toLowerCase() +
            " " +
            (ln.memo ?? "").toLowerCase(),
        ),
      ].join(" ");
      if (!hay.includes(q)) return false;
    }
    // 金額レンジ (借方の最大値で判定)
    const amountMinNum = parseInt(amountMin.replace(/,/g, ""), 10);
    const amountMaxNum = parseInt(amountMax.replace(/,/g, ""), 10);
    if (
      Number.isFinite(amountMinNum) ||
      Number.isFinite(amountMaxNum)
    ) {
      const lineMax = (j.journal_lines ?? []).reduce(
        (m, ln) => Math.max(m, ln.debit_amount || 0, ln.credit_amount || 0),
        0,
      );
      if (Number.isFinite(amountMinNum) && lineMax < amountMinNum) return false;
      if (Number.isFinite(amountMaxNum) && lineMax > amountMaxNum) return false;
    }
    if (incompleteOnly && !isIncomplete(j)) return false;
    return true;
  });

  // 既存仕訳に出てきた全タグの集合 (フィルタの select 候補に使う)
  const allTags = (() => {
    const set = new Set<string>();
    for (const j of journals) {
      for (const t of parseTags(j.tags ?? null)) set.add(t);
    }
    return Array.from(set).sort();
  })();
  const totalPages = Math.ceil(filteredJournals.length / PAGE_SIZE);
  // 検索・タグ・金額・要確認などで件数が減った時、開いていたページが範囲外になると
  // 「仕訳がありません」と表示されページ送りも消えていた。表示は常に範囲内へ丸める。
  const currentPage = Math.min(page, Math.max(0, totalPages - 1));
  const pagedJournals = filteredJournals.slice(
    currentPage * PAGE_SIZE,
    (currentPage + 1) * PAGE_SIZE,
  );

  const formatCurrency = (amount: number) =>
    new Intl.NumberFormat("ja-JP").format(amount);

  // Round 21 ⓒ: タグ編集モーダル
  const tagEditTarget = tagEditFor
    ? journals.find((j) => j.id === tagEditFor)
    : null;

  return (
    <div className="space-y-6">
      {tagEditTarget && (
        <TagEditModal
          journalId={tagEditTarget.id}
          initial={parseTags(tagEditTarget.tags ?? null)}
          description={tagEditTarget.description}
          onSave={async (newTags) => {
            await setJournalTags(tagEditTarget.id, newTags);
            setJournals((prev) =>
              prev.map((j) =>
                j.id === tagEditTarget.id
                  ? { ...j, tags: newTags.length === 0 ? null : JSON.stringify(newTags) }
                  : j,
              ),
            );
            setTagEditFor(null);
            toast.success("タグを保存しました");
          }}
          onClose={() => setTagEditFor(null)}
        />
      )}
      {bulkTagModalOpen && (
        <BulkTagModal
          count={selectedIds.size}
          onAdd={(tags) => void handleBulkAddTags(tags)}
          onClose={() => setBulkTagModalOpen(false)}
        />
      )}
      {/* 操作ボタンは、取り消しボタンが出ると最小の窓幅に収まらないので折り返す (見出しは縮めない) */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="shrink-0 text-2xl font-bold">仕訳帳</h1>
        <div className="flex flex-wrap justify-end gap-2">
          {/* ㊍ 直近の差し戻しを取り消すボタン (stack に 1 件以上ある時のみ) */}
          {undoCount > 0 && (
            <Button variant="outline" onClick={handleUndoReverse} title="直近の差し戻しを取り消して仕訳を復元">
              <RotateCcw className="h-4 w-4 mr-1" />
              直近の差し戻しを取り消す
              <Badge variant="secondary" className="ml-2 text-[10px]">{undoCount}</Badge>
            </Button>
          )}
          {/* Round 26 ⓓ: 直近の bulk delete を取り消す */}
          {bulkUndoCount > 0 && (
            <Button
              variant="outline"
              onClick={() => void handleUndoBulkDelete()}
              title="直近の一括削除を取り消して仕訳を復元"
            >
              <RotateCcw className="h-4 w-4 mr-1" />
              直近の一括削除を取り消す
              <Badge variant="secondary" className="ml-2 text-[10px]">{bulkUndoCount}</Badge>
            </Button>
          )}
          {/* ㊒ CSV エクスポート — 月フィルタ適用、画像 URL + 受信箱フラグ込み */}
          <Button variant="outline" onClick={() => handleExportCsv()} title="仕訳帳を CSV でダウンロード (画像 URL + 受信箱由来フラグ込み)">
            <Download className="h-4 w-4 mr-1" />
            CSV
          </Button>
          {/* Round 21 ⓔ: 会計年度で CSV 出力 (e-Tax 前段で 1 年分まとめて) */}
          {availableYears.length > 0 && (
            <select
              onChange={(e) => {
                const y = parseInt(e.target.value, 10);
                if (Number.isFinite(y)) {
                  void handleExportCsv(y);
                  e.target.value = "";
                }
              }}
              defaultValue=""
              className="border rounded px-2 py-1 text-sm h-9"
              title="指定の会計年度 (1/1〜12/31) を CSV 出力"
            >
              <option value="" disabled>
                年度別 CSV
              </option>
              {availableYears.map((y) => (
                <option key={y} value={y}>
                  FY {y}
                </option>
              ))}
            </select>
          )}
          {/* Round 28 ㊧: 他社会計ソフト形式でエクスポート (移行検討者向け) */}
          <select
            onChange={(e) => {
              const v = e.target.value;
              if (v === "freee" || v === "mf") {
                void handleExportVendorCsv(v);
                e.target.value = "";
              }
            }}
            defaultValue=""
            className="border rounded px-2 py-1 text-sm h-9"
            title="freee / マネーフォワード クラウド の仕訳インポート用 CSV (月フィルタ適用)"
          >
            <option value="" disabled>
              他社形式 CSV
            </option>
            <option value="freee">freee 振替形式</option>
            <option value="mf">マネーフォワード形式</option>
          </select>
          {/* Round 22 ⓔ: 年度サマリ PDF (確定申告期のレビュー用) */}
          {availableYears.length > 0 && (
            <select
              onChange={(e) => {
                const y = parseInt(e.target.value, 10);
                if (Number.isFinite(y)) {
                  void (async () => {
                    try {
                      const summary = await buildFiscalYearSummary(y);
                      const bytes = await exportFiscalYearSummaryPdf(summary);
                      downloadBlob(
                        bytes,
                        `kaikei_summary_FY${y}_${todayLocal()}.pdf`,
                      );
                      toast.success(`FY${y} のサマリ PDF を生成しました`);
                    } catch (err) {
                      toast.error(`PDF 生成に失敗: ${(err as Error).message}`);
                    }
                  })();
                  e.target.value = "";
                }
              }}
              defaultValue=""
              className="border rounded px-2 py-1 text-sm h-9"
              title="指定の会計年度 (1/1〜12/31) を 1 枚 PDF にまとめる"
            >
              <option value="" disabled>
                年度サマリ PDF
              </option>
              {availableYears.map((y) => (
                <option key={y} value={y}>
                  FY {y}
                </option>
              ))}
            </select>
          )}
          <Link href="/journals/new">
            <Button>
              <Plus className="h-4 w-4 mr-1" />
              新規仕訳
            </Button>
          </Link>
        </div>
      </div>

      {/* Round 25 ⓒ: from/to レンジ active 時の chip 表示 + 解除ボタン */}
      {(dateFrom || dateTo) && (
        <div className="flex items-center gap-2 text-xs">
          <Badge variant="outline" className="bg-blue-50 border-blue-200 text-blue-700">
            期間: {dateFrom || "..."} 〜 {dateTo || "..."}
          </Badge>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => {
              setDateFrom("");
              setDateTo("");
              // URL からも消す
              if (typeof window !== "undefined") {
                const url = new URL(window.location.href);
                url.searchParams.delete("from");
                url.searchParams.delete("to");
                window.history.replaceState({}, "", url.toString());
              }
            }}
            className="h-6 text-xs"
          >
            解除
          </Button>
        </div>
      )}

      {/* Round 28 ⓐ: from/to レンジ時の「当期 vs 前年同期」比較 */}
      {rangeCompare && (dateFrom && dateTo) && (
        <div className="rounded-md border bg-muted/30 px-3 py-2 text-xs">
          {(() => {
            const fmt = (n: number) => new Intl.NumberFormat("ja-JP").format(n);
            const delta = (cur: number, prev: number) => {
              const d = cur - prev;
              const pct = prev !== 0 ? Math.round((d / Math.abs(prev)) * 100) : null;
              const sign = d > 0 ? "+" : "";
              return (
                <span className={d > 0 ? "text-emerald-700" : d < 0 ? "text-red-600" : "text-muted-foreground"}>
                  {sign}¥{fmt(d)}{pct !== null ? ` (${sign}${pct}%)` : ""}
                </span>
              );
            };
            return (
              <div className="flex flex-wrap gap-x-6 gap-y-1">
                <span className="font-medium text-foreground">前年同期比較:</span>
                <span>
                  売上 ¥{fmt(rangeCompare.cur.income)}{" "}
                  <span className="text-muted-foreground">(前年 ¥{fmt(rangeCompare.prev.income)})</span>{" "}
                  {delta(rangeCompare.cur.income, rangeCompare.prev.income)}
                </span>
                <span>
                  経費 ¥{fmt(rangeCompare.cur.expense)}{" "}
                  <span className="text-muted-foreground">(前年 ¥{fmt(rangeCompare.prev.expense)})</span>{" "}
                  {delta(rangeCompare.cur.expense, rangeCompare.prev.expense)}
                </span>
              </div>
            );
          })()}
        </div>
      )}

      <div className="flex gap-2 items-center flex-wrap">
        <Input
          type="month"
          value={monthFilter}
          onChange={(e) => setMonthFilter(e.target.value)}
          className="w-44"
          placeholder="月 (例: 2026-04)"
          aria-label="月で絞り込む"
          title="月で絞り込む (例: 2026-04)"
        />
        {/* Round 21 ⓒ: タグでの絞り込み */}
        {allTags.length > 0 && (
          <select
            value={tagFilter}
            onChange={(e) => setTagFilter(e.target.value)}
            className="border rounded px-2 py-1 text-sm h-9"
          >
            <option value="">すべてのタグ</option>
            {allTags.map((t) => (
              <option key={t} value={t}>
                {t}
              </option>
            ))}
          </select>
        )}
        {/* Round 23 ⓒ: 摘要 + 金額レンジ検索 */}
        <Input
          type="search"
          placeholder="摘要・科目・メモを検索"
          value={descSearch}
          onChange={(e) => setDescSearch(e.target.value)}
          className="w-56"
        />
        <Input
          type="text"
          inputMode="numeric"
          placeholder="¥下限"
          value={amountMin}
          onChange={(e) => setAmountMin(e.target.value)}
          className="w-24"
          title="この金額以上の借方/貸方を含む仕訳"
        />
        <span className="text-xs text-muted-foreground">〜</span>
        <Input
          type="text"
          inputMode="numeric"
          placeholder="¥上限"
          value={amountMax}
          onChange={(e) => setAmountMax(e.target.value)}
          className="w-24"
          title="この金額以下の借方/貸方を含む仕訳"
        />
        {/* Round 23 ⓓ: 不完全な仕訳のみフィルタ */}
        <label className="flex items-center gap-1.5 text-sm select-none cursor-pointer">
          <input
            type="checkbox"
            checked={incompleteOnly}
            onChange={(e) => setIncompleteOnly(e.target.checked)}
            className="h-4 w-4"
          />
          要確認のみ
        </label>
      </div>

      {/* Round 22 ㊛: bulk action toolbar — selectedIds が 1 件以上ある時だけ表示
          Round 25 ⓓ: 選択中の借方/貸方合計をワンライナーで表示 */}
      {selectedIds.size > 0 && (() => {
        let totalDebit = 0;
        let totalCredit = 0;
        for (const j of journals) {
          if (!selectedIds.has(j.id)) continue;
          for (const ln of j.journal_lines ?? []) {
            totalDebit += ln.debit_amount || 0;
            totalCredit += ln.credit_amount || 0;
          }
        }
        const fmt = (n: number) =>
          new Intl.NumberFormat("ja-JP").format(n);
        return (
        <div className="flex items-center gap-2 px-4 py-2 bg-blue-50 border border-blue-200 rounded-md flex-wrap">
          <span className="text-sm font-medium text-blue-700">
            {selectedIds.size} 件選択中
          </span>
          <span className="text-xs text-blue-700/80 tabular-nums">
            借方 ¥{fmt(totalDebit)} / 貸方 ¥{fmt(totalCredit)}
          </span>
          <Button
            size="sm"
            variant="default"
            onClick={() => setBulkTagModalOpen(true)}
            title="選択した仕訳にまとめてタグを追加"
          >
            <Tag className="h-3 w-3 mr-1" />
            タグを追加
          </Button>
          {/* よくある「経費精算済」をワンクリックで追加 */}
          <Button
            size="sm"
            variant="outline"
            onClick={() => void handleBulkAddTags(["経費精算済"])}
            title="選択した仕訳に「経費精算済」をワンクリックで追加"
          >
            ＋ 経費精算済
          </Button>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => void handleBulkRemoveTag("経費精算済")}
            title="選択した仕訳から「経費精算済」を外す"
          >
            ✕ 経費精算済
          </Button>
          {/* Round 26 ⓓ: bulk delete (Undo 可能) */}
          <Button
            size="sm"
            variant="outline"
            onClick={() => void handleBulkDelete()}
            title="選択した仕訳を一括削除 (直後なら取消可能)"
          >
            <Trash2 className="h-3 w-3 mr-1" />
            削除
          </Button>
          <Button size="sm" variant="ghost" onClick={clearSelection}>
            選択解除
          </Button>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => selectAllVisible(pagedJournals.map((j) => j.id))}
            className="ml-auto"
          >
            ページ内すべて選択
          </Button>
        </div>
        );
      })()}

      {pagedJournals.length === 0 ? (
        <Card>
          <CardContent className="py-12 text-center">
            <BookOpen className="h-12 w-12 mx-auto text-muted-foreground mb-4" />
            <p className="text-muted-foreground">
              {journals.length === 0
                ? "仕訳がまだありません"
                : "選択した期間の仕訳がありません"}
            </p>
            {journals.length === 0 && (
              <Link href="/journals/new">
                <Button className="mt-4" variant="outline">
                  最初の仕訳を登録
                </Button>
              </Link>
            )}
          </CardContent>
        </Card>
      ) : (
        <Card>
          <CardContent className="p-0">
            <Table>
              <TableHeader>
                <TableRow>
                  {/* Round 22 ㊛: bulk select checkbox 列 */}
                  <TableHead className="w-8">
                    <button
                      type="button"
                      onClick={() => {
                        const visibleIds = pagedJournals.map((j) => j.id);
                        const allSelected = visibleIds.every((id) => selectedIds.has(id));
                        if (allSelected) {
                          // 全部解除
                          setSelectedIds((prev) => {
                            const next = new Set(prev);
                            for (const id of visibleIds) next.delete(id);
                            return next;
                          });
                        } else {
                          selectAllVisible(visibleIds);
                        }
                      }}
                      className="hover:opacity-70"
                      title="ページ内すべて選択 / 解除"
                    >
                      {pagedJournals.every((j) => selectedIds.has(j.id)) && pagedJournals.length > 0 ? (
                        <CheckSquare className="h-4 w-4" />
                      ) : (
                        <Square className="h-4 w-4 text-muted-foreground" />
                      )}
                    </button>
                  </TableHead>
                  <TableHead className="w-28">日付</TableHead>
                  <TableHead>摘要</TableHead>
                  <TableHead>勘定科目</TableHead>
                  <TableHead className="text-right">借方</TableHead>
                  <TableHead className="text-right">貸方</TableHead>
                  <TableHead className="w-12"></TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {pagedJournals.map((journal) =>
                  displayLines(journal).map((line, lineIndex) => (
                    <TableRow
                      key={`${journal.id}-${line.id}`}
                      className={selectedIds.has(journal.id) ? "bg-blue-50/50" : undefined}
                    >
                      {lineIndex === 0 ? (
                        <>
                          {/* Round 22 ㊛: bulk select checkbox */}
                          <TableCell
                            rowSpan={displayLines(journal).length}
                            className="align-top"
                          >
                            <button
                              type="button"
                              onClick={() => toggleSelected(journal.id)}
                              className="hover:opacity-70 mt-1"
                              aria-label={selectedIds.has(journal.id) ? "選択解除" : "選択"}
                            >
                              {selectedIds.has(journal.id) ? (
                                <CheckSquare className="h-4 w-4 text-primary" />
                              ) : (
                                <Square className="h-4 w-4 text-muted-foreground" />
                              )}
                            </button>
                          </TableCell>
                          <TableCell
                            rowSpan={displayLines(journal).length}
                            className="align-top font-medium"
                          >
                            {journal.date}
                          </TableCell>
                          {/* 摘要は切らずに折り返す。長い摘要でも、右端の編集・削除ボタンが枠の外に出ないように */}
                          <TableCell
                            rowSpan={displayLines(journal).length}
                            className="min-w-40 align-top whitespace-normal"
                          >
                            <div className="flex items-center gap-1.5 flex-wrap">
                              <span className="min-w-0 [overflow-wrap:anywhere] [word-break:break-word]">
                                {journal.description}
                              </span>
                              {/* Round 23 ⓓ: 不完全な仕訳に amber Badge */}
                              {isIncomplete(journal) && (
                                <Badge
                                  variant="outline"
                                  className="text-[10px] gap-1 bg-amber-50 border-amber-300 text-amber-800"
                                  title="金額が 0 / 摘要が「不明」など、確定申告前に確認すべき仕訳"
                                >
                                  要確認
                                </Badge>
                              )}
                              {journal.receipt_id && (
                                // 領収書が紐付いている目印。受信箱の写真から作られたものは「受信箱」。
                                <Link
                                  href={`/receipts`}
                                  className="inline-flex"
                                  title={
                                    inboxReceiptIds.has(journal.receipt_id)
                                      ? "写真受信箱から仕訳化された行 — 領収書一覧で原本を確認できます"
                                      : "領収書が紐付いた仕訳 — 領収書一覧で原本を確認できます"
                                  }
                                >
                                  <Badge
                                    variant="secondary"
                                    className="text-[10px] gap-1 cursor-pointer hover:bg-secondary/80"
                                  >
                                    <ImageIcon className="h-3 w-3" />
                                    {inboxReceiptIds.has(journal.receipt_id) ? "受信箱" : "領収書"}
                                  </Badge>
                                </Link>
                              )}
                              {/* Round 21 ⓒ: 仕訳タグ chip 表示 + 編集ボタン */}
                              {parseTags(journal.tags ?? null).map((t) => (
                                <Badge
                                  key={t}
                                  variant="outline"
                                  className="text-[10px] gap-1 bg-blue-50 border-blue-200 text-blue-700"
                                >
                                  <Tag className="h-3 w-3" />
                                  {t}
                                </Badge>
                              ))}
                              <button
                                type="button"
                                onClick={() => setTagEditFor(journal.id)}
                                className="text-[10px] text-muted-foreground hover:text-foreground inline-flex items-center gap-0.5"
                                title="タグを編集"
                              >
                                <Tag className="h-3 w-3" />
                                {parseTags(journal.tags ?? null).length === 0 ? "+ タグ" : "編集"}
                              </button>
                            </div>
                          </TableCell>
                        </>
                      ) : null}
                      {/* 科目名も折り返す (他社ソフトから取り込んだ科目名は長いことがある) */}
                      <TableCell className="min-w-28 whitespace-normal [overflow-wrap:anywhere] [word-break:break-word]">
                        <span className="text-xs text-muted-foreground mr-1">
                          {line.account_code}
                        </span>
                        {line.account_name}
                      </TableCell>
                      <TableCell className="text-right tabular-nums">
                        {line.debit_amount > 0
                          ? formatCurrency(line.debit_amount)
                          : ""}
                      </TableCell>
                      <TableCell className="text-right tabular-nums">
                        {line.credit_amount > 0
                          ? formatCurrency(line.credit_amount)
                          : ""}
                      </TableCell>
                      {lineIndex === 0 ? (
                        <TableCell
                          rowSpan={displayLines(journal).length}
                          className="align-top"
                        >
                          <div className="flex gap-1">
                            <Link href={`/journals/edit/?id=${journal.id}`}>
                              <Button
                                variant="ghost"
                                size="sm"
                                className="h-8 w-8 p-0"
                              >
                                <Pencil className="h-3 w-3" />
                              </Button>
                            </Link>
                            {/* ㊂ 受信箱由来の仕訳に限り「受信箱に戻す」を出す。
                                単純削除と違って imported_receipt_id を逆引いて
                                photo_inbox を candidate に戻すため、誤仕訳の
                                やり直しがここから 1 クリックで完結する。 */}
                            {journal.receipt_id && inboxReceiptIds.has(journal.receipt_id) && (
                              <Button
                                variant="ghost"
                                size="sm"
                                onClick={() => handleReverseToInbox(journal.id)}
                                className="h-8 w-8 p-0"
                                title="受信箱に戻して再仕訳する"
                              >
                                <Undo2 className="h-3 w-3" />
                              </Button>
                            )}
                            <Button
                              variant="ghost"
                              size="sm"
                              onClick={() => handleDelete(journal.id)}
                              className="h-8 w-8 p-0"
                            >
                              <Trash2 className="h-3 w-3" />
                            </Button>
                          </div>
                        </TableCell>
                      ) : null}
                    </TableRow>
                  ))
                )}
              </TableBody>
            </Table>
          </CardContent>
        </Card>
      )}

      {totalPages > 1 && (
        <div className="flex items-center justify-between">
          <p className="text-sm text-muted-foreground">
            {filteredJournals.length}件中 {currentPage * PAGE_SIZE + 1}〜{Math.min((currentPage + 1) * PAGE_SIZE, filteredJournals.length)}件
          </p>
          <div className="flex gap-2">
            <Button
              variant="outline"
              size="sm"
              onClick={() => setPage(Math.max(0, currentPage - 1))}
              disabled={currentPage === 0}
            >
              前へ
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={() => setPage(Math.min(totalPages - 1, currentPage + 1))}
              disabled={currentPage >= totalPages - 1}
            >
              次へ
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * Round 21 ⓒ: 仕訳タグ編集モーダル.
 * - chip 形式で表示 / 個別 ✕ で削除
 * - フリー入力で新規追加
 * - SUGGESTED_TAGS から候補をクリック追加
 */
function TagEditModal({
  journalId: _journalId,
  initial,
  description,
  onSave,
  onClose,
}: {
  journalId: string;
  initial: string[];
  description: string;
  onSave: (tags: string[]) => Promise<void>;
  onClose: () => void;
}) {
  const [tags, setTags] = useState<string[]>(initial);
  const [input, setInput] = useState("");

  const addTag = (t: string) => {
    const trimmed = t.trim();
    if (!trimmed || trimmed.length > 30) return;
    if (tags.includes(trimmed)) return;
    setTags([...tags, trimmed]);
    setInput("");
  };

  const removeTag = (t: string) => {
    setTags(tags.filter((x) => x !== t));
  };

  return (
    <div
      className="fixed inset-0 z-[90] bg-black/40 flex items-center justify-center p-4"
      onClick={onClose}
    >
      <div
        className="bg-background rounded-lg shadow-xl max-w-md w-full p-6 space-y-4"
        onClick={(e) => e.stopPropagation()}
      >
        <div>
          <h2 className="text-lg font-bold">タグを編集</h2>
          <p className="text-xs text-muted-foreground truncate">{description}</p>
        </div>

        <div className="flex flex-wrap gap-1.5">
          {tags.length === 0 ? (
            <p className="text-xs text-muted-foreground">タグはまだありません</p>
          ) : (
            tags.map((t) => (
              <Badge
                key={t}
                variant="outline"
                className="gap-1 bg-blue-50 border-blue-200 text-blue-700"
              >
                <Tag className="h-3 w-3" />
                {t}
                <button
                  type="button"
                  onClick={() => removeTag(t)}
                  className="ml-1 hover:text-red-600"
                  aria-label={`${t} を削除`}
                >
                  <XIcon className="h-3 w-3" />
                </button>
              </Badge>
            ))
          )}
        </div>

        <div className="flex gap-2">
          <Input
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                addTag(input);
              }
            }}
            placeholder="新しいタグを入力 (Enter で追加)"
            className="flex-1 text-sm"
          />
          <Button size="sm" variant="outline" onClick={() => addTag(input)}>
            追加
          </Button>
        </div>

        <div>
          <p className="text-xs text-muted-foreground mb-1.5">候補:</p>
          <div className="flex flex-wrap gap-1.5">
            {SUGGESTED_TAGS.filter((s) => !tags.includes(s)).map((s) => (
              <button
                key={s}
                type="button"
                onClick={() => addTag(s)}
                className="text-[11px] px-2 py-0.5 border rounded hover:bg-muted"
              >
                + {s}
              </button>
            ))}
          </div>
        </div>

        <div className="flex justify-end gap-2 pt-2">
          <Button variant="outline" onClick={onClose}>
            キャンセル
          </Button>
          <Button onClick={() => void onSave(tags)}>保存</Button>
        </div>
      </div>
    </div>
  );
}

/**
 * Round 22 ㊛: 複数選択 → タグ一括追加用モーダル.
 * - SUGGESTED_TAGS のチップを並べてクリックでバスケットに入れる
 * - フリー入力で追加もできる
 * - 「追加」ボタンで bulkUpdateJournalTags("add") を発火
 */
function BulkTagModal({
  count,
  onAdd,
  onClose,
}: {
  count: number;
  onAdd: (tags: string[]) => void;
  onClose: () => void;
}) {
  const [basket, setBasket] = useState<string[]>([]);
  const [input, setInput] = useState("");

  const addToBasket = (t: string) => {
    const trimmed = t.trim();
    if (!trimmed || trimmed.length > 30) return;
    if (basket.includes(trimmed)) return;
    setBasket([...basket, trimmed]);
    setInput("");
  };

  const removeFromBasket = (t: string) => {
    setBasket(basket.filter((x) => x !== t));
  };

  return (
    <div
      className="fixed inset-0 z-[90] bg-black/40 flex items-center justify-center p-4"
      onClick={onClose}
    >
      <div
        className="bg-background rounded-lg shadow-xl max-w-md w-full p-6 space-y-4"
        onClick={(e) => e.stopPropagation()}
      >
        <div>
          <h2 className="text-lg font-bold">タグを一括追加</h2>
          <p className="text-xs text-muted-foreground">
            {count} 件の仕訳に下記のタグを追加します
          </p>
        </div>

        <div className="flex flex-wrap gap-1.5 min-h-[40px] p-2 border rounded">
          {basket.length === 0 ? (
            <p className="text-xs text-muted-foreground self-center">
              候補からチップを追加するか、下に直接入力
            </p>
          ) : (
            basket.map((t) => (
              <Badge
                key={t}
                variant="outline"
                className="gap-1 bg-blue-50 border-blue-200 text-blue-700"
              >
                <Tag className="h-3 w-3" />
                {t}
                <button
                  type="button"
                  onClick={() => removeFromBasket(t)}
                  className="ml-1 hover:text-red-600"
                  aria-label={`${t} を削除`}
                >
                  <XIcon className="h-3 w-3" />
                </button>
              </Badge>
            ))
          )}
        </div>

        <div className="flex gap-2">
          <Input
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                addToBasket(input);
              }
            }}
            placeholder="新しいタグを入力 (Enter で追加)"
            className="flex-1 text-sm"
          />
          <Button size="sm" variant="outline" onClick={() => addToBasket(input)}>
            候補に追加
          </Button>
        </div>

        <div>
          <p className="text-xs text-muted-foreground mb-1.5">候補:</p>
          <div className="flex flex-wrap gap-1.5">
            {SUGGESTED_TAGS.filter((s) => !basket.includes(s)).map((s) => (
              <button
                key={s}
                type="button"
                onClick={() => addToBasket(s)}
                className="text-[11px] px-2 py-0.5 border rounded hover:bg-muted"
              >
                + {s}
              </button>
            ))}
          </div>
        </div>

        <div className="flex justify-end gap-2 pt-2">
          <Button variant="outline" onClick={onClose}>
            キャンセル
          </Button>
          <Button
            onClick={() => onAdd(basket)}
            disabled={basket.length === 0}
          >
            {count} 件に追加
          </Button>
        </div>
      </div>
    </div>
  );
}
