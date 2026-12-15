"use client";

/**
 * e-Tax 提出ページ。
 *
 * できること:
 *   1. 納税者情報 (/settings/etax) と確定申告の計算結果 (tax_returns) から、所得税の申告の XTX (RKO0010) を作る。
 *      青色申告の時は、仕訳から青色申告決算書 (KOA210) も入れる
 *   2. 消費税の計算結果 (消費税ページと同じ集計) から、消費税の申告の XTX (RSH0010 / RSH0030) を作る
 *   3. 作ったファイルをダウンロードする。e-Tax の「内容確認」で読み込めるかは、利用者が確かめる
 *   4. 送信したことを tax_returns.etax_submission_id に記録する
 *
 * 年分ごとの値 (確定申告の計算・予定納税額・消費税の計算・作ったファイル) は、年分を切り替えたら持ち越さない。
 * 読み込んだ結果・作ったファイルには年分を付けて持ち、表示中の年分と違うものは使わない
 * (切り替えの途中で古い読み込みが終わっても、別の年分の値が画面に出ない)。
 */

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { supabase } from "@/lib/supabase";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Separator } from "@/components/ui/separator";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import {
  FileCheck,
  Download,
  ExternalLink,
  AlertCircle,
  CheckCircle2,
  Settings,
  FileText,
  ArrowRight,
  Eye,
  EyeOff,
} from "lucide-react";
import type { TaxReturn, JournalLine, WithholdingSlip, FixedAsset, FixedAssetDepreciation } from "@/types";
import { loadAccountDirectory, type AccountCategoryMap } from "@/lib/accounts";
import { LOSS_CARRYFORWARD_YEARS, carrybackClaimFromReturns } from "@/lib/income-tax-return";
import {
  EMPTY_YOTEI_NOUZEI,
  aggregateBlueReturnData,
  buildBalanceSheet,
  buildConsumptionTaxSimplifiedXtx,
  buildConsumptionTaxStandardXtx,
  buildEtaxConfirmationPdf,
  buildLossCarrybackClaimXtx,
  buildShotokuShinkokuXtx,
  computeBlueProfitLoss,
  consumptionResultToSimplifiedData,
  consumptionResultToSpecialData,
  consumptionResultToStandardData,
  crossCheckCarriedLosses,
  crossCheckFixedAssets,
  crossCheckSeparateTransfers,
  crossCheckShotoku,
  fixedAssetsToDepreciationItems,
  fixedAssetsToSubsidyStatements,
  hasRefundAccount,
  lossCarrybackClaimNotes,
  lossCarrybackClaimProblems,
  loadTaxpayerInfo,
  loadYoteiNouzei,
  saveYoteiNouzei,
  shohiHasRefund,
  splitErrors,
  taxReturnToIncomeReturnData,
  taxReturnToTransferStatements,
  validateTaxpayer,
  applyWithholdingSlips,
  type BalanceSheetAggregate,
  type EtaxContext,
  type JournalLike,
  type LossCarrybackClaimData,
  type TaxpayerInfo,
  type YoteiNouzei,
} from "@/lib/etax";
import {
  aggregateConsumption,
  aggregateNotes,
  businessTypeOf,
  computeConsumptionTax,
  inputFromAggregate,
  loadConsumptionChoice,
  loadConsumptionInterim,
  specialRuleFor,
  methodOfChoice,
  type ConsumptionAggregate,
  type ConsumptionChoice,
  type ConsumptionTaxResult,
} from "@/lib/consumption-tax";
import { todayLocal } from "@/lib/date-utils";

/** 消費税: その年分の課税方式と、集計から計算した税額 */
interface ShohiState {
  choice: ConsumptionChoice;
  /** 免税・未選択の時は null (集計しない) */
  agg: ConsumptionAggregate | null;
  result: ConsumptionTaxResult | null;
  warnings: string[];
}

/** 年分ごとに読み込むもの。year が表示中の年分と同じ時だけ使う */
interface YearData {
  year: number;
  taxReturn: TaxReturn | null;
  /** 前の年の申告 (純損失の繰戻し還付請求書の計算に使う)。無ければ null */
  prevReturn: TaxReturn | null;
  yotei: YoteiNouzei;
  /** 予定納税額を読めなかった (0 円として申告書を作らないよう、所得税の生成を止める) */
  yoteiFailed: boolean;
  shohi: ShohiState | null;
  /** 読み込めなかったもの (利用者に見せる) */
  errors: string[];
}

interface GeneratedFile {
  name: string;
  bytes: Blob;
  xml: string;
}

/** 作ったファイル。year が表示中の年分と同じ時だけ見せる */
interface Generated {
  year: number;
  shotoku?: GeneratedFile;
  /** 申告書と決算書の辻褄が合わない点 (crossCheckShotoku) */
  shotokuWarnings?: string[];
  shohi?: GeneratedFile;
  pdf?: { name: string; bytes: Blob; url: string };
  /** 純損失の繰戻し還付請求書 (確定申告とは別の手続きのファイル) */
  claim?: GeneratedFile;
  /** 請求書について、利用者に知らせること */
  claimNotes?: string[];
}

const yenText = (n: number): string => `¥${Math.round(n).toLocaleString("ja-JP")}`;

const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** 消費税ページと同じ集計・同じ計算で、その年分の税額を求める */
async function loadShohiState(year: number): Promise<ShohiState> {
  const choice = await loadConsumptionChoice(year);
  const method = methodOfChoice(choice.type);
  if (!method) return { choice, agg: null, result: null, warnings: [] };
  // 中間納付額を読めない時は、0 円として申告書を作らないよう投げる
  const [agg, interim] = await Promise.all([aggregateConsumption(year), loadConsumptionInterim(year)]);
  const result = computeConsumptionTax(
    method,
    inputFromAggregate(agg, choice.businessType, interim, choice.kubunByAccount),
  );
  const warnings = [...result.notes, ...aggregateNotes(agg, method)].filter((n) => n.level === "warn").map((n) => n.text);
  return { choice, agg, result, warnings: Array.from(new Set(warnings)) };
}

async function loadYearData(year: number): Promise<YearData> {
  const errors: string[] = [];
  const [tr, yotei, shohi, prev] = await Promise.allSettled([
    supabase.from("tax_returns").select("*").eq("year", year).limit(1),
    loadYoteiNouzei(year),
    loadShohiState(year),
    supabase.from("tax_returns").select("*").eq("year", year - 1).limit(1),
  ]);

  let taxReturn: TaxReturn | null = null;
  if (tr.status === "fulfilled" && !tr.value.error) {
    taxReturn = ((tr.value.data as TaxReturn[] | null) ?? [])[0] ?? null;
  } else {
    errors.push("確定申告の計算結果を読み込めませんでした。");
  }
  // 前の年の申告は、繰戻し還付請求書を作る時にだけ使う (読めない時は、請求書を作れないだけ)
  const prevReturn =
    prev.status === "fulfilled" && !prev.value.error ? (((prev.value.data as TaxReturn[] | null) ?? [])[0] ?? null) : null;
  if (yotei.status === "rejected") {
    errors.push("予定納税額を読み込めませんでした。読み込めるまで、所得税の申告の XTX は作れません。");
  }
  if (shohi.status === "rejected") {
    errors.push(`消費税の計算を読み込めませんでした: ${errorText(shohi.reason)}`);
  }

  return {
    year,
    taxReturn,
    prevReturn,
    yotei: yotei.status === "fulfilled" ? yotei.value : { ...EMPTY_YOTEI_NOUZEI },
    yoteiFailed: yotei.status === "rejected",
    shohi: shohi.status === "fulfilled" ? shohi.value : null,
    errors,
  };
}

/**
 * 純損失の繰戻し還付請求書の中身。この年分が青色申告で、繰り戻す額を入れていて、前の年の申告 (青色) がある時だけ。
 * 還付金額は、前の年の申告 (このアプリの計算) から、請求書の計算書と同じ順に求める
 */
function claimDataOf(year: number, taxReturn: TaxReturn | null, prevReturn: TaxReturn | null): LossCarrybackClaimData | null {
  if (!taxReturn || taxReturn.return_type !== "blue") return null;
  const carryback = taxReturn.loss_carryback ?? 0;
  if (carryback <= 0) return null;
  const claim = carrybackClaimFromReturns(prevReturn, carryback);
  return claim ? { lossYear: year, netLoss: taxReturn.net_loss ?? 0, claim } : null;
}

/** localDb は失敗しても投げないので、error を見てから data を使う */
function rowsOf<T>(res: { data: unknown; error: unknown }, what: string): T[] {
  if (res.error) throw new Error(`${what}を読み込めませんでした。`);
  return (res.data as T[] | null) ?? [];
}

export default function EtaxPage() {
  const currentYear = new Date().getFullYear();
  const [year, setYear] = useState(currentYear - 1);
  const [taxpayer, setTaxpayer] = useState<TaxpayerInfo | null>(null);
  const [loaded, setLoaded] = useState<YearData | null>(null);
  // 予定納税額の、入力中の値 (保存した値は loaded.yotei)
  const [yoteiDraft, setYoteiDraft] = useState<{ year: number; value: YoteiNouzei } | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [generated, setGenerated] = useState<Generated | null>(null);
  // 「生成済みのXTX/PDFを画面上で見る」プレビュー切替
  const [preview, setPreview] = useState<"none" | "shotoku" | "shohi" | "pdf" | "claim">("none");
  // 確認用 PDF の Object URL (作り直す時・年分を切り替える時・ページを離れる時に破棄する)
  const pdfUrlRef = useRef<string | null>(null);

  // ── 表示中の年分のものだけを使う ──
  const data = loaded?.year === year ? loaded : null;
  const taxReturn = data?.taxReturn ?? null;
  const shohi = data?.shohi ?? null;
  const yotei = yoteiDraft?.year === year ? yoteiDraft.value : (data?.yotei ?? EMPTY_YOTEI_NOUZEI);
  const yoteiTotal = yotei.dai1ki + yotei.dai2ki;
  const gen = generated?.year === year ? generated : null;

  // ── 初期読み込み ──
  useEffect(() => {
    let cancelled = false;
    loadTaxpayerInfo()
      .then((info) => {
        if (!cancelled) setTaxpayer(info);
      })
      .catch(() => {
        // 読めない時は「未登録」として案内する
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // ページを離れる時に PDF の Object URL を破棄
  useEffect(() => {
    return () => {
      if (pdfUrlRef.current) URL.revokeObjectURL(pdfUrlRef.current);
    };
  }, []);

  // ── 年分ごとの読み込み ──
  useEffect(() => {
    let cancelled = false;
    loadYearData(year).then((d) => {
      if (!cancelled) setLoaded(d);
    });
    return () => {
      cancelled = true;
    };
  }, [year]);

  /** 年分を切り替える。前の年分の入力・作ったファイル・メッセージを持ち越さない */
  const changeYear = (next: number) => {
    if (next === year) return;
    if (pdfUrlRef.current) {
      URL.revokeObjectURL(pdfUrlRef.current);
      pdfUrlRef.current = null;
    }
    setGenerated(null);
    setYoteiDraft(null);
    setPreview("none");
    setMessage(null);
    setYear(next);
  };

  // ── バリデーション ──
  const taxpayerValidation = taxpayer ? splitErrors(validateTaxpayer(taxpayer)) : null;
  const taxpayerOk = !!taxpayer && taxpayerValidation?.errors.length === 0;
  const canGenerateShotoku = taxpayerOk && !!taxReturn && !!data && !data.yoteiFailed;
  const shohiMethod = shohi?.result && !shohi.result.unavailable ? shohi.result.method : null;
  const canGenerateShohi =
    taxpayerOk &&
    (shohiMethod === "standard" ||
      shohiMethod === "simplified" ||
      (shohiMethod === "special" && specialRuleFor(year)?.name === "2割特例"));

  // 第 3 期分の税額 (納める税金 / 還付される税金) の見込み。XTX に入るのと同じ計算
  const incomePreview = taxReturn ? taxReturnToIncomeReturnData(taxReturn, { yoteiNouzei: yoteiTotal }) : null;

  // 純損失の繰戻し還付請求書 (青色申告の年に、繰り戻す額を入れた時だけ)
  const claimData = claimDataOf(year, taxReturn, data?.prevReturn ?? null);
  const carryback = taxReturn?.return_type === "blue" ? (taxReturn.loss_carryback ?? 0) : 0;
  const claimProblems = claimData ? lossCarrybackClaimProblems(claimData) : [];
  const canGenerateClaim = taxpayerOk && !!claimData && claimProblems.length === 0;

  // ── 予定納税額 ──
  const editYotei = (key: keyof YoteiNouzei, raw: string) => {
    // 全角の数字も受け付ける。数字以外は捨てる
    const digits = raw.normalize("NFKC").replace(/[^0-9]/g, "").slice(0, 12);
    setYoteiDraft({ year, value: { ...yotei, [key]: digits ? Number(digits) : 0 } });
  };

  /** 入力中の予定納税額を、その年分の値として保存する。保存できなかったら false */
  const persistYotei = async (): Promise<boolean> => {
    if (yoteiDraft?.year !== year) return true; // 変えていない
    try {
      await saveYoteiNouzei(yoteiDraft.year, yoteiDraft.value);
      return true;
    } catch (e) {
      setMessage(`予定納税額を保存できませんでした: ${errorText(e)}`);
      return false;
    }
  };

  const buildContext = (targetYear: number, info: TaxpayerInfo): EtaxContext => ({
    fiscalYear: targetYear,
    sakuseiDay: todayLocal(),
    softName: "kaikei",
    vendorName: "Personal",
    taxpayer: info,
  });

  // ── 生成: 所得税の申告の XTX (RKO0010) ──
  const handleGenerateShotoku = async () => {
    if (!taxpayer || !taxReturn || !canGenerateShotoku) return;
    const targetYear = year;
    setBusy(true);
    setMessage(null);
    try {
      // 予定納税額は、保存できてから使う (保存できていない値で申告書を作らない)
      if (!(await persistYotei())) return;

      const ctx = buildContext(targetYear, taxpayer);

      // 仕訳・源泉徴収票・固定資産を読み込み、XTX に必要な集計を行う
      const startDate = `${targetYear}-01-01`;
      const endDate = `${targetYear}-12-31`;

      // 期末の貸借対照表を作るので、その年の末日までの仕訳を全部読む
      const [journalsRes, slipsRes, assetsRes, depsRes, priorsRes] = await Promise.all([
        supabase.from("journals").select("id, date").lte("date", endDate),
        supabase.from("withholding_slips").select("*").eq("year", targetYear),
        supabase.from("fixed_assets").select("*"),
        supabase.from("fixed_asset_depreciations").select("*").eq("fiscal_year", targetYear),
        // 前の 3 年の申告 (繰り越した赤字が、前の年の申告と食い違っていないかを見る)
        supabase
          .from("tax_returns")
          .select("*")
          .gte("year", targetYear - LOSS_CARRYFORWARD_YEARS)
          .lte("year", targetYear - 1),
      ]);
      const journalRows = rowsOf<{ id: string; date: string }>(journalsRes, "仕訳");
      const slips = rowsOf<WithholdingSlip>(slipsRes, "源泉徴収票");
      const assets = rowsOf<FixedAsset>(assetsRes, "固定資産");
      const deps = rowsOf<FixedAssetDepreciation>(depsRes, "減価償却の記録");
      const priorReturns = rowsOf<TaxReturn>(priorsRes, "前の年の申告");

      const lineMap: Record<string, JournalLine[]> = {};
      // in() が長くなり過ぎないよう、分けて読む
      const chunkSize = 500;
      for (let i = 0; i < journalRows.length; i += chunkSize) {
        const ids = journalRows.slice(i, i + chunkSize).map((j) => j.id);
        const linesRes = await supabase
          .from("journal_lines")
          .select("journal_id, account_code, debit_amount, credit_amount")
          .in("journal_id", ids);
        for (const l of rowsOf<JournalLine>(linesRes, "仕訳の明細")) {
          if (!lineMap[l.journal_id]) lineMap[l.journal_id] = [];
          lineMap[l.journal_id].push(l);
        }
      }

      const journalsAll: JournalLike[] = journalRows.map((j) => ({
        id: j.id,
        date: j.date,
        lines: (lineMap[j.id] || []).map((l) => ({
          account_code: l.account_code,
          debit_amount: l.debit_amount,
          credit_amount: l.credit_amount,
        })),
      }));
      const journalsYear = journalsAll.filter((j) => j.date >= startDate && j.date <= endDate);

      const income = taxReturnToIncomeReturnData(taxReturn, { yoteiNouzei: yoteiTotal });

      // 所得の内訳 (第二表) と、公的年金等の源泉徴収税額 (第一表) を源泉徴収票から
      applyWithholdingSlips(income, slips);

      let blue: ReturnType<typeof aggregateBlueReturnData> | undefined;
      let balanceSheet: BalanceSheetAggregate | undefined;
      if (taxReturn.return_type === "blue") {
        // 科目の区分・名前は DB の科目 (マスタ取込・追加した科目) も含めて引く
        const accounts = await loadAccountDirectory();
        const categories: AccountCategoryMap = new Map([...accounts].map(([code, a]) => [code, a.category]));
        blue = aggregateBlueReturnData(taxReturn, journalsYear, { categories });
        // 貸借対照表を全仕訳から集計。控除前の所得金額は損益計算書と同じ額にする
        balanceSheet = buildBalanceSheet(targetYear, journalsAll, {
          accounts,
          aoiroMae: computeBlueProfitLoss(blue).aoiro_mae,
        });
        blue.bs = balanceSheet.bs;
        // 減価償却の明細を固定資産から
        blue.depreciation = fixedAssetsToDepreciationItems(assets, deps, targetYear);
      }

      // 補助金を受けて買った資産があれば、国庫補助金等の明細書を付ける (白色でも)
      const subsidies = fixedAssetsToSubsidyStatements(assets, targetYear);
      // 車・機械などを売った年は、譲渡所得の内訳書【総合譲渡用】を資産ごとに付ける (確定申告ページの計算結果から)
      const transfers = taxReturnToTransferStatements(taxReturn);
      const assetLines = journalsAll.flatMap((j) => (j.lines ?? []).map((l) => ({ ...l, date: j.date })));
      const warnings = [
        // 税額が変わる食い違いを先に出す
        ...crossCheckCarriedLosses(taxReturn, priorReturns),
        ...crossCheckSeparateTransfers(taxReturn, assets),
        ...crossCheckShotoku(income, blue, { balanceSheet, transfers, refundAccount: hasRefundAccount(taxpayer) }),
        ...crossCheckFixedAssets(assets, assetLines, targetYear, subsidies),
      ];
      const xtx = buildShotokuShinkokuXtx(ctx, { income, blue, subsidies, transfers });
      const blob = new Blob([xtx.xml], { type: "application/xml" });

      // 内容確認用 PDF も一緒に作る
      const pdfBytes = await buildEtaxConfirmationPdf({ taxpayer, year: targetYear, income, blue });
      const pdfBlob = new Blob([new Uint8Array(pdfBytes)], { type: "application/pdf" });
      const pdfName = `kakutei_shinkoku_${targetYear}_confirm.pdf`;

      if (pdfUrlRef.current) URL.revokeObjectURL(pdfUrlRef.current);
      const pdfUrl = URL.createObjectURL(pdfBlob);
      pdfUrlRef.current = pdfUrl;

      setGenerated((p) => ({
        ...(p?.year === targetYear ? p : { year: targetYear }),
        shotoku: { name: xtx.suggestedFileName, bytes: blob, xml: xtx.xml },
        shotokuWarnings: warnings,
        pdf: { name: pdfName, bytes: pdfBlob, url: pdfUrl },
      }));
      setMessage(
        `所得税の申告の XTX を作りました: ${xtx.suggestedFileName} (${xtx.xml.length.toLocaleString()} 文字)\n内容確認用 PDF: ${pdfName}`
      );
    } catch (e) {
      setMessage(`生成失敗: ${errorText(e)}`);
    } finally {
      setBusy(false);
    }
  };

  // ── 生成: 消費税の申告の XTX (RSH0010 / RSH0030) ──
  const handleGenerateShohi = async () => {
    if (!taxpayer || !canGenerateShohi) return;
    const targetYear = year;
    setBusy(true);
    setMessage(null);
    try {
      // 作る直前に集計し直す (画面の金額も、作ったファイルと同じものにする)
      const fresh = await loadShohiState(targetYear);
      setLoaded((p) => (p?.year === targetYear ? { ...p, shohi: fresh } : p));
      const { choice, agg, result } = fresh;
      if (!agg || !result || result.unavailable) {
        setMessage("この年分の課税方式では、消費税の申告の XTX を作れません。消費税ページで課税方式を確かめてください。");
        return;
      }

      const ctx = buildContext(targetYear, taxpayer);
      const extras = { year: targetYear, exportSales: agg.exportSales, exemptSales: agg.exemptSales };
      // 2 割特例は一般用の申告書 + 付表 6。3 割特例は様式が無いので consumptionResultToSpecialData が投げる
      const xtx =
        result.method === "standard"
          ? buildConsumptionTaxStandardXtx(ctx, consumptionResultToStandardData(result, extras))
          : result.method === "special"
            ? buildConsumptionTaxStandardXtx(ctx, consumptionResultToSpecialData(result, extras))
            : buildConsumptionTaxSimplifiedXtx(
                ctx,
                consumptionResultToSimplifiedData(result, {
                  ...extras,
                  jigyoKubun: businessTypeOf(choice.businessType).kubun,
                })
              );
      const blob = new Blob([xtx.xml], { type: "application/xml" });
      setGenerated((p) => ({
        ...(p?.year === targetYear ? p : { year: targetYear }),
        shohi: { name: xtx.suggestedFileName, bytes: blob, xml: xtx.xml },
      }));
      setMessage(
        `消費税の申告 (${result.methodName}) の XTX を作りました: ${xtx.suggestedFileName}` +
          (shohiHasRefund({ total_nofu: result.total }) && !hasRefundAccount(taxpayer)
            ? "\n還付になる申告ですが、還付金の受取口座が入っていません。納税者情報の設定で口座を登録して作り直すか、e-Tax の画面で入れてください。"
            : "")
      );
    } catch (e) {
      setMessage(`生成失敗: ${errorText(e)}`);
    } finally {
      setBusy(false);
    }
  };

  // ── 生成: 純損失の繰戻し還付請求の XTX (PKO0220) ──
  const handleGenerateClaim = async () => {
    if (!taxpayer || !taxpayerOk) return;
    const targetYear = year;
    setBusy(true);
    setMessage(null);
    try {
      // 作る直前に、この年分と前の年分の申告を読み直す (ほかのページで計算し直した後の額で作る)
      const fresh = await loadYearData(targetYear);
      setLoaded((p) => (p?.year === targetYear ? fresh : p));
      const freshData = claimDataOf(targetYear, fresh.taxReturn, fresh.prevReturn);
      if (!freshData) {
        setMessage(
          `${targetYear - 1}年分の申告 (青色申告) が、このアプリにありません。繰戻し還付請求書は、e-Tax の画面か書面で作ってください。`
        );
        return;
      }
      const problems = lossCarrybackClaimProblems(freshData);
      if (problems.length > 0) {
        setMessage(`繰戻し還付請求書を作れません: ${problems.join(" ")}`);
        return;
      }
      const ctx = buildContext(targetYear, taxpayer);
      const xtx = buildLossCarrybackClaimXtx(ctx, freshData);
      const notes = lossCarrybackClaimNotes(ctx, freshData);
      const entered = fresh.taxReturn?.loss_carryback ?? 0;
      if (entered > freshData.claim.used) {
        notes.unshift(
          `繰り戻す額として入れた ${yenText(entered)} のうち、${targetYear - 1}年分の課税される所得金額 ` +
            `(${yenText(freshData.claim.prevTaxable)}) を超える分は、還付にも繰越しにもなりません。` +
            "確定申告ページで、繰り戻す額を見直してください。"
        );
      }
      const blob = new Blob([xtx.xml], { type: "application/xml" });
      setGenerated((p) => ({
        ...(p?.year === targetYear ? p : { year: targetYear }),
        claim: { name: xtx.suggestedFileName, bytes: blob, xml: xtx.xml },
        claimNotes: notes,
      }));
      setMessage(`純損失の繰戻し還付請求書の XTX を作りました: ${xtx.suggestedFileName}`);
    } catch (e) {
      setMessage(`生成失敗: ${errorText(e)}`);
    } finally {
      setBusy(false);
    }
  };

  // ── DL ──
  const downloadBlob = (name: string, blob: Blob) => {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  // ── e-Tax Web版を開く ──
  // clientweb.e-tax.nta.go.jp のルートは 403 を返す仕様のため、
  // 公式ログイン画面 (個人) を直接開く。
  const openEtaxWeb = async () => {
    const url = "https://login.e-tax.nta.go.jp/login/reception/loginIndividual";
    try {
      const { open } = await import("@tauri-apps/plugin-shell");
      await open(url);
    } catch {
      window.open(url, "_blank");
    }
  };

  // ── 送信履歴登録 ──
  const markSubmitted = async () => {
    if (!taxReturn) return;
    const targetYear = year;
    const submissionId = `ETAX-${targetYear}-${Date.now().toString(36).toUpperCase()}`;
    const { error } = await supabase
      .from("tax_returns")
      .update({
        status: "submitted",
        etax_submission_id: submissionId,
        etax_submitted_at: new Date().toISOString(),
      })
      .eq("id", taxReturn.id);
    if (error) {
      setMessage("送信履歴を記録できませんでした。もう一度お試しください。");
      return;
    }
    setMessage(`送信履歴を記録しました (ID: ${submissionId})`);
    const refreshed = await loadYearData(targetYear);
    setLoaded((p) => (p?.year === targetYear ? refreshed : p));
  };

  return (
    <div className="space-y-6 max-w-4xl">
      <div className="flex items-center justify-between">
        <h1 className="text-2xl font-bold">e-Tax 提出</h1>
        <Select value={year.toString()} onValueChange={(v) => v && changeYear(parseInt(v, 10))} disabled={busy}>
          <SelectTrigger className="w-32">
            <SelectValue>{year}年分</SelectValue>
          </SelectTrigger>
          <SelectContent>
            {Array.from({ length: 5 }, (_, i) => currentYear - 1 - i).map((y) => (
              <SelectItem key={y} value={y.toString()}>
                {y}年分
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      {message && (
        <div className="rounded-md border px-4 py-2 text-sm bg-blue-50 border-blue-200 text-blue-800 whitespace-pre-wrap">
          {message}
        </div>
      )}

      {data && data.errors.length > 0 && (
        <div className="rounded-md border px-4 py-2 text-sm bg-yellow-50 border-yellow-200 text-yellow-800 space-y-1">
          {data.errors.map((text) => (
            <p key={text}>{text}</p>
          ))}
        </div>
      )}

      {/* ステップ1: 前提確認 */}
      <Card>
        <CardHeader>
          <CardTitle className="text-base flex items-center gap-2">
            <FileCheck className="h-4 w-4" />
            準備状況
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          {/* 納税者情報 */}
          <div className="flex items-start gap-3">
            {taxpayerOk ? (
              <CheckCircle2 className="h-5 w-5 text-green-600 flex-shrink-0 mt-0.5" />
            ) : (
              <AlertCircle className="h-5 w-5 text-yellow-600 flex-shrink-0 mt-0.5" />
            )}
            <div className="flex-1">
              <p className="font-medium">納税者情報</p>
              {taxpayer && taxpayerOk ? (
                <p className="text-sm text-muted-foreground">
                  {taxpayer.name} / 税務署: {taxpayer.zeimusho_nm} / 利用者識別番号: **
                  {taxpayer.riyosha_shikibetsu_bango.slice(-4)}
                </p>
              ) : (
                <p className="text-sm text-yellow-700">未登録または未入力項目があります。設定してください。</p>
              )}
              {taxpayerValidation?.warnings.map((w) => (
                <p key={`${w.field}:${w.message}`} className="text-xs text-yellow-700">
                  {w.message}
                </p>
              ))}
              <Link href="/settings/etax/">
                <Button variant="outline" size="sm" className="mt-1">
                  <Settings className="h-3.5 w-3.5 mr-1" />
                  納税者情報を編集
                </Button>
              </Link>
            </div>
          </div>

          {/* 確定申告計算 */}
          <div className="flex items-start gap-3">
            {taxReturn ? (
              <CheckCircle2 className="h-5 w-5 text-green-600 flex-shrink-0 mt-0.5" />
            ) : (
              <AlertCircle className="h-5 w-5 text-yellow-600 flex-shrink-0 mt-0.5" />
            )}
            <div className="flex-1">
              <p className="font-medium">確定申告 計算</p>
              {!data ? (
                <p className="text-sm text-muted-foreground">{year}年分を読み込んでいます…</p>
              ) : taxReturn ? (
                <p className="text-sm text-muted-foreground">
                  {taxReturn.return_type === "blue" ? "青色申告" : "白色申告"} / 事業の収入 ¥
                  {taxReturn.revenue_total.toLocaleString()} / 事業所得 ¥{taxReturn.income_total.toLocaleString()} /
                  {(taxReturn.salary_revenue ?? 0) > 0 && (
                    <> 給与所得 ¥{(taxReturn.salary_income ?? 0).toLocaleString()} /</>
                  )}{" "}
                  {taxReturn.tax_due < 0
                    ? `還付 ¥${(-taxReturn.tax_due).toLocaleString()}`
                    : `納税額 ¥${taxReturn.tax_due.toLocaleString()}`}
                </p>
              ) : (
                <p className="text-sm text-yellow-700">
                  {year}年分の計算がまだです。確定申告ページで計算してください。
                </p>
              )}
              <Link href="/tax-return/">
                <Button variant="outline" size="sm" className="mt-1">
                  <FileText className="h-3.5 w-3.5 mr-1" />
                  確定申告ページ
                </Button>
              </Link>
            </div>
          </div>
        </CardContent>
      </Card>

      {/* ステップ2: 所得税申告XTX生成 */}
      <Card>
        <CardHeader>
          <CardTitle className="text-base">① 所得税申告 XTX 生成</CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          <p className="text-sm text-muted-foreground">
            確定申告書 (KOA020) {taxReturn?.return_type === "blue" ? "と青色申告決算書 (KOA210) " : ""}
            を入れた 1 つの XTX ファイル (RKO0010) を作ります。補助金を受けて買った資産がある年は国庫補助金等の明細書を、
            車・機械などを売った年は譲渡所得の内訳書【総合譲渡用】を、土地・建物を売った年は申告書第三表 (分離課税用)
            を、同じファイルに付けます (譲渡所得の内訳書【土地・建物用】は入りません)。作ったファイルは、下の ③
            の手順で e-Tax に読み込んで、内容を確かめてください。
          </p>

          {/* 予定納税額 (年分ごとに保存) */}
          <div className="rounded-md border p-3 space-y-2">
            <p className="text-sm font-medium">
              予定納税額 <span className="font-normal text-muted-foreground">(税務署から「予定納税額の通知書」が届いた方だけ)</span>
            </p>
            <div className="grid grid-cols-2 gap-3 max-w-md">
              <div>
                <Label htmlFor="yotei-dai1ki">第 1 期分 (7 月)</Label>
                <Input
                  id="yotei-dai1ki"
                  inputMode="numeric"
                  placeholder="0"
                  value={yotei.dai1ki ? String(yotei.dai1ki) : ""}
                  disabled={!data || data.yoteiFailed || busy}
                  onChange={(e) => editYotei("dai1ki", e.target.value)}
                  onBlur={() => void persistYotei()}
                />
              </div>
              <div>
                <Label htmlFor="yotei-dai2ki">第 2 期分 (11 月)</Label>
                <Input
                  id="yotei-dai2ki"
                  inputMode="numeric"
                  placeholder="0"
                  value={yotei.dai2ki ? String(yotei.dai2ki) : ""}
                  disabled={!data || data.yoteiFailed || busy}
                  onChange={(e) => editYotei("dai2ki", e.target.value)}
                  onBlur={() => void persistYotei()}
                />
              </div>
            </div>
            <p className="text-xs text-muted-foreground">
              通知された額 (減額の承認を受けた時は、承認後の額) を円で入力します。まだ納めていない分も含めます。
              {year}年分の値として保存し、申告書の「予定納税額」と「第 3 期分の税額」に入れます。
            </p>
            {incomePreview && (
              <p className="text-sm tabular-nums">
                申告納税額 {yenText(incomePreview.shinkoku_nouzei ?? 0)} − 予定納税額 {yenText(yoteiTotal)} →{" "}
                {incomePreview.kanpu_zeikin ? (
                  <b>還付される税金 {yenText(incomePreview.kanpu_zeikin)}</b>
                ) : (
                  <b>納める税金 {yenText(incomePreview.osameru_zeikin ?? 0)}</b>
                )}
              </p>
            )}
          </div>

          <div className="flex gap-2 flex-wrap">
            <Button onClick={handleGenerateShotoku} disabled={!canGenerateShotoku || busy}>
              <FileText className="h-4 w-4 mr-1" />
              所得税申告 XTX を生成
            </Button>
            {gen?.shotoku && (
              <>
                <Button variant="outline" onClick={() => downloadBlob(gen.shotoku!.name, gen.shotoku!.bytes)}>
                  <Download className="h-4 w-4 mr-1" />
                  XTX をダウンロード
                </Button>
                <Button variant="ghost" onClick={() => setPreview(preview === "shotoku" ? "none" : "shotoku")}>
                  {preview === "shotoku" ? <EyeOff className="h-4 w-4 mr-1" /> : <Eye className="h-4 w-4 mr-1" />}
                  XTXの中身
                </Button>
              </>
            )}
            {gen?.pdf && (
              <>
                <Button variant="outline" onClick={() => downloadBlob(gen.pdf!.name, gen.pdf!.bytes)}>
                  <Download className="h-4 w-4 mr-1" />
                  確認用PDF
                </Button>
                <Button variant="ghost" onClick={() => setPreview(preview === "pdf" ? "none" : "pdf")}>
                  {preview === "pdf" ? <EyeOff className="h-4 w-4 mr-1" /> : <Eye className="h-4 w-4 mr-1" />}
                  PDFを画面で見る
                </Button>
              </>
            )}
          </div>
          {gen?.shotoku && (
            <p className="text-xs text-muted-foreground font-mono">
              {gen.shotoku.name}
              {gen.pdf && ` / ${gen.pdf.name}`}
            </p>
          )}
          {gen?.shotokuWarnings && gen.shotokuWarnings.length > 0 && (
            <div className="rounded-md border border-yellow-200 bg-yellow-50 p-3 text-sm text-yellow-800 space-y-1">
              <p className="font-medium">このまま e-Tax に読み込むと、指摘されそうな点</p>
              <ul className="list-disc pl-5 space-y-1 text-xs">
                {gen.shotokuWarnings.map((text) => (
                  <li key={text}>{text}</li>
                ))}
              </ul>
            </div>
          )}

          {/* 純損失の繰戻し還付請求書 (確定申告とは別の手続きのファイル)。繰り戻す額を入れた年だけ */}
          {carryback > 0 && (
            <div className="rounded-md border p-3 space-y-2">
              <p className="text-sm font-medium">
                純損失の繰戻し還付請求書{" "}
                <span className="font-normal text-muted-foreground">(確定申告とは別のファイル。同じ期限までに出します)</span>
              </p>
              {claimData ? (
                <>
                  <p className="text-sm tabular-nums">
                    {year}年分の純損失 {yenText(claimData.netLoss)} のうち {yenText(claimData.claim.used)} を、{year - 1}
                    年分に繰り戻す → <b>還付請求金額 {yenText(claimData.claim.refund)}</b>
                  </p>
                  <dl className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-0.5 text-xs text-muted-foreground tabular-nums max-w-xl">
                    <dt>⑦ {year - 1}年分の課税される所得金額</dt>
                    <dd className="text-right">{yenText(claimData.claim.prevTaxable)}</dd>
                    <dt>⑬ ⑦ に対する税額 (百円未満切捨て)</dt>
                    <dd className="text-right">{yenText(claimData.claim.prevTaxTotal)}</dd>
                    <dt>⑭ {year - 1}年分の、源泉徴収税額を差し引く前の所得税額</dt>
                    <dd className="text-right">{yenText(claimData.claim.prevTaxBeforeWithholding)}</dd>
                    <dt>⑮ 繰戻し後の課税される所得金額 (千円未満切捨て)</dt>
                    <dd className="text-right">{yenText(claimData.claim.afterTaxable)}</dd>
                    <dt>㉑ ⑮ に対する税額 (百円未満切捨て)</dt>
                    <dd className="text-right">{yenText(claimData.claim.afterTaxTotal)}</dd>
                    <dt>㉒ 還付金額 (⑬ − ㉑ と ⑭ の少ない方)</dt>
                    <dd className="text-right">{yenText(claimData.claim.refund)}</dd>
                  </dl>
                </>
              ) : (
                <p className="text-sm text-yellow-700">
                  {year - 1}年分の申告 (青色申告) が、このアプリにありません。繰戻し還付請求書は、e-Tax の画面か書面で作ってください。
                </p>
              )}
              {claimProblems.map((text) => (
                <p key={text} className="text-xs text-yellow-700">
                  {text}
                </p>
              ))}
              <div className="flex gap-2 flex-wrap">
                <Button variant="outline" onClick={handleGenerateClaim} disabled={!canGenerateClaim || busy}>
                  <FileText className="h-4 w-4 mr-1" />
                  繰戻し還付請求書を作る
                </Button>
                {gen?.claim && (
                  <>
                    <Button variant="outline" onClick={() => downloadBlob(gen.claim!.name, gen.claim!.bytes)}>
                      <Download className="h-4 w-4 mr-1" />
                      請求書をダウンロード
                    </Button>
                    <Button variant="ghost" onClick={() => setPreview(preview === "claim" ? "none" : "claim")}>
                      {preview === "claim" ? <EyeOff className="h-4 w-4 mr-1" /> : <Eye className="h-4 w-4 mr-1" />}
                      請求書の中身
                    </Button>
                  </>
                )}
              </div>
              {gen?.claim && <p className="text-xs text-muted-foreground font-mono">{gen.claim.name}</p>}
              {gen?.claimNotes && gen.claimNotes.length > 0 && (
                <ul className="list-disc pl-5 space-y-1 text-xs text-muted-foreground">
                  {gen.claimNotes.map((text) => (
                    <li key={text}>{text}</li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </CardContent>
      </Card>

      {/* ステップ3: 消費税申告XTX生成 (課税事業者のみ) */}
      <Card>
        <CardHeader>
          <CardTitle className="text-base">② 消費税申告 XTX 生成 (該当者のみ)</CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          {!data ? (
            <p className="text-sm text-muted-foreground">{year}年分を読み込んでいます…</p>
          ) : !shohi ? (
            <p className="text-sm text-yellow-700">消費税の計算を読み込めませんでした。</p>
          ) : (
            <ShohiSummary year={year} shohi={shohi} />
          )}

          <div className="flex gap-2 flex-wrap">
            <Button
              onClick={handleGenerateShohi}
              disabled={!canGenerateShohi || busy}
              variant={canGenerateShohi ? "default" : "ghost"}
            >
              <FileText className="h-4 w-4 mr-1" />
              消費税申告 XTX を生成
            </Button>
            <Link href="/consumption-tax/">
              <Button variant="outline">
                <ArrowRight className="h-4 w-4 mr-1" />
                消費税ページ
              </Button>
            </Link>
            {gen?.shohi && (
              <>
                <Button variant="outline" onClick={() => downloadBlob(gen.shohi!.name, gen.shohi!.bytes)}>
                  <Download className="h-4 w-4 mr-1" />
                  ダウンロード
                </Button>
                <Button variant="ghost" onClick={() => setPreview(preview === "shohi" ? "none" : "shohi")}>
                  {preview === "shohi" ? <EyeOff className="h-4 w-4 mr-1" /> : <Eye className="h-4 w-4 mr-1" />}
                  XTXの中身
                </Button>
              </>
            )}
          </div>
          {gen?.shohi && <p className="text-xs text-muted-foreground font-mono">{gen.shohi.name}</p>}
        </CardContent>
      </Card>

      {/* プレビューパネル (XTX/PDFの中身を画面で確認) */}
      {preview !== "none" && gen && (
        <Card>
          <CardHeader>
            <CardTitle className="text-base flex items-center justify-between">
              <span>
                {preview === "shotoku" && "所得税申告 XTX の中身"}
                {preview === "shohi" && "消費税申告 XTX の中身"}
                {preview === "claim" && "繰戻し還付請求書 XTX の中身"}
                {preview === "pdf" && "確認用 PDF プレビュー"}
              </span>
              <Button variant="ghost" size="sm" onClick={() => setPreview("none")}>
                <EyeOff className="h-4 w-4 mr-1" />
                閉じる
              </Button>
            </CardTitle>
          </CardHeader>
          <CardContent>
            {preview === "shotoku" && gen.shotoku && (
              <pre className="text-xs font-mono bg-muted/50 border rounded-md p-3 max-h-[60vh] overflow-auto whitespace-pre-wrap break-all">
                {gen.shotoku.xml}
              </pre>
            )}
            {preview === "shohi" && gen.shohi && (
              <pre className="text-xs font-mono bg-muted/50 border rounded-md p-3 max-h-[60vh] overflow-auto whitespace-pre-wrap break-all">
                {gen.shohi.xml}
              </pre>
            )}
            {preview === "claim" && gen.claim && (
              <pre className="text-xs font-mono bg-muted/50 border rounded-md p-3 max-h-[60vh] overflow-auto whitespace-pre-wrap break-all">
                {gen.claim.xml}
              </pre>
            )}
            {preview === "pdf" && gen.pdf && (
              <iframe src={gen.pdf.url} className="w-full h-[70vh] border rounded-md bg-white" title="確認用PDF" />
            )}
            <p className="text-xs text-muted-foreground mt-2">
              ※ アップロード前に中身を目視確認できます。誤りがあれば設定や計算値を直して再生成してください。
            </p>
          </CardContent>
        </Card>
      )}

      {/* ステップ4: 内容確認 → 本送信 */}
      <Card>
        <CardHeader>
          <CardTitle className="text-base">③ 内容確認 → 本送信</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="rounded-md border border-blue-200 bg-blue-50 p-3 text-sm text-blue-900 space-y-2">
            <p className="font-medium">📋 先に「内容確認」で、e-Tax が読み込めるかを確かめる</p>
            <ol className="list-decimal pl-5 space-y-1 text-xs">
              <li>
                <a
                  className="underline"
                  href="https://login.e-tax.nta.go.jp/login/reception/loginIndividual"
                  target="_blank"
                  rel="noreferrer"
                >
                  e-Tax マイページ
                </a>
                にログイン (マイナンバーカード + iPhone のマイナポータルアプリ)
              </li>
              <li>
                マイページ下部「その他機能」→「<b>作成した申告・申請データ(拡張子「.xtx」)の表示</b>」
              </li>
              <li>上で生成した XTX をアップロード →「次へ」→「全選択」→「帳票表示」</li>
              <li>PDF をダウンロードし、各帳票の数値・氏名が正しいか確認</li>
            </ol>
          </div>

          <div className="rounded-md border p-3 text-sm space-y-2">
            <p className="font-medium">🚀 本送信 (Mac ユーザーの現実解)</p>
            <p className="text-xs text-muted-foreground">
              e-Tax マイページの「内容確認」はスキーマ検証とPDF表示のみで、送信はできません。
              Mac から確定申告を実送信するには以下のどちらか。
            </p>
            <ul className="text-xs space-y-1 list-disc pl-5">
              <li>
                <b>確定申告書等作成コーナー</b>
                (keisan.nta.go.jp) でブラウザから新規入力 → そのまま送信。
                kaikei の確認用PDFと同じ数値を手動転記。Mac/マイナンバーカードで完結
              </li>
              <li>
                <b>e-Taxソフト(ダウンロード版)</b> は <b>Windows専用</b>。
                Mac では Parallels/CrossOver 等で Windows を起動する必要あり
              </li>
              <li>
                kaikei の XTX を直接読み込んで送信できる Mac ネイティブ手段は
                <b>現時点で無し</b>（国税庁側の制約）
              </li>
            </ul>
          </div>

          <div className="flex gap-2 flex-wrap">
            <Button onClick={openEtaxWeb}>
              <ExternalLink className="h-4 w-4 mr-1" />
              e-Tax マイページを開く (内容確認)
            </Button>
            <Button
              variant="outline"
              onClick={async () => {
                const url = "https://www.keisan.nta.go.jp/kyoutu/ky/sm/top#bsctrl";
                try {
                  const { open } = await import("@tauri-apps/plugin-shell");
                  await open(url);
                } catch {
                  window.open(url, "_blank");
                }
              }}
            >
              <ExternalLink className="h-4 w-4 mr-1" />
              作成コーナーを開く (本送信)
            </Button>
            {taxReturn && taxReturn.status !== "submitted" && (
              <Button variant="outline" onClick={markSubmitted}>
                <ArrowRight className="h-4 w-4 mr-1" />
                送信完了を記録
              </Button>
            )}
          </div>

          {taxReturn?.status === "submitted" && (
            <div className="rounded-md border px-4 py-3 bg-green-50 border-green-200 text-green-800 flex items-start gap-2">
              <CheckCircle2 className="h-4 w-4 mt-0.5" />
              <div className="text-sm">
                <p className="font-medium">提出済み</p>
                <p className="text-xs mt-0.5">
                  送信ID: {taxReturn.etax_submission_id}
                  {taxReturn.etax_submitted_at && ` / ${new Date(taxReturn.etax_submitted_at).toLocaleString("ja-JP")}`}
                </p>
              </div>
            </div>
          )}
        </CardContent>
      </Card>

      <Separator />

      <div className="rounded-md bg-muted/50 border p-4 text-xs space-y-1 text-muted-foreground">
        <p className="font-medium text-foreground">⚠️ このファイルについて、確かめてあること・いないこと</p>
        <p>
          XTX は、国税庁が公開している e-Tax 仕様書の XML スキーマ (確定申告書 KOA020 v23.0 = 令和7年分・第一表〜第四表 / 青色申告決算書
          KOA210 v11.0 / 国庫補助金等の明細書 KOB210 v3.0 / 譲渡所得の内訳書【総合譲渡用】 KOC020 v8.0 /
          繰戻し還付請求書 KOZ090 v7.0 / 消費税の申告書 SHA010 v10.0・SHA020 v9.0 / 付表 1-3・2-3・4-3・5-3・6)
          に合う形で作っています。アプリの側で確かめているのは「スキーマに合っていること」までです。
        </p>
        <p>
          e-Tax が実際に読み込めるか・帳票どうしの金額の照合に通るかは、上の「内容確認」で読み込んで確かめてください。
          令和7年分以外の年分でも同じ様式で作るので、年分に合った様式かどうかも「内容確認」の表示で確かめてください。
        </p>
        <p>
          マイナンバー (本人・配偶者・親族) は、ファイルに入っていません。還付金の受取口座は、納税者情報に登録してある時に、
          税金が戻る申告書・請求書にだけ入れます。住宅借入金等特別控除額の計算明細書は入りません
          (当てはまる年は、ファイルを作った時に案内します)。未署名なので、署名と送信は e-Tax の側で行います。
        </p>
      </div>
    </div>
  );
}

/** 消費税の申告の、課税方式と税額の見込み */
function ShohiSummary({ year, shohi }: { year: number; shohi: ShohiState }) {
  const { choice, result } = shohi;

  if (choice.type === null) {
    return (
      <p className="text-sm text-yellow-700">
        {year}年分の課税方式を、まだ選んでいません。消費税ページで選ぶと、ここに税額が出ます。
      </p>
    );
  }
  if (choice.type === "exempt" || !result) {
    return <p className="text-sm text-muted-foreground">免税事業者として設定されています (消費税の申告は不要)。</p>;
  }
  if (result.unavailable) {
    return (
      <p className="text-sm text-yellow-700">
        {year}年分は「{result.methodName}」を使えません。消費税ページで課税方式を選び直してください。
      </p>
    );
  }
  if (result.method === "special" && specialRuleFor(year)?.name !== "2割特例") {
    return (
      <p className="text-sm text-yellow-700">
        ⚠️ {result.methodName}の申告書は、e-Tax の様式 (XML スキーマ) がまだ公開されていないので作れません。税額は消費税ページで確かめ、申告は国税庁「確定申告書等作成コーナー」を利用してください。
      </p>
    );
  }
  const interim = result.interimNational > 0 || result.interimLocal > 0;

  const rows: Array<[string, string, string?]> = [
    ["課税標準額", yenText(result.taxBase.total)],
    ["消費税額 (国税)", yenText(result.salesTax.total)],
    ["控除対象仕入税額", yenText(result.credit.total), result.creditBasis ?? undefined],
    ...(result.badDebtTax.total > 0
      ? ([["貸倒れに係る税額", yenText(result.badDebtTax.total)]] as Array<[string, string, string?]>)
      : []),
    result.nationalRefund > 0
      ? ["控除不足還付税額 (国税)", yenText(result.nationalRefund)]
      : ["差引税額 (国税)", yenText(result.nationalDue)],
    result.localRefund > 0
      ? ["地方消費税の還付額", yenText(result.localRefund)]
      : ["地方消費税の納税額", yenText(result.localDue)],
    ...(interim
      ? ([
          ["中間納付税額", yenText(result.interimNational), `地方消費税 ${yenText(result.interimLocal)}`],
        ] as Array<[string, string, string?]>)
      : []),
    result.total < 0
      ? ["合計 (還付)", yenText(-result.total), interim ? "中間納付を差し引いた後" : undefined]
      : ["合計 (納付)", yenText(result.total), interim ? "中間納付を差し引いた後" : undefined],
  ];

  return (
    <div className="space-y-2">
      <p className="text-sm">
        課税方式: <b>{result.methodName}</b>
        {choice.source === "carried" && choice.carriedFrom !== undefined && (
          <span className="text-xs text-muted-foreground"> ({choice.carriedFrom}年分の選択を引き継いでいます)</span>
        )}
      </p>
      <dl className="grid grid-cols-[auto_auto_1fr] gap-x-4 gap-y-1 text-sm max-w-xl">
        {rows.map(([label, amount, note], i) => (
          <div key={label} className="contents">
            <dt className={i === rows.length - 1 ? "font-medium" : "text-muted-foreground"}>{label}</dt>
            <dd className={`text-right tabular-nums ${i === rows.length - 1 ? "font-medium" : ""}`}>{amount}</dd>
            <dd className="text-xs text-muted-foreground self-center">{note ?? ""}</dd>
          </div>
        ))}
      </dl>
      {shohi.warnings.length > 0 && (
        <ul className="list-disc pl-5 space-y-1 text-xs text-yellow-700">
          {shohi.warnings.map((text) => (
            <li key={text}>{text}</li>
          ))}
        </ul>
      )}
      <p className="text-xs text-muted-foreground">
        金額は、消費税ページと同じ集計・同じ計算です (課税方式・事業区分・中間納付額は消費税ページで変えます)。
        {result.method === "standard"
          ? "申告書 (一般用) に付表 1-3・付表 2-3 を付けます。"
          : result.method === "simplified"
            ? "申告書 (簡易課税用) に付表 4-3・付表 5-3 を付けます (2 種類以上の事業がある時は、事業区分ごとの計算も)。"
            : "申告書 (一般用) に付表 6 を付け、控除税額の計算方法を「2 割特例」にします。"}
        貸倒れに係る税額は入ります。売上の返品・値引きは、売上から差し引いた額で書いています (返還等対価の欄は使いません)。
        貸倒れにした売掛金の回収 (貸倒回収)・個別対応方式は入っていません。
      </p>
    </div>
  );
}
