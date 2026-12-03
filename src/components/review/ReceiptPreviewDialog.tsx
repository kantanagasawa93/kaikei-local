"use client";

/**
 * 領収書の画像をその場で確かめるダイアログ。
 * 「帳簿の見直し」で、科目や日付を決める前に原本を見るために使う (画面を移動すると選択が消えるので)。
 */

import { useEffect, useState } from "react";
import Link from "next/link";
import { db, resolveLocalImageUrl } from "@/lib/localDb";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";

interface ReceiptInfo {
  id: string;
  image_url: string | null;
  vendor_name: string | null;
  amount: number | null;
  date: string | null;
}

interface Loaded {
  id: string;
  receipt: ReceiptInfo | null;
  src: string | null;
}

export function ReceiptPreviewDialog({
  receiptId,
  journalId,
  onClose,
}: {
  receiptId: string | null;
  journalId?: string | null;
  onClose: () => void;
}) {
  const [loaded, setLoaded] = useState<Loaded | null>(null);

  useEffect(() => {
    if (!receiptId) return;
    let cancelled = false;
    let objectUrl: string | null = null;
    void (async () => {
      const { data } = await db
        .from("receipts")
        .select("id, image_url, vendor_name, amount, date")
        .eq("id", receiptId)
        .single();
      const receipt = (data as ReceiptInfo | null) ?? null;
      const src = receipt?.image_url ? await resolveLocalImageUrl(receipt.image_url) : null;
      if (src?.startsWith("blob:")) objectUrl = src;
      if (cancelled) {
        if (objectUrl) URL.revokeObjectURL(objectUrl);
        return;
      }
      setLoaded({ id: receiptId, receipt, src });
    })();
    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [receiptId]);

  // 前に開いた領収書の画像を、次の領収書の読み込み中に見せない
  const current = loaded && loaded.id === receiptId ? loaded : null;
  const receipt = current?.receipt ?? null;

  return (
    <Dialog open={!!receiptId} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{receipt?.vendor_name || "領収書"}</DialogTitle>
          <DialogDescription>
            {receipt
              ? [
                  receipt.date ? `日付 ${receipt.date}` : "日付なし",
                  receipt.amount != null ? `¥${receipt.amount.toLocaleString("ja-JP")}` : null,
                ]
                  .filter(Boolean)
                  .join("・")
              : current
                ? "領収書が見つかりません"
                : "読み込み中…"}
          </DialogDescription>
        </DialogHeader>
        <div className="max-h-[70vh] overflow-auto rounded-lg bg-muted/40">
          {current?.src ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={current.src} alt="領収書の画像" className="mx-auto max-w-full" />
          ) : (
            <p className="py-16 text-center text-sm text-muted-foreground">
              {current ? "画像を表示できません" : "読み込み中…"}
            </p>
          )}
        </div>
        {journalId && (
          <div className="text-right text-sm">
            <Link href={`/journals/edit/?id=${journalId}`} className="text-primary underline-offset-4 hover:underline">
              この仕訳を開いて直す
            </Link>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
