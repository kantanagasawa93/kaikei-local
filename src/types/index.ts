export interface Receipt {
  id: string;
  user_id: string;
  image_url: string;
  ocr_text: string | null;
  vendor_name: string | null;
  amount: number | null;
  date: string | null;
  account_code: string | null;
  account_name: string | null;
  status: "pending" | "processed" | "confirmed";
  created_at: string;
}

export interface Journal {
  id: string;
  user_id: string;
  date: string;
  description: string;
  receipt_id: string | null;
  created_at: string;
  lines?: JournalLine[];
  /** Round 21 ⓒ: 仕訳に付けるタグ。JSON 配列文字列として永続化 (例: '["経費精算済"]')。 */
  tags?: string | null;
}

export interface JournalLine {
  id: string;
  journal_id: string;
  account_code: string;
  account_name: string;
  debit_amount: number;
  credit_amount: number;
  tax_code: string | null;
  tax_amount: number;
  partner_id: string | null;
  item_id: string | null;
  department_id: string | null;
  memo: string | null;
}

export interface TaxClass {
  code: string;
  name: string;
  rate: number;
  kind: "taxable_sales" | "taxable_purchase" | "export" | "exempt" | "non_taxable" | "out_of_scope";
  reduced: boolean;
  sort_order: number;
  /**
   * インボイス (適格請求書) の無い課税仕入 (免税事業者などからの仕入)。控除できるのは経過措置の割合だけ
   * (2026-09 までは 80%・2026-10 から 70%…。consumption-tax.ts noInvoiceCreditPercent)
   */
  no_invoice?: boolean;
  /**
   * 貸倒れ (課税売上の売掛金などが回収できなくなった)。貸倒金の行に付ける。売上にも仕入にも数えず、
   * 消費税の申告書 ⑥「貸倒れに係る税額」として差し引く (consumption-tax.ts。migration v20)
   */
  bad_debt?: boolean;
}

export interface Partner {
  id: string;
  user_id: string;
  name: string;
  name_kana: string | null;
  registered_number: string | null;
  is_customer: boolean;
  is_vendor: boolean;
  email: string | null;
  phone: string | null;
  /** Round 28: 郵便番号 (migration v11 で追加) */
  postal_code: string | null;
  address: string | null;
  default_account_code: string | null;
  /**
   * 既定科目の出所 (migration v16)。"user" = 利用者が決めた / "auto" = v0.3.6 以前の
   * 自動学習が当て推量で保存したもの (科目の候補には使わない)。
   */
  default_account_source?: string | null;
  notes: string | null;
  created_at: string;
}

export interface Item {
  id: string;
  user_id: string;
  name: string;
  shortcut1: string | null;
  shortcut2: string | null;
  created_at: string;
}

export interface Department {
  id: string;
  user_id: string;
  name: string;
  parent_id: string | null;
  created_at: string;
}

export interface MemoTag {
  id: string;
  user_id: string;
  name: string;
  created_at: string;
}

export interface BizAllocation {
  id: string;
  user_id: string;
  account_code: string;
  account_name: string;
  item_id: string | null;
  business_ratio: number;
  fiscal_year: number;
  last_calculated_at: string | null;
  generated_journal_id: string | null;
  /** 科目の中で、摘要にこの文字を含む分だけを按分する (空なら科目の全部) */
  match_text?: string | null;
  created_at: string;
}

export interface FixedAsset {
  id: string;
  user_id: string;
  name: string;
  asset_account_code: string;
  acquisition_date: string;
  acquisition_cost: number;
  useful_life_years: number | null;
  depreciation_method: "straight_line" | "declining_balance" | "none";
  business_ratio: number;
  residual_value: number;
  status: "active" | "disposed" | "sold";
  disposed_at: string | null;
  notes: string | null;
  created_at: string;
  /**
   * 国庫補助金等のうち、総収入金額に算入しない額 (所得税法 42 条。migration v18)。
   * 取得価額からこの額を差し引いた額を基に償却する
   */
  subsidy_amount?: number | null;
  /** 補助金の名称 (例: クリーンエネルギー自動車導入促進補助金) */
  subsidy_name?: string | null;
  /** 補助金を交付した者の名称 */
  subsidy_grantor?: string | null;
  /** 補助金の交付を受けた日 (YYYY-MM-DD) */
  subsidy_received_on?: string | null;
  /** 買った時の仕訳 (消費税の計算で、事業で使う割合の分だけを課税仕入に数える) */
  purchase_journal_id?: string | null;
  /** 手放し方 (migration v19): sale 売却 / trade_in 下取り / scrap 廃車・除却。持っている間は null */
  disposal_kind?: "sale" | "trade_in" | "scrap" | "return" | null;
  /** 売った額・下取りの額 (税込) */
  disposal_price?: number | null;
  /** 手放した時の仕訳 */
  disposal_journal_id?: string | null;
  /** 売るためにかかった費用 (譲渡費用。仲介手数料・名義変更の代行料・陸送費など。税込・全体。migration v20) */
  disposal_cost?: number | null;
  /**
   * 家事で使っていた割合の分も譲渡所得に入れる (0/1。migration v20)。
   * 通勤・買い物など生活に通常必要な範囲で使っていた分は非課税なので 0 のまま。レジャーなどにも使っていた時だけ 1
   */
  disposal_private_taxable?: number | boolean | null;
  /** 売った相手・下取りに出した店の名前 (譲渡所得の内訳書の「譲渡先」。migration v20) */
  disposal_buyer?: string | null;
  /**
   * 償却のしかたの特例 (migration v19): null = 定額法 /
   * lump_sum = 一括償却資産 (20 万円未満を 3 年で均等) / small_business = 少額減価償却資産の特例 (取得した年に全額)
   */
  expense_rule?: "lump_sum" | "small_business" | null;
  /** 国庫補助金等を交付した者の区分: 1 国 / 2 地方公共団体 / 3 その他 */
  subsidy_grantor_kind?: 1 | 2 | 3 | null;
  /** 国庫補助金等の返還を要しないことが確定した日 (YYYY-MM-DD) */
  subsidy_fixed_on?: string | null;
}

export interface FixedAssetDepreciation {
  id: string;
  fixed_asset_id: string;
  fiscal_year: number;
  depreciation_amount: number;
  book_value_after: number;
  posted_journal_id: string | null;
  created_at: string;
}

export interface IssuerSettings {
  id: string;
  business_name: string | null;
  owner_name: string | null;
  postal_code: string | null;
  address: string | null;
  phone: string | null;
  email: string | null;
  registered_number: string | null;
  bank_info: string | null;
  seal_image_url: string | null;
  default_payment_terms_days: number;
  default_notes: string | null;
  updated_at: string;
}

export interface Invoice {
  id: string;
  /** Round 31: 発行書類の種別。receipt = 領収書 (subject を但し書きとして扱う) */
  doc_type: "invoice" | "receipt";
  invoice_number: string;
  issue_date: string;
  due_date: string | null;
  partner_id: string | null;
  partner_name: string;
  partner_address: string | null;
  subject: string | null;
  /** tax_inclusive=0: 税抜合計 / tax_inclusive=1: 税込合計 (明細金額をそのまま合算) */
  subtotal: number;
  tax_amount: number;
  /** Round 32: 1 なら明細の単価・金額を税込として扱う (消費税は内税で逆算) */
  tax_inclusive: number;
  /** Round 28: 源泉徴収税 (個人事業主の報酬 10.21% 等)。total_amount から差し引かれる。 */
  withholding_tax: number;
  /** Round 32: 'deduct'=請求額から差し引く / 'note'=請求額に含めず参考表示のみ */
  withholding_mode: "deduct" | "note";
  /** 請求金額。deduct: 税込合計 − 源泉徴収 / note: 税込合計 */
  total_amount: number;
  status: "draft" | "sent" | "paid" | "cancelled";
  sent_at: string | null;
  paid_at: string | null;
  notes: string | null;
  journal_id: string | null;
  created_at: string;
  updated_at: string;
}

export interface InvoiceItem {
  id: string;
  invoice_id: string;
  sort_order: number;
  description: string;
  quantity: number;
  unit: string | null;
  unit_price: number;
  amount: number;
  tax_code: string | null;
  tax_amount: number;
}

export interface AutoRule {
  id: string;
  user_id: string;
  bank_account_id: string | null;
  is_income: boolean | null;
  match_text: string;
  match_type: "contains" | "starts" | "equals" | "regex";
  amount_min: number | null;
  amount_max: number | null;
  priority: number;
  action_type: "suggest_journal" | "suggest_transfer" | "ignore";
  account_code: string | null;
  account_name: string | null;
  tax_code: string | null;
  partner_id: string | null;
  applied_count: number;
  accepted_count: number;
  is_enabled: boolean;
  created_at: string;
}

export interface Account {
  code: string;
  name: string;
  category: "asset" | "liability" | "equity" | "revenue" | "expense";
  name_en: string;
  is_default: boolean;
}

/**
 * Round 8 ㊕: 品目+価格付き形式 (新). API server の SYSTEM_PROMPT が
 * `[{name, price}]` で返すよう更新済み。古いライセンスキー用キャッシュ等で
 * `string` で返ってくるケースもあるので Union 型にしている。
 */
export type OcrItem = string | { name: string; price: number | null };

export interface OcrResult {
  raw_text: string;
  vendor_name: string | null;
  amount: number | null;
  date: string | null;
  suggested_account_code: string | null;
  suggested_account_name: string | null;
  /**
   * suggested_account_* の出所。"ai" = AI 読み取りが答えた科目 / "keyword" = 店名・品目名の辞書。
   * 無い (undefined) のは v0.3.6 以前に保存された読み取り結果で、その科目は
   * 「領収書の本文全体へのキーワード一致」なので信用しない。
   */
  suggested_account_source?: "ai" | "keyword" | null;
  /**
   * AI OCR が返す品目一覧。
   * 旧形式: ["コーヒー", "ノート"]  (Round 7 ㊐)
   * 新形式: [{ name: "コーヒー", price: 580 }, { name: "ノート", price: 220 }]
   *         (Round 8 ㊕ — 価格按分による正確な仕訳分割が可能に)
   */
  items?: OcrItem[];
  /**
   * Round 29: 通常 AI OCR が失敗した時に Vision OCR テキストから簡易抽出した
   * フォールバック結果なら "vision" がセットされる。確度低、要ユーザ確認の印。
   */
  fallback?: "vision";
}

// Phase 2: 口座・クレカ連携
export interface BankAccount {
  id: string;
  user_id: string;
  name: string;
  bank_name: string;
  account_type: "bank" | "credit_card";
  account_number_last4: string | null;
  balance: number;
  is_active: boolean;
  created_at: string;
}

export interface BankTransaction {
  id: string;
  bank_account_id: string;
  user_id: string;
  date: string;
  description: string;
  amount: number;
  balance_after: number | null;
  category: string | null;
  is_income: boolean;
  journal_id: string | null;
  status: "unmatched" | "matched" | "ignored";
  /** どの取り込み (bank_statement_imports) で入ったか。記録を残すようになる前に取り込んだ明細は null (migration v21) */
  import_id?: string | null;
  created_at: string;
}

// Phase 4: 源泉徴収票
/**
 * どの所得の源泉徴収か (migration v17)。
 *   salary   = 給与所得の源泉徴収票。支払金額を給与の収入として申告書に足す
 *   business = 報酬・料金などの支払調書。売上は帳簿にあるので、源泉徴収税額だけを足す
 */
export type WithholdingIncomeKind = "salary" | "business" | "pension";

export interface WithholdingSlip {
  id: string;
  user_id: string;
  year: number;
  /** 古い DB から読んだ時は無いことがある (無ければ salary) */
  income_kind?: WithholdingIncomeKind | null;
  /** e-Tax「所得の内訳」の種目 (給料・賞与 / 原稿料 など)。空なら種類ごとの既定 */
  shumoku?: string | null;
  /** 公的年金等: 受け取る人が、その年の 12 月 31 日に 65 歳以上か (0/1。migration v18) */
  pension_over_65?: number | boolean | null;
  payer_name: string | null;
  /** 支払者の所在地 (または法人番号)。e-Tax の「所得の内訳」に要る */
  payer_address: string | null;
  payment_amount: number;
  withholding_tax: number;
  social_insurance: number;
  life_insurance_deduction: number;
  earthquake_insurance_deduction: number;
  housing_loan_deduction: number;
  dependents_count: number;
  image_url: string | null;
  ocr_text: string | null;
  created_at: string;
}

// Phase 5: 確定申告
export interface TaxReturn {
  id: string;
  user_id: string;
  year: number;
  return_type: "blue" | "white";
  status: "draft" | "calculated" | "submitted";
  revenue_total: number;
  expense_total: number;
  /** 事業の「売上 − 経費」(青色申告特別控除の前) */
  income_total: number;
  /** 給与の収入金額 (源泉徴収票の支払金額の合計)。migration v17 より前の行は無い */
  salary_revenue?: number | null;
  /** 給与所得 (給与所得控除の後) */
  salary_income?: number | null;
  /** 源泉徴収票に載っていない社会保険料 (国民年金・国民健康保険など)。social_insurance_deduction は合計 */
  extra_social_insurance?: number | null;
  /** 源泉徴収票を登録していない源泉徴収税額。withholding_total は合計 */
  extra_withholding?: number | null;
  /** 合計所得金額 (繰越損失を差し引く前。migration v18 より前の行は無い) */
  total_income?: number | null;
  /** その年に生じた純損失のうち、翌年以後に繰り越せる額 (青色申告) */
  net_loss?: number | null;
  /** 前年以前から繰り越した損失のうち、その年に差し引いた額 */
  loss_carryforward_used?: number | null;
  /** 繰越損失の内訳 (JSON: [{ year, available, used }]) */
  loss_carryforward_detail?: string | null;
  /** 住宅借入金等特別控除の額 (計算明細書の額。利用者が入れる) */
  housing_loan_credit_input?: number | null;
  /** 住宅借入金等特別控除のうち、実際に差し引いた額 (所得税額が上限) */
  housing_loan_credit?: number | null;
  /** 所得金額調整控除 (子ども・特別障害者等) の要件に当てはまるか (0/1) */
  income_adjustment_child?: number | boolean | null;
  /** 所得金額調整控除額 */
  income_adjustment?: number | null;
  /** 公的年金等の収入金額 / 雑所得 (公的年金等控除の後) */
  pension_revenue?: number | null;
  pension_income?: number | null;
  /** 総合課税の譲渡所得 (特別控除・長期の 2 分の 1 の後。migration v19) */
  transfer_income?: number | null;
  /** 総合課税の譲渡所得の内訳 (JSON。income-tax-return.ts TransferDetail[]) */
  transfer_detail?: string | null;
  /** 土地・建物の譲渡 (分離課税) の、利用者の選択と計算結果 (JSON。separate-transfer.ts SeparateDetail。migration v22) */
  separate_detail?: string | null;
  /** 分離課税の税額。income_tax はこれを含んだ額 (申告書の ㉜)、taxable_income は総合課税の分だけ */
  separate_tax?: number | null;
  /** 特定親族特別控除・障害者控除・寡婦控除/ひとり親控除・寄附金控除 (migration v20) */
  specific_relative_deduction?: number | null;
  disability_deduction?: number | null;
  single_parent_deduction?: number | null;
  donation_deduction?: number | null;
  /** 家族の情報と寄附金 (JSON。income-tax-return.ts DeductionDetail) */
  deduction_detail?: string | null;
  /** 純損失のうち、前の年に繰り戻して還付を受ける額 (翌年には繰り越さない) */
  loss_carryback?: number | null;
  basic_deduction: number;
  social_insurance_deduction: number;
  life_insurance_deduction: number;
  earthquake_insurance_deduction: number;
  spouse_deduction: number;
  dependents_deduction: number;
  medical_deduction: number;
  small_business_deduction: number;
  blue_special_deduction: number;
  taxable_income: number;
  income_tax: number;
  reconstruction_tax: number;
  withholding_total: number;
  tax_due: number;
  consumption_tax_amount: number;
  consumption_tax_type: "exempt" | "simplified" | "standard" | "invoice";
  my_number_encrypted: string | null;
  etax_submission_id: string | null;
  etax_submitted_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface TaxReturnExpense {
  id: string;
  tax_return_id: string;
  account_code: string;
  account_name: string;
  amount: number;
}
