"use client";

import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/components/ui/dialog";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Plus, Trash2, Calculator, Home } from "lucide-react";
import { DEFAULT_ACCOUNTS, getAccountByCode } from "@/lib/accounts";
import {
  NON_ALLOCATABLE_ACCOUNT_CODES,
  VEHICLE_EXPENSE_ACCOUNT,
  addAllocation,
  allocationLabel,
  deleteAllocation,
  findVehicleCostCandidates,
  loadAllocationRows,
  loadSharedVehicles,
  recalculateAllocations,
  vehicleRatioOf,
  type AllocationRow,
  type SharedVehicle,
  type VehicleCostCandidate,
} from "@/lib/allocations";
import { confirmDialog } from "@/lib/confirm";
import { toast } from "@/lib/toast";

type Row = AllocationRow;

function errText(e: unknown): string {
  if (typeof e === "string") return e;
  return (e as Error)?.message || String(e);
}

export default function AllocationsPage() {
  const [year, setYear] = useState(new Date().getFullYear());
  const [rows, setRows] = useState<Row[]>([]);
  /** 家事でも使う車 (固定資産台帳から)。車の維持費の按分の割合を揃えるための案内に使う */
  const [vehicles, setVehicles] = useState<SharedVehicle[]>([]);
  /** 車両費のほかの科目に入っている、車の維持費らしい明細 (摘要の文字で探した候補) */
  const [vehicleCosts, setVehicleCosts] = useState<VehicleCostCandidate[]>([]);
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState({ account_code: "", business_ratio: 50, match_text: "" });
  const [loading, setLoading] = useState(false);
  const [recalculating, setRecalculating] = useState(false);

  // 年度を素早く切り替えた時に、古い年度の結果で上書きしないための通し番号
  const loadSeq = useRef(0);
  const busyRef = useRef(false);

  async function load() {
    const seq = ++loadSeq.current;
    setLoading(true);
    try {
      const [next, shared] = await Promise.all([loadAllocationRows(year), loadSharedVehicles(year).catch(() => [])]);
      // 車の維持費の候補は、家事でも使う車がある年だけ探す (読めなくても、按分の一覧は使える)
      const costs = shared.length > 0 ? await findVehicleCostCandidates(year).catch(() => []) : [];
      if (seq === loadSeq.current) {
        setRows(next);
        setVehicles(shared);
        setVehicleCosts(costs);
      }
    } catch (e) {
      if (seq === loadSeq.current) {
        setRows([]);
        toast.error(`按分設定を読み込めませんでした: ${errText(e)}`);
      }
    } finally {
      if (seq === loadSeq.current) setLoading(false);
    }
  }

  useEffect(() => {
    void (async () => {
      await load();
    })();
  }, [year]);

  async function handleAdd(input: { account_code: string; business_ratio: number; match_text?: string } = form) {
    if (!input.account_code || busyRef.current) return;
    busyRef.current = true;
    try {
      await addAllocation({
        account_code: input.account_code,
        business_ratio: input.business_ratio,
        fiscal_year: year,
        match_text: input.match_text ?? "",
      });
      setForm({ account_code: "", business_ratio: 50, match_text: "" });
      setOpen(false);
      toast.info("按分を追加しました。「再計算」を押すと帳簿に反映されます");
      await load();
    } catch (e) {
      toast.error(errText(e));
    } finally {
      busyRef.current = false;
    }
  }

  async function handleDelete(row: Row) {
    const posted = !!row.generated_journal_id;
    if (
      !(await confirmDialog(
        posted
          ? `${allocationLabel(row)}の按分を削除します。生成済みの按分仕訳（12/31 付）も取り消されます。よろしいですか？`
          : `${allocationLabel(row)}の按分を削除します。よろしいですか？`,
        "削除",
      ))
    ) {
      return;
    }
    if (busyRef.current) return;
    busyRef.current = true;
    try {
      await deleteAllocation(row.id);
    } catch (e) {
      toast.error(`削除に失敗しました: ${errText(e)}`);
    } finally {
      busyRef.current = false;
      await load();
    }
  }

  async function handleRecalculate() {
    if (!(await confirmDialog(`${year}年の按分仕訳を作り直しますか？`))) return;
    if (busyRef.current) return;
    busyRef.current = true;
    setRecalculating(true);
    try {
      const res = await recalculateAllocations(year);
      const parts = [`按分仕訳を ${res.generated} 件作成しました`];
      if (res.cleared > 0) parts.push(`家事分なし ${res.cleared} 件`);
      if (res.skipped.length > 0) {
        parts.push(`${res.skipped.join("・")}は固定資産台帳で按分済みのため対象外`);
      }
      toast.success(parts.join(" / "));
    } catch (e) {
      toast.error(`再計算に失敗しました: ${errText(e)}`);
    } finally {
      busyRef.current = false;
      setRecalculating(false);
      await load();
    }
  }

  // 減価償却費は固定資産台帳側 (事業専用割合) で按分するので選ばせない
  const expenseAccounts = DEFAULT_ACCOUNTS.filter(
    (a) => a.category === "expense" && !NON_ALLOCATABLE_ACCOUNT_CODES.has(a.code),
  );
  // 科目の全部を按分している科目 (文字で絞った按分は、同じ科目にいくつでも足せる)
  const registered = new Set(rows.filter((r) => !(r.match_text ?? "").trim()).map((r) => r.account_code));
  const outOfSync = rows.some((r) => !r.in_sync);
  const vehicleRatio = vehicleRatioOf(vehicles);
  const vehicleRow = rows.find((r) => r.account_code === VEHICLE_EXPENSE_ACCOUNT);

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <h1 className="text-2xl font-bold">家事按分</h1>
        <div className="flex gap-2">
          <Select value={String(year)} onValueChange={(v) => v && setYear(parseInt(v, 10))}>
            <SelectTrigger className="w-32">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {Array.from({ length: 5 }, (_, i) => new Date().getFullYear() - 2 + i).map((y) => (
                <SelectItem key={y} value={String(y)}>
                  {y}年
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Button onClick={() => setOpen(true)}>
            <Plus className="h-4 w-4 mr-1" />
            按分を追加
          </Button>
        </div>
      </div>

      <Card>
        <CardHeader>
          <CardTitle className="text-base text-muted-foreground">
            通信費や水道光熱費など「プライベート」と「事業」で共用している経費を按分します。
            取引を追加/編集した場合は <b>再計算</b> を実行してください。
            <span className="block text-xs mt-1">
              減価償却費は固定資産台帳の「事業専用割合」で按分されるため、ここでは登録しません。
            </span>
          </CardTitle>
        </CardHeader>
      </Card>

      {vehicles.length > 0 && (
        <Card>
          <CardContent className="space-y-2 py-4 text-sm">
            <p className="font-medium">
              家事でも使う車:{" "}
              {vehicles.map((v) => `「${v.name}」(事業で使う割合 ${v.businessRatio}%)`).join("・")}
            </p>
            <p className="text-muted-foreground">
              ガソリン・車検・駐車場・自動車税・自動車保険などの車の維持費も、事業で使う割合の分だけが経費です。
              割合は、固定資産台帳 (減価償却) と同じにします。「車両費」は科目の全部を按分し、租税公課・保険料・利子割引料のように
              車以外の支払いも入る科目は、「摘要に含む文字」を付けて、車の分だけを按分します。
            </p>
            {vehicleRow && vehicleRatio !== null && vehicleRow.business_ratio !== vehicleRatio && (
              <p className="text-amber-700">
                車両費の按分 ({vehicleRow.business_ratio}%) が、固定資産台帳の車の割合 ({vehicleRatio}%) と違います。
                どちらかを直してください。
              </p>
            )}
            {!vehicleRow && vehicleRatio !== null && (
              <Button
                size="sm"
                variant="outline"
                onClick={() => handleAdd({ account_code: VEHICLE_EXPENSE_ACCOUNT, business_ratio: vehicleRatio })}
              >
                車両費を {vehicleRatio}% で按分に追加
              </Button>
            )}
            {vehicleCosts.length > 0 && (
              <div className="space-y-1.5 border-t pt-2">
                <p className="font-medium">車両費のほかの科目に入っている、車の維持費らしい支払い</p>
                <p className="text-xs text-muted-foreground">
                  摘要の文字だけで探した候補です (まだ按分していない分)。車の分なら「按分に追加」を押すと、その科目のうち、
                  摘要にその文字を含む分だけを按分します。車と関係ない支払いなら、そのままにします。
                </p>
                <ul className="space-y-1">
                  {vehicleCosts.map((c) => (
                    <li
                      key={`${c.account_code}-${c.keyword}`}
                      className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 rounded-md bg-muted/40 px-2 py-1"
                    >
                      <span className="[overflow-wrap:anywhere]">
                        {c.account_name}のうち「{c.keyword}」: {c.count} 件・{c.total.toLocaleString()} 円
                      </span>
                      {vehicleRatio !== null ? (
                        <Button
                          size="sm"
                          variant="outline"
                          className="h-7 text-xs"
                          onClick={() =>
                            handleAdd({ account_code: c.account_code, business_ratio: vehicleRatio, match_text: c.keyword })
                          }
                        >
                          {vehicleRatio}% で按分に追加
                        </Button>
                      ) : (
                        <span className="text-xs text-muted-foreground">割合の違う車が 2 台以上あるので、「按分を追加」から割合を入れてください</span>
                      )}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </CardContent>
        </Card>
      )}

      {loading ? (
        <p className="text-muted-foreground text-sm">読込中...</p>
      ) : rows.length === 0 ? (
        <Card>
          <CardContent className="py-12 text-center">
            <Home className="h-12 w-12 mx-auto text-muted-foreground mb-4" />
            <p className="text-muted-foreground">按分設定がありません。</p>
          </CardContent>
        </Card>
      ) : (
        <>
          <Card>
            <CardContent className="p-0">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>勘定科目</TableHead>
                    <TableHead className="text-right">合計金額</TableHead>
                    <TableHead className="text-right">事業利用比率</TableHead>
                    <TableHead className="text-right">事業利用分</TableHead>
                    <TableHead className="text-right">家事分（事業主貸へ）</TableHead>
                    <TableHead>帳簿への反映</TableHead>
                    <TableHead className="w-16"></TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {rows.map((r) => (
                    <TableRow key={r.id}>
                      <TableCell className="min-w-32 whitespace-normal font-medium">
                        <p className="[overflow-wrap:anywhere]">{r.account_name}</p>
                        {(r.match_text ?? "").trim() ? (
                          <p className="text-xs font-normal text-muted-foreground [overflow-wrap:anywhere]">
                            摘要に「{r.match_text}」を含む分 ({r.matched_count} 件)
                          </p>
                        ) : r.has_filtered_sibling ? (
                          <p className="text-xs font-normal text-muted-foreground">文字で絞った按分に入らない分</p>
                        ) : null}
                      </TableCell>
                      <TableCell className="text-right">
                        {r.total_amount.toLocaleString()}
                      </TableCell>
                      <TableCell className="text-right">{r.business_ratio}%</TableCell>
                      <TableCell className="text-right">
                        {r.business_amount.toLocaleString()}
                      </TableCell>
                      <TableCell className="text-right text-muted-foreground">
                        {r.private_amount.toLocaleString()}
                      </TableCell>
                      {/* 折り返せる欄にする (最小の窓幅で、表が枠より広くなって右端の削除ボタンが隠れないように) */}
                      <TableCell className="min-w-24 whitespace-normal text-xs">
                        {NON_ALLOCATABLE_ACCOUNT_CODES.has(r.account_code) ? (
                          <span className="text-amber-600">
                            対象外（固定資産台帳で按分済み。この行は削除してください）
                          </span>
                        ) : r.in_sync ? (
                          <span className="text-emerald-600">
                            {r.posted_private_amount > 0 ? "反映済み" : "家事分なし"}
                          </span>
                        ) : (
                          <span className="text-amber-600">
                            未反映（帳簿上 {r.posted_private_amount.toLocaleString()}円）
                          </span>
                        )}
                      </TableCell>
                      <TableCell>
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() => handleDelete(r)}
                          aria-label="この按分を削除"
                          title="この按分を削除 (作った按分仕訳も消します)"
                        >
                          <Trash2 className="h-3 w-3" />
                        </Button>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </CardContent>
          </Card>

          <div className="flex flex-col items-center gap-2">
            {outOfSync && (
              <p className="text-sm text-amber-600">
                帳簿に反映されていない按分があります。再計算を実行してください。
              </p>
            )}
            <Button onClick={handleRecalculate} disabled={recalculating}>
              <Calculator className="h-4 w-4 mr-1" />
              {recalculating ? "再計算中..." : "再計算（按分仕訳を生成）"}
            </Button>
          </div>
        </>
      )}

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>按分ルールを追加</DialogTitle>
          </DialogHeader>
          <div className="space-y-3">
            <div>
              <Label>勘定科目</Label>
              <Select
                value={form.account_code}
                onValueChange={(v) =>
                  v &&
                  setForm({
                    ...form,
                    account_code: v,
                    // 車両費は、固定資産台帳の車と同じ割合を最初から入れておく
                    business_ratio:
                      v === VEHICLE_EXPENSE_ACCOUNT && vehicleRatio !== null ? vehicleRatio : form.business_ratio,
                  })
                }
              >
                <SelectTrigger>
                  <SelectValue placeholder="科目を選択">
                    {getAccountByCode(form.account_code)?.name ?? "科目を選択"}
                  </SelectValue>
                </SelectTrigger>
                <SelectContent>
                  {expenseAccounts.map((a) => (
                    <SelectItem key={a.code} value={a.code}>
                      {a.name}
                      {registered.has(a.code) ? "（科目の全部を登録済み）" : ""}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div>
              <Label htmlFor="alloc-match">摘要に含む文字（科目の一部だけを按分する時）</Label>
              <Input
                id="alloc-match"
                value={form.match_text}
                onChange={(e) => setForm({ ...form, match_text: e.target.value })}
                placeholder="空なら、科目の全部を按分します (例: 自動車税)"
              />
              <p className="mt-1 text-xs text-muted-foreground">
                入れると、この科目のうち、仕訳の摘要 (か行のメモ) にこの文字を含む分だけを按分します。全角・半角、カナの大小は区別しません。
              </p>
            </div>
            <div>
              <Label>事業利用比率（%）</Label>
              <Input
                type="number"
                min={0}
                max={100}
                value={form.business_ratio}
                onChange={(e) =>
                  setForm({
                    ...form,
                    business_ratio: Math.max(0, Math.min(100, parseInt(e.target.value, 10) || 0)),
                  })
                }
              />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)}>
              キャンセル
            </Button>
            <Button
              onClick={() => handleAdd()}
              disabled={!form.account_code || (registered.has(form.account_code) && !form.match_text.trim())}
            >
              追加
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
