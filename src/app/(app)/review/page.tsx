"use client";

/**
 * 帳簿の見直し。
 *
 * 自動で付いた科目と日付を、あとからまとめて直すための画面:
 *   - 取引先ごと: 同じ店の領収書の科目を、まとめて付け替える / 事業用でないものを外す
 *   - 未分類: 他社ソフトから取り込んで科目が決まらなかった明細を、元の科目名ごとに付け替える
 *   - 支払元: 領収書から作った仕訳の貸方 (現金・事業主借・未払金・普通預金) を、支払方法ごとに付け替える
 *   - 日付: 年を読み違えた領収書の日付を直す
 *   - インボイス: 登録番号が見当たらない領収書の仕入を、インボイスなしの税区分にする (本則課税の控除の制限)
 *
 * タブは ?tab=accounts|unclassified|payment|dates|invoice で指定できる (確定申告・ダッシュボードの警告からのリンク用)。
 * static export なので useSearchParams ではなく window.location.search を読む。
 */

import { useCallback, useEffect, useState } from "react";
import { countUnclassifiedLines } from "@/lib/account-reassign";
import { countDateReviewRows } from "@/lib/date-review";
import { Badge } from "@/components/ui/badge";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { DateReviewTab } from "@/components/review/DateReviewTab";
import { InvoiceReviewTab } from "@/components/review/InvoiceReviewTab";
import { PaymentSourceTab } from "@/components/review/PaymentSourceTab";
import { ReassignTab } from "@/components/review/ReassignTab";

type TabKey = "accounts" | "unclassified" | "payment" | "dates" | "invoice";
const TAB_KEYS: readonly TabKey[] = ["accounts", "unclassified", "payment", "dates", "invoice"];

export default function ReviewPage() {
  const [tab, setTab] = useState<TabKey>("accounts");
  const [counts, setCounts] = useState<{ unclassified: number; dates: number } | null>(null);

  const refreshCounts = useCallback(async () => {
    // 「未分類」の基準は一覧と同じ (科目表に無い科目すべて。999 だけではない)
    const [unclassified, dates] = await Promise.all([countUnclassifiedLines(), countDateReviewRows()]);
    setCounts({ unclassified, dates });
  }, []);

  useEffect(() => {
    void (async () => {
      const requested = new URLSearchParams(window.location.search).get("tab");
      if (requested && (TAB_KEYS as readonly string[]).includes(requested)) setTab(requested as TabKey);
      await refreshCounts();
    })();
  }, [refreshCounts]);

  const countBadge = (n: number | undefined) =>
    n ? (
      <Badge variant="secondary" className="ml-1.5">
        {n.toLocaleString("ja-JP")}
      </Badge>
    ) : null;

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold">帳簿の見直し</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          自動で付いた科目・支払元・日付・インボイスの有無を、まとめて確かめて直します。どれを経費にするか、どこから払ったかは、ここであなたが決めます。
        </p>
      </div>

      <Tabs value={tab} onValueChange={(v) => v && setTab(v as TabKey)}>
        <TabsList>
          <TabsTrigger value="accounts">取引先ごとの科目</TabsTrigger>
          <TabsTrigger value="unclassified">
            未分類
            {countBadge(counts?.unclassified)}
          </TabsTrigger>
          <TabsTrigger value="payment">支払元</TabsTrigger>
          <TabsTrigger value="dates">
            日付
            {countBadge(counts?.dates)}
          </TabsTrigger>
          <TabsTrigger value="invoice">インボイス</TabsTrigger>
        </TabsList>

        <TabsContent value="accounts">
          <ReassignTab mode="partner" onChanged={refreshCounts} />
        </TabsContent>
        <TabsContent value="unclassified">
          <ReassignTab mode="unclassified" onChanged={refreshCounts} />
        </TabsContent>
        <TabsContent value="payment">
          <PaymentSourceTab onChanged={refreshCounts} />
        </TabsContent>
        <TabsContent value="dates">
          <DateReviewTab onChanged={refreshCounts} />
        </TabsContent>
        <TabsContent value="invoice">
          <InvoiceReviewTab onChanged={refreshCounts} />
        </TabsContent>
      </Tabs>
    </div>
  );
}
