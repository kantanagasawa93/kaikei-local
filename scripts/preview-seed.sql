-- 画面確認用の架空のデータ (scripts/preview-db-server.mjs --seed で、新しく作る DB に入れる)。
--
-- すべて架空の店名・金額。実在の取引は 1 件も入っていない。ここに実データを書き足さないこと。
-- 画面が崩れやすい値を、わざと混ぜてある:
--   - とても長い店名 / 他社ソフトから取り込んだ長い科目名 (表の右端の操作ボタンが隠れないか)
--   - 科目を決めた取引先 (既定の科目と、いまの仕訳の科目が違う行)
--   - 取引先に登録していない店 / 未分類 (科目表に無い科目) の明細
--   - 日付の読み違い (年が 2 桁の日付・和暦・撮影日より後・ファイルで取り込んだ古い書類)
--   - 仕入先だけの取引先 (is_customer = 0。真偽値が 0 / 1 で返るのをそのまま描画していないか)
--   - 支払方法の印字 (クレジット・お預り・交通系 IC・カードの売上票・案内の定型文)
--   - 口座・カードの明細 (長い摘要 / 同じ支払いの領収書がある明細 / 明細と領収書の両方から作った仕訳 /
--     カードの引き落とし / 通帳の ATM 引き出し)
--   - 源泉徴収票 (給与・事業の報酬・公的年金等 / 長い支払者名 / 所在地なし / 報酬らしい「給与」)
--   - 固定資産 (補助金・長い資産名・買った時の仕訳との結び付き・売った車・一括償却・少額特例) /
--     自動登録ルール (見直したほうがよいもの) / 前の年の赤字 (純損失の繰越し)
--   - 登録番号の無い 1 万円以上の領収書 (帳簿の見直し → インボイス)
--   - 貸倒れ・2 つ目の売上科目 (簡易課税の事業区分) / 家族と寄附金のある前の年の申告 / 赤字の年と、その前の黒字の年
--     (純損失の繰戻し還付) / 譲渡費用・家事の分・長い売った相手のある、手放した資産
--   - 取り込みの記録 (長いファイル名・仕訳済みの明細が残る取り込み) / カードの請求額と同じ金額の引き落とし /
--     摘要の文字で絞った家事按分 (長い文字) / 車の税金・保険 (車両費のほかの科目) / 残価設定ローンの車 /
--     2025 年に売った土地・建物 (分離課税。長期の益が 2 つと、短期の損が 1 つ → 確定申告で損益の通算・特別控除・
--     所在地を選ぶ。2025 年分の消費税の課税売上・非課税売上にも入る)
--   - 取り込みの記録が無い明細 (前の版で取り込んだもの。まとめて消せる) / 別々の明細 2 回分を、まとめて 1 回で
--     引き落とすカード (本会員の分と家族カードの分)
-- 「帳簿の見直し → 取引先ごとの科目」は年で絞り込むので、2026 年を選んで見る。

BEGIN;

INSERT OR REPLACE INTO app_settings (id, value, updated_at) VALUES ('onboarding_done', 'true', datetime('now'));

INSERT INTO partners (id, name, is_customer, is_vendor, default_account_code, default_account_source, notes) VALUES
 ('pa', 'フードマート千代田店', 0, 1, '620', 'auto', '[auto-learned] OCR 領収書 で初出 — レビューしてください'),
 ('pb', 'テスト商店', 0, 1, NULL, NULL, '[auto-learned] OCR 領収書 で初出 — レビューしてください'),
 ('pc', '架空交通 千代田営業所', 0, 1, '604', 'user', '[auto-learned] OCR 領収書 で初出 — レビューしてください'),
 ('pd', '株式会社架空ホールディングス 千代田大手町センタービルディング地下一階 架空食料品売場 第二レジ', 0, 1, NULL, NULL, '[auto-learned] OCR 領収書 で初出 — レビューしてください'),
 ('pe', '架空ベーカリー', 0, 1, '607', 'user', '[auto-learned] OCR 領収書 で初出 — レビューしてください'),
 ('pf', '架空デザイン事務所', 1, 0, NULL, NULL, NULL);

-- 領収書つきの仕訳 (帳簿の見直し → 取引先ごとの科目)
INSERT INTO receipts (id, image_url, vendor_name, amount, date, account_code, account_name, status, partner_id) VALUES
 ('r-j1',  'file:///tmp/j1.jpg',  'フードマート千代田店',  3300,  '2026-04-10', '620', '新聞図書費', 'confirmed', 'pa'),
 ('r-j2',  'file:///tmp/j2.jpg',  'フードマート千代田店',  1100,  '2026-06-02', '620', '新聞図書費', 'confirmed', 'pa'),
 ('r-j3',  'file:///tmp/j3.jpg',  'テスト商店',            550,   '2026-05-01', '699', '雑費',       'confirmed', 'pb'),
 ('r-j4',  'file:///tmp/j4.jpg',  '架空交通 千代田営業所', 1200,  '2026-02-03', '699', '雑費',       'confirmed', 'pc'),
 ('r-j5',  'file:///tmp/j5.jpg',  '架空交通 千代田営業所', 880,   '2026-02-17', '699', '雑費',       'confirmed', 'pc'),
 ('r-j6',  'file:///tmp/j6.jpg',  '架空交通 千代田営業所', 12340, '2026-07-21', '699', '雑費',       'confirmed', 'pc'),
 ('r-j7',  'file:///tmp/j7.jpg',  '株式会社架空ホールディングス 千代田大手町センタービルディング地下一階 架空食料品売場 第二レジ', 5500, '2026-03-12', '610', '消耗品費', 'confirmed', 'pd'),
 ('r-j8',  'file:///tmp/j8.jpg',  '株式会社架空ホールディングス 千代田大手町センタービルディング地下一階 架空食料品売場 第二レジ', 1980, '2026-08-30', '610', '消耗品費', 'confirmed', 'pd'),
 ('r-j9',  'file:///tmp/j9.jpg',  '架空ベーカリー',        1650,  '2026-05-20', '621', '会議費',     'confirmed', 'pe'),
 ('r-j10', 'file:///tmp/j10.jpg', '架空ベーカリー',        8800,  '2026-09-09', '607', '接待交際費', 'confirmed', 'pe'),
 ('r-j11', 'file:///tmp/j11.jpg', '架空水産千代田店',      2200,  '2026-10-01', '699', '雑費',       'confirmed', NULL);

INSERT INTO journals (id, date, description, receipt_id) VALUES
 ('j1',  '2026-04-10', 'フードマート千代田店 - 新聞図書費', 'r-j1'),
 ('j2',  '2026-06-02', 'フードマート千代田店 - 新聞図書費', 'r-j2'),
 ('j3',  '2026-05-01', 'テスト商店 - 雑費', 'r-j3'),
 ('j4',  '2026-02-03', '架空交通 千代田営業所 - 雑費', 'r-j4'),
 ('j5',  '2026-02-17', '架空交通 千代田営業所 - 雑費', 'r-j5'),
 ('j6',  '2026-07-21', '架空交通 千代田営業所 - 雑費', 'r-j6'),
 ('j7',  '2026-03-12', '株式会社架空ホールディングス 千代田大手町センタービルディング地下一階 架空食料品売場 第二レジ - 消耗品費', 'r-j7'),
 ('j8',  '2026-08-30', '株式会社架空ホールディングス 千代田大手町センタービルディング地下一階 架空食料品売場 第二レジ - 消耗品費', 'r-j8'),
 ('j9',  '2026-05-20', '架空ベーカリー - 会議費', 'r-j9'),
 ('j10', '2026-09-09', '架空ベーカリー - 接待交際費', 'r-j10'),
 ('j11', '2026-10-01', '架空水産千代田店 - 雑費', 'r-j11'),
 -- 他社ソフトから取り込んだ仕訳 (帳簿の見直し → 未分類)
 ('j12', '2026-03-03', '架空カード 3 月分', NULL),
 ('j13', '2026-03-15', '架空カード 3 月分', NULL),
 ('j14', '2026-04-01', '他社ソフトから取り込んだ仕訳', NULL);

INSERT INTO journal_lines (id, journal_id, account_code, account_name, debit_amount, credit_amount, tax_code, tax_amount, partner_id) VALUES
 ('l1',  'j1',  '620', '新聞図書費', 3300,  0, 'P10', 300,  'pa'), ('l1c',  'j1',  '100', '現金', 0, 3300,  'OUT', 0, NULL),
 ('l2',  'j2',  '620', '新聞図書費', 1100,  0, 'P10', 100,  'pa'), ('l2c',  'j2',  '100', '現金', 0, 1100,  'OUT', 0, NULL),
 ('l3',  'j3',  '699', '雑費',       550,   0, 'P10', 50,   'pb'), ('l3c',  'j3',  '100', '現金', 0, 550,   'OUT', 0, NULL),
 ('l4',  'j4',  '699', '雑費',       1200,  0, 'P10', 109,  'pc'), ('l4c',  'j4',  '100', '現金', 0, 1200,  'OUT', 0, NULL),
 ('l5',  'j5',  '699', '雑費',       880,   0, 'P10', 80,   'pc'), ('l5c',  'j5',  '100', '現金', 0, 880,   'OUT', 0, NULL),
 ('l6',  'j6',  '699', '雑費',       12340, 0, 'P10', 1121, 'pc'), ('l6c',  'j6',  '100', '現金', 0, 12340, 'OUT', 0, NULL),
 ('l7',  'j7',  '610', '消耗品費',   5500,  0, 'P10', 500,  'pd'), ('l7c',  'j7',  '100', '現金', 0, 5500,  'OUT', 0, NULL),
 ('l8',  'j8',  '610', '消耗品費',   1980,  0, 'P10', 180,  'pd'), ('l8c',  'j8',  '100', '現金', 0, 1980,  'OUT', 0, NULL),
 ('l9',  'j9',  '621', '会議費',     1650,  0, 'P10', 150,  'pe'), ('l9c',  'j9',  '100', '現金', 0, 1650,  'OUT', 0, NULL),
 ('l10', 'j10', '607', '接待交際費', 8800,  0, 'P10', 800,  'pe'), ('l10c', 'j10', '100', '現金', 0, 8800,  'OUT', 0, NULL),
 ('l11', 'j11', '699', '雑費',       2200,  0, 'P10', 200,  NULL), ('l11c', 'j11', '100', '現金', 0, 2200,  'OUT', 0, NULL),
 ('u1', 'j12', '999', '交際費', 5500, 0, 'P10', 500, NULL), ('u2', 'j12', '999', '架空カード', 0, 5500, 'OUT', 0, NULL),
 ('u3', 'j13', '999', '交際費', 1080, 0, 'P08', 80,  NULL), ('u4', 'j13', '999', '架空カード', 0, 1080, 'OUT', 0, NULL),
 ('u5', 'j14', '999', '他社ソフトから取り込んだとても長い科目名の例 (架空の補助科目つき・千代田支店分)', 3000, 0, 'P10', 272, NULL),
 ('u6', 'j14', '999', '架空銀行', 0, 3000, 'OUT', 0, NULL);

-- 日付の見直し (帳簿の見直し → 日付)。created_at は取り込んだ日
INSERT INTO receipts (id, image_url, ocr_text, vendor_name, amount, date, status, created_at) VALUES
 -- 年が 2 桁の日付を平成 26 年と読んだもの (本文に根拠あり)
 ('r-d1', 'file:///tmp/d1.jpg', '領収書 26年04月14日 合計 ¥1,100', 'テスト商店', 1100, '2014-04-14', 'confirmed', '2026-04-15 03:00:00'),
 -- 撮影日より後の日付 (本文に根拠なし → 撮影日を候補にするだけ)
 ('r-d2', 'file:///tmp/d2.jpg', '合計 ¥1,100', 'フードマート千代田店', 1100, '2026-09-01', 'confirmed', '2026-05-01 03:00:00'),
 -- ファイルで取り込んだ古い書類 (撮影日が無いので、自動では直さない)
 ('r-d3', 'file:///tmp/d3.pdf', '26年04月14日 合計 ¥2,200', '架空水産千代田店', 2200, '2014-04-14', 'confirmed', '2026-06-01 03:00:00'),
 -- 和暦の変換まちがい
 ('r-d4', 'file:///tmp/d4.jpg', '令和8年6月18日 お買上げ', '株式会社架空ホールディングス 千代田大手町センタービルディング地下一階 架空食料品売場 第二レジ', 3300, '2024-06-18', 'confirmed', '2026-06-18 03:00:00'),
 -- 西暦の読み違い
 ('r-d5', 'file:///tmp/d5.jpg', '2026/05/05 12:30', '架空ベーカリー', 440, '2020-05-05', 'confirmed', '2026-05-05 03:00:00');

INSERT INTO journals (id, date, description, receipt_id) VALUES
 ('d1', '2014-04-14', 'テスト商店 - 消耗品費', 'r-d1'),
 ('d2', '2026-09-01', 'フードマート千代田店 - 消耗品費', 'r-d2'),
 ('d3', '2014-04-14', '架空水産千代田店 - 消耗品費', 'r-d3'),
 ('d4', '2024-06-18', '株式会社架空ホールディングス 千代田大手町センタービルディング地下一階 架空食料品売場 第二レジ - 消耗品費', 'r-d4'),
 ('d5', '2020-05-05', '架空ベーカリー - 消耗品費', 'r-d5');

INSERT INTO journal_lines (id, journal_id, account_code, account_name, debit_amount, credit_amount, tax_code) VALUES
 ('d1-d', 'd1', '610', '消耗品費', 1100, 0, 'P10'), ('d1-c', 'd1', '100', '現金', 0, 1100, 'OUT'),
 ('d2-d', 'd2', '610', '消耗品費', 1100, 0, 'P10'), ('d2-c', 'd2', '100', '現金', 0, 1100, 'OUT'),
 ('d3-d', 'd3', '610', '消耗品費', 2200, 0, 'P10'), ('d3-c', 'd3', '100', '現金', 0, 2200, 'OUT'),
 ('d4-d', 'd4', '610', '消耗品費', 3300, 0, 'P10'), ('d4-c', 'd4', '100', '現金', 0, 3300, 'OUT'),
 ('d5-d', 'd5', '610', '消耗品費', 440,  0, 'P10'), ('d5-c', 'd5', '100', '現金', 0, 440,  'OUT');

-- 写真 (受信箱) から取り込んだ領収書の撮影日。r-d3 はファイルで取り込んだので入れない
INSERT INTO photo_inbox (id, source_asset_id, taken_at, state, imported_receipt_id) VALUES
 ('p-d1', 'asset-d1', '2026-04-15T03:00:00Z', 'imported', 'r-d1'),
 ('p-d2', 'asset-d2', '2026-05-01T03:00:00Z', 'imported', 'r-d2'),
 ('p-d4', 'asset-d4', '2026-06-18T03:00:00Z', 'imported', 'r-d4'),
 ('p-d5', 'asset-d5', '2026-05-05T03:00:00Z', 'imported', 'r-d5');

-- 支払方法の印字 (帳簿の見直し → 支払元)。支払いの行・カードの売上票・案内の定型文・何も無いもの を混ぜる。
-- 案内の定型文 (r-j7) は、支払方法の根拠にならない (「読み取れない」に入る) のが正しい
UPDATE receipts SET ocr_text = 'フードマート千代田店' || char(10) || '合計 ¥3,300' || char(10) || 'クレジット ¥3,300' WHERE id = 'r-j1';
UPDATE receipts SET ocr_text = 'フードマート千代田店' || char(10) || '合計 ¥1,100' || char(10) || 'お預り ¥2,000' || char(10) || 'お釣り ¥900' WHERE id = 'r-j2';
UPDATE receipts SET ocr_text = 'テスト商店' || char(10) || '合計 ¥550' || char(10) || '交通系IC支払 ¥550' || char(10) || '交通系残高 ¥1,234' WHERE id = 'r-j3';
UPDATE receipts SET ocr_text = '架空交通 千代田営業所' || char(10) || '運賃 ¥1,200' || char(10) || 'ｸﾚｼﾞｯﾄ ¥1,200' WHERE id = 'r-j4';
UPDATE receipts SET ocr_text = '架空交通 千代田営業所' || char(10) || '合計 ¥880' || char(10) || 'PayPay支払 ¥880' WHERE id = 'r-j5';
UPDATE receipts SET ocr_text = '架空交通 千代田営業所' || char(10) || 'ご利用金額 ¥12,340' || char(10) || 'カード会社 架空カード' || char(10) || '承認番号 123456' || char(10) || '取扱区分 一括' WHERE id = 'r-j6';
UPDATE receipts SET ocr_text = '架空食料品売場' || char(10) || '合計 ¥5,500' || char(10) || '各種クレジットカード・電子マネーがご利用いただけます' || char(10) || 'バーコード決済はじめました' WHERE id = 'r-j7';
UPDATE receipts SET ocr_text = '架空食料品売場' || char(10) || '合計 ¥1,980' || char(10) || '現金 ¥2,000' || char(10) || 'お釣り ¥20' WHERE id = 'r-j8';
UPDATE receipts SET ocr_text = '架空ベーカリー' || char(10) || '合計 ¥8,800' || char(10) || 'VISA ************1234' WHERE id = 'r-j10';

-- 口座・カードの明細 (明細取込 / 帳簿の見直し → 支払元 の「二重になっているかもしれない支払い」)。
--   bt1・bt3・bt7: 同じ金額・近い日付の領収書の仕訳がある → 「領収書に結び付ける」が出る
--   bt2: 明細からも仕訳を作ってしまった (sj1) → 領収書の仕訳 j6 と二重
--   bt4: 同じ金額の領収書 (r-j2) はあるが、印字が現金 (お釣り) なので候補にしない
--   bt5: 長い摘要 (右端の操作ボタンが隠れないか) / bt6: 除外済み / bt8: 入金
INSERT INTO bank_accounts (id, name, bank_name, account_type) VALUES
 ('ba-card', '架空カード', '架空カード株式会社', 'credit_card'),
 ('ba-bank', '架空銀行 普通預金', '架空銀行 千代田支店', 'bank');

INSERT INTO journals (id, date, description, receipt_id) VALUES
 ('sj1', '2026-07-22', 'カクウコウツウ チヨダエイギヨウシヨ', NULL);
INSERT INTO journal_lines (id, journal_id, account_code, account_name, debit_amount, credit_amount, tax_code, tax_amount) VALUES
 ('sl1', 'sj1', '604', '旅費交通費', 12340, 0, 'P10', 1121), ('sl1c', 'sj1', '210', '未払金', 0, 12340, 'OUT', 0);

INSERT INTO bank_transactions (id, bank_account_id, date, description, amount, is_income, journal_id, status) VALUES
 ('bt1', 'ba-card', '2026-04-11', 'フードマート チヨダテン', 3300, 0, NULL, 'unmatched'),
 ('bt2', 'ba-card', '2026-07-22', 'カクウコウツウ チヨダエイギヨウシヨ', 12340, 0, 'sj1', 'matched'),
 ('bt3', 'ba-card', '2026-09-10', 'カクウベ-カリ-', 8800, 0, NULL, 'unmatched'),
 ('bt4', 'ba-card', '2026-06-03', 'フードマート チヨダテン', 1100, 0, NULL, 'unmatched'),
 ('bt5', 'ba-card', '2026-05-25', 'カクウホ-ルデイングス チヨダオオテマチセンタ-ビルデイング チカイツカイ カクウシヨクリヨウヒンウリバ ダイニレジ ゴリヨウブン', 4400, 0, NULL, 'unmatched'),
 ('bt6', 'ba-card', '2026-03-20', 'ネンカイヒ', 1375, 0, NULL, 'ignored'),
 ('bt7', 'ba-bank', '2026-10-02', 'デビツト カクウスイサン チヨダテン', 2200, 0, NULL, 'unmatched'),
 ('bt8', 'ba-bank', '2026-10-10', 'フリコミ カ)カクウシヨウジ', 110000, 1, NULL, 'unmatched');

-- カードの引き落とし (銀行口座の明細。明細取込 / 帳簿の見直し → 支払元)。
--   bt9: 摘要からカードの引き落としと読める・未処理 → 「未払金の支払いとして仕訳」の案内が出る
--   bt10: 引き落としを「仕訳」で雑費にしてしまった (sj2) → 見直しの「経費で仕訳したカードの引き落とし」に出る
--   bt11: 通帳の ATM 引き出し (摘要が「カード」だけ) → 引き落としとは見ない
INSERT INTO journals (id, date, description, receipt_id) VALUES
 ('sj2', '2026-09-27', 'クレジツト カクウカ-ド', NULL);
INSERT INTO journal_lines (id, journal_id, account_code, account_name, debit_amount, credit_amount, tax_code, tax_amount) VALUES
 ('sl2', 'sj2', '699', '雑費', 45678, 0, 'P10', 4152), ('sl2c', 'sj2', '110', '普通預金', 0, 45678, 'OUT', 0);
INSERT INTO bank_transactions (id, bank_account_id, date, description, amount, is_income, journal_id, status) VALUES
 ('bt9', 'ba-bank', '2026-10-27', 'ｺｳｻﾞﾌﾘｶｴ ｶｸｳｶ-ﾄﾞ', 52300, 0, NULL, 'unmatched'),
 ('bt10', 'ba-bank', '2026-09-27', 'クレジツト カクウカ-ド', 45678, 0, 'sj2', 'matched'),
 ('bt11', 'ba-bank', '2026-10-05', 'カード', 30000, 0, NULL, 'unmatched');

-- 源泉徴収票 (/withholding・/tax-return)。確定申告ページは前の年分から選ぶので 2025 年分に入れる。
--   ws1: 給与 (長い支払者名・所在地) / ws2: 事業の報酬 (支払者の所在地なし → e-Tax に要る、の注意) /
--   ws3: 「給与」で登録したが、源泉徴収税額がちょうど 10.21% で社会保険料なし → 報酬の支払調書かも、の注意
INSERT INTO withholding_slips (id, year, income_kind, shumoku, payer_name, payer_address, payment_amount, withholding_tax, social_insurance, life_insurance_deduction) VALUES
 ('ws1', 2025, 'salary', NULL, '株式会社カクウ商事 千代田本社 営業本部 第二営業部 （とても長い支払者名の例）', '東京都千代田区千代田1-1-1 カクウビルディング 12 階 （とても長い所在地の例）', 1240000, 15800, 180000, 40000),
 ('ws2', 2025, 'business', '原稿料', '架空出版', NULL, 300000, 30630, 0, 0),
 ('ws3', 2025, 'salary', NULL, '架空デザイン事務所', '東京都千代田区千代田1-1-1', 50000, 5105, 0, 0);

-- 消費税 (/consumption-tax)。税率・税区分を混ぜ、端数処理が見えるように金額を半端にしてある:
--   売上 10% / 売上 軽減 8% / 輸出免税 / 非課税の受取利息 (課税売上割合にだけ効く) /
--   軽減 8% の仕入 / 旧税率 8% の税区分が付いた仕入 (「軽減 8% として計算しました」の注意が出る)
INSERT INTO journals (id, date, description, receipt_id) VALUES
 ('cs1', '2026-02-28', '架空商事 2 月分 売上', NULL),
 ('cs2', '2026-06-30', '架空商事 6 月分 売上 (飲食料品の販売)', NULL),
 ('cs3', '2026-08-15', '海外の取引先への売上 (輸出)', NULL),
 ('cs4', '2026-02-15', '普通預金の利息', NULL),
 ('cs5', '2026-05-20', '架空食料品売場 - 会議の茶菓子', NULL),
 ('cs6', '2026-05-21', '架空書店 - 旧税率の税区分が付いた仕入', NULL);
INSERT INTO journal_lines (id, journal_id, account_code, account_name, debit_amount, credit_amount, tax_code, tax_amount) VALUES
 ('cs1a', 'cs1', '110', '普通預金', 4567890, 0, 'OUT', 0), ('cs1b', 'cs1', '400', '売上高',   0, 4567890, 'S10',  415262),
 ('cs2a', 'cs2', '110', '普通預金',  543210, 0, 'OUT', 0), ('cs2b', 'cs2', '400', '売上高',   0,  543210, 'S08R',  40237),
 ('cs3a', 'cs3', '110', '普通預金',  300000, 0, 'OUT', 0), ('cs3b', 'cs3', '400', '売上高',   0,  300000, 'EXP',       0),
 ('cs4a', 'cs4', '110', '普通預金',      12, 0, 'OUT', 0), ('cs4b', 'cs4', '420', '受取利息', 0,      12, 'EXM',       0),
 ('cs5a', 'cs5', '607', '接待交際費',  3240, 0, 'P08R', 240), ('cs5b', 'cs5', '100', '現金',  0,    3240, 'OUT',       0),
 ('cs6a', 'cs6', '620', '新聞図書費',  1080, 0, 'P08',   80), ('cs6b', 'cs6', '100', '現金',  0,    1080, 'OUT',       0);

-- 固定資産・補助金・公的年金等・自動登録ルール・前の年の赤字。
--   bt12: 車の代金 (未処理) → 明細取込で「車両運搬具」を選ぶと、台帳に登録する欄が出る
--   bt13: 補助金の入金 (未処理) → 資産の科目を選ぶと、台帳の資産の補助金として記録する欄が出る
--   fa1: 補助金を受けて買った架空の乗用車 (長い名前・事業専用割合 80%・買った時の仕訳 fj1 と結び付き済み)
--   fa2: 台帳にだけある資産 (買った時の仕訳と結び付いていない → 台帳と帳簿の照合の注意)
--   ws4: 公的年金等 (65 歳以上) → 確定申告の計算で公的年金等控除・給与と年金の所得金額調整控除が出る
--   rule-*: 自動登録ルール (よく当たる・半年使われていない・同じ条件・正答率が低い・科目表に無い科目)
--   tr-2024: 2024 年分は青色申告の赤字 → 2025 年分の確定申告で「前の年から繰り越した赤字」に出る
INSERT INTO journals (id, date, description, receipt_id) VALUES
 ('fj1', '2026-06-17', '架空自動車販売 乗用車の購入 (とても長い摘要の例: 車両本体・付属品・登録費用を含む)', NULL);
INSERT INTO journal_lines (id, journal_id, account_code, account_name, debit_amount, credit_amount, tax_code, tax_amount) VALUES
 ('fl1', 'fj1', '162', '車両運搬具', 4400000, 0, 'P10', 400000), ('fl1c', 'fj1', '110', '普通預金', 0, 4400000, 'OUT', 0);
INSERT INTO fixed_assets (id, name, asset_account_code, acquisition_date, acquisition_cost, useful_life_years, depreciation_method,
  business_ratio, subsidy_amount, subsidy_name, subsidy_grantor, subsidy_received_on, purchase_journal_id) VALUES
 ('fa1', '乗用車 (架空モデル ロングレンジ 四輪駆動 とても長い資産名の例)', '162', '2026-06-17', 4400000, 6, 'straight_line',
  80, 500000, '架空の電気自動車導入補助金', '架空振興センター', '2026-10-01', 'fj1'),
 ('fa2', 'ノートパソコン (架空)', '163', '2026-03-10', 330000, 4, 'straight_line', 100, 0, NULL, NULL, NULL, NULL);
INSERT INTO bank_transactions (id, bank_account_id, date, description, amount, is_income, journal_id, status) VALUES
 ('bt12', 'ba-bank', '2026-11-20', 'ﾌﾘｺﾐ ｶｸｳｼﾞﾄﾞｳｼﾔﾊﾝﾊﾞｲ(ｶ', 2750000, 0, NULL, 'unmatched'),
 ('bt13', 'ba-bank', '2026-12-01', 'ﾌﾘｺﾐ ｶｸｳｼﾝｺｳｾﾝﾀ- ﾎｼﾞﾖｷﾝ', 300000, 1, NULL, 'unmatched');

INSERT INTO withholding_slips (id, year, income_kind, shumoku, payer_name, payer_address, payment_amount, withholding_tax, social_insurance, pension_over_65) VALUES
 ('ws4', 2025, 'pension', '老齢年金', '架空年金機構', '東京都千代田区千代田1-1-1', 1980000, 18000, 62000, 1);

INSERT INTO auto_rules (id, bank_account_id, is_income, match_text, match_type, priority, action_type, account_code, account_name, tax_code,
  applied_count, accepted_count, is_enabled, created_at) VALUES
 ('rule-card', 'ba-bank', 0, 'カクウカード', 'contains', 50, 'suggest_journal', '210', '未払金', 'OUT', 3, 3, 1, '2025-01-10 09:00:00'),
 ('rule-old', NULL, NULL, 'カイヤクシタサブスク', 'contains', 0, 'suggest_journal', '605', '通信費', 'P10', 0, 0, 1, '2025-01-10 09:00:00'),
 ('rule-dup', 'ba-bank', 0, 'ｶｸｳｶｰﾄﾞ', 'contains', 10, 'suggest_journal', '210', '未払金', 'OUT', 0, 0, 1, '2025-02-10 09:00:00'),
 ('rule-bad', NULL, NULL, 'フードマート', 'contains', 0, 'suggest_journal', '607', '接待交際費', 'P10', 5, 1, 1, '2025-01-10 09:00:00'),
 ('rule-gone', NULL, NULL, 'カクウスイサン', 'contains', 0, 'suggest_journal', 'A999', '削除した科目 (他社ソフトから取り込んだとても長い科目名の例)', 'P10', 0, 0, 1, '2025-01-10 09:00:00');

INSERT INTO tax_returns (id, year, return_type, status, revenue_total, expense_total, income_total, blue_special_deduction,
  total_income, net_loss, basic_deduction, taxable_income, income_tax, reconstruction_tax, withholding_total, tax_due) VALUES
 ('tr-2024', 2024, 'blue', 'calculated', 1800000, 2600000, -800000, 0, 0, 800000, 480000, 0, 0, 0, 0, 0),
 ('tr-2023', 2023, 'blue', 'calculated', 5000000, 1870000, 3130000, 650000, 2480000, 0, 480000, 2000000, 102500, 2152, 0, 104600);

-- インボイスの見直し (帳簿の見直し → インボイス) と、車などを手放した時。
--   r-iv1〜r-iv3: 登録番号 (T + 13 桁) の無い 1 万円以上の領収書 → 一覧に出る
--     (2026-10 からの仕入は 70% / 軽減 8% / 長い店名)。r-j6 (架空交通・12,340 円) も出る
--   r-iv4: 本文に登録番号がある / r-iv5: 1 万円未満 (少額特例) / r-iv6: 登録番号のある取引先 → どれも出ない
--   fa3: 2025 年に売った前の車 (短期の譲渡所得 → 2025 年分の確定申告・e-Tax の第二表)。
--     2025-01-01 の開始仕訳 (fj0) で、前の年までの残高を帳簿に入れてある (台帳と帳簿の年末の残高が合う)
--   fa4: 一括償却資産 / fa5: 少額減価償却資産の特例 (2026-04 以後に取得 = 40 万円未満・長い資産名)
--   fa1 (事業専用割合 80% の車) があるので、家事按分の画面に「家事でも使う車」の案内が出る
INSERT INTO partners (id, name, registered_number, is_customer, is_vendor) VALUES
 ('pg', '架空電機 千代田店', 'T9876543210987', 0, 1);
INSERT INTO receipts (id, image_url, ocr_text, vendor_name, amount, date, account_code, account_name, status, partner_id) VALUES
 ('r-iv1', 'file:///tmp/iv1.jpg', '架空リフォーム工房' || char(10) || '領収書' || char(10) || '合計 ¥55,000', '架空リフォーム工房', 55000, '2026-05-18', '612', '修繕費', 'confirmed', NULL),
 ('r-iv2', 'file:///tmp/iv2.jpg', '架空オフィス用品' || char(10) || '合計 ¥33,000', '架空オフィス用品 株式会社 千代田大手町センタービルディング三階 法人営業部 第一課 ご注文窓口', 33000, '2026-10-15', '610', '消耗品費', 'confirmed', NULL),
 ('r-iv3', 'file:///tmp/iv3.jpg', '架空ケータリング' || char(10) || '軽減税率対象 ¥21,600', '架空ケータリング', 21600, '2026-11-05', '621', '会議費', 'confirmed', NULL),
 ('r-iv4', 'file:///tmp/iv4.jpg', '架空文具店' || char(10) || '登録番号 T1234567890123' || char(10) || '合計 ¥12,100', '架空文具店', 12100, '2026-06-10', '610', '消耗品費', 'confirmed', NULL),
 ('r-iv5', 'file:///tmp/iv5.jpg', '架空タクシー' || char(10) || '運賃 ¥8,800', '架空タクシー', 8800, '2026-06-11', '604', '旅費交通費', 'confirmed', NULL),
 ('r-iv6', 'file:///tmp/iv6.jpg', '架空電機 千代田店' || char(10) || '合計 ¥44,000', '架空電機 千代田店', 44000, '2026-07-02', '610', '消耗品費', 'confirmed', 'pg');
INSERT INTO journals (id, date, description, receipt_id) VALUES
 ('iv1', '2026-05-18', '架空リフォーム工房 - 修繕費', 'r-iv1'),
 ('iv2', '2026-10-15', '架空オフィス用品 株式会社 千代田大手町センタービルディング三階 法人営業部 第一課 ご注文窓口 - 消耗品費', 'r-iv2'),
 ('iv3', '2026-11-05', '架空ケータリング - 会議費', 'r-iv3'),
 ('iv4', '2026-06-10', '架空文具店 - 消耗品費', 'r-iv4'),
 ('iv5', '2026-06-11', '架空タクシー - 旅費交通費', 'r-iv5'),
 ('iv6', '2026-07-02', '架空電機 千代田店 - 消耗品費', 'r-iv6');
INSERT INTO journal_lines (id, journal_id, account_code, account_name, debit_amount, credit_amount, tax_code, tax_amount) VALUES
 ('iv1-d', 'iv1', '612', '修繕費',     55000, 0, 'P10',  5000), ('iv1-c', 'iv1', '100', '現金', 0, 55000, 'OUT', 0),
 ('iv2-d', 'iv2', '610', '消耗品費',   33000, 0, 'P10',  3000), ('iv2-c', 'iv2', '100', '現金', 0, 33000, 'OUT', 0),
 ('iv3-d', 'iv3', '621', '会議費',     21600, 0, 'P08R', 1600), ('iv3-c', 'iv3', '100', '現金', 0, 21600, 'OUT', 0),
 ('iv4-d', 'iv4', '610', '消耗品費',   12100, 0, 'P10',  1100), ('iv4-c', 'iv4', '100', '現金', 0, 12100, 'OUT', 0),
 ('iv5-d', 'iv5', '604', '旅費交通費', 8800,  0, 'P10',  800),  ('iv5-c', 'iv5', '100', '現金', 0, 8800,  'OUT', 0),
 ('iv6-d', 'iv6', '610', '消耗品費',   44000, 0, 'P10',  4000), ('iv6-c', 'iv6', '100', '現金', 0, 44000, 'OUT', 0);

INSERT INTO journals (id, date, description, receipt_id, is_adjustment) VALUES
 ('fj0', '2025-01-01', '開始仕訳 (架空: 前の年までに買った車の残高)', NULL, 0),
 ('fdj3', '2025-11-20', '減価償却費 前の車 (架空) (2025年分)', NULL, 1),
 ('fj3', '2025-11-20', '売却 前の車 (架空)', NULL, 0);
INSERT INTO journal_lines (id, journal_id, account_code, account_name, debit_amount, credit_amount, tax_code, tax_amount) VALUES
 ('fj0-d', 'fj0', '162', '車両運搬具', 1282292, 0, 'OUT', 0), ('fj0-c', 'fj0', '300', '元入金', 0, 1282292, 'OUT', 0),
 ('fdj3-1', 'fdj3', '611', '減価償却費', 306166, 0, 'OUT', 0), ('fdj3-2', 'fdj3', '190', '事業主貸', 76542, 0, 'OUT', 0),
 ('fdj3-3', 'fdj3', '162', '車両運搬具', 0, 382708, 'OUT', 0),
 ('fj3-1', 'fj3', '110', '普通預金', 1600000, 0, 'OUT', 0), ('fj3-2', 'fj3', '162', '車両運搬具', 0, 899584, 'OUT', 0),
 ('fj3-3', 'fj3', '290', '事業主借', 0, 700416, 'OUT', 0);
INSERT INTO fixed_assets (id, name, asset_account_code, acquisition_date, acquisition_cost, useful_life_years, depreciation_method,
  business_ratio, status, disposed_at, disposal_kind, disposal_price, disposal_journal_id, expense_rule) VALUES
 ('fa3', '前の車 (架空)', '162', '2022-02-01', 2500000, 6, 'straight_line', 80, 'sold', '2025-11-20', 'sale', 1600000, 'fj3', NULL),
 ('fa4', 'タブレット (架空)', '163', '2026-02-10', 165000, NULL, 'straight_line', 100, 'active', NULL, NULL, 0, NULL, 'lump_sum'),
 ('fa5', 'カメラ (架空 フルサイズミラーレス 標準ズームレンズキット 予備バッテリー付き)', '163', '2026-05-20', 385000, NULL, 'straight_line', 100, 'active', NULL, NULL, 0, NULL, 'small_business');
INSERT INTO fixed_asset_depreciations (id, fixed_asset_id, fiscal_year, depreciation_amount, book_value_after, posted_journal_id) VALUES
 ('fd3', 'fa3', 2025, 382708, 899584, 'fdj3');

-- 貸倒れ・簡易課税の事業区分・家族と寄附金・純損失の繰戻し還付・譲渡費用。
--   cs7: 雑収入の課税売上 → 簡易課税を選ぶと「売上の科目ごとの事業区分」に科目が 2 つ並ぶ (付表 5-3 の事業区分ごとの計算)
--   cs8: 売掛金の貸倒れ (税区分 BD10) → 消費税ページの「貸倒れに係る税額」/ cs9: 貸倒金に税区分「貸倒れ」が無い → 注意
--   ly0〜ly2: 2024 年の開始仕訳・売上・経費 (2024 年分は赤字。tr-2024 は 800,000 円。画面で計算し直すと、日付の例 d4 の
--     3,300 円も 2024 年の経費に入るので 803,300 円になる) と、tr-2023 (2023 年分は青色の黒字)
--     → 2024 年分の確定申告の「繰戻し還付」に、2023 年分の所得税からの還付の見込みが出る
--   tr-2024 の家族 (配偶者・子・長い名前の母) と寄附金 → 2025 年分の確定申告に「2024年分の家族を写す」が出る
--   fa3 (2025 年に売った前の車): 売った相手 (長い名前)・譲渡費用 (個人のお金で払った = 仕訳には出ない)・
--     家事で使っていた割合の分も譲渡所得に入れる → 2025 年分の確定申告の「資産ごとの内訳」
INSERT INTO journals (id, date, description, receipt_id) VALUES
 ('cs7', '2026-07-31', '架空商事 コンサルティング料', NULL),
 ('cs8', '2026-09-30', '架空デザイン事務所 売掛金の貸倒れ', NULL),
 ('cs9', '2026-09-30', '架空デザイン事務所 貸倒れ (税区分を付けていない例)', NULL),
 ('ly0', '2024-01-01', '開始仕訳 (架空: 事業用の口座に入れた元手)', NULL),
 ('ly1', '2024-06-30', '架空商事 2024 年の売上', NULL),
 ('ly2', '2024-09-30', '架空工房 2024 年の外注費', NULL);
INSERT INTO journal_lines (id, journal_id, account_code, account_name, debit_amount, credit_amount, tax_code, tax_amount) VALUES
 ('cs7a', 'cs7', '110', '普通預金',  880000, 0, 'OUT', 0),  ('cs7b', 'cs7', '410', '雑収入', 0,  880000, 'S10', 80000),
 ('cs8a', 'cs8', '617', '貸倒金',    110000, 0, 'BD10', 10000), ('cs8b', 'cs8', '120', '売掛金', 0, 110000, 'OUT', 0),
 ('cs9a', 'cs9', '617', '貸倒金',     22000, 0, 'OUT', 0),  ('cs9b', 'cs9', '120', '売掛金', 0,  22000, 'OUT', 0),
 ('ly0a', 'ly0', '110', '普通預金', 1500000, 0, 'OUT', 0),  ('ly0b', 'ly0', '300', '元入金', 0, 1500000, 'OUT', 0),
 ('ly1a', 'ly1', '110', '普通預金', 1800000, 0, 'OUT', 0),  ('ly1b', 'ly1', '400', '売上高', 0, 1800000, 'S10', 163636),
 ('ly2a', 'ly2', '614', '外注工賃', 2600000, 0, 'P10', 236363), ('ly2b', 'ly2', '110', '普通預金', 0, 2600000, 'OUT', 0);

UPDATE tax_returns SET deduction_detail =
  '{"family":{"self":{"disability":"none","status":"none"},' ||
  '"spouse":{"name":"山田 花子","birthday":"1985-05-05","income":480000,"disability":"none","livesTogether":true,"businessEmployee":false},' ||
  '"dependents":[' ||
  '{"name":"山田 一郎","relation":"子","birthday":"2008-04-02","income":0,"disability":"none","livesTogether":true,"linealAscendant":false,"businessEmployee":false},' ||
  '{"name":"山田 トメ (とても長い名前の例: 画面の欄からはみ出さないか)","relation":"母","birthday":"1950-01-01","income":300000,"disability":"general","livesTogether":true,"linealAscendant":true,"businessEmployee":false}' ||
  ']},' ||
  '"donations":[{"name":"架空市","address":"架空県架空市千代田1-1-1","amount":30000,"furusato":true}]}'
 WHERE id = 'tr-2024';

UPDATE fixed_assets SET disposal_cost = 33000, disposal_private_taxable = 1,
  disposal_buyer = '架空中古車センター 千代田大手町店 (架空県架空市千代田1-1-1 とても長い売った相手の例)'
 WHERE id = 'fa3';

-- 取り込みの記録・カードの請求額と引き落としの突き合わせ (明細取込)。
--   imp-card-old: bt1〜bt6 を入れた取り込み (仕訳済みの bt2 が残る・同じ金額の引き落としは銀行の明細に無い)
--   imp-card-nov: bt20〜bt23 (分割払いがあり、今回の請求額 19,919 円は利用の合計 51,679 円と違う・支払日 2026-12-10・長いファイル名)
--   imp-bank-1:   銀行口座の取り込み。bt24 は、摘要からはカード会社と読めないが、imp-card-nov の請求額と同じ金額
--     → 銀行口座の明細に「カード「架空カード」の明細 … の今回の請求額と同じ金額です」の案内が出る。
--       カードの口座の「取り込みの記録」には、その引き落としが出る
INSERT INTO bank_statement_imports (id, bank_account_id, file_name, format_name, row_count, added_count, date_from, date_to,
  total_out, total_in, statement_total, payment_date, created_at) VALUES
 ('imp-card-old', 'ba-card', '架空カード_2026年3月-9月.csv', '汎用 (列の名前から判別)', 6, 6, '2026-03-20', '2026-09-10',
  31315, 0, NULL, NULL, '2026-09-15 01:00:00'),
 ('imp-card-nov', 'ba-card', '架空カード_ご利用明細_2026年12月お支払い分 (ダウンロードした時のままの、とても長いファイル名の例 meisai202612_0001234).csv',
  '汎用 (列の名前から判別)', 4, 4, '2026-10-28', '2026-11-20', 52229, 550, 19919, '2026-12-10', '2026-12-01 03:00:00'),
 ('imp-bank-1', 'ba-bank', '架空銀行_入出金明細_20261001-20261210.csv', '汎用 (列の名前から判別)', 7, 7, '2026-10-02', '2026-12-10',
  2854419, 410000, NULL, NULL, '2026-12-11 02:00:00');
INSERT INTO bank_transactions (id, bank_account_id, date, description, amount, is_income, journal_id, status, import_id) VALUES
 ('bt20', 'ba-card', '2026-10-28', 'カクウクラウドサ-ビス', 1479, 0, NULL, 'unmatched', 'imp-card-nov'),
 ('bt21', 'ba-card', '2026-11-05', 'カクウブングテン チヨダテン', 2750, 0, NULL, 'unmatched', 'imp-card-nov'),
 ('bt22', 'ba-card', '2026-11-12', 'カクウカデン オンラインストア (ブンカツ 3カイ)', 48000, 0, NULL, 'unmatched', 'imp-card-nov'),
 ('bt23', 'ba-card', '2026-11-20', 'カクウブングテン チヨダテン ヘンピン', 550, 1, NULL, 'unmatched', 'imp-card-nov'),
 ('bt24', 'ba-bank', '2026-12-10', 'ｺｳｻﾞﾌﾘｶｴ ｶｸｳﾌｱｲﾅﾝｽ', 19919, 0, NULL, 'unmatched', 'imp-bank-1');
UPDATE bank_transactions SET import_id = 'imp-card-old' WHERE id IN ('bt1', 'bt2', 'bt3', 'bt4', 'bt5', 'bt6');
UPDATE bank_transactions SET import_id = 'imp-bank-1' WHERE id IN ('bt7', 'bt8', 'bt9', 'bt11', 'bt12', 'bt13');

-- まとめた引き落とし・取り込みの記録が無い明細 (明細取込)。
--   ba-card2: 本会員の分 (imp-card2-main・請求額 30,800 円) と家族カードの分 (imp-card2-family・6,600 円) が別々の CSV で、
--     引き落としは 1 回 (bt25・37,400 円・2026-11-10)。どちらの請求額とも合わないが、2 回分を足した額と同じ
--     → 銀行口座の明細に「明細 2 回分を足した額と同じ」の案内、カードの口座の取り込みの記録に、その引き落としが出る
--   bt40・bt41: 取り込みの記録が無い明細 (記録を残すようになる前の版で取り込んだもの) → 「記録の無い明細をまとめて消す」
INSERT INTO bank_accounts (id, name, bank_name, account_type) VALUES
 ('ba-card2', '架空ファミリーカード (本会員と家族カード)', '架空ファイナンス株式会社', 'credit_card');
INSERT INTO bank_statement_imports (id, bank_account_id, file_name, format_name, row_count, added_count, date_from, date_to,
  total_out, total_in, statement_total, payment_date, created_at) VALUES
 ('imp-card2-main', 'ba-card2', '架空ファミリーカード_本会員_2026年11月お支払い分.csv', '汎用 (列の名前から判別)', 2, 2, '2026-09-25', '2026-10-08',
  30800, 0, 30800, '2026-11-10', '2026-11-01 01:00:00'),
 ('imp-card2-family', 'ba-card2', '架空ファミリーカード_家族カード_2026年11月お支払い分.csv', '汎用 (列の名前から判別)', 1, 1, '2026-10-02', '2026-10-02',
  6600, 0, 6600, '2026-11-10', '2026-11-01 01:05:00');
INSERT INTO bank_transactions (id, bank_account_id, date, description, amount, is_income, journal_id, status, import_id) VALUES
 ('bt30', 'ba-card2', '2026-09-25', 'カクウシヨテン チヨダテン', 4400, 0, NULL, 'unmatched', 'imp-card2-main'),
 ('bt31', 'ba-card2', '2026-10-08', 'カクウジムキ オンラインストア', 26400, 0, NULL, 'unmatched', 'imp-card2-main'),
 ('bt32', 'ba-card2', '2026-10-02', 'カクウブングテン チヨダテン (カゾクカ-ド)', 6600, 0, NULL, 'unmatched', 'imp-card2-family'),
 ('bt25', 'ba-bank', '2026-11-10', 'ｺｳｻﾞﾌﾘｶｴ ｶｸｳﾌｱｲﾅﾝｽ', 37400, 0, NULL, 'unmatched', 'imp-bank-1'),
 ('bt40', 'ba-bank', '2026-08-03', 'ﾌﾘｺﾐﾃｽｳﾘﾖｳ', 440, 0, NULL, 'unmatched', NULL),
 ('bt41', 'ba-bank', '2026-08-20', 'ｶｸｳｽｲﾄﾞｳｷﾖｸ', 3300, 0, NULL, 'unmatched', NULL);
UPDATE bank_statement_imports SET row_count = 8, added_count = 8, total_out = 2891819 WHERE id = 'imp-bank-1';

-- 摘要の文字で絞った家事按分・車の維持費 (家事按分)。fa1 (事業専用割合 80% の車) があるので、車の案内が出る。
--   va1: 租税公課の自動車税 / va3: 損害保険料の自動車保険 → 「車両費のほかの科目に入っている、車の維持費らしい支払い」に出る
--   va2 (個人事業税)・va4 (火災保険) は車の支払いではない → 出ない
--   al1: 地代家賃のうち「月極」を含む分だけ 80% (va5) / al2: 地代家賃の残り (va6) は 60% /
--   al3: 長い文字で絞った按分 (当たる明細が無い。表の名前の欄が折り返すか)
INSERT INTO journals (id, date, description, receipt_id) VALUES
 ('va1', '2026-05-31', '自動車税 (架空県) 令和 8 年度', NULL),
 ('va2', '2026-07-10', '個人事業税 第 1 期 (架空県)', NULL),
 ('va3', '2026-06-20', '架空損害保険 自動車保険 (任意保険) 1 年分', NULL),
 ('va4', '2026-06-25', '架空火災保険 事務所の火災保険', NULL),
 ('va5', '2026-08-05', '架空パーキング 月極駐車場 8月分', NULL),
 ('va6', '2026-08-31', '架空不動産 事務所家賃 8月分', NULL),
 ('va7', '2026-09-15', '架空エネルギー 給油', NULL);
INSERT INTO journal_lines (id, journal_id, account_code, account_name, debit_amount, credit_amount, tax_code, tax_amount) VALUES
 ('va1a', 'va1', '601', '租税公課',   39500, 0, 'OUT', 0),    ('va1b', 'va1', '110', '普通預金', 0, 39500, 'OUT', 0),
 ('va2a', 'va2', '601', '租税公課',   21000, 0, 'OUT', 0),    ('va2b', 'va2', '110', '普通預金', 0, 21000, 'OUT', 0),
 ('va3a', 'va3', '608', '損害保険料', 84000, 0, 'EXM', 0),    ('va3b', 'va3', '110', '普通預金', 0, 84000, 'OUT', 0),
 ('va4a', 'va4', '608', '損害保険料', 18000, 0, 'EXM', 0),    ('va4b', 'va4', '110', '普通預金', 0, 18000, 'OUT', 0),
 ('va5a', 'va5', '616', '地代家賃',   16500, 0, 'P10', 1500), ('va5b', 'va5', '110', '普通預金', 0, 16500, 'OUT', 0),
 ('va6a', 'va6', '616', '地代家賃',   88000, 0, 'P10', 8000), ('va6b', 'va6', '110', '普通預金', 0, 88000, 'OUT', 0),
 ('va7a', 'va7', '623', '車両費',      7700, 0, 'P10', 700),  ('va7b', 'va7', '100', '現金',     0,  7700, 'OUT', 0);
INSERT INTO biz_allocations (id, account_code, account_name, business_ratio, fiscal_year, match_text, created_at) VALUES
 ('al1', '616', '地代家賃', 80, 2026, '月極', '2026-09-01 00:00:00'),
 ('al2', '616', '地代家賃', 60, 2026, NULL, '2026-09-01 00:00:01'),
 ('al3', '622', '支払手数料', 50, 2026, 'とても長い絞り込みの文字の例 (架空パーキング 千代田大手町第二駐車場 月極契約 管理費を含む)', '2026-09-01 00:00:02');

-- 残価設定ローンの車 (固定資産台帳の「手放す → 返した」) と、2025 年に売った土地・建物 (確定申告の「土地・建物の譲渡」)。
--   fa6: 2023-12 に残価設定ローンで買ったワゴン車 (持っている)。2026-01-01 の開始仕訳 (fj6) で、前の年までの残高と
--     ローンの残り (長期借入金 1,800,000 円) を帳簿に入れてある → 「返した」を選ぶと、ローンの残高との見比べが出る
--   fa7・fa8: 2015 年に取得して 2025-08-31 に売った事務所の建物と土地 (台帳だけ。長期の分離課税)
--   fa9: 2022 年に取得して 2025-11-20 に売った倉庫 (短期の分離課税・損 → 長期の益と通算する)
INSERT INTO journals (id, date, description, receipt_id, is_adjustment) VALUES
 ('fj6', '2026-01-01', '開始仕訳 (架空: 残価設定ローンで買ったワゴン車と、ローンの残り)', NULL, 0);
INSERT INTO journal_lines (id, journal_id, account_code, account_name, debit_amount, credit_amount, tax_code, tax_amount) VALUES
 ('fj6-d', 'fj6', '162', '車両運搬具', 2151875, 0, 'OUT', 0), ('fj6-c1', 'fj6', '241', '長期借入金', 0, 1800000, 'OUT', 0),
 ('fj6-c2', 'fj6', '300', '元入金', 0, 351875, 'OUT', 0);
INSERT INTO fixed_assets (id, name, asset_account_code, acquisition_date, acquisition_cost, useful_life_years, depreciation_method,
  business_ratio, status, disposed_at, disposal_kind, disposal_price, disposal_cost, disposal_buyer) VALUES
 ('fa6', 'ワゴン車 (架空・残価設定ローン)', '162', '2023-12-10', 3300000, 6, 'straight_line', 100, 'active', NULL, NULL, 0, 0, NULL),
 ('fa7', '事務所の建物 (架空・木造)', '160', '2015-04-01', 12000000, 22, 'straight_line', 100, 'sold', '2025-08-31', 'sale', 9000000, 297000,
  '架空不動産 (架空県架空市千代田1-1-1)'),
 ('fa8', '事務所の土地 (架空)', '164', '2015-04-01', 8000000, NULL, 'none', 100, 'sold', '2025-08-31', 'sale', 10000000, 330000,
  '架空不動産 (架空県架空市千代田1-1-1)'),
 ('fa9', '倉庫 (架空・軽量鉄骨。とても長い名前の例: 千代田第二倉庫 資材置場の建物)', '160', '2022-05-01', 3000000, 19, 'straight_line', 100, 'sold',
  '2025-11-20', 'sale', 1500000, 55000, '架空商事');

COMMIT;
