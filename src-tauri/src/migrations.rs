// SQLite schema for kaikei desktop app
// ローカル1ユーザ向けのためRLSやauth参照は削除
// FK制約は接続URL (sqlite:kaikei.db?foreign_keys=true) で有効化する
pub const SCHEMA_SQL: &str = r#"

------------------------------------------------------------
-- 税区分マスタ
------------------------------------------------------------
CREATE TABLE IF NOT EXISTS tax_classes (
  code TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  rate REAL NOT NULL DEFAULT 0,
  kind TEXT NOT NULL CHECK (kind IN ('taxable_sales','taxable_purchase','export','exempt','non_taxable','out_of_scope')),
  reduced INTEGER NOT NULL DEFAULT 0,
  sort_order INTEGER NOT NULL DEFAULT 0
);

INSERT OR IGNORE INTO tax_classes (code, name, rate, kind, reduced, sort_order) VALUES
  ('OUT',   '対象外',           0, 'out_of_scope',     0, 10),
  ('NT',    '不課税',           0, 'non_taxable',      0, 20),
  ('EXM',   '非課税',           0, 'exempt',           0, 30),
  ('EXP',   '輸出免税',         0, 'export',           0, 40),
  ('S10',   '課税売上10%',     10, 'taxable_sales',    0, 50),
  ('S08R',  '課税売上8%(軽)',   8, 'taxable_sales',    1, 60),
  ('S08',   '課税売上8%',       8, 'taxable_sales',    0, 70),
  ('P10',   '課対仕入10%',     10, 'taxable_purchase', 0, 80),
  ('P08R',  '課対仕入8%(軽)',   8, 'taxable_purchase', 1, 90),
  ('P08',   '課対仕入8%',       8, 'taxable_purchase', 0,100);

------------------------------------------------------------
-- 勘定科目マスタ（ユーザ追加・編集可能）
------------------------------------------------------------
CREATE TABLE IF NOT EXISTS accounts (
  code TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  category TEXT CHECK (category IN ('asset','liability','equity','revenue','expense','other')),
  name_en TEXT,
  sub_category TEXT,
  parent_category TEXT,
  display_name TEXT,
  short_cut_1 TEXT,
  short_cut_2 TEXT,
  default_tax_code TEXT,
  is_default INTEGER DEFAULT 0,
  created_at TEXT DEFAULT (datetime('now'))
);

------------------------------------------------------------
-- 領収書
------------------------------------------------------------
CREATE TABLE IF NOT EXISTS receipts (
  id TEXT PRIMARY KEY,
  image_url TEXT NOT NULL,
  ocr_text TEXT,
  vendor_name TEXT,
  amount INTEGER,
  date TEXT,
  account_code TEXT,
  account_name TEXT,
  status TEXT DEFAULT 'pending' CHECK (status IN ('pending','processed','confirmed')),
  doc_type TEXT DEFAULT 'receipt' CHECK (doc_type IN ('receipt','invoice','other')),
  file_hash TEXT,
  tax_code TEXT REFERENCES tax_classes(code),
  partner_id TEXT,
  tax_amount INTEGER DEFAULT 0,
  registered INTEGER DEFAULT 0,
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_receipts_date ON receipts(date);
CREATE INDEX IF NOT EXISTS idx_receipts_hash ON receipts(file_hash);

------------------------------------------------------------
-- 仕訳
------------------------------------------------------------
CREATE TABLE IF NOT EXISTS journals (
  id TEXT PRIMARY KEY,
  date TEXT NOT NULL,
  description TEXT NOT NULL,
  receipt_id TEXT REFERENCES receipts(id) ON DELETE SET NULL,
  number TEXT,
  is_adjustment INTEGER DEFAULT 0,
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_journals_date ON journals(date);

CREATE TABLE IF NOT EXISTS journal_lines (
  id TEXT PRIMARY KEY,
  journal_id TEXT NOT NULL REFERENCES journals(id) ON DELETE CASCADE,
  account_code TEXT NOT NULL,
  account_name TEXT NOT NULL,
  debit_amount INTEGER DEFAULT 0,
  credit_amount INTEGER DEFAULT 0,
  tax_code TEXT REFERENCES tax_classes(code),
  tax_amount INTEGER DEFAULT 0,
  partner_id TEXT,
  item_id TEXT,
  department_id TEXT,
  memo TEXT
);
CREATE INDEX IF NOT EXISTS idx_journal_lines_journal ON journal_lines(journal_id);

------------------------------------------------------------
-- 口座・明細
------------------------------------------------------------
CREATE TABLE IF NOT EXISTS bank_accounts (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  bank_name TEXT NOT NULL,
  account_type TEXT DEFAULT 'bank' CHECK (account_type IN ('bank','credit_card')),
  account_number_last4 TEXT,
  balance INTEGER DEFAULT 0,
  is_active INTEGER DEFAULT 1,
  created_at TEXT DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS bank_transactions (
  id TEXT PRIMARY KEY,
  bank_account_id TEXT NOT NULL REFERENCES bank_accounts(id) ON DELETE CASCADE,
  date TEXT NOT NULL,
  description TEXT NOT NULL,
  amount INTEGER NOT NULL,
  balance_after INTEGER,
  category TEXT,
  is_income INTEGER DEFAULT 0,
  journal_id TEXT REFERENCES journals(id) ON DELETE SET NULL,
  status TEXT DEFAULT 'unmatched' CHECK (status IN ('unmatched','matched','ignored')),
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_bank_tx_acc ON bank_transactions(bank_account_id, date);

------------------------------------------------------------
-- 源泉徴収票
------------------------------------------------------------
CREATE TABLE IF NOT EXISTS withholding_slips (
  id TEXT PRIMARY KEY,
  year INTEGER NOT NULL,
  payer_name TEXT,
  payer_address TEXT,
  payment_amount INTEGER DEFAULT 0,
  withholding_tax INTEGER DEFAULT 0,
  social_insurance INTEGER DEFAULT 0,
  life_insurance_deduction INTEGER DEFAULT 0,
  earthquake_insurance_deduction INTEGER DEFAULT 0,
  housing_loan_deduction INTEGER DEFAULT 0,
  dependents_count INTEGER DEFAULT 0,
  image_url TEXT,
  ocr_text TEXT,
  created_at TEXT DEFAULT (datetime('now'))
);

------------------------------------------------------------
-- 確定申告
------------------------------------------------------------
CREATE TABLE IF NOT EXISTS tax_returns (
  id TEXT PRIMARY KEY,
  year INTEGER NOT NULL,
  return_type TEXT DEFAULT 'blue' CHECK (return_type IN ('blue','white')),
  status TEXT DEFAULT 'draft' CHECK (status IN ('draft','calculated','submitted')),
  revenue_total INTEGER DEFAULT 0,
  expense_total INTEGER DEFAULT 0,
  income_total INTEGER DEFAULT 0,
  basic_deduction INTEGER DEFAULT 480000,
  social_insurance_deduction INTEGER DEFAULT 0,
  life_insurance_deduction INTEGER DEFAULT 0,
  earthquake_insurance_deduction INTEGER DEFAULT 0,
  spouse_deduction INTEGER DEFAULT 0,
  dependents_deduction INTEGER DEFAULT 0,
  medical_deduction INTEGER DEFAULT 0,
  small_business_deduction INTEGER DEFAULT 0,
  blue_special_deduction INTEGER DEFAULT 650000,
  taxable_income INTEGER DEFAULT 0,
  income_tax INTEGER DEFAULT 0,
  reconstruction_tax INTEGER DEFAULT 0,
  withholding_total INTEGER DEFAULT 0,
  tax_due INTEGER DEFAULT 0,
  consumption_tax_amount INTEGER DEFAULT 0,
  consumption_tax_type TEXT DEFAULT 'exempt' CHECK (consumption_tax_type IN ('exempt','simplified','standard','invoice')),
  my_number_encrypted TEXT,
  etax_submission_id TEXT,
  etax_submitted_at TEXT,
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS tax_return_expenses (
  id TEXT PRIMARY KEY,
  tax_return_id TEXT NOT NULL REFERENCES tax_returns(id) ON DELETE CASCADE,
  account_code TEXT NOT NULL,
  account_name TEXT NOT NULL,
  amount INTEGER DEFAULT 0
);

------------------------------------------------------------
-- 管理項目マスタ
------------------------------------------------------------
CREATE TABLE IF NOT EXISTS partners (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  name_kana TEXT,
  registered_number TEXT,
  is_customer INTEGER DEFAULT 1,
  is_vendor INTEGER DEFAULT 1,
  email TEXT,
  phone TEXT,
  address TEXT,
  default_account_code TEXT,
  notes TEXT,
  created_at TEXT DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS items (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  shortcut1 TEXT,
  shortcut2 TEXT,
  created_at TEXT DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS departments (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  parent_id TEXT REFERENCES departments(id) ON DELETE SET NULL,
  created_at TEXT DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS memo_tags (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  created_at TEXT DEFAULT (datetime('now'))
);

------------------------------------------------------------
-- 家事按分
------------------------------------------------------------
CREATE TABLE IF NOT EXISTS biz_allocations (
  id TEXT PRIMARY KEY,
  account_code TEXT NOT NULL,
  account_name TEXT NOT NULL,
  item_id TEXT,
  business_ratio INTEGER NOT NULL CHECK (business_ratio BETWEEN 0 AND 100),
  fiscal_year INTEGER NOT NULL,
  last_calculated_at TEXT,
  generated_journal_id TEXT REFERENCES journals(id) ON DELETE SET NULL,
  created_at TEXT DEFAULT (datetime('now'))
);

------------------------------------------------------------
-- 固定資産
------------------------------------------------------------
CREATE TABLE IF NOT EXISTS fixed_assets (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  asset_account_code TEXT NOT NULL,
  acquisition_date TEXT NOT NULL,
  acquisition_cost INTEGER NOT NULL,
  useful_life_years INTEGER,
  depreciation_method TEXT DEFAULT 'straight_line' CHECK (depreciation_method IN ('straight_line','declining_balance','none')),
  business_ratio INTEGER DEFAULT 100 CHECK (business_ratio BETWEEN 0 AND 100),
  residual_value INTEGER DEFAULT 0,
  status TEXT DEFAULT 'active' CHECK (status IN ('active','disposed','sold')),
  disposed_at TEXT,
  notes TEXT,
  created_at TEXT DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS fixed_asset_depreciations (
  id TEXT PRIMARY KEY,
  fixed_asset_id TEXT NOT NULL REFERENCES fixed_assets(id) ON DELETE CASCADE,
  fiscal_year INTEGER NOT NULL,
  depreciation_amount INTEGER NOT NULL,
  book_value_after INTEGER NOT NULL,
  posted_journal_id TEXT REFERENCES journals(id) ON DELETE SET NULL,
  created_at TEXT DEFAULT (datetime('now'))
);

------------------------------------------------------------
-- 自動登録ルール
------------------------------------------------------------
CREATE TABLE IF NOT EXISTS auto_rules (
  id TEXT PRIMARY KEY,
  bank_account_id TEXT REFERENCES bank_accounts(id) ON DELETE CASCADE,
  is_income INTEGER,
  match_text TEXT NOT NULL,
  match_type TEXT DEFAULT 'contains' CHECK (match_type IN ('contains','starts','equals','regex')),
  amount_min INTEGER,
  amount_max INTEGER,
  priority INTEGER DEFAULT 0,
  action_type TEXT DEFAULT 'suggest_journal' CHECK (action_type IN ('suggest_journal','suggest_transfer','ignore')),
  account_code TEXT,
  account_name TEXT,
  tax_code TEXT REFERENCES tax_classes(code),
  partner_id TEXT,
  applied_count INTEGER DEFAULT 0,
  accepted_count INTEGER DEFAULT 0,
  is_enabled INTEGER DEFAULT 1,
  created_at TEXT DEFAULT (datetime('now'))
);
"#;

// -----------------------------------------------------------------------------
// V2: 請求書機能
// -----------------------------------------------------------------------------
pub const SCHEMA_V2_SQL: &str = r#"
-- 発行者情報（シングルトン: id='singleton'）
CREATE TABLE IF NOT EXISTS issuer_settings (
  id TEXT PRIMARY KEY,
  business_name TEXT,
  owner_name TEXT,
  postal_code TEXT,
  address TEXT,
  phone TEXT,
  email TEXT,
  registered_number TEXT,      -- インボイス登録番号 T+13桁
  bank_info TEXT,              -- 振込先表記
  seal_image_url TEXT,         -- 印影画像
  default_payment_terms_days INTEGER DEFAULT 30,
  default_notes TEXT,          -- 請求書の固定文言
  updated_at TEXT DEFAULT (datetime('now'))
);

-- 請求書ヘッダ
CREATE TABLE IF NOT EXISTS invoices (
  id TEXT PRIMARY KEY,
  invoice_number TEXT NOT NULL,
  issue_date TEXT NOT NULL,
  due_date TEXT,
  partner_id TEXT REFERENCES partners(id) ON DELETE SET NULL,
  partner_name TEXT NOT NULL,
  partner_address TEXT,
  subject TEXT,                -- 件名
  subtotal INTEGER DEFAULT 0,
  tax_amount INTEGER DEFAULT 0,
  total_amount INTEGER DEFAULT 0,
  status TEXT DEFAULT 'draft' CHECK (status IN ('draft','sent','paid','cancelled')),
  sent_at TEXT,
  paid_at TEXT,
  notes TEXT,
  journal_id TEXT REFERENCES journals(id) ON DELETE SET NULL,
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_invoices_issue_date ON invoices(issue_date);
CREATE INDEX IF NOT EXISTS idx_invoices_status ON invoices(status);

-- 請求書明細
CREATE TABLE IF NOT EXISTS invoice_items (
  id TEXT PRIMARY KEY,
  invoice_id TEXT NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
  sort_order INTEGER DEFAULT 0,
  description TEXT NOT NULL,
  quantity REAL DEFAULT 1,
  unit TEXT,                   -- 例: 個 / 時間 / 式
  unit_price INTEGER DEFAULT 0,
  amount INTEGER DEFAULT 0,
  tax_code TEXT REFERENCES tax_classes(code),
  tax_amount INTEGER DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_invoice_items_invoice ON invoice_items(invoice_id);

-- 自動ルール適用履歴（正答率トラッキング用）
CREATE TABLE IF NOT EXISTS auto_rule_applications (
  id TEXT PRIMARY KEY,
  rule_id TEXT NOT NULL REFERENCES auto_rules(id) ON DELETE CASCADE,
  bank_transaction_id TEXT REFERENCES bank_transactions(id) ON DELETE CASCADE,
  accepted INTEGER,            -- NULL = 未確定, 1 = 採用, 0 = 却下
  applied_at TEXT DEFAULT (datetime('now'))
);

-- アプリ設定（KVストア）— id をキーとして使う
CREATE TABLE IF NOT EXISTS app_settings (
  id TEXT PRIMARY KEY,
  value TEXT,
  updated_at TEXT DEFAULT (datetime('now'))
);
"#;

/// v3: 写真自動取込 (photo inbox)
///
/// 仕組み:
/// - PhotoKit から取得した画像を `photo_inbox` に 1 行 = 1 写真として記録
/// - 各行は state ('candidate'|'receipt'|'not_receipt'|'imported'|'dismissed') を持つ
/// - Vision OCR の結果テキストと「これは領収書らしさ」のスコアも保持
/// - 取り込み済みになったら receipts テーブルに新規行を作って imported_receipt_id に紐づける
/// - source_asset_id (PHAsset の localIdentifier) で重複検出
pub const SCHEMA_V3_SQL: &str = r#"
CREATE TABLE IF NOT EXISTS photo_inbox (
  id TEXT PRIMARY KEY,
  source_asset_id TEXT NOT NULL UNIQUE,    -- PHAsset.localIdentifier
  taken_at TEXT NOT NULL,                  -- 撮影日時 ISO8601
  detected_at TEXT NOT NULL DEFAULT (datetime('now')),
  width INTEGER,
  height INTEGER,
  file_path TEXT,                          -- 保存先 (~/Library/Application Support/dev.kaikei.app/inbox/<id>.jpg)
  thumbnail_path TEXT,
  -- Vision OCR 結果
  ocr_text TEXT,
  receipt_score REAL,                      -- 0.0〜1.0 (1=確実に領収書)
  -- 状態
  state TEXT NOT NULL DEFAULT 'candidate'
    CHECK (state IN ('candidate','receipt','not_receipt','imported','dismissed')),
  imported_receipt_id TEXT REFERENCES receipts(id) ON DELETE SET NULL,
  imported_at TEXT,
  -- メタ
  notes TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_photo_inbox_state ON photo_inbox(state);
CREATE INDEX IF NOT EXISTS idx_photo_inbox_taken_at ON photo_inbox(taken_at);

-- スキャン履歴 (LaunchAgent / 手動どちらの実行も記録)
CREATE TABLE IF NOT EXISTS photo_scan_log (
  id TEXT PRIMARY KEY,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  trigger TEXT NOT NULL CHECK (trigger IN ('manual','schedule','launchagent')),
  scanned_count INTEGER DEFAULT 0,         -- スキャンした写真総数
  receipt_count INTEGER DEFAULT 0,         -- 領収書と判定された数
  imported_count INTEGER DEFAULT 0,        -- 自動仕訳まで進んだ数
  error TEXT
);
CREATE INDEX IF NOT EXISTS idx_photo_scan_log_started ON photo_scan_log(started_at);

-- Claude 送信ログ (透明性のため、どの画像を送ったか後で見られる)
CREATE TABLE IF NOT EXISTS ai_ocr_log (
  id TEXT PRIMARY KEY,
  inbox_id TEXT REFERENCES photo_inbox(id) ON DELETE CASCADE,
  receipt_id TEXT REFERENCES receipts(id) ON DELETE CASCADE,
  sent_at TEXT NOT NULL DEFAULT (datetime('now')),
  endpoint TEXT NOT NULL,                  -- 送信先 (例: api.kaikei-local.com/api/ocr)
  bytes_sent INTEGER,
  result_summary TEXT,                     -- vendor_name + amount だけ短縮
  error TEXT
);
CREATE INDEX IF NOT EXISTS idx_ai_ocr_log_sent_at ON ai_ocr_log(sent_at);
"#;

/// v4: 自動仕訳の精度向上
///
/// 1. photo_inbox.claude_result_json — Claude OCR 結果を JSON 文字列で完全保存
///    (UI から後で読み返したり、再仕訳のときに同じ結果を流用できる)
/// 2. photo_inbox.last_error — 直近の自動仕訳エラー (受信箱で表示・再試行に使う)
/// 3. photo_inbox.attempts — 試行回数 (5 回以上失敗で自動再試行をやめる等の制御に)
/// 4. state CHECK に 'receipt_failed' を追加 (SQLite は ALTER TABLE で
///    CHECK を変えられないので、新テーブル作成 → INSERT SELECT → DROP → RENAME)
pub const SCHEMA_V4_SQL: &str = r#"
CREATE TABLE photo_inbox_v4 (
  id TEXT PRIMARY KEY,
  source_asset_id TEXT NOT NULL UNIQUE,
  taken_at TEXT NOT NULL,
  detected_at TEXT NOT NULL DEFAULT (datetime('now')),
  width INTEGER,
  height INTEGER,
  file_path TEXT,
  thumbnail_path TEXT,
  ocr_text TEXT,
  receipt_score REAL,
  state TEXT NOT NULL DEFAULT 'candidate'
    CHECK (state IN ('candidate','receipt','not_receipt','imported','dismissed','receipt_failed')),
  imported_receipt_id TEXT REFERENCES receipts(id) ON DELETE SET NULL,
  imported_at TEXT,
  notes TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  -- v4 新規カラム
  claude_result_json TEXT,                  -- Claude OCR 全レスポンスを JSON 文字列で保存
  last_error TEXT,                          -- 直近の失敗理由
  attempts INTEGER NOT NULL DEFAULT 0       -- 自動仕訳試行回数
);

INSERT INTO photo_inbox_v4 (
  id, source_asset_id, taken_at, detected_at, width, height, file_path,
  thumbnail_path, ocr_text, receipt_score, state, imported_receipt_id,
  imported_at, notes, created_at
)
SELECT
  id, source_asset_id, taken_at, detected_at, width, height, file_path,
  thumbnail_path, ocr_text, receipt_score, state, imported_receipt_id,
  imported_at, notes, created_at
FROM photo_inbox;

DROP TABLE photo_inbox;
ALTER TABLE photo_inbox_v4 RENAME TO photo_inbox;

CREATE INDEX IF NOT EXISTS idx_photo_inbox_state ON photo_inbox(state);
CREATE INDEX IF NOT EXISTS idx_photo_inbox_taken_at ON photo_inbox(taken_at);
"#;

/// v7: classifier の signals[] (なぜ score=X になったか) を JSON で保存。
///
/// Round 13 ㉰: photo_inbox のカードで「receipt_score 0.85 がどこから来た?」
/// を tooltip で見せられるよう、scanNow が JSON 化して保存する。
/// SQLite ALTER TABLE ADD COLUMN は idempotent (デフォルト NULL) なので
/// テーブル再作成不要。
pub const SCHEMA_V7_SQL: &str = r#"
ALTER TABLE photo_inbox ADD COLUMN score_signals_json TEXT;
"#;

/// v6: 自動破棄ルール (Round 7 ㊑) の判定理由を保存するカラム追加。
///
/// Round 8 ㊗ 「透明性」のため、photo_inbox.auto_dismissed_reason に
/// 「どの過去パターンと類似 (similarity, matched_keywords, snippet) で
/// 自動 dismissed されたか」を JSON 文字列で保存する。受信箱「破棄」タブで
/// 該当行を表示する時にユーザに "なぜ消えたか" を説明できる。
///
/// SQLite は ALTER TABLE ADD COLUMN のみで列追加可能。値は default NULL。
/// CHECK 制約は触らないので Round 5 ㊈ と違ってテーブル再作成は不要。
pub const SCHEMA_V6_SQL: &str = r#"
ALTER TABLE photo_inbox ADD COLUMN auto_dismissed_reason TEXT;
"#;

/// v8: photo_inbox に last_viewed_at カラムを追加 (Round 21 ⓑ).
///
/// 受信箱で「ユーザがまだ open していない candidate」を粒立てして表示するため。
/// open するたびに NOW() に更新し、UI 側で last_viewed_at IS NULL or < created_at
/// の行に「未確認」バッジを出す。
///
/// SQLite ALTER TABLE ADD COLUMN は idempotent (NULL デフォルト)。テーブル
/// 再作成不要。
pub const SCHEMA_V8_SQL: &str = r#"
ALTER TABLE photo_inbox ADD COLUMN last_viewed_at TEXT;
"#;

/// v9: journals に tags JSON カラムを追加 (Round 21 ⓒ).
///
/// 仕訳に "経費精算済み"・"会議費"・"レビュー対象" などタグを付けて検索や
/// 集計のキーにする。tag_list は JSON 配列文字列で持つ (例: '["経費精算済"]')。
/// 検索は SQLite の LIKE %"タグ名"% で十分速い (n=数千程度想定)。
pub const SCHEMA_V9_SQL: &str = r#"
ALTER TABLE journals ADD COLUMN tags TEXT;
"#;

/// v10: 請求書に源泉徴収税のカラムを追加 (Round 28).
///
/// 個人事業主の報酬では 10.21% (100万円超の部分は 20.42%) を源泉徴収するのが
/// 一般的。発注書に「源泉徴収後の支払額」が書かれているケースが多く、
/// 請求書側でも 小計 + 消費税 − 源泉徴収 = 請求額 の式を保持しないと
/// 金額が食い違う。既存行はデフォルト 0 で影響なし。
pub const SCHEMA_V10_SQL: &str = r#"
ALTER TABLE invoices ADD COLUMN withholding_tax INTEGER DEFAULT 0;
"#;

/// v11: partners に郵便番号カラムを追加 (Round 28).
/// 取引先マスタの編集画面で郵便番号を保存できるように。
pub const SCHEMA_V11_SQL: &str = r#"
ALTER TABLE partners ADD COLUMN postal_code TEXT;
"#;

/// v5: v4 二重実行で残るゴミテーブルの掃除。
///
/// 経緯:
///   - v4 は CREATE TABLE photo_inbox_v4 → INSERT SELECT → DROP photo_inbox →
///     RENAME photo_inbox_v4 to photo_inbox という重い段取り
///   - 通常は 1 回しか走らないので問題ないが、Round 3 ⓐ で実装した auto-recovery
///     (sqlx checksum mismatch 時に `_sqlx_migrations` を消して再 load) が起きた
///     後に v4 が再実行されると、新規 photo_inbox_v4 を作って既存 photo_inbox の
///     v4 列 (claude_result_json/last_error/attempts) は SELECT に含まれず初期化
///     されてしまうリスクがある (= 失敗履歴と再利用可能な OCR 結果が消失)
///   - Round 5 ⓂG では「v4 を冪等化」ではなく、もう一段保険として「v5 で
///     ゴミテーブル掃除 + 通常運用上は no-op」のマイグレーションを足す。
///     恒久対策 (v4 の冪等化) は Round 6 以降で別 migration として実装予定
///
/// やること:
///   - photo_inbox_v4 が万一残っていれば DROP (auto-recovery 直後の異常状態の掃除)
///   - photo_inbox にインデックスを冪等に再宣言 (DROP+RENAME で消えるケースの保険)
///
/// 注意: SCHEMA_V4_SQL は決して書き換えない。書き換えると既存 user で
/// checksum mismatch が起き、毎回 auto-recovery が発動して逆に v4 二重実行を
/// 招く。v5 を新設するのが安全。
pub const SCHEMA_V5_SQL: &str = r#"
DROP TABLE IF EXISTS photo_inbox_v4;

-- インデックスは v4 の最後で IF NOT EXISTS 付きで作っているが、テーブル DROP
-- とともに消える可能性があるので念のため再宣言 (idempotent)
CREATE INDEX IF NOT EXISTS idx_photo_inbox_state ON photo_inbox(state);
CREATE INDEX IF NOT EXISTS idx_photo_inbox_taken_at ON photo_inbox(taken_at);
"#;


/// v12: invoices に doc_type カラムを追加 (Round 31: 領収書発行).
///
/// 請求書モジュールを「発行書類」として拡張し、領収書も同じテーブル・同じ
/// 編集画面で発行できるようにする。doc_type = 'invoice' (請求書) | 'receipt'
/// (領収書)。既存行はデフォルト 'invoice' で影響なし。
/// 領収書では due_date は使わず、subject を但し書きとして扱う。
pub const SCHEMA_V12_SQL: &str = r#"
ALTER TABLE invoices ADD COLUMN doc_type TEXT DEFAULT 'invoice';
"#;

/// v13: invoices に税込入力フラグと源泉徴収の扱いを追加 (Round 32).
///
/// - tax_inclusive: 1 なら明細の単価・金額を税込として扱う (消費税は内税で逆算)。
///   0 (デフォルト) は従来通り税抜入力 + 消費税を加算。
/// - withholding_mode: 'deduct' (デフォルト) は源泉徴収を請求額から差し引く従来動作。
///   'note' は請求額に含めず参考表示のみ (満額請求し、先方が源泉分を控除して振込む形)。
/// 既存行はデフォルト値で従来動作のまま。
pub const SCHEMA_V13_SQL: &str = r#"
ALTER TABLE invoices ADD COLUMN tax_inclusive INTEGER DEFAULT 0;
ALTER TABLE invoices ADD COLUMN withholding_mode TEXT DEFAULT 'deduct';
"#;

/// v14: photo_inbox に state_changed_at (判定が最後に変わった時刻) を追加 (Round 34).
///
/// 受信箱の自動整理 (30 日で破棄 → 90 日で物理削除) は、これまで写真の「撮影日」を
/// 基準にしていた。そのため
///   - しばらくぶりにスキャンして取り込まれた古い写真が、利用者が一度も見ないうちに
///     破棄され、同じ起動の数秒後に画像ごと物理削除される
///   - 手で破棄した写真も、撮影日が古ければ次の起動で即座に物理削除される
///     (「破棄タブから戻せます」と案内しているのに戻す猶予が無い)
/// という経路があった。基準を「その状態になってからの経過日数」に変えるため、
/// 状態が変わった時刻を持つ。
///
/// 更新はトリガで行う。photo_inbox.state を書き換える経路は画面・自動整理・
/// ヘッドレススキャナ (Rust) と多数あり、アプリ側で個別に設定すると入れ忘れが出る。
///
/// 既存行の初期値:
///   - 破棄 / 違う: 「いま」。いつ破棄されたか分からないので、物理削除までの
///     猶予 (90 日) をここから数え直す (早すぎる削除より、遅い削除の方が安全)
///   - それ以外: 取り込み時刻 (imported_at)、無ければ受信箱に入った時刻 (detected_at)
pub const SCHEMA_V14_SQL: &str = r#"
ALTER TABLE photo_inbox ADD COLUMN state_changed_at TEXT;

UPDATE photo_inbox
   SET state_changed_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
 WHERE state IN ('dismissed', 'not_receipt');

UPDATE photo_inbox
   SET state_changed_at = COALESCE(imported_at, detected_at)
 WHERE state_changed_at IS NULL;

CREATE TRIGGER IF NOT EXISTS trg_photo_inbox_state_changed
AFTER UPDATE OF state ON photo_inbox
FOR EACH ROW WHEN OLD.state IS NOT NEW.state
BEGIN
  UPDATE photo_inbox
     SET state_changed_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
   WHERE id = NEW.id;
END;

CREATE TRIGGER IF NOT EXISTS trg_photo_inbox_state_inserted
AFTER INSERT ON photo_inbox
FOR EACH ROW WHEN NEW.state_changed_at IS NULL
BEGIN
  UPDATE photo_inbox
     SET state_changed_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
   WHERE id = NEW.id;
END;
"#;

/// v15: photo_inbox.source_deleted_at — 取り込み済みの写真を「写真」ライブラリから削除した日時。
///
/// NULL = まだライブラリに残っている (または未確認)。
/// 取り込んだ写真はアプリ側 (inbox/) に画像を持っているので、元の写真を消しても領収書は残る。
/// 「どれを消したか」を記録しておかないと、削除の対象を毎回ライブラリに問い合わせることになり、
/// 件数の表示もできない。
pub const SCHEMA_V15_SQL: &str = r#"
ALTER TABLE photo_inbox ADD COLUMN source_deleted_at TEXT;
"#;

/// v16: partners.default_account_source — 取引先の既定科目を「誰が決めたか」。
///
///   'user' = 利用者が自分で選んだ (科目のまとめ直し画面など)
///   'auto' = v0.3.6 以前の自動学習が、キーワードの当て推量で保存したもの
///   NULL   = 既定科目なし
///
/// v0.3.6 までは、領収書を自動で仕訳にした時の科目 (キーワードの当て推量) を、そのまま
/// 取引先の既定科目として保存していた。既定科目は次回から最優先で使われるので、
/// 一度まちがった科目が付くと、同じ店の領収書がすべて同じ科目になっていた。
/// このバージョンまでに保存された既定科目は、画面から設定する手段が無かったので
/// すべて当て推量である → 'auto' の印を付け、科目の候補には使わないようにする。
/// 値そのものは消さない (取引先一覧で「自動で付いていた科目」として見られる)。
pub const SCHEMA_V16_SQL: &str = r#"
ALTER TABLE partners ADD COLUMN default_account_source TEXT;

UPDATE partners
   SET default_account_source = 'auto'
 WHERE default_account_code IS NOT NULL
   AND default_account_code <> '';
"#;

/// v17 (Round 37): 給与所得のある年の申告
///
/// withholding_slips.income_kind — どの所得の源泉徴収か:
///   'salary'   = 給与所得の源泉徴収票。支払金額は給与の収入として申告書に足す
///   'business' = 報酬・料金などの支払調書 (事業の売上から源泉徴収された分)。
///                売上は帳簿に入っているので、源泉徴収税額だけを申告書に足す
/// これまでの行は、画面が「源泉徴収票」だったので 'salary' にする (違う時は画面で直す)。
/// withholding_slips.shumoku — e-Tax の「所得の内訳」の種目 (給料・賞与 / 原稿料 など)。空なら種類ごとの既定
///
/// tax_returns:
///   salary_revenue / salary_income — 給与の収入金額 / 給与所得 (給与所得控除の後)
///   extra_social_insurance — 源泉徴収票に載っていない社会保険料 (国民年金・国民健康保険など)
///   extra_withholding      — 源泉徴収票を登録していない源泉徴収税額
/// これまでは「源泉徴収票があれば、その合計で画面の入力を置き換える」だったので、
/// 入力していた分 (= 保存された額 − その年の源泉徴収票の合計) を extra_* に移す。
pub const SCHEMA_V17_SQL: &str = r#"
ALTER TABLE withholding_slips ADD COLUMN income_kind TEXT NOT NULL DEFAULT 'salary'
  CHECK (income_kind IN ('salary', 'business'));
ALTER TABLE withholding_slips ADD COLUMN shumoku TEXT;

ALTER TABLE tax_returns ADD COLUMN salary_revenue INTEGER DEFAULT 0;
ALTER TABLE tax_returns ADD COLUMN salary_income INTEGER DEFAULT 0;
ALTER TABLE tax_returns ADD COLUMN extra_social_insurance INTEGER DEFAULT 0;
ALTER TABLE tax_returns ADD COLUMN extra_withholding INTEGER DEFAULT 0;

UPDATE tax_returns
   SET extra_social_insurance = MAX(0, COALESCE(social_insurance_deduction, 0) - COALESCE(
         (SELECT SUM(w.social_insurance) FROM withholding_slips w WHERE w.year = tax_returns.year), 0)),
       extra_withholding = MAX(0, COALESCE(withholding_total, 0) - COALESCE(
         (SELECT SUM(w.withholding_tax) FROM withholding_slips w WHERE w.year = tax_returns.year), 0));
"#;

/// v18 (Round 38): 固定資産の補助金・買った時の仕訳 / 公的年金等 / 純損失の繰越し・住宅借入金等特別控除・所得金額調整控除
///
/// fixed_assets:
///   subsidy_amount      — 国庫補助金等のうち、総収入金額に算入しない額 (所得税法 42 条)。
///                         取得価額からこの額を差し引いた額を基に償却する (補助金の分は経費にならない)
///   subsidy_name / subsidy_grantor / subsidy_received_on — 補助金の名称・交付した者・交付を受けた日
///                         (e-Tax の「国庫補助金等の総収入金額不算入に関する明細書」に書く)
///   purchase_journal_id — 買った時の仕訳。事業で使う割合が 100% でない資産は、消費税の計算で
///                         その割合の分だけを課税仕入に数える (仕訳と結び付いていないと区別できなかった)
///
/// withholding_slips: income_kind に 'pension' (公的年金等の源泉徴収票) を足す。
///   CHECK 制約は ALTER で変えられないので、表を作り直す (v4 の photo_inbox と同じ手順)。
///   pension_over_65 — 受け取る人が、その年の 12 月 31 日に 65 歳以上か (公的年金等控除の表が変わる)
///
/// tax_returns:
///   total_income              — 合計所得金額 (繰越損失を差し引く前。基礎控除・配偶者控除の判定に使う)
///   net_loss                  — その年に生じた純損失のうち、翌年以後に繰り越せる額 (青色申告)
///   loss_carryforward_used    — 前年以前から繰り越した損失のうち、その年に差し引いた額
///   loss_carryforward_detail  — 繰越損失の内訳 (JSON: [{ "year": 2024, "available": 300000, "used": 120000 }])
///   housing_loan_credit_input — 住宅借入金等特別控除の額 (計算明細書・源泉徴収票の控除可能額。利用者が入れる)
///   housing_loan_credit       — 実際に差し引いた額 (所得税額が上限)
///   income_adjustment_child   — 所得金額調整控除 (子ども・特別障害者等) の要件に当てはまるか (0/1)
///   income_adjustment         — 所得金額調整控除額
///   pension_revenue / pension_income — 公的年金等の収入金額 / 雑所得 (公的年金等控除の後)
pub const SCHEMA_V18_SQL: &str = r#"
ALTER TABLE fixed_assets ADD COLUMN subsidy_amount INTEGER DEFAULT 0;
ALTER TABLE fixed_assets ADD COLUMN subsidy_name TEXT;
ALTER TABLE fixed_assets ADD COLUMN subsidy_grantor TEXT;
ALTER TABLE fixed_assets ADD COLUMN subsidy_received_on TEXT;
ALTER TABLE fixed_assets ADD COLUMN purchase_journal_id TEXT REFERENCES journals(id) ON DELETE SET NULL;

CREATE TABLE withholding_slips_v18 (
  id TEXT PRIMARY KEY,
  year INTEGER NOT NULL,
  payer_name TEXT,
  payer_address TEXT,
  payment_amount INTEGER DEFAULT 0,
  withholding_tax INTEGER DEFAULT 0,
  social_insurance INTEGER DEFAULT 0,
  life_insurance_deduction INTEGER DEFAULT 0,
  earthquake_insurance_deduction INTEGER DEFAULT 0,
  housing_loan_deduction INTEGER DEFAULT 0,
  dependents_count INTEGER DEFAULT 0,
  image_url TEXT,
  ocr_text TEXT,
  created_at TEXT DEFAULT (datetime('now')),
  income_kind TEXT NOT NULL DEFAULT 'salary'
    CHECK (income_kind IN ('salary', 'business', 'pension')),
  shumoku TEXT,
  pension_over_65 INTEGER DEFAULT 0
);

INSERT INTO withholding_slips_v18 (
  id, year, payer_name, payer_address, payment_amount, withholding_tax, social_insurance,
  life_insurance_deduction, earthquake_insurance_deduction, housing_loan_deduction, dependents_count,
  image_url, ocr_text, created_at, income_kind, shumoku
)
SELECT
  id, year, payer_name, payer_address, payment_amount, withholding_tax, social_insurance,
  life_insurance_deduction, earthquake_insurance_deduction, housing_loan_deduction, dependents_count,
  image_url, ocr_text, created_at, income_kind, shumoku
FROM withholding_slips;

DROP TABLE withholding_slips;
ALTER TABLE withholding_slips_v18 RENAME TO withholding_slips;

ALTER TABLE tax_returns ADD COLUMN total_income INTEGER DEFAULT 0;
ALTER TABLE tax_returns ADD COLUMN net_loss INTEGER DEFAULT 0;
ALTER TABLE tax_returns ADD COLUMN loss_carryforward_used INTEGER DEFAULT 0;
ALTER TABLE tax_returns ADD COLUMN loss_carryforward_detail TEXT;
ALTER TABLE tax_returns ADD COLUMN housing_loan_credit_input INTEGER DEFAULT 0;
ALTER TABLE tax_returns ADD COLUMN housing_loan_credit INTEGER DEFAULT 0;
ALTER TABLE tax_returns ADD COLUMN income_adjustment_child INTEGER DEFAULT 0;
ALTER TABLE tax_returns ADD COLUMN income_adjustment INTEGER DEFAULT 0;
ALTER TABLE tax_returns ADD COLUMN pension_revenue INTEGER DEFAULT 0;
ALTER TABLE tax_returns ADD COLUMN pension_income INTEGER DEFAULT 0;

-- これまでに計算した年分の合計所得金額と、青色申告の純損失 (翌年以後に繰り越せる赤字) を、保存してある額から求める。
-- 青色申告特別控除は控除前の所得が上限 (古い版で満額のまま保存した行もあるので、ここでも上限を当てる)
UPDATE tax_returns SET
  total_income = MAX(0,
    income_total - MIN(MAX(0, blue_special_deduction), MAX(0, income_total)) + COALESCE(salary_income, 0)),
  net_loss = CASE WHEN return_type = 'blue' THEN MAX(0,
    -(income_total - MIN(MAX(0, blue_special_deduction), MAX(0, income_total)) + COALESCE(salary_income, 0)))
    ELSE 0 END;
"#;

/// v19 (Round 39): インボイスの無い仕入の税区分 / 固定資産を手放した時・一括償却資産・少額減価償却資産の特例 /
/// 国庫補助金等の明細書の欄 / 総合課税の譲渡所得
///
/// tax_classes: P10N・P08RN (課対仕入 (インボイスなし))。本則課税で、経過措置の割合 (80%・70%…) だけを控除する
///
/// fixed_assets:
///   disposal_kind        — 手放し方: 'sale' (売却) / 'trade_in' (下取り) / 'scrap' (廃車・除却)。持っている間は NULL
///                          (status は 'sold' / 'disposed'、手放した日は disposed_at。どちらも v1 からある列)
///   disposal_price       — 売った額・下取りの額 (税込)
///   disposal_journal_id  — 手放した時の仕訳
///   expense_rule         — 償却のしかたの特例: NULL (定額法) / 'lump_sum' (一括償却資産: 20 万円未満を 3 年で均等) /
///                          'small_business' (少額減価償却資産の特例: 青色申告・30 万円未満 (2026-04 以後に取得した物は
///                          40 万円未満) を取得した年に全額。年 300 万円まで)
///   subsidy_grantor_kind — 国庫補助金等を交付した者の区分: 1 国 / 2 地方公共団体 / 3 その他
///   subsidy_fixed_on     — 国庫補助金等の返還を要しないことが確定した日
///
/// tax_returns:
///   transfer_income — 総合課税の譲渡所得 (特別控除・長期の 2 分の 1 の後。第一表の「総合譲渡・一時」の所得)
///   transfer_detail — 内訳 (JSON: [{ "term": "short", "revenue": 600000, "cost": 400000, "name": "…" }])
pub const SCHEMA_V19_SQL: &str = r#"
INSERT OR IGNORE INTO tax_classes (code, name, rate, kind, reduced, sort_order) VALUES
  ('P10N',  '課対仕入10%(インボイスなし)',    10, 'taxable_purchase', 0, 102),
  ('P08RN', '課対仕入8%(軽)(インボイスなし)',  8, 'taxable_purchase', 1, 104);

ALTER TABLE fixed_assets ADD COLUMN disposal_kind TEXT;
ALTER TABLE fixed_assets ADD COLUMN disposal_price INTEGER DEFAULT 0;
ALTER TABLE fixed_assets ADD COLUMN disposal_journal_id TEXT REFERENCES journals(id) ON DELETE SET NULL;
ALTER TABLE fixed_assets ADD COLUMN expense_rule TEXT;
ALTER TABLE fixed_assets ADD COLUMN subsidy_grantor_kind INTEGER;
ALTER TABLE fixed_assets ADD COLUMN subsidy_fixed_on TEXT;

ALTER TABLE tax_returns ADD COLUMN transfer_income INTEGER DEFAULT 0;
ALTER TABLE tax_returns ADD COLUMN transfer_detail TEXT;
"#;

/// v20 — 貸倒れの税区分 / 手放した時の譲渡費用・家事の分 / 家族の控除・寄附金・繰戻し還付 (Round 40)
///
/// tax_classes:
///   BD10 / BD08R — 貸倒れ (課税売上の売掛金などが回収できなくなった)。貸倒金の行に付ける。消費税の申告書 ⑥
///                  「貸倒れに係る税額」(税込の額 × 7.8/110・6.24/108) を、どの課税方式でも差し引く。
///                  kind は CHECK 制約の都合で 'out_of_scope' (売上にも仕入にも数えない。アプリ側が code で見分ける)
///
/// fixed_assets (手放した時):
///   disposal_cost            — 売るためにかかった費用 (譲渡費用。税込・全体)
///   disposal_private_taxable — 家事で使っていた割合の分も譲渡所得に入れる (0/1)。レジャーなど、生活に通常必要でない
///                              使い方をしていた時だけ 1 (通勤・買い物の範囲なら非課税なので 0)
///   disposal_buyer           — 売った相手・下取りに出した店の名前
///
/// tax_returns:
///   specific_relative_deduction — 特定親族特別控除
///   disability_deduction        — 障害者控除
///   single_parent_deduction     — 寡婦控除・ひとり親控除
///   donation_deduction          — 寄附金控除
///   deduction_detail            — 家族の情報と寄附金 (JSON: { "family": {...}, "donations": [...] })。
///                                 配偶者控除・扶養控除 (spouse_deduction・dependents_deduction) も、家族を登録した年は
///                                 ここから計算した額
///   loss_carryback              — 純損失のうち、前の年に繰り戻して還付を受ける額 (翌年には繰り越さない)
pub const SCHEMA_V20_SQL: &str = r#"
INSERT OR IGNORE INTO tax_classes (code, name, rate, kind, reduced, sort_order) VALUES
  ('BD10',  '貸倒れ10%',    10, 'out_of_scope', 0, 110),
  ('BD08R', '貸倒れ8%(軽)',  8, 'out_of_scope', 1, 112);

ALTER TABLE fixed_assets ADD COLUMN disposal_cost INTEGER DEFAULT 0;
ALTER TABLE fixed_assets ADD COLUMN disposal_private_taxable INTEGER DEFAULT 0;
ALTER TABLE fixed_assets ADD COLUMN disposal_buyer TEXT;

ALTER TABLE tax_returns ADD COLUMN specific_relative_deduction INTEGER DEFAULT 0;
ALTER TABLE tax_returns ADD COLUMN disability_deduction INTEGER DEFAULT 0;
ALTER TABLE tax_returns ADD COLUMN single_parent_deduction INTEGER DEFAULT 0;
ALTER TABLE tax_returns ADD COLUMN donation_deduction INTEGER DEFAULT 0;
ALTER TABLE tax_returns ADD COLUMN deduction_detail TEXT;
ALTER TABLE tax_returns ADD COLUMN loss_carryback INTEGER DEFAULT 0;
"#;


/// v21 — 家事按分を摘要の文字で絞る / 明細取込の履歴 (Round 41)
///
/// biz_allocations:
///   match_text — 科目の中で、摘要 (仕訳の摘要・行のメモ) にこの文字を含む分だけを按分する。NULL・空 = 科目の全部
///                (同じ科目に文字のある按分がある時は、それに当たらなかった分)。
///                租税公課の中の自動車税・保険料の中の自動車保険のように、科目の一部だけが家事と共用の時に使う
///
/// bank_statement_imports — 明細取込で取り込んだ CSV ごとの記録。取り込みを取り消す時と、取り込む前の検算の結果を
///                          後から見る時に使う:
///   format_name     — 読み取った形式 (銀行・カードの名前、または「汎用 (列の名前から判別)」)
///   row_count       — CSV から読めた明細の件数 / added_count — そのうち新しく入れた件数 (取込済みと重なった分を除く)
///   date_from / date_to — 明細の日付の範囲
///   total_out / total_in — 出金 (カードは利用) と入金 (カードは返金) の合計 (CSV 全体)
///   statement_total — カードの今回の請求額。CSV の見出しの前・合計の行に書かれた額、無ければ行ごとの
///                     「当月の請求額」の列の合計 (どちらも無い CSV は NULL)。利用金額の合計 (total_out) とは、
///                     分割・リボ払い・繰り越しがあると違う
///   payment_date    — カードの明細に書かれていた支払日 (CSV に書かれている時だけ)
///
/// bank_transactions:
///   import_id — どの取り込みで入った明細か (この列が出来る前に取り込んだ明細は NULL)
pub const SCHEMA_V21_SQL: &str = r#"
ALTER TABLE biz_allocations ADD COLUMN match_text TEXT;

CREATE TABLE IF NOT EXISTS bank_statement_imports (
  id TEXT PRIMARY KEY,
  bank_account_id TEXT NOT NULL REFERENCES bank_accounts(id) ON DELETE CASCADE,
  file_name TEXT,
  format_name TEXT,
  row_count INTEGER NOT NULL DEFAULT 0,
  added_count INTEGER NOT NULL DEFAULT 0,
  date_from TEXT,
  date_to TEXT,
  total_out INTEGER NOT NULL DEFAULT 0,
  total_in INTEGER NOT NULL DEFAULT 0,
  statement_total INTEGER,
  payment_date TEXT,
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_bank_imports_acc ON bank_statement_imports(bank_account_id, created_at);

ALTER TABLE bank_transactions ADD COLUMN import_id TEXT REFERENCES bank_statement_imports(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_bank_tx_import ON bank_transactions(import_id);
"#;

/// v22: 土地・建物の譲渡 (分離課税) を、確定申告の計算に入れる。
///
/// tax_returns:
///   separate_detail — 利用者の選択 (資産ごとの特別控除・所在地) と計算結果 (短期・長期の収入・取得費・譲渡費用・
///                     通算した後の益・特別控除・課税される所得金額・税額) の JSON (separate-transfer.ts SeparateDetail)。
///                     手放した土地・建物が無い年は NULL
///   separate_tax    — 分離課税の税額 (申告書第三表の (87) + (88))。income_tax (申告書の ㉜) は、これを含んだ額。
///                     taxable_income は総合課税の分だけ (第三表の (78))。繰戻し還付の上限は、income_tax からこの額を除いて求める
///
/// これまでの行は、土地・建物の譲渡を計算に入れていなかったので 0 / NULL (計算し直すと入る)
pub const SCHEMA_V22_SQL: &str = r#"
ALTER TABLE tax_returns ADD COLUMN separate_detail TEXT;
ALTER TABLE tax_returns ADD COLUMN separate_tax INTEGER NOT NULL DEFAULT 0;
"#;
