"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Plus, Trash2, Package, Calculator, Pencil, RefreshCw, PackageMinus, Undo2 } from "lucide-react";
import { db } from "@/lib/localDb";
import { DEFAULT_ACCOUNTS, getAccountByCode } from "@/lib/accounts";
import { bookValueAtDisposal, bookValueAtYearEnd, disposalYearMonth, monthsInService } from "@/lib/depreciation";
import {
  ASSET_ACCOUNT_CODES,
  DISPOSAL_COST_PAID_LABEL,
  DISPOSAL_KIND_LABEL,
  DISPOSAL_KIND_SHORT,
  DISPOSAL_RECEIVE_LABEL,
  EXPENSE_RULE_LABEL,
  SETTLEMENT_PAID_LABEL,
  LUMP_SUM_LIMIT,
  SMALL_BUSINESS_ANNUAL_CAP,
  USEFUL_LIFE_PRESETS,
  businessRatioOf,
  cancelDisposal,
  compareLedgerWithBooks,
  createFixedAsset,
  createSubsidyJournal,
  depreciableCost,
  depreciationPlan,
  disposalKindOf,
  disposalProblem,
  disposeFixedAsset,
  findPurchaseJournalCandidates,
  findStalePostings,
  fixedAssetInputProblem,
  loadLoanBalance,
  planDisposal,
  postDepreciation,
  privateTransferPartOf,
  purchaseTaxCodeForAssetAccount,
  repostDepreciation,
  smallBusinessLimit,
  smallBusinessTotal,
  subsidyOf,
  subsidyReceivedLater,
  transferPartOf,
  updateFixedAsset,
  usedAssetUsefulLife,
  type DisposalCostPaidFrom,
  type DisposalInput,
  type DisposalKind,
  type DisposalReceiveTo,
  type FixedAssetInput,
  type PurchaseJournalCandidate,
  type SettlementPaidFrom,
} from "@/lib/fixed-assets";
import { createJournal } from "@/lib/journal-save";
import { extractTaxFromIncluded } from "@/lib/tax-classes";
import { toast } from "@/lib/toast";
import { confirmDialog } from "@/lib/confirm";
import { todayLocal } from "@/lib/date-utils";
import type { FixedAsset, FixedAssetDepreciation } from "@/types";

const SELECT_CLASS =
  "h-9 w-full rounded-lg border border-input bg-transparent px-2 text-sm outline-none focus-visible:border-ring dark:bg-input/30";

/** 買った時の仕訳を新しく作る時の支払元 */
const PURCHASE_SOURCES = [
  { code: "110", name: "普通預金", label: "事業用の口座から払った (普通預金)" },
  { code: "100", name: "現金", label: "事業用の現金で払った (現金)" },
  { code: "290", name: "事業主借", label: "個人のお金で払った (事業主借)" },
  { code: "210", name: "未払金", label: "カード・ローンで払った (未払金)" },
] as const;

/** 償却のしかた (定額法・特例・償却しない) */
type DepreciationChoice = "straight_line" | "lump_sum" | "small_business" | "none";

interface AssetForm {
  name: string;
  asset_account_code: string;
  acquisition_date: string;
  acquisition_cost: string;
  depreciation_method: "straight_line" | "none";
  /** 一括償却資産・少額減価償却資産の特例 ("" = 使わない) */
  expense_rule: "" | "lump_sum" | "small_business";
  useful_life_years: string;
  business_ratio: string;
  used: boolean;
  /** 中古: 法定耐用年数と、買った時までに経過した月数 */
  legal_years: string;
  elapsed_months: string;
  subsidy_amount: string;
  subsidy_name: string;
  subsidy_grantor: string;
  subsidy_received_on: string;
  /** 国庫補助金等を交付した者の区分 (KOB210): "" / 1 国 / 2 地方公共団体 / 3 その他 */
  subsidy_grantor_kind: "" | "1" | "2" | "3";
  /** 補助金の返還が要らないと決まった日 */
  subsidy_fixed_on: string;
  /** "" = 結び付けない / 仕訳の id / "new:<支払元の科目>" */
  purchase: string;
  /** 補助金の入金の仕訳: none = 作らない */
  subsidy_journal: "none" | "110" | "190";
}

/** 空の入力フォーム。取得日の既定値 (今日) は呼ぶたびに作る (開きっぱなしで前日にならないように) */
function emptyForm(): AssetForm {
  return {
    name: "",
    asset_account_code: "163",
    acquisition_date: todayLocal(),
    acquisition_cost: "",
    depreciation_method: "straight_line",
    expense_rule: "",
    useful_life_years: "4",
    business_ratio: "100",
    used: false,
    legal_years: "",
    elapsed_months: "",
    subsidy_amount: "",
    subsidy_name: "",
    subsidy_grantor: "",
    subsidy_received_on: "",
    subsidy_grantor_kind: "",
    subsidy_fixed_on: "",
    purchase: "",
    subsidy_journal: "none",
  };
}

function formFromAsset(a: FixedAsset): AssetForm {
  return {
    name: a.name,
    asset_account_code: a.asset_account_code,
    acquisition_date: a.acquisition_date,
    acquisition_cost: String(a.acquisition_cost ?? ""),
    depreciation_method: a.depreciation_method === "none" ? "none" : "straight_line",
    expense_rule: a.expense_rule === "lump_sum" || a.expense_rule === "small_business" ? a.expense_rule : "",
    useful_life_years: String(a.useful_life_years ?? ""),
    business_ratio: String(a.business_ratio ?? 100),
    used: false,
    legal_years: "",
    elapsed_months: "",
    subsidy_amount: subsidyOf(a) > 0 ? String(subsidyOf(a)) : "",
    subsidy_name: a.subsidy_name ?? "",
    subsidy_grantor: a.subsidy_grantor ?? "",
    subsidy_received_on: a.subsidy_received_on ?? "",
    subsidy_grantor_kind: [1, 2, 3].includes(Number(a.subsidy_grantor_kind))
      ? (String(a.subsidy_grantor_kind) as AssetForm["subsidy_grantor_kind"])
      : "",
    subsidy_fixed_on: a.subsidy_fixed_on ?? "",
    purchase: a.purchase_journal_id ?? "",
    subsidy_journal: "none",
  };
}

const num = (s: string) => Math.round(Number(String(s).replace(/[,，\s]/g, "")) || 0);

function toInput(f: AssetForm): FixedAssetInput {
  const usedYears =
    f.used && num(f.legal_years) > 0 ? usedAssetUsefulLife(num(f.legal_years), num(f.elapsed_months)) : null;
  return {
    name: f.name,
    asset_account_code: f.asset_account_code,
    acquisition_date: f.acquisition_date,
    acquisition_cost: num(f.acquisition_cost),
    depreciation_method: f.depreciation_method,
    useful_life_years: f.depreciation_method === "none" ? null : (usedYears ?? num(f.useful_life_years)),
    business_ratio: f.business_ratio.trim() === "" ? NaN : num(f.business_ratio),
    subsidy_amount: num(f.subsidy_amount),
    subsidy_name: f.subsidy_name,
    subsidy_grantor: f.subsidy_grantor,
    subsidy_received_on: f.subsidy_received_on,
    subsidy_grantor_kind: f.subsidy_grantor_kind ? (Number(f.subsidy_grantor_kind) as 1 | 2 | 3) : null,
    subsidy_fixed_on: f.subsidy_fixed_on,
    purchase_journal_id: f.purchase && !f.purchase.startsWith("new:") ? f.purchase : null,
    expense_rule: f.depreciation_method === "none" ? null : f.expense_rule || null,
  };
}

interface DisposalForm {
  kind: DisposalKind;
  date: string;
  price: string;
  receiveTo: DisposalReceiveTo;
  /** 売るためにかかった費用 (譲渡費用) と払い方 */
  cost: string;
  costPaidFrom: DisposalCostPaidFrom;
  /** 家事で使っていた割合の分も譲渡所得に入れる (レジャーなどにも使っていた資産) */
  privateTaxable: boolean;
  /** 売った相手・下取りに出した店 (譲渡所得の内訳書に書く) */
  buyer: string;
  /** 返した時 (残価設定ローン): 据え置いた額・追加で払った精算金と、その払い方 */
  residual: string;
  settlement: string;
  settlementPaidFrom: SettlementPaidFrom;
}

const emptyDisposalForm = (): DisposalForm => ({
  kind: "sale",
  date: todayLocal(),
  price: "",
  receiveTo: "110",
  cost: "",
  costPaidFrom: "deducted",
  privateTaxable: false,
  buyer: "",
  residual: "",
  settlement: "",
  settlementPaidFrom: "110",
});

const yen = (v: number) => v.toLocaleString("ja-JP");

/** 「返した (残価設定ローン)」のように、かっこで終わる言葉に補足を足す (かっこを 2 つ並べない) */
function withDetail(label: string, detail: string | null): string {
  if (!detail) return label;
  return label.endsWith(")") ? `${label.slice(0, -1)}・${detail})` : `${label} (${detail})`;
}

export default function FixedAssetsPage() {
  const [assets, setAssets] = useState<FixedAsset[]>([]);
  const [records, setRecords] = useState<FixedAssetDepreciation[]>([]);
  const [purchaseInfo, setPurchaseInfo] = useState<Map<string, { date: string; description: string }>>(new Map());
  /** 帳簿の資産の科目の行 (台帳と残高を照らす) */
  const [assetLines, setAssetLines] = useState<
    Array<{ date: string; account_code: string; debit_amount: number; credit_amount: number }>
  >([]);
  const [year, setYear] = useState(new Date().getFullYear());
  const [editing, setEditing] = useState<FixedAsset | "new" | null>(null);
  const [form, setForm] = useState<AssetForm>(emptyForm);
  const [candidates, setCandidates] = useState<PurchaseJournalCandidate[]>([]);
  const [saving, setSaving] = useState(false);
  const [posting, setPosting] = useState(false);
  const [postMsg, setPostMsg] = useState<string | null>(null);
  /** 手放す資産と、その入力 */
  const [disposing, setDisposing] = useState<FixedAsset | null>(null);
  const [disposalForm, setDisposalForm] = useState<DisposalForm>(emptyDisposalForm);
  const [disposingBusy, setDisposingBusy] = useState(false);
  /** 長期借入金の帳簿の残高 (ローンの返済に充てる・返す時に、残高と照らす)。読めない時は null */
  const [loanBalance, setLoanBalance] = useState<number | null>(null);

  const load = useCallback(async () => {
    const [{ data: assetRows }, { data: recordRows }] = await Promise.all([
      db.from("fixed_assets").select("*").order("acquisition_date", { ascending: false }),
      db.from("fixed_asset_depreciations").select("*"),
    ]);
    const list = (assetRows as FixedAsset[] | null) ?? [];
    setAssets(list);
    setRecords((recordRows as FixedAssetDepreciation[] | null) ?? []);
    const ids = list.map((a) => a.purchase_journal_id).filter((v): v is string => !!v);
    if (ids.length > 0) {
      const { data } = await db.from("journals").select("id, date, description").in("id", ids);
      setPurchaseInfo(
        new Map(
          ((data as { id: string; date: string; description: string | null }[] | null) ?? []).map((j) => [
            j.id,
            { date: j.date, description: j.description ?? "" },
          ]),
        ),
      );
    } else {
      setPurchaseInfo(new Map());
    }
    // 資産の科目の仕訳の行と、その日付
    const { data: lineRows } = await db
      .from("journal_lines")
      .select("journal_id, account_code, debit_amount, credit_amount")
      .in("account_code", [...ASSET_ACCOUNT_CODES]);
    const lines =
      (lineRows as { journal_id: string; account_code: string; debit_amount: number; credit_amount: number }[] | null) ?? [];
    const journalIds = [...new Set(lines.map((l) => l.journal_id))];
    const dates = new Map<string, string>();
    for (let i = 0; i < journalIds.length; i += 500) {
      const { data } = await db.from("journals").select("id, date").in("id", journalIds.slice(i, i + 500));
      for (const j of (data as { id: string; date: string }[] | null) ?? []) dates.set(j.id, j.date);
    }
    setAssetLines(lines.filter((l) => dates.has(l.journal_id)).map((l) => ({ ...l, date: dates.get(l.journal_id) as string })));
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // 買った時の仕訳の候補 (科目・取得日・取得価額が変わったら探し直す)
  useEffect(() => {
    if (!editing) return;
    const cost = num(form.acquisition_cost);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(form.acquisition_date)) return;
    const t = setTimeout(() => {
      findPurchaseJournalCandidates({
        asset_account_code: form.asset_account_code,
        acquisition_date: form.acquisition_date,
        acquisition_cost: cost,
      })
        .then(setCandidates)
        .catch(() => setCandidates([]));
    }, 250);
    return () => clearTimeout(t);
  }, [editing, form.asset_account_code, form.acquisition_date, form.acquisition_cost]);

  function openCreate() {
    setForm(emptyForm());
    setCandidates([]);
    setEditing("new");
  }

  function openEdit(a: FixedAsset) {
    setForm(formFromAsset(a));
    setCandidates([]);
    setEditing(a);
  }

  const input = useMemo(() => toInput(form), [form]);
  const problem = useMemo(() => fixedAssetInputProblem(input), [input]);
  const editingAsset = editing && editing !== "new" ? editing : null;
  const subsidyChanged = num(form.subsidy_amount) > 0 && num(form.subsidy_amount) !== (editingAsset ? subsidyOf(editingAsset) : 0);
  // 結び付けている仕訳が候補 (前後 90 日) に無い時も、選択肢に残す
  const linkedOutsideCandidates =
    form.purchase && !form.purchase.startsWith("new:") && !candidates.some((c) => c.journalId === form.purchase);

  async function handleSave() {
    if (saving || problem) return;
    setSaving(true);
    let createdPurchase: string | null = null;
    try {
      const data = { ...input };
      if (form.purchase.startsWith("new:")) {
        const source = PURCHASE_SOURCES.find((s) => s.code === form.purchase.slice(4));
        if (!source) throw new Error("支払元を選んでください");
        const taxCode = purchaseTaxCodeForAssetAccount(data.asset_account_code);
        const assetName = getAccountByCode(data.asset_account_code)?.name ?? data.asset_account_code;
        createdPurchase = await createJournal({
          date: data.acquisition_date,
          description: `${data.name.trim()} の購入`,
          lines: [
            {
              account_code: data.asset_account_code,
              account_name: assetName,
              debit_amount: data.acquisition_cost,
              credit_amount: 0,
              tax_code: taxCode,
              tax_amount: extractTaxFromIncluded(data.acquisition_cost, taxCode),
              partner_id: null,
              memo: null,
            },
            {
              account_code: source.code,
              account_name: source.name,
              debit_amount: 0,
              credit_amount: data.acquisition_cost,
              tax_code: "OUT",
              tax_amount: 0,
              partner_id: null,
              memo: null,
            },
          ],
        });
        data.purchase_journal_id = createdPurchase;
      }
      let assetId: string;
      if (editingAsset) {
        await updateFixedAsset(editingAsset.id, data);
        assetId = editingAsset.id;
      } else {
        assetId = await createFixedAsset(data);
      }
      createdPurchase = null; // 台帳に保存できたので、作った仕訳は残す
      if (subsidyChanged && form.subsidy_journal !== "none") {
        const amount = num(form.subsidy_amount) - (editingAsset ? subsidyOf(editingAsset) : 0);
        if (amount > 0) {
          await createSubsidyJournal(
            { name: data.name, asset_account_code: data.asset_account_code },
            {
              amount,
              date: data.subsidy_received_on || todayLocal(),
              depositTo: form.subsidy_journal,
              subsidyName: data.subsidy_name,
            },
          );
        }
      }
      toast.success(editingAsset ? "固定資産を直しました" : "固定資産を登録しました");
      void assetId;
      setEditing(null);
    } catch (e) {
      if (createdPurchase) await db.from("journals").delete().eq("id", createdPurchase);
      toast.error(`保存できませんでした: ${(e as Error)?.message ?? String(e)}`);
    } finally {
      setSaving(false);
      await load();
    }
  }

  async function handleDelete(a: FixedAsset) {
    const posted = records.filter((r) => r.fixed_asset_id === a.id);
    const message =
      `「${a.name}」を固定資産台帳から削除しますか？` +
      (posted.length > 0
        ? `\n\n仕訳化した償却 (${posted.map((r) => `${r.fiscal_year}年分`).join("・")}) の仕訳は残ります。不要なら仕訳帳で削除してください。`
        : "") +
      (a.purchase_journal_id ? "\n買った時の仕訳も残ります。" : "");
    if (!(await confirmDialog(message, "固定資産を削除"))) return;
    const { error } = await db.from("fixed_assets").delete().eq("id", a.id);
    if (error) toast.error(`削除できませんでした: ${(error as Error).message ?? error}`);
    await load();
  }

  async function handleRepost(a: FixedAsset, fiscalYear: number) {
    const plan = depreciationPlan(a, fiscalYear);
    const ok = await confirmDialog(
      `${fiscalYear}年分の「${a.name}」の償却の仕訳を、台帳のいまの内容で作り直します。\n` +
        `償却費 ${yen(plan.depreciation)} 円 (経費 ${yen(plan.business)} 円・事業主貸 ${yen(plan.privatePart)} 円)\n\n` +
        "前に作った償却の仕訳は削除します (仕訳帳で手を入れていた場合も、作り直した内容になります)。",
      "償却の仕訳を作り直す",
    );
    if (!ok) return;
    try {
      await repostDepreciation(a, fiscalYear);
      toast.success(`${fiscalYear}年分の償却の仕訳を作り直しました`);
    } catch (e) {
      toast.error(`作り直せませんでした: ${(e as Error)?.message ?? String(e)}`);
    } finally {
      await load();
    }
  }

  function openDispose(a: FixedAsset) {
    setDisposalForm(emptyDisposalForm());
    setDisposing(a);
    setLoanBalance(null);
    loadLoanBalance()
      .then(setLoanBalance)
      .catch(() => setLoanBalance(null));
  }

  const disposalInput: DisposalInput = {
    kind: disposalForm.kind,
    date: disposalForm.date,
    price:
      disposalForm.kind === "scrap" || disposalForm.kind === "return"
        ? 0
        : disposalForm.price.trim() === ""
          ? NaN
          : num(disposalForm.price),
    // 下取りは未収入金で受けるので、受け取った所は使わない
    receiveTo: disposalForm.kind === "sale" ? disposalForm.receiveTo : undefined,
    cost: disposalForm.kind === "scrap" ? 0 : num(disposalForm.cost),
    // 返した時は受け取る代金が無いので、「代金から差し引かれた」は選べない
    costPaidFrom:
      disposalForm.kind === "return" && disposalForm.costPaidFrom === "deducted" ? "110" : disposalForm.costPaidFrom,
    residual: disposalForm.kind === "return" ? (disposalForm.residual.trim() === "" ? NaN : num(disposalForm.residual)) : undefined,
    settlement: disposalForm.kind === "return" ? num(disposalForm.settlement) : undefined,
    settlementPaidFrom: disposalForm.settlementPaidFrom,
    privateTaxable: disposalForm.kind !== "scrap" && disposalForm.privateTaxable,
    buyer: disposalForm.kind === "scrap" ? "" : disposalForm.buyer.trim(),
  };
  const disposalError = disposing ? disposalProblem(disposing, disposalInput) : null;
  const disposalPreview = disposing && !disposalError ? planDisposal(disposing, disposalInput) : null;

  async function handleDispose() {
    if (!disposing || disposalError || disposingBusy) return;
    setDisposingBusy(true);
    try {
      await disposeFixedAsset(disposing.id, disposalInput);
      toast.success(`「${disposing.name}」を${DISPOSAL_KIND_LABEL[disposalInput.kind].replace(/ \(.*\)$/, "")}ことにしました`);
      setDisposing(null);
    } catch (e) {
      toast.error(`手放せませんでした: ${(e as Error)?.message ?? String(e)}`);
    } finally {
      setDisposingBusy(false);
      await load();
    }
  }

  async function handleCancelDisposal(a: FixedAsset) {
    const ok = await confirmDialog(
      `「${a.name}」を手放したのを取り消して、持っている資産に戻します。\n\n` +
        "帳簿から外した仕訳と、手放した年の償却 (手放した月までの分) の仕訳を削除します。" +
        "その年の償却は、年末に「仕訳化」で作り直してください。",
      "手放したのを取り消す",
    );
    if (!ok) return;
    try {
      await cancelDisposal(a.id);
      toast.success(`「${a.name}」を持っている資産に戻しました`);
    } catch (e) {
      toast.error(`取り消せませんでした: ${(e as Error)?.message ?? String(e)}`);
    } finally {
      await load();
    }
  }

  // その年の末までに買った資産だけを出す (後の年に買った資産を「償却済み」として数えない)。
  // 前の年までに手放した資産は出さない (一括償却資産は、手放しても 3 年間は続ける)
  const yearEnd = `${year}-12-31`;
  const rows = assets
    .filter((a) => a.acquisition_date <= yearEnd)
    .filter((a) => {
      const d = disposalYearMonth(a);
      return !d || d.year >= year;
    })
    .map((a) => {
      const plan = depreciationPlan(a, year);
      return {
        a,
        plan,
        bookValueBefore: bookValueAtYearEnd(a, year - 1),
        bookValueEnd: bookValueAtYearEnd(a, year),
        stale: findStalePostings(a, records),
      };
    });
  const smallBusiness = smallBusinessTotal(assets, year);

  // 台帳と帳簿の年末の残高 (その年の償却をまだ仕訳化していない資産は、償却の前の額で比べる)
  const mismatches = useMemo(() => {
    const posted = new Set(records.filter((r) => r.fiscal_year === year).map((r) => r.fixed_asset_id));
    return compareLedgerWithBooks(assets, assetLines, year, posted);
  }, [assets, assetLines, records, year]);
  const lateSubsidies = assets.filter((a) => subsidyReceivedLater(a));

  const totals = rows.reduce(
    (acc, r) => ({
      acquisition: acc.acquisition + depreciableCost(r.a),
      bookValueBefore: acc.bookValueBefore + r.bookValueBefore,
      depreciation: acc.depreciation + r.plan.depreciation,
      business: acc.business + r.plan.business,
      bookValueEnd: acc.bookValueEnd + r.bookValueEnd,
    }),
    { acquisition: 0, bookValueBefore: 0, depreciation: 0, business: 0, bookValueEnd: 0 },
  );

  async function handlePostDepreciation() {
    if (posting) return;
    const targets = rows.filter((r) => r.plan.depreciation > 0);
    const done = new Set(records.filter((r) => r.fiscal_year === year).map((r) => r.fixed_asset_id));
    const todo = targets.filter((t) => !done.has(t.a.id));
    if (targets.length === 0) {
      setPostMsg(`${year}年分の減価償却費が出る資産はありません`);
      return;
    }
    if (todo.length === 0) {
      setPostMsg(`${year}年分は、すべての資産を仕訳化済みです (二重には作りません)`);
      return;
    }
    const totalBiz = todo.reduce((s, t) => s + t.plan.business, 0);
    const ok = await confirmDialog(
      `${year}-12-31 付で ${todo.length} 件の減価償却の仕訳を作ります。\n` +
        `経費にする額 (事業で使う分) の合計: ${yen(totalBiz)} 円\n` +
        "作った後は、仕訳帳でほかの仕訳と同じように直せます。台帳を直した時は、表の「作り直す」で作り直せます。",
      "減価償却を仕訳にする",
    );
    if (!ok) return;
    setPosting(true);
    try {
      const posted = await postDepreciation(
        year,
        todo.map((t) => t.a),
      );
      setPostMsg(
        `${posted.length} 件の減価償却の仕訳を作りました (${year}-12-31 付・経費 ${yen(posted.reduce((s, p) => s + p.business, 0))} 円)`,
      );
    } catch (e) {
      setPostMsg(`仕訳にできませんでした: ${(e as Error)?.message ?? String(e)}`);
    } finally {
      setPosting(false);
      await load();
    }
  }

  const presetValue = USEFUL_LIFE_PRESETS.findIndex(
    (p) => p.accountCode === form.asset_account_code && String(p.years) === form.useful_life_years,
  );
  const usedYears =
    form.used && num(form.legal_years) > 0 ? usedAssetUsefulLife(num(form.legal_years), num(form.elapsed_months)) : null;
  const depreciationChoice: DepreciationChoice =
    form.depreciation_method === "none" ? "none" : form.expense_rule || "straight_line";

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="text-2xl font-bold">固定資産台帳</h1>
        <div className="flex flex-wrap gap-2">
          <select
            className={`${SELECT_CLASS} w-32`}
            value={String(year)}
            onChange={(e) => setYear(parseInt(e.target.value, 10))}
            aria-label="年分"
          >
            {Array.from({ length: 6 }, (_, i) => new Date().getFullYear() - 3 + i).map((y) => (
              <option key={y} value={y}>
                {y}年分
              </option>
            ))}
          </select>
          <Button
            variant="outline"
            onClick={() => void handlePostDepreciation()}
            disabled={posting}
            title="その年の減価償却費を、12/31 付の決算整理の仕訳としてまとめて作る"
          >
            <Calculator className="h-4 w-4 mr-1" />
            {posting ? "仕訳にしています..." : `${year}年分を仕訳化`}
          </Button>
          <Button onClick={openCreate}>
            <Plus className="h-4 w-4 mr-1" />
            固定資産を登録
          </Button>
        </div>
      </div>

      <p className="text-xs text-muted-foreground">
        10 万円以上の車・パソコンなどは、買った年に全額を経費にせず、ここに登録して耐用年数に分けて経費にします (減価償却)。
        買った時の支払いは、明細取込の「仕訳」で科目を固定資産 (車両運搬具など) にするか、登録の時に「買った時の仕訳」を作ります。
      </p>

      {postMsg && (
        <div className="rounded-md bg-blue-50 border border-blue-200 text-blue-800 px-4 py-2 text-sm whitespace-pre-wrap">
          {postMsg}
        </div>
      )}

      {mismatches.length > 0 && (
        <div className="rounded-md border border-amber-200 bg-amber-50 px-4 py-2 text-sm text-amber-900 space-y-1">
          <p className="font-medium">台帳と帳簿の、{year}年末の残高が合いません</p>
          <ul className="list-disc pl-5 text-xs space-y-0.5">
            {mismatches.map((m) => (
              <li key={m.code}>
                {m.name}: 台帳 {yen(m.ledger)} 円 / 帳簿 {yen(m.books)} 円
                {m.ledger === 0 ? " (台帳に登録していない資産がありそうです)" : ""}
              </li>
            ))}
          </ul>
          <p className="text-xs">
            買った時の仕訳・補助金の入金の仕訳・償却の仕訳のどれかが足りないか、二重になっています。
            補助金は、台帳の「直す」で入れる時に入金の仕訳も作れます。仕訳化した後で台帳を直した時は、表の「作り直す」を押してください。
          </p>
        </div>
      )}
      {smallBusiness.over > 0 && (
        <p className="rounded-md border border-amber-200 bg-amber-50 px-4 py-2 text-xs text-amber-900">
          {year}年に少額減価償却資産の特例で経費にする取得価額の合計 ({yen(smallBusiness.total)} 円) が、1 年の上限
          ({yen(SMALL_BUSINESS_ANNUAL_CAP)} 円) を {yen(smallBusiness.over)} 円超えています。超える分の資産は「定額法」か「一括償却資産」に直してください。
        </p>
      )}
      {lateSubsidies.length > 0 && (
        <p className="rounded-md border border-amber-200 bg-amber-50 px-4 py-2 text-xs text-amber-900">
          {lateSubsidies.map((a) => `「${a.name}」`).join("・")}
          の補助金は、取得した年の翌年以後に受けています。台帳は取得した年から補助金を差し引いて償却しているので、
          取得した年の償却費が少なく出ます。どの年からどう差し引くかは、税務署か税理士に確かめてください。
        </p>
      )}

      {rows.length === 0 ? (
        <Card>
          <CardContent className="py-12 text-center">
            <Package className="h-12 w-12 mx-auto text-muted-foreground mb-4" />
            <p className="text-muted-foreground">
              {assets.length === 0
                ? "固定資産がまだ登録されていません。"
                : `${year}年の末までに買った固定資産はありません (後の年に買った資産は、その年分で表示します)。`}
            </p>
            <Button className="mt-4" variant="outline" onClick={openCreate}>
              <Plus className="h-4 w-4 mr-1" />
              {assets.length === 0 ? "最初の固定資産を登録" : "固定資産を登録"}
            </Button>
          </CardContent>
        </Card>
      ) : (
        <Card>
          <CardContent className="p-0">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>資産 (取得日)</TableHead>
                  <TableHead className="text-right">取得価額</TableHead>
                  <TableHead className="text-right">期首残高</TableHead>
                  <TableHead className="text-right">償却費</TableHead>
                  <TableHead className="text-right">経費にする分</TableHead>
                  <TableHead className="text-right">期末残高</TableHead>
                  <TableHead className="w-20"></TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                <TableRow className="bg-muted/30 font-semibold">
                  <TableCell>{rows.length}件の合計</TableCell>
                  <TableCell className="text-right">{yen(totals.acquisition)}</TableCell>
                  <TableCell className="text-right">{yen(totals.bookValueBefore)}</TableCell>
                  <TableCell className="text-right">{yen(totals.depreciation)}</TableCell>
                  <TableCell className="text-right">{yen(totals.business)}</TableCell>
                  <TableCell className="text-right">{yen(totals.bookValueEnd)}</TableCell>
                  <TableCell></TableCell>
                </TableRow>
                {rows.map(({ a, plan, bookValueBefore, bookValueEnd, stale }) => {
                  const subsidy = subsidyOf(a);
                  const purchase = a.purchase_journal_id ? purchaseInfo.get(a.purchase_journal_id) : undefined;
                  const disposal = disposalYearMonth(a);
                  const disposed = a.status !== "active" && !!a.disposed_at;
                  const statusLabel = disposed
                    ? `${DISPOSAL_KIND_SHORT[disposalKindOf(a)]}済み`
                    : a.expense_rule === "lump_sum"
                      ? "一括償却"
                      : a.expense_rule === "small_business"
                        ? "少額特例"
                        : a.depreciation_method === "none"
                          ? "償却なし"
                          : plan.depreciation > 0
                            ? "償却中"
                            : "償却済み";
                  const transfer = disposed ? transferPartOf(a) : null;
                  const privateTransfer = disposed ? privateTransferPartOf(a) : null;
                  const disposalBook = disposed ? bookValueAtDisposal(a) : null;
                  return (
                    <TableRow key={a.id}>
                      {/* 取得日は名前の下に出す (最小の窓幅で、右端の「直す」「削除」を枠の外に出さない) */}
                      <TableCell className="min-w-40 whitespace-normal align-top">
                        <p className="font-medium [overflow-wrap:anywhere] [word-break:break-word]">{a.name}</p>
                        <p className="text-xs text-muted-foreground">
                          <Badge variant="outline" className="mr-1 text-[10px]">
                            {statusLabel}
                          </Badge>
                          {a.acquisition_date} 取得 ・{" "}
                          {getAccountByCode(a.asset_account_code)?.name ?? a.asset_account_code}
                          {a.useful_life_years && !a.expense_rule ? ` ・ ${a.useful_life_years}年` : ""}
                          {Number(a.business_ratio) < 100 ? ` ・ 事業で使う割合 ${a.business_ratio}%` : ""}
                        </p>
                        {disposed && (
                          <div className="mt-1 rounded-md border bg-muted/30 px-2 py-1 text-xs space-y-0.5">
                            <p>
                              {a.disposed_at} に
                              {withDetail(
                                DISPOSAL_KIND_LABEL[disposalKindOf(a)],
                                a.disposal_kind !== "scrap" ? `代金 ${yen(Number(a.disposal_price) || 0)} 円` : null
                              )}
                              {disposalBook !== null ? ` ・ 手放した時の帳簿価額 ${yen(disposalBook)} 円` : ""}
                              {disposal && disposal.year === year ? ` ・ ${year}年は ${monthsInService(a, year)} か月分を償却` : ""}
                            </p>
                            {transfer && (
                              <p className="text-muted-foreground">
                                確定申告の譲渡所得 ({transfer.term === "long" ? "長期" : "短期"}・事業で使う割合の分): 収入 {yen(transfer.revenue)} 円 − 取得費{" "}
                                {yen(transfer.cost)} 円
                                {(transfer.expense ?? 0) > 0 ? ` − 譲渡費用 ${yen(transfer.expense ?? 0)} 円` : ""} ={" "}
                                {yen(transfer.revenue - transfer.cost - (transfer.expense ?? 0))} 円 (特別控除の前)
                              </p>
                            )}
                            {privateTransfer && (
                              <p className="text-muted-foreground">
                                家事で使っていた割合の分も譲渡所得に: 収入 {yen(privateTransfer.revenue)} 円 − 取得費{" "}
                                {yen(privateTransfer.cost)} 円
                                {(privateTransfer.expense ?? 0) > 0 ? ` − 譲渡費用 ${yen(privateTransfer.expense ?? 0)} 円` : ""} ={" "}
                                {yen(privateTransfer.revenue - privateTransfer.cost - (privateTransfer.expense ?? 0))} 円
                              </p>
                            )}
                            {a.disposal_kind !== "scrap" && (a.disposal_buyer ?? "").trim() !== "" && (
                              <p className="text-muted-foreground [overflow-wrap:anywhere]">
                                {a.disposal_kind === "trade_in" ? "下取りに出した店" : a.disposal_kind === "return" ? "返した相手" : "売った相手"}:{" "}
                                {a.disposal_buyer}
                              </p>
                            )}
                            <Button
                              size="sm"
                              variant="outline"
                              className="h-6 bg-background text-xs"
                              onClick={() => void handleCancelDisposal(a)}
                            >
                              <Undo2 className="h-3 w-3 mr-1" />
                              手放したのを取り消す
                            </Button>
                          </div>
                        )}
                        {subsidy > 0 && (
                          <p className="text-xs text-muted-foreground">
                            補助金 {yen(subsidy)} 円を差し引いて償却{a.subsidy_name ? ` (${a.subsidy_name})` : ""}
                          </p>
                        )}
                        <p className={`text-xs ${purchase ? "text-muted-foreground" : Number(a.business_ratio) < 100 ? "text-amber-700" : "text-muted-foreground"}`}>
                          {purchase
                            ? `買った時の仕訳: ${purchase.date} ${purchase.description}`
                            : "買った時の仕訳と結び付いていません"}
                        </p>
                        {stale.map((s) => (
                          <div
                            key={s.record.id}
                            className="mt-1 rounded-md border border-amber-200 bg-amber-50 px-2 py-1 text-xs text-amber-900"
                          >
                            <p>
                              {s.record.fiscal_year}年分の償却の仕訳 ({yen(Number(s.record.depreciation_amount))} 円) が、台帳のいまの計算 (
                              {yen(s.expected)} 円) と違います。
                            </p>
                            <Button
                              size="sm"
                              variant="outline"
                              className="mt-1 h-6 bg-background text-xs"
                              onClick={() => void handleRepost(a, s.record.fiscal_year)}
                            >
                              <RefreshCw className="h-3 w-3 mr-1" />
                              作り直す
                            </Button>
                          </div>
                        ))}
                      </TableCell>
                      <TableCell className="text-right align-top">
                        {yen(Number(a.acquisition_cost))}
                        {subsidy > 0 && <p className="text-xs text-muted-foreground">−{yen(subsidy)}</p>}
                      </TableCell>
                      <TableCell className="text-right align-top">{yen(bookValueBefore)}</TableCell>
                      <TableCell className="text-right align-top">{yen(plan.depreciation)}</TableCell>
                      <TableCell className="text-right align-top text-muted-foreground">{yen(plan.business)}</TableCell>
                      <TableCell className="text-right align-top">{yen(bookValueEnd)}</TableCell>
                      <TableCell className="align-top">
                        <div className="flex flex-wrap gap-0.5">
                          {!disposed && (
                            <Button size="sm" variant="ghost" onClick={() => openEdit(a)} title="直す" aria-label="直す">
                              <Pencil className="h-3 w-3" />
                            </Button>
                          )}
                          {!disposed && a.expense_rule !== "lump_sum" && (
                            <Button
                              size="sm"
                              variant="ghost"
                              onClick={() => openDispose(a)}
                              title="手放す (売った・下取り・返した・廃車)"
                              aria-label="手放す"
                            >
                              <PackageMinus className="h-3 w-3" />
                            </Button>
                          )}
                          <Button size="sm" variant="ghost" onClick={() => void handleDelete(a)} title="削除" aria-label="削除">
                            <Trash2 className="h-3 w-3" />
                          </Button>
                        </div>
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </CardContent>
        </Card>
      )}

      <Dialog open={editing !== null} onOpenChange={(o) => !o && setEditing(null)}>
        <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>{editingAsset ? "固定資産を直す" : "固定資産を登録"}</DialogTitle>
          </DialogHeader>
          <div className="space-y-3">
            <div className="space-y-1">
              <Label htmlFor="fa-name">資産の名前</Label>
              <Input
                id="fa-name"
                value={form.name}
                onChange={(e) => setForm({ ...form, name: e.target.value })}
                placeholder="例: 乗用車 (ナンバー・車種など) / MacBook Pro 14インチ"
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="fa-preset">種類 (耐用年数の目安)</Label>
              <select
                id="fa-preset"
                className={SELECT_CLASS}
                value={presetValue >= 0 ? String(presetValue) : ""}
                onChange={(e) => {
                  const p = USEFUL_LIFE_PRESETS[Number(e.target.value)];
                  if (p) {
                    setForm({
                      ...form,
                      asset_account_code: p.accountCode,
                      useful_life_years: String(p.years),
                      depreciation_method: "straight_line",
                      legal_years: String(p.years),
                    });
                  }
                }}
              >
                <option value="">選ぶと科目と耐用年数が入ります</option>
                {USEFUL_LIFE_PRESETS.map((p, i) => (
                  <option key={p.label} value={i}>
                    {p.label} — {p.years}年
                  </option>
                ))}
              </select>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1">
                <Label htmlFor="fa-account">科目</Label>
                <select
                  id="fa-account"
                  className={SELECT_CLASS}
                  value={form.asset_account_code}
                  onChange={(e) =>
                    setForm({
                      ...form,
                      asset_account_code: e.target.value,
                      depreciation_method: e.target.value === "164" ? "none" : form.depreciation_method,
                    })
                  }
                >
                  {DEFAULT_ACCOUNTS.filter((a) => (ASSET_ACCOUNT_CODES as readonly string[]).includes(a.code)).map((a) => (
                    <option key={a.code} value={a.code}>
                      {a.name}
                    </option>
                  ))}
                </select>
              </div>
              <div className="space-y-1">
                <Label htmlFor="fa-method">償却</Label>
                <select
                  id="fa-method"
                  className={SELECT_CLASS}
                  value={depreciationChoice}
                  onChange={(e) => {
                    const v = e.target.value as DepreciationChoice;
                    setForm({
                      ...form,
                      depreciation_method: v === "none" ? "none" : "straight_line",
                      expense_rule: v === "lump_sum" || v === "small_business" ? v : "",
                    });
                  }}
                >
                  <option value="straight_line">定額法</option>
                  <option value="lump_sum">{EXPENSE_RULE_LABEL.lump_sum}</option>
                  <option value="small_business">{EXPENSE_RULE_LABEL.small_business}</option>
                  <option value="none">償却しない (土地など)</option>
                </select>
              </div>
              <div className="space-y-1">
                <Label htmlFor="fa-date">取得日 (使い始めた日)</Label>
                <Input
                  id="fa-date"
                  type="date"
                  value={form.acquisition_date}
                  onChange={(e) => setForm({ ...form, acquisition_date: e.target.value })}
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor="fa-cost">取得価額 (税込)</Label>
                <Input
                  id="fa-cost"
                  inputMode="numeric"
                  value={form.acquisition_cost}
                  onChange={(e) => setForm({ ...form, acquisition_cost: e.target.value })}
                  placeholder="例: 2500000"
                />
              </div>
              {form.depreciation_method === "straight_line" && !form.expense_rule && (
                <div className="space-y-1">
                  <Label htmlFor="fa-years">耐用年数</Label>
                  <Input
                    id="fa-years"
                    inputMode="numeric"
                    value={usedYears !== null ? String(usedYears) : form.useful_life_years}
                    disabled={usedYears !== null}
                    onChange={(e) => setForm({ ...form, useful_life_years: e.target.value })}
                  />
                </div>
              )}
              <div className="space-y-1">
                <Label htmlFor="fa-ratio">事業で使う割合 (%)</Label>
                <Input
                  id="fa-ratio"
                  inputMode="numeric"
                  value={form.business_ratio}
                  onChange={(e) => setForm({ ...form, business_ratio: e.target.value })}
                />
              </div>
            </div>
            {form.expense_rule === "lump_sum" && (
              <p className="rounded-md bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
                取得価額が 10 万円以上 {yen(LUMP_SUM_LIMIT)} 円未満の物を、3 年で均等に経費にします (取得した月に関係なく 1/3 ずつ)。
                手放しても 3 年間は経費にし続け、売った代金は事業の収入 (雑収入) になります。
              </p>
            )}
            {form.expense_rule === "small_business" && (
              <p className="rounded-md bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
                青色申告の人だけが使える特例です (措置法 28 条の 2)。取得価額が{" "}
                {yen(smallBusinessLimit(form.acquisition_date || todayLocal()))} 円未満 (2026 年 3 月までに取得した物は 30 万円未満)
                の物を、取得した年に全額経費にします。1 年に {yen(SMALL_BUSINESS_ANNUAL_CAP)} 円までです。決算書の減価償却の欄の摘要に「措法28の2」と書きます。
              </p>
            )}
            {form.depreciation_method === "straight_line" && !form.expense_rule && (
              <div className="rounded-md border px-3 py-2 space-y-2">
                <label className="flex items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={form.used}
                    onChange={(e) =>
                      setForm({
                        ...form,
                        used: e.target.checked,
                        legal_years: form.legal_years || form.useful_life_years,
                      })
                    }
                  />
                  中古で買った (耐用年数を簡便法で計算する)
                </label>
                {form.used && (
                  <div className="grid grid-cols-2 gap-3">
                    <div className="space-y-1">
                      <Label htmlFor="fa-legal">新品の耐用年数</Label>
                      <Input
                        id="fa-legal"
                        inputMode="numeric"
                        value={form.legal_years}
                        onChange={(e) => setForm({ ...form, legal_years: e.target.value })}
                      />
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor="fa-elapsed">買った時までの経過 (月)</Label>
                      <Input
                        id="fa-elapsed"
                        inputMode="numeric"
                        value={form.elapsed_months}
                        onChange={(e) => setForm({ ...form, elapsed_months: e.target.value })}
                        placeholder="例: 初度登録から 30 か月"
                      />
                    </div>
                    <p className="col-span-2 text-xs text-muted-foreground">
                      {usedYears !== null
                        ? `耐用年数は ${usedYears} 年です ((新品の耐用年数 − 経過年数) + 経過年数 × 20%。1 年未満は切り捨て、2 年未満は 2 年)。`
                        : "新品の耐用年数と経過した月数を入れると、耐用年数を計算します。"}
                    </p>
                  </div>
                )}
              </div>
            )}

            <div className="rounded-md border px-3 py-2 space-y-2">
              <p className="text-sm font-medium">補助金 (国の補助金など)</p>
              <p className="text-xs text-muted-foreground">
                車の補助金 (CEV など) のように、国・自治体の補助金で買った資産は、補助金の分を取得価額から差し引いて償却します
                (補助金は収入にしない代わりに、その分は経費にもなりません。所得税法 42 条)。交付が決まってから入れてください。
              </p>
              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1">
                  <Label htmlFor="fa-subsidy">補助金の額</Label>
                  <Input
                    id="fa-subsidy"
                    inputMode="numeric"
                    value={form.subsidy_amount}
                    onChange={(e) => setForm({ ...form, subsidy_amount: e.target.value })}
                    placeholder="0"
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="fa-subsidy-date">交付を受けた日</Label>
                  <Input
                    id="fa-subsidy-date"
                    type="date"
                    value={form.subsidy_received_on}
                    onChange={(e) => setForm({ ...form, subsidy_received_on: e.target.value })}
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="fa-subsidy-name">補助金の名称</Label>
                  <Input
                    id="fa-subsidy-name"
                    value={form.subsidy_name}
                    onChange={(e) => setForm({ ...form, subsidy_name: e.target.value })}
                    placeholder="例: クリーンエネルギー自動車導入促進補助金"
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="fa-subsidy-grantor">交付した者</Label>
                  <Input
                    id="fa-subsidy-grantor"
                    value={form.subsidy_grantor}
                    onChange={(e) => setForm({ ...form, subsidy_grantor: e.target.value })}
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="fa-subsidy-kind">交付した者の区分</Label>
                  <select
                    id="fa-subsidy-kind"
                    className={SELECT_CLASS}
                    value={form.subsidy_grantor_kind}
                    onChange={(e) =>
                      setForm({ ...form, subsidy_grantor_kind: e.target.value as AssetForm["subsidy_grantor_kind"] })
                    }
                  >
                    <option value="">選ばない (e-Tax で選ぶ)</option>
                    <option value="1">国</option>
                    <option value="2">地方公共団体</option>
                    <option value="3">その他</option>
                  </select>
                </div>
                <div className="space-y-1">
                  <Label htmlFor="fa-subsidy-fixed">返還が要らないと決まった日</Label>
                  <Input
                    id="fa-subsidy-fixed"
                    type="date"
                    value={form.subsidy_fixed_on}
                    onChange={(e) => setForm({ ...form, subsidy_fixed_on: e.target.value })}
                  />
                </div>
                <p className="col-span-2 text-xs text-muted-foreground">
                  区分と確定した日は、確定申告に付ける「国庫補助金等の総収入金額不算入に関する明細書」に書きます
                  (確定した日は、交付額の確定通知の日付など)。CEV の補助金は、交付した者が一般社団法人 (次世代自動車振興センター) なので、
                  区分は交付要綱で確かめてください。
                </p>
              </div>
              {subsidyChanged && (
                <div className="space-y-1">
                  <Label htmlFor="fa-subsidy-journal">補助金の入金の仕訳</Label>
                  <select
                    id="fa-subsidy-journal"
                    className={SELECT_CLASS}
                    value={form.subsidy_journal}
                    onChange={(e) => setForm({ ...form, subsidy_journal: e.target.value as AssetForm["subsidy_journal"] })}
                  >
                    <option value="none">作らない (明細取込で入金を仕訳する)</option>
                    <option value="110">事業用の口座に入った (借方 普通預金 / 貸方 資産の科目)</option>
                    <option value="190">個人の口座に入った (借方 事業主貸 / 貸方 資産の科目)</option>
                  </select>
                  <p className="text-xs text-muted-foreground">
                    帳簿の資産の額からも補助金の分を減らします。明細取込で入金を仕訳する時は、科目に資産の科目 (車両運搬具など) を選んでください。
                  </p>
                </div>
              )}
            </div>

            <div className="space-y-1">
              <Label htmlFor="fa-purchase">買った時の仕訳</Label>
              <select
                id="fa-purchase"
                className={SELECT_CLASS}
                value={form.purchase}
                onChange={(e) => setForm({ ...form, purchase: e.target.value })}
              >
                <option value="">結び付けない</option>
                {linkedOutsideCandidates && <option value={form.purchase}>いま結び付けている仕訳</option>}
                {candidates.map((c) => (
                  <option key={c.journalId} value={c.journalId}>
                    {c.date} {c.description.slice(0, 30)} — {yen(c.amount)} 円
                  </option>
                ))}
                {PURCHASE_SOURCES.map((s) => (
                  <option key={s.code} value={`new:${s.code}`}>
                    新しく作る: {s.label}
                  </option>
                ))}
              </select>
              <p className="text-xs text-muted-foreground">
                {candidates.length > 0
                  ? "取得日の前後 90 日に、この科目の借方がある仕訳です。同じ支払いを選んでください。"
                  : "この科目の借方がある仕訳が、取得日の前後 90 日にありません。明細取込で仕訳する時にも結び付けられます。"}
                事業で使う割合が 100% でない資産は、結び付けると消費税の計算で事業で使う分だけを課税仕入に数えます。
              </p>
            </div>

            {editingAsset && records.some((r) => r.fixed_asset_id === editingAsset.id) && (
              <p className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
                仕訳化した償却 (
                {records
                  .filter((r) => r.fixed_asset_id === editingAsset.id)
                  .map((r) => `${r.fiscal_year}年分`)
                  .join("・")}
                ) は自動では変わりません。取得価額・補助金・割合を直したら、表の「作り直す」で作り直してください。
              </p>
            )}
            {problem && form.name.trim() !== "" && <p className="text-xs text-destructive">{problem}</p>}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setEditing(null)}>
              キャンセル
            </Button>
            <Button onClick={() => void handleSave()} disabled={!!problem || saving}>
              {saving ? "保存しています..." : editingAsset ? "直す" : "登録"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={disposing !== null} onOpenChange={(o) => !o && setDisposing(null)}>
        <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>手放す (売った・下取り・返した・廃車)</DialogTitle>
          </DialogHeader>
          {disposing && (
            <div className="space-y-3">
              <div className="rounded-md bg-muted/40 px-3 py-2 text-sm">
                <p className="font-medium [overflow-wrap:anywhere]">{disposing.name}</p>
                <p className="text-xs text-muted-foreground">
                  {disposing.acquisition_date} 取得 ・ 取得価額 {yen(Number(disposing.acquisition_cost))} 円
                  {subsidyOf(disposing) > 0 ? ` (補助金 ${yen(subsidyOf(disposing))} 円を差し引いて償却)` : ""}
                  {businessRatioOf(disposing) < 100 ? ` ・ 事業で使う割合 ${businessRatioOf(disposing)}%` : ""}
                </p>
              </div>
              <div className="space-y-1">
                <Label htmlFor="fd-kind">どうしたか</Label>
                <select
                  id="fd-kind"
                  className={SELECT_CLASS}
                  value={disposalForm.kind}
                  onChange={(e) => setDisposalForm({ ...disposalForm, kind: e.target.value as DisposalKind })}
                >
                  {(Object.keys(DISPOSAL_KIND_LABEL) as DisposalKind[]).map((k) => (
                    <option key={k} value={k}>
                      {DISPOSAL_KIND_LABEL[k]}
                    </option>
                  ))}
                </select>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1">
                  <Label htmlFor="fd-date">手放した日</Label>
                  <Input
                    id="fd-date"
                    type="date"
                    value={disposalForm.date}
                    onChange={(e) => setDisposalForm({ ...disposalForm, date: e.target.value })}
                  />
                </div>
                {disposalForm.kind === "return" && (
                  <>
                    <div className="space-y-1">
                      <Label htmlFor="fd-residual">据え置いた額 (最終回の支払額)</Label>
                      <Input
                        id="fd-residual"
                        inputMode="numeric"
                        value={disposalForm.residual}
                        onChange={(e) => setDisposalForm({ ...disposalForm, residual: e.target.value })}
                        placeholder="例: 1500000"
                      />
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor="fd-settlement">追加で払った精算金</Label>
                      <Input
                        id="fd-settlement"
                        inputMode="numeric"
                        value={disposalForm.settlement}
                        onChange={(e) => setDisposalForm({ ...disposalForm, settlement: e.target.value })}
                        placeholder="無ければ空のまま"
                      />
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor="fd-settlement-paid">精算金の払い方</Label>
                      <select
                        id="fd-settlement-paid"
                        className={SELECT_CLASS}
                        value={disposalForm.settlementPaidFrom}
                        disabled={num(disposalForm.settlement) === 0}
                        onChange={(e) =>
                          setDisposalForm({ ...disposalForm, settlementPaidFrom: e.target.value as SettlementPaidFrom })
                        }
                      >
                        {(Object.keys(SETTLEMENT_PAID_LABEL) as SettlementPaidFrom[]).map((k) => (
                          <option key={k} value={k}>
                            {SETTLEMENT_PAID_LABEL[k]}
                          </option>
                        ))}
                      </select>
                    </div>
                    <p className="col-span-2 -mt-1 text-xs text-muted-foreground">
                      残価設定ローン (最終回の支払いを据え置くローン) で買った車を返して、最終回の支払いに充てた時に選びます。
                      車を、据え置いた額で譲渡したことになります。査定が据え置いた額に届かず (走行距離の超過・キズなど)
                      精算金を払った時は、その分だけ安く譲渡したものとして計算します。乗り続ける時 (据え置いた額を払う・ローンを組み直す)
                      は、台帳はそのままで、払った額を明細取込で「長期借入金」として仕訳します。リースの車 (台帳に載せていない車)
                      の返却は、ここには入れません。
                    </p>
                  </>
                )}
                {disposalForm.kind !== "scrap" && disposalForm.kind !== "return" && (
                  <div className="space-y-1">
                    <Label htmlFor="fd-price">{disposalForm.kind === "trade_in" ? "下取りの額 (税込)" : "売った額 (税込)"}</Label>
                    <Input
                      id="fd-price"
                      inputMode="numeric"
                      value={disposalForm.price}
                      onChange={(e) => setDisposalForm({ ...disposalForm, price: e.target.value })}
                      placeholder="例: 1200000"
                    />
                  </div>
                )}
                {disposalForm.kind === "sale" && (
                  <div className="col-span-2 space-y-1">
                    <Label htmlFor="fd-receive">代金を受け取った所</Label>
                    <select
                      id="fd-receive"
                      className={SELECT_CLASS}
                      value={disposalForm.receiveTo}
                      onChange={(e) => setDisposalForm({ ...disposalForm, receiveTo: e.target.value as DisposalReceiveTo })}
                    >
                      {(Object.keys(DISPOSAL_RECEIVE_LABEL) as DisposalReceiveTo[]).map((k) => (
                        <option key={k} value={k}>
                          {DISPOSAL_RECEIVE_LABEL[k]}
                        </option>
                      ))}
                    </select>
                    <p className="text-xs text-muted-foreground">
                      {disposalForm.receiveTo === "241"
                        ? "代金がローン会社へ直接払われた時に選びます (長期借入金を減らします)。代金の一部が口座に入った時は、明細取込でその入金を「長期借入金」で仕訳すると、借入金の残高が合います。"
                        : "明細取込でこの入金を仕訳すると二重になります。明細取込では「仕訳しない」にしてください。"}
                    </p>
                  </div>
                )}
                {loanBalance !== null &&
                  (disposalForm.kind === "return" || (disposalForm.kind === "sale" && disposalForm.receiveTo === "241")) &&
                  (() => {
                    const repaid = disposalForm.kind === "return" ? num(disposalForm.residual) : num(disposalForm.price);
                    return (
                      <p
                        className={`col-span-2 text-xs ${repaid > loanBalance ? "text-amber-800" : "text-muted-foreground"}`}
                      >
                        帳簿の長期借入金の残高は {yen(loanBalance)} 円です (ほかの借入金も含みます)。
                        {repaid > loanBalance
                          ? ` 返済に充てる額 (${yen(repaid)} 円) の方が多くなっています。車を買った時のローンの額 (明細取込の「ローンで払った額」) と、毎月の返済のうち元本の額を確かめてください (このまま進めると、長期借入金がマイナスになります)。`
                          : repaid > 0
                            ? ` 返済に充てた後は ${yen(loanBalance - repaid)} 円になります。`
                            : ""}
                      </p>
                    );
                  })()}
                {disposalForm.kind !== "scrap" && (
                  <>
                    <div className="space-y-1">
                      <Label htmlFor="fd-cost">{disposalForm.kind === "return" ? "返すためにかかった費用 (税込)" : "売るためにかかった費用 (税込)"}</Label>
                      <Input
                        id="fd-cost"
                        inputMode="numeric"
                        value={disposalForm.cost}
                        onChange={(e) => setDisposalForm({ ...disposalForm, cost: e.target.value })}
                        placeholder="無ければ空のまま"
                      />
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor="fd-cost-paid">費用の払い方</Label>
                      <select
                        id="fd-cost-paid"
                        className={SELECT_CLASS}
                        value={
                          disposalForm.kind === "return" && disposalForm.costPaidFrom === "deducted" ? "110" : disposalForm.costPaidFrom
                        }
                        disabled={num(disposalForm.cost) === 0}
                        onChange={(e) =>
                          setDisposalForm({ ...disposalForm, costPaidFrom: e.target.value as DisposalCostPaidFrom })
                        }
                      >
                        {(Object.keys(DISPOSAL_COST_PAID_LABEL) as DisposalCostPaidFrom[])
                          .filter((k) => !(disposalForm.kind === "return" && k === "deducted"))
                          .map((k) => (
                            <option key={k} value={k}>
                              {DISPOSAL_COST_PAID_LABEL[k]}
                            </option>
                          ))}
                      </select>
                    </div>
                    <p className="col-span-2 -mt-1 text-xs text-muted-foreground">
                      {disposalForm.kind === "return"
                        ? "陸送費・名義変更の代行料など、返すために直接かかった費用 (譲渡費用) です。事業の経費にはせず、譲渡所得から差し引きます。精算金は、ここではなく上の欄に入れます。"
                        : `仲介手数料・出品の手数料・名義変更の代行料・陸送費など、売るために直接かかった費用 (譲渡費用) です。事業の経費にはせず、譲渡所得から差し引きます。${
                            disposalForm.kind === "trade_in" ? "下取りの額" : "売った額"
                          }には、差し引かれる前の額を入れてください。`}
                    </p>
                    <div className="col-span-2 space-y-1">
                      <Label htmlFor="fd-buyer">
                        {disposalForm.kind === "trade_in" ? "下取りに出した店" : disposalForm.kind === "return" ? "返した相手 (ローン会社・販売店)" : "売った相手"}
                      </Label>
                      <Input
                        id="fd-buyer"
                        value={disposalForm.buyer}
                        onChange={(e) => setDisposalForm({ ...disposalForm, buyer: e.target.value })}
                        placeholder="名前と所在地 (譲渡所得の内訳書に書きます)"
                      />
                    </div>
                    {businessRatioOf(disposing) < 100 && !["160", "161", "164"].includes(disposing.asset_account_code) && (
                      <div className="col-span-2 space-y-1">
                        <label className="flex items-start gap-2 text-sm">
                          <input
                            type="checkbox"
                            className="mt-1"
                            checked={disposalForm.privateTaxable}
                            onChange={(e) => setDisposalForm({ ...disposalForm, privateTaxable: e.target.checked })}
                          />
                          <span>家事で使っていた割合 ({100 - businessRatioOf(disposing)}%) の分も、譲渡所得に入れる</span>
                        </label>
                        <p className="pl-6 text-xs text-muted-foreground">
                          通勤・買い物・送り迎えなど、生活に通常必要な範囲で使っていた分は、税金がかからないので印を付けません
                          (損も無かったものとされます)。レジャーなどにも使っていた資産は、家事の分も課税されるので印を付けます。
                          どちらか迷う時は、税務署か税理士に確かめてください。
                        </p>
                      </div>
                    )}
                  </>
                )}
              </div>

              {disposalPreview && (
                <div className="rounded-md border px-3 py-2 text-xs space-y-1">
                  <p>
                    {disposalInput.date.slice(0, 4)}年の償却: {monthsInService(disposalPreview.after, Number(disposalInput.date.slice(0, 4)))} か月分{" "}
                    {yen(disposalPreview.depreciation.depreciation)} 円 (経費 {yen(disposalPreview.depreciation.business)} 円)。
                    手放した日付で仕訳にします。
                  </p>
                  <p>手放した時の帳簿価額: {yen(disposalPreview.bookValue)} 円</p>
                  {disposalInput.kind === "scrap" ? (
                    <p>
                      帳簿価額のうち事業の分 {yen(disposalPreview.disposalLoss)} 円を固定資産除却損 (経費)
                      {disposalPreview.bookValue - disposalPreview.disposalLoss > 0
                        ? `、家事の分 ${yen(disposalPreview.bookValue - disposalPreview.disposalLoss)} 円を事業主貸`
                        : ""}
                      にします。廃車で買取額があった時は「売った」を選んでください。
                    </p>
                  ) : (
                    <>
                      {disposalInput.kind === "return" && (
                        <p>
                          返した車の代金 (譲渡価額): 据え置いた額 {yen(disposalPreview.residual)} 円
                          {disposalPreview.settlement > 0 ? ` − 精算金 ${yen(disposalPreview.settlement)} 円` : ""} ={" "}
                          {yen(Number(disposalPreview.after.disposal_price) || 0)} 円。長期借入金は、据え置いた額{" "}
                          {yen(disposalPreview.residual)} 円を減らします
                          {disposalPreview.settlement > 0
                            ? disposalForm.settlementPaidFrom === "personal"
                              ? " (精算金は個人のお金で払ったので、事業主借にします)"
                              : " (精算金の分は、払った口座・現金から)"
                            : ""}
                          。
                        </p>
                      )}
                      <p>
                        代金 {yen(Number(disposalPreview.after.disposal_price) || 0)} 円 − 帳簿価額 {yen(disposalPreview.bookValue)} 円 ={" "}
                        {disposalPreview.difference >= 0 ? "益" : "損"} {yen(Math.abs(disposalPreview.difference))} 円。
                        事業の所得ではないので、{disposalPreview.difference >= 0 ? "事業主借" : "事業主貸"}で受けます。
                      </p>
                      {disposalPreview.cost > 0 && (
                        <p>
                          {disposalInput.kind === "return" ? "返すためにかかった費用" : "売るためにかかった費用"} {yen(disposalPreview.cost)} 円は、事業の経費にせず事業主貸にします
                          {disposalForm.costPaidFrom === "personal" ? " (個人のお金で払ったので、仕訳には出ません)" : ""}。
                          確定申告で、譲渡所得から差し引きます。
                        </p>
                      )}
                      {disposalPreview.transfer ? (
                        <p>
                          確定申告の譲渡所得 (総合課税・{disposalPreview.transfer.term === "long" ? "長期 = 5 年を超えて持っていた" : "短期 = 5 年以内"}):
                          収入 {yen(disposalPreview.transfer.revenue)} 円 − 取得費 {yen(disposalPreview.transfer.cost)} 円
                          {(disposalPreview.transfer.expense ?? 0) > 0 ? ` − 譲渡費用 ${yen(disposalPreview.transfer.expense ?? 0)} 円` : ""}
                          {businessRatioOf(disposing) < 100 ? ` (事業で使う割合 ${businessRatioOf(disposing)}% の分)` : ""}。
                          特別控除 50 万円を差し引いてから、ほかの所得と合わせます (確定申告ページで計算します)。
                        </p>
                      ) : (
                        ["160", "161", "164"].includes(disposing.asset_account_code) && (
                          <p>
                            土地・建物の譲渡は、ほかの所得と分けて税額を計算します (分離課税。短期 30%・長期 15%)。
                            確定申告ページの「土地・建物の譲渡」で、受ける特別控除と所在地を選びます。
                          </p>
                        )
                      )}
                      {disposalPreview.privateTransfer ? (
                        <p>
                          家事で使っていた割合の分: 収入 {yen(disposalPreview.privateTransfer.revenue)} 円 − 取得費{" "}
                          {yen(disposalPreview.privateTransfer.cost)} 円
                          {(disposalPreview.privateTransfer.expense ?? 0) > 0
                            ? ` − 譲渡費用 ${yen(disposalPreview.privateTransfer.expense ?? 0)} 円`
                            : ""}
                          。取得費は、取得価額 {yen(disposalPreview.privateTransfer.acquisitionCost ?? 0)} 円から、耐用年数の 1.5
                          倍の年数 (旧定額法) で減った分を引いた額です。損が出た時は、ほかの譲渡の益からだけ差し引けます。
                        </p>
                      ) : (
                        disposalPreview.transfer &&
                        businessRatioOf(disposing) < 100 && (
                          <p className="text-muted-foreground">
                            家事で使っていた割合の分は、譲渡所得に入れません (生活に通常必要な範囲で使っていた前提)。
                          </p>
                        )
                      )}
                      {disposalPreview.taxableSale > 0 && (
                        <p>
                          消費税: 代金のうち事業で使う割合の分 {yen(disposalPreview.taxableSale)} 円を、課税売上 (10%) に入れます
                          (消費税の計算が台帳から数えます。仕訳の税区分は対象外。{disposalInput.kind === "return" ? "返す" : "売る"}ためにかかった費用は差し引きません)。
                        </p>
                      )}
                      {disposalInput.kind === "trade_in" && (
                        <p>
                          下取りの額は未収入金にします。次の車を明細取込で仕訳する時に「下取りに出した額」へ同じ額を入れると、
                          未収入金が消えて、次の車の取得価額に入ります。
                        </p>
                      )}
                    </>
                  )}
                  <div className="border-t pt-1 text-muted-foreground">
                    <p>作る仕訳 ({disposalInput.date}):</p>
                    {disposalPreview.lines.map((l, i) => (
                      <p key={i} className="tabular-nums">
                        {l.debit_amount > 0 ? `借方 ${l.account_name} ${yen(l.debit_amount)}` : `貸方 ${l.account_name} ${yen(l.credit_amount)}`}
                      </p>
                    ))}
                  </div>
                </div>
              )}
              {subsidyOf(disposing) > 0 && (
                <p className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
                  補助金を受けた資産を、決められた期間 (CEV の補助金は、車は原則 4 年など) より前に手放す時は、交付元への届け出と、
                  補助金の一部の返納が要ることがあります。手放す前に交付元に確かめてください。
                </p>
              )}
              {disposalError && <p className="text-xs text-destructive">{disposalError}</p>}
            </div>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setDisposing(null)}>
              キャンセル
            </Button>
            <Button onClick={() => void handleDispose()} disabled={!!disposalError || disposingBusy}>
              {disposingBusy ? "仕訳にしています..." : "手放す"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
