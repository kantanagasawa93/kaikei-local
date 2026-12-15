@AGENTS.md

# Working agreement (PDCA mode)

- 何でも許可。確認なしで自律的に進めて OK
- ラウンド単位で区切る (1 ラウンド = 1 commit)
- ラウンド開始時に **次候補 4-5 個を提案**。ユーザが「全部やって」「順に」なら全部 1 ラウンドにパック。番号指定ならその候補だけ
- 検証ルーチン: lint → build (Rust + TS) → commit → (許可後) ローカル app 差し替え + 起動

## デプロイコマンド (このプロジェクトは Tauri デスクトップなので "公開先" はリリース DMG)

```bash
# 1) ローカルアプリを最新ビルドに差し替え (実機検証用)
osascript -e 'quit app "KAIKEI LOCAL"' 2>/dev/null; killall kaikei 2>/dev/null; sleep 1
npm run build && npx tauri build --bundles app --debug
rm -rf "/Applications/KAIKEI LOCAL.app"
cp -R "src-tauri/target/debug/bundle/macos/KAIKEI LOCAL.app" /Applications/
codesign --force --deep --sign - --entitlements src-tauri/entitlements.plist --options runtime "/Applications/KAIKEI LOCAL.app"
open "/Applications/KAIKEI LOCAL.app"

# 2) 公式リリース (署名+公証+両アーキ DMG → GitHub Release)
#    ※ ビルド後に **起動中の KAIKEI LOCAL を終了して /Applications を新ビルドに差し替える**
#      (build-all.sh → install-and-open.sh)。ユーザが作業中かもしれない時は先に一言伝えるか、
#      SKIP_LOCAL_INSTALL=1 を付けて差し替えを止める
scripts/release.sh v0.X.Y
```

## コミット文体

タイトル: `PDCA Round <N>: <一言要約>`

本文構造:
```
R<N>-A <要約>:
  - 何をしたか / なぜ / 影響範囲
R<N>-B <要約>:
  ...

検証:
  - cargo check: ✓ / ✗ (errors)
  - tsc --noEmit: ✓ / ✗
  - .app bundle: ✓ / ✗
  - 実機: <あれば>

Co-Authored-By: Claude Fable 5 <noreply@anthropic.com>
```

## 守りどころ
- 写真・領収書データは **ローカル DB と APPDATA 配下のみ**。Claude OCR への送信は明示同意がある時だけ
- migration を増やす時は `migrations.rs` のバージョンを 1 上げる + `lib.rs` の `sql_migrations` Vec に追加
- objc 0.2 + cocoa 0.26 + block 0.1 で FFI を書く慣習。新規 ObjC API は `Class::get` で動的解決 → 古い OS でも crash しない
- `next build` は `next.config.ts` に `output: "export"` がある前提で `out/` を吐く
- アセット URL は asset:// (convertFileSrc) ではなく **`read_image_file` Tauri command + Blob URL** 経由 (パススコープ問題回避)

## 自律検証 (Round 2 で導入、毎ラウンド使用)

ユーザに「アプリ立ち上げて」を頼まずに、Claude 単独で E2E 検証できる:

```bash
scripts/verify-app.sh ui-screenshot  # 起動中の窓をPNGで保存
scripts/verify-app.sh simulate-scan  # ヘッドレススキャン JSON 出力
scripts/verify-app.sh db-dump photo_inbox   # DB を JSON 配列で
scripts/verify-app.sh tail-log 50    # ~/Library/Logs/.../scan.log 末尾
scripts/verify-app.sh smoke          # 上記を順に
```

CLI 直叩き: `/Applications/KAIKEI LOCAL.app/Contents/MacOS/kaikei --verify-help`

## 自律検証 (Round 2 で導入、Round 6 で navigate 追加)

ユーザに「アプリ立ち上げて」を頼まずに、Claude 単独で E2E 検証できる:

```bash
scripts/verify-app.sh navigate /inbox      # アプリ内ナビゲーション (㊎)
scripts/verify-app.sh ui-screenshot        # 起動中の窓を PNG 保存
scripts/verify-app.sh smoke-report         # スキャン+DB+ログ+スクショを Markdown に
scripts/verify-app.sh db-dump photo_inbox  # DB を JSON 配列で
scripts/verify-release.sh v0.3.0           # 公開した DMG の公証・中身 + 自動アップデート用ファイルの署名
node scripts/verify-updater.mjs <フォルダ>  # latest.json + .app.tar.gz + .sig だけを確かめる (release.sh が公開前に呼ぶ)
```

## 実データに触れない検証 (Round 33 で導入)

ユーザの本物のアプリ (/Applications の KAIKEI LOCAL) は使用中のことが多い。**killall / quit は使わない**。
新しいビルドは HOME を差し替えた別インスタンスで動かす:

```bash
APP="$PWD/src-tauri/target/debug/bundle/macos/KAIKEI LOCAL.app"
FAKE=<スクラッチ>/home   # DB・領収書・ログ・WebKit ストレージが全部この下に出来る
open -g -n "$APP" --env HOME="$FAKE" --env CFFIXED_USER_HOME="$FAKE" --env KAIKEI_DISABLE_PHOTO_DELETE=1   # -g: 前面に出さない / 写真の削除は必ず拒否
PID=$(pgrep -f "target/debug/bundle/macos/KAIKEI LOCAL.app/Contents/MacOS/kaikei")
HOME="$FAKE" CFFIXED_USER_HOME="$FAKE" "$APP/Contents/MacOS/kaikei" --navigate=/journals
screencapture -x -o -l <CGWindowID> out.png   # 裏にある窓でも撮れる
kill "$PID"                                    # テスト用だけを PID 指定で止める
```

- 空の `$FAKE` = 新規インストールの再現。実データで試す時は
  `sqlite3 "$REAL/kaikei.db" "VACUUM INTO '$FAKE/.../kaikei.db'"` + `cp -cR receipts inbox` でコピーを作り、
  コピー側の app_settings から `license_key` と `ai_ocr_consent` を消してから起動する (外部送信を起こさない)
- **コピーした DB の中の絶対パスを、コピー先に書き換えてから起動する**: receipts.image_url / photo_inbox.file_path /
  app_settings の値には本物のデータフォルダへの絶対パスが入っている。そのまま起動すると、起動時の掃除
  (purgeOldDismissed など) が本物のファイルを消しうる。`UPDATE receipts SET image_url = replace(image_url, '<本物>', '<コピー>')` 等
- 裏にある窓は WebKit が CSS トランジションと描画を間引く。サイドバーの選択表示が古いまま・
  一覧が空に見えるのは撮るのが早いだけのことが多い → 8 秒以上待って撮り直す
- **ほかの窓に完全に隠れた窓は、まったく描画されない** (キャプチャは真っ白・タイマーも止まり `--navigate` も効かない)。
  画面の動きを確かめる時は、下の「画面を操作して確かめる」(ブラウザ) と「アプリと同じ WebKit で確かめる」を使う
- `npm run test` は本番と同じマイグレーションを当てたインメモリ SQLite で動く (`installTestDb()`)
- この作業環境 (サンドボックス) から本物の DB を `?mode=ro` で開くと `unable to open database file (14)` になる
  (WAL の -shm をデータフォルダに作れない)。-wal ファイルが無い (チェックポイント済み) のを確かめてから
  `sqlite3 "file:$HOME/Library/Application%20Support/dev.kaikei.app/kaikei.db?immutable=1" "VACUUM INTO '<コピー>'"` で取り出す

## 画面を操作して確かめる (Round 35 で導入)

ビルド済みの画面 (out/) を、スクラッチの SQLite に繋いでブラウザで動かす。クリック・入力・取り消しまで確かめられる:

```bash
npm run build
node scripts/preview-db-server.mjs --db <スクラッチ>/kaikei.db --port 4174   # 127.0.0.1 でだけ待ち受ける
# → http://127.0.0.1:4174/review/ をブラウザのプレビュー (preview_start) で開く
```

- Tauri の代わりに、SQL プラグイン・確認ダイアログ (常に OK)・画像の読み出し (DB と同じフォルダの下だけ) を再現する。
  写真・ファイル選択・バックアップなど OS に触る機能は再現しない (呼ばれたら null か空)
- `--db` のファイルが無ければ空の DB を作る (= 新規インストール)。足りないマイグレーションは本番と同じ SQL を当てる
- `--seed scripts/preview-seed.sql` を付けると、新しく作る DB に架空のデータを入れる (既にある DB には入れない)。
  長い店名・未分類・日付の読み違い・科目を決めた取引先など、画面が崩れやすい値を混ぜてある。
  画面を足したら、その画面の「崩れやすい値」もここに足す (実データは書かない)
- **本物のアプリのデータフォルダは開かない** (起動を拒否する)。実データで試す時は、上の手順で作ったコピーを渡す
- 操作の結果は画面だけで判断せず、`sqlite3 <コピー>` で DB の中身も見て確かめる (付け替え → 取り消しで元の値に戻るか、など)
- `/dashboard/` を直接開くと「前回のページ」に戻される (アプリの仕様)。ダッシュボードはサイドバーから移動する
- 窓の幅は既定 1280px・最小 1024px (中身は 960px / 704px)。両方の幅で、表の右端の操作ボタンが隠れないかを見る
- 実データのコピーを開いた画面のスクリーンショットを、リポジトリや外部に出さない
- 自動操作で科目ピッカーを開いた直後に打鍵すると、検索欄にフォーカスが移る前で入力が消える (開いてから 1 秒待つ)。
  行を選ぶとツールバーの並びが変わるので、座標ではなく要素 (ref) を指定して押す
- `.claude/launch.json` (git 管理外) に次を足すと preview_start で起動できる:
  `{ "name": "preview-db", "runtimeExecutable": "node", "runtimeArgs": ["scripts/preview-db-server.mjs", "--db", "<パス>", "--port", "4174"], "port": 4174 }`
- preview_start は、4174 が使えない時に別のポート (4175 など) を割り当てる。その時は `webkit-check.mjs --base http://127.0.0.1:4175`、
  webkit-drive の plan の URL も合わせる。`--seed` は新しく作る DB にだけ使えるので、既にある DB で起動し直す時は launch.json から外す
- XTX の中身を読む時: XSD の `xsd:appinfo` に日本語の項目名がある (例: KOA020-023.xsd の ABB00720 = 「申告納税額」)。
  タグ名をそれに引き当てると、どの欄に何が入ったかが分かる (XSD に通るだけでは、欄の取り違えは見つからない)
- 画面で作った XTX をファイルにする: webkit-drive の js で `URL.createObjectURL` を差し替えて Blob を拾い、「XTX を
  ダウンロード」を押した後に `await blob.text()` を返す → 出力の JSON から取り出して xmllint に通す (ダウンロードはしない)
- 確定申告・e-Tax のページの年分は前の年から選ぶ (今年分は選べない)。申告の画面で確かめる架空データは前の年に置く
- 架空の納税者情報 (app_settings の taxpayer_info) を sqlite3 で入れる時は `CAST(readfile('…json') AS TEXT)`。
  readfile は BLOB を返すので、そのままでは画面が「未登録」と表示する
- ファイルを選ぶ欄 (明細取込の CSV) は、JavaScript で読ませる: `const dt = new DataTransfer(); dt.items.add(new File([csv], "名前.csv"));
  input.files = dt.files;` → `input.dispatchEvent(new Event("change", { bubbles: true }))` (架空の CSV だけ。実物の明細は入れない)
- 固定資産の「手放す」などのダイアログの選択は、ふつうの `<select>` (Radix の Select ではない)。値を入れて change イベントを送れば動く
- 検証用サーバの DB は、当てたマイグレーションを `_preview_migrations` に持つ (`_sqlx_migrations` は無い)。列が増えたかは
  `pragma_table_info('<表>')` で見る
- 年分・口座を選ぶ部品 (Radix の Select) は、ブラウザのプレビューで実際にクリックして選ぶ (`find` で要素を探して ref を押す)。
  WebKit の自動確認 (webkit-drive) は、既定の年分・既定の口座の画面だけを見られる
- 操作の前後で DB を比べる時は、表の中身を並べ替えて書き出す小さなスクリプトを作り、`diff` で比べる
  (「取り消す」で元に戻ったかは、差が 1 行も無いことで確かめる)
- 還付金の受取口座のような利用者自身の値を入れる欄は、架空の値だけで確かめる (サンプル銀行 千代田支店 普通 1234567)

## アプリと同じ WebKit で確かめる (Round 35 の後で導入)

ブラウザのプレビューは Chromium。アプリが実際に使うのは WebKit (WKWebView) で、入力欄の見た目や表の幅の決まり方が違う。
`scripts/webkit-drive.swift` は WKWebView を画面の外に置いたまま動かすので、利用者の画面には何も出ず、
窓が隠れていても描画・タイマーが止まらない。上の検証用サーバを起動してから使う:

```bash
node scripts/preview-db-server.mjs --db <スクラッチ>/kaikei.db --seed scripts/preview-seed.sql --port 4174
node scripts/webkit-check.mjs                       # 全ページを 1024x700 と 1280x840 で開く (3〜4 分)
node scripts/webkit-check.mjs --only /review/ --size 1024x700 --shots <スクラッチ>/shots
swift scripts/webkit-drive.swift <plan.json>        # 操作まで確かめる時 (nav / wait / js / shot / resize)
```

- webkit-check.mjs が見るもの: 例外・console.error / 中身が空 (ページが落ちた) / ページ全体の横はみ出し /
  窓の右に隠れた操作部品 / 表の枠の外に出た操作部品。問題があれば終了コード 1
- 見つけられないもの: 文字の内容のまちがい (余計な「0」など)・見た目の崩れ。`--shots` の画像を自分で見る
- 操作は JavaScript から行う (`el.click()`)。入力欄は、値を入れてから input イベントを送る
  (`Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, v)` → `dispatchEvent(new Event("input", { bubbles: true }))`)
- 結果は画面だけで判断せず、`sqlite3` で DB も見る (架空データだけを入れた DB と比べれば、取り消しで元に戻ったかが分かる)
- 確かめられるのは「WebKit での描画と操作」まで。Tauri の本物のコマンド (写真・ファイル・バックアップ) は通らない
- 選択の部品 (Radix の Select。role=combobox のボタン) は、JavaScript の click() や PointerEvent では開けなかった。
  別の選択肢の画面を見る時は、確認用の DB の方を変えて既定で選ばれるようにする (例: 明細取込は bank_accounts の
  created_at が一番古い口座を開く)
- この Mac の WebKit は最新。最小 macOS 11 の WebKit (Safari 14) での動きは確かめられないので、
  新しい構文・CSS を使う時は対応バージョンを調べる

## 次ラウンド (Round 43) 候補

Round 42 で「土地・建物を売った年の税額 (分離課税・申告書第三表)」「譲渡所得の内訳書【総合譲渡用】・純損失の繰戻し還付請求書・
還付金の受取口座を e-Tax のファイルに」「明細を消す・取り消す / カード 2 枚分をまとめた引き落とし / 法人向けの明細の形式」を入れた。
Round 36〜42 の 7 ラウンド分が未リリース (次は v0.3.8)。推し優先順は ㊀ → ㊁ → ㊂ → ㊃ → ㊄。

### ㊀ v0.3.8 のリリース ★★★★★ (利用者が「リリースして」と言った時だけ)
- 7 ラウンド分 (マイグレーション v17〜v22・テスト 617 → 1165 件) が溜まっている。溜めるほど、一度に変わる量が増える。
  v0.3.7 の明細取込は、多くの銀行・カードの CSV を読み違える (Round 41 で分かった) ので、早く出す意味が大きい
- 手順: バージョンを書いた 3 ファイル (package.json・src-tauri/tauri.conf.json・src-tauri/Cargo.toml。いまは 0.3.7) を上げる →
  `SKIP_LOCAL_INSTALL=1 scripts/release.sh v0.3.8` (手元のアプリは差し替えない) → `scripts/verify-release.sh v0.3.8`
- 公証を待つ間に、出来上がったビルドを空のホームで起動してマイグレーション 22 件を確かめる (v0.3.7 と同じ)。
  実データのコピー (16 版) に v17〜v22 が通ることは Round 42 で確かめた
- docs/changelog.html (LP の更新履歴) は v0.3.0 で止まっている

### ㊁ 申告に付ける書類の続き (所得税) ★★★
- 土地・建物の譲渡 (分離課税。Round 42 で税額と第三表を入れた) の残り:
  - 譲渡所得の内訳書【土地・建物用】(KOC050) を XTX に付ける: いまは確定申告ページに資産ごとの内訳を出して、e-Tax の画面で
    作ってもらっている (土地の面積・買主の住所・代金を受け取った日などは、台帳に無い)
  - 税率が低くなる特例 (10 年を超えて持っていた居住用財産。措法 31 条の 3) は案内だけ / 買換えの特例・取得費が分からない時の
    概算 (譲渡価額の 5%)・住んでいた家を売った損の損益通算と繰越し・優良住宅地の特例は無い
  - 全体で損の年は、申告書に入れない (売ったことを申告書に書いておく時は、e-Tax の画面で第三表と内訳書を足してもらう)
  - 家事でも使っていた建物は、家事の分の償却費相当額を求められないので、計算に入れない (注意を出す)
  - 特別控除の要件は判定しない。台帳から決まる条件 (建物には使えない・長期だけ・取得や譲渡の時期・譲渡価額) だけを選択肢に
    効かせている。低未利用土地の 500 万円 / 800 万円の区域・一緒に売った建物の対価は、利用者が確かめる
  - 第四表を付ける年 (赤字・繰越損失) の分離譲渡の行と (93) は、損失申告用の手引きの記載例に合わせて書いた。e-Tax の
    「内容確認」での帳票どうしの検算は、利用者が試すまで分からない / 住民税 (短期 9%・長期 5%) は計算しない
- 住宅借入金等特別控除額の計算明細書を作らない (控除額を入れてもらうだけ)
- 寄附金は所得控除だけ (政党等寄附金・認定 NPO 法人などの税額控除は e-Tax の画面で) / 雑損失・変動所得・被災事業用資産の
  損失の繰越し
- 2024 年分の定額減税を計算していない (2024 年分を前の年とする繰戻し還付請求書は、⑭ を実際の申告書と比べるよう案内している)
- 繰戻し還付請求書 (KOZ090): 請求の事由 (事業の廃止・相続など)・変動所得・山林所得・退職所得の欄・個人番号は書かない /
  前の年の申告 (青色) がアプリに無い時は作れない
- 譲渡所得の内訳書【総合譲渡用】(KOC020): 売買契約の日・買主の住所と職業・代金の受領状況・購入先は書かない (台帳に無い)。
  2 面 (買換え・交換の特例) は使わない
- 家族 (family-deductions.ts) で扱っていないもの: 国外に住む親族・勤労学生控除・事実婚の判定 (寡婦・ひとり親)・
  扶養していない親族で受ける所得金額調整控除 (第二表の「調整」の印は e-Tax の画面で)・家族のマイナンバー (保存しない)
- 公的年金等以外の合計所得金額 (ABB00775) などの検算は、e-Tax の「内容確認」で利用者が試すまで分からない
- アプリで申告していない年の赤字は、利用者が控えの第四表を見て繰越額を入れる (前の年の申告が DB にある時だけ自動)

### ㊂ 明細取込の残り ★★★ (利用者自身の CSV では、まだ確かめていない)
- 形式は、公開されている例 (伏せ字の実物・家計簿ソフトのテスト用データ) と各社の案内で確かめた。利用者が実際に
  ダウンロードした CSV では試していない (取り込む前の検算が、読み違いを画面に出す)。りそな銀行・三菱UFJカード・au PAY カードと、
  Round 42 で足した形式 (法人向けネットバンキング・BizSTATION・オリコカード・ライフカード) は材料が少ない。
  エポスカードなど確かめられなかった会社は、名前を付けずに「列の名前から判別」で読む
- カードの請求額と引き落としの突き合わせは「同じ金額」だけ (1 回分・同じ支払いの回の 2〜3 回分を足した額・締め日ごとの
  利用の合計)。分割・リボ払い・繰り越し・年会費で額が違うと見つからない (摘要からの判定か、自動登録ルールで未払金にする)。
  締め日は、利用の合計が引き落としと合う日を探すだけ (カードごとの締め日・支払日は覚えていない)
- 残高の列が無い銀行の CSV は検算できない (読めなかった行の件数だけ出す。BizSTATION の入出金明細も残高が無い)。
  片方に残高が無い明細は、重なりの判定に摘要も使う
- 明細を消せるのは、「除外」にした行 (1 件ずつ)・取り込みの記録が無い明細 (まとめて)・取り込みごとの「取り消す」。
  仕訳にした・領収書に結び付けた明細は、先に仕訳を消すか、結び付けを外す。「削除を取り消す」は新しい方から 1 回ずつ (直近 10 回分)

### ㊃ 消費税の続き ★★
- 貸倒れにした売掛金を後で回収した時 (貸倒回収に係る消費税額。いまは e-Tax の画面で入れてもらう。他社ソフトの「課税売回」は
  売上と同じに数える) / 売上の返品・値引きは売上から差し引く経理のまま (申告書 ⑤「返還等対価に係る税額」は使わない)
- 課税売上割合 95% 未満の個別対応方式 (いまは一括比例配分方式)
- 簡易課税の事業区分は売上の科目ごと (仕訳ごとには決められない。1 つの科目に 2 種類の事業が混ざる時は、科目を分けてもらう)
- 3 割特例 (2027・2028 年分) の申告書: e-Tax の様式 (XSD) が公開されたら作る (いまは案内だけ)
- インボイスの見直しは、領収書から作った仕訳だけ (明細取込・仕訳帳で入れた仕訳は、証憑が無いので出さない)。
  新しく取り込む領収書に登録番号が無い時に、最初から「インボイスなし」にはしていない (読み落としで控除を減らすおそれ)
- 同じ免税事業者などからのインボイスなしの仕入が年 1 億円 (2026 年 10 月から) を超える時の判定は注意書きだけ
- 家事共用資産は、買った時の仕訳と台帳が結び付いたものだけ事業の割合で課税仕入に数える。結び付いていないものは注意書きだけ

### ㊄ 車などを手放した時の続き ★★
- 残価設定ローン: 返した時は入れた (Round 41)。乗り続ける時 (据え置いた額を払う・ローンを組み直す) は案内だけ /
  リースの車 (台帳に載せていない車) は扱わない / ローンごとの残高は持っていない (長期借入金の科目の残高を見せるだけ)
- 家事で使っていた割合の分を譲渡所得に入れるかは、利用者が印で決める (「生活に通常必要」かどうかは判定しない。
  印を付けない時は、家事の分を計算に入れない)
- 車の維持費の家事按分: 車両費のほかの科目の候補は、摘要の語 (allocations.ts VEHICLE_COST_WORDS) だけで探す。
  「摘要に含む文字」は 1 つの按分に 1 つ (自動車税と重量税は、別々の按分にする)。高速料金・コインパーキングは候補に出さない
- 土地・建物 (分離課税) は ㊁ へ

### 候補プール
- 貸借対照表 (Round 37) の続き: 期首の残高は「前の年までの仕訳 + 1/1 付の開始仕訳 (資産・負債・元入金だけの仕訳)」から
  求める。アプリを使い始めた年の開始残高を入れる専用の画面は無い (仕訳帳で開始仕訳を入れる) /
  貸倒引当金・減価償却累計額 (間接法) の欄は使っていない
- 支払元 (Round 36) の続き:
  - 明細と領収書の組は「同じ金額」だけ。海外利用の手数料・分割払い・ポイント充当で金額がずれると候補に出ない
  - 写真から取り込む領収書の支払元を、取り込む前に選び直す手段が無い (取り込んだ後に「帳簿の見直し → 支払元」で直す)
  - 二重計上の「1 つにする」は 1 件ずつ (まとめて処理する手段は無い)
- e-Tax (Round 36) の続き: マイナンバー (本人) を出していない (還付金の受取口座は Round 42 で入れた) /
  XSD に通るのは必要条件で、e-Tax の「内容確認」で実際に読み込めるかは、利用者が試すまで分からない
  (以前のコメントにあった「DATA に名前空間を付けない形で e-Tax の表示まで通った」は、XSD と合わないので消した)
- 帳簿の見直し (Round 35) の続き:
  - 取引先の既定科目は 1 つだけ。同じ店で用途が 2 つある時、片方の行がずっと「決めた科目と違う」と表示される
  - 手動登録 (receipts/new) は、仕訳・領収書に partner_id を付けない / 日付の確認 (receipt-date.ts) を画面に出していない
    (登録後に「帳簿の見直し → 日付」では確かめられる)
  - 写真の無い領収書は、取り込んだ日から 7 年以内なら日付を疑わない (本文に別の年が書かれている時だけ出す)
  - 他社ソフトの証憑から取り込んだ領収書は、店名の欄が証憑番号 (`[freee_file_no:…]`) なので取引先タブに出ない
    (店名を読み直す手段が無い)
  - 怪しい日付の件数 (date-review.ts countDateReviewRows) は、数えるたびに領収書の本文を全部読む。ダッシュボード・
    申告の準備状況・見直し画面の操作ごとに走るので、領収書が増えたら数え方を軽くする
  - 取り消しの履歴は直近 10 回分 (undo-stack.ts)。何を取り消すかは選べない (新しい方から順に 1 回ずつ)
- WebKit での確認 (Round 35 の後) の続き:
  - 月で絞り込む欄 (仕訳帳・領収書・明細取込の `type="month"`) は、WebKit ではただの入力欄。いまは書き方を欄の中に
    出しているだけなので、月を選べる部品に替える
  - preview-seed.sql を、請求書にも広げる (領収書・仕訳・取引先・明細・源泉徴収票・固定資産・自動登録ルール・家事按分・
    取り込みの記録は入れた。請求書の表は、長い名前で右端の操作ボタンが隠れないかをまだ確かめていない)
  - ダッシュボードの件数はアニメーションで増えるので、開いた直後のスクリーンショットでは少なく写る
  - preview-seed.sql の 2025 年分には売上が無い。e-Tax の消費税 (簡易課税で 2 種類以上の事業・貸倒れ) は、確かめる時だけ
    2025 年の仕訳を足した (確かめた後で消した)。消費税の申告書を次に直す時は、seed に 2025 年の売上を足すかを決める
- リリース (v0.3.7) の後で分かったこと:
  - アプリ内の自動アップデートを、実際に古い版から通した確認が無い (v0.3.4 で tar を直してから、公開物の署名・中身は
    確かめているが、「今すぐ更新」を押して入れ替わるところは人が見るしかない)。利用者の手元で失敗した時に分かる手段も無い
  - docs/changelog.html (LP の更新履歴) が v0.3.0 で止まっている
  - 裏で起動した検証用インスタンスの窓は、ほかの窓に隠れて白紙にしか撮れない。リリース用ビルドの起動確認は、
    DB (マイグレーション・last_route) とログで判断している
- AI の科目推定 (Round 35) を、実際の領収書で確かめる (架空の 7 枚では全部当たった)。指示文が長くなり、入力トークンが
  1 回あたり約 700 増えた
- 証憑 ZIP 取込の再照合 / Vision フォールバック時の金額
- Vision ハンドラの解放漏れ / launchd の plist パス・引数 / ヘッドレススキャンの停止 / 遅れて届く写真 (スキャン窓の重なり)
- checksum 修復の経路 / updater のオフライン時バナー / 請求書 PDF の改ページ・発注書からの作成
- 取引先「未使用」判定が請求書を見ていない / ocr.ts の Tesseract を CDN から読んでいる
- 科目セレクトに DB の科目 (マスタ取込分) が出ない / 請求書の whAuto が保存されない / 原本 PDF を開くボタン
- journals/page.tsx の分割 (旧 ㊱) / freee・MF エクスポートの税区分マッピング表 (旧 ㊋)
- eslint 既存 6 エラーの解消 (hoisted 関数の使用前参照 / setState-in-effect。どれも Round 38 で触っていないファイル)
- AI 読み取りの残高切れ (`upstream_credits_depleted`) をアプリ側でも分類する (いまは「原因不明」に入る) /
  その時に当日枠切れと同じく端末内 OCR へ切り替えるかを決める (vision-ocr-fallback.ts isQuotaError)
- AI OCR の推定コスト表示 (0.02 円/回) を現行モデルの料金とトークン数で見直す / 実際の領収書写真で新モデルの読み取り精度を確かめる
- プライバシーポリシー (legal) の送信先が未登録の `api.kaikei-local.com` のまま (実際は api-server-lac.vercel.app)
- 写真アプリからの削除 (Round 34) の続き: ドラッグ&ドロップ・スマホ取込で入れた元ファイルを消す / 1 件ずつ確定した時の扱い /
  重複として統合した写真の元も消すか
- 期間指定スキャン (Round 34) の続き: 物理削除済み (破棄から 90 日) の写真が、古い期間を再スキャンすると候補に戻る
- api-server (Vercel) は 2026-11-26 に本番デプロイ済み (`cd api-server && vercel --prod` → api-server-lac.vercel.app):
  OCR の利用回数を失敗時に返す / 台帳に届かない時は 503 / Stripe webhook は secret 未設定なら拒否 /
  上流 (Gemini) の前払いクレジット切れ (402) は 503 + `code: upstream_credits_depleted` で返す (api-server/lib/gemini-errors.ts) /
  モデルは gemini-3.5-flash-lite (2.5-flash は 2026-12-01 に自動で切り替わるため先に移行。設定は api-server/lib/gemini-config.ts)。
  本番の env は GEMINI_API_KEY / OWNER_LICENSE_KEY / APP_SECRET のみ = **ライセンス台帳 (Upstash) と Stripe は未設定**。
  オーナーキー以外は使えない状態なので、ライセンスを販売するならここの整備が先

### ✓ Round 42 で完了した項目 (履歴) — テーマ「土地・建物を売った年の税額 (第三表) / 内訳書・繰戻し還付請求書・還付金の受取口座 / 明細を消す・まとめた引き落とし」(未リリース)
- 土地・建物の譲渡 (separate-transfer.ts・components/tax-return/SeparateTransferCard.tsx): 資産ごとの差引金額 → 損を、同じ区分 →
  もう一方の区分の益から差し引く (特別控除を受けない益から先に。措令 20 条 7 項の順) → 特別控除 (利用者が資産ごとに選ぶ。
  特例ごとの上限と、年に合わせて 5,000 万円・措令 24 条の順) (computeSeparateTransfer)。建物には使えない特例 (landOnly)・
  長期だけ (longOnly)・取得や譲渡の時期と譲渡価額 (35 条の 2・35 条の 3) に合わない特例は、選択肢に出さない
  (separateSpecialUnavailable)。税額 = 区分ごとに千円未満切捨て × 短期 30%・長期 15%。所得控除の引き切れない分は
  短期 → 長期の順に差し引く (separateTax)
- 確定申告の計算 (income-tax-return.ts computeIncomeTaxReturn): 益 (特別控除の前) を合計所得金額・総所得金額等に入れる /
  事業の赤字・繰越損失は、この益から差し引かない / 全体で損の年は申告書に入れない / migration v22 (tax_returns.separate_detail =
  選択と結果の JSON・separate_tax。income_tax は分離課税を含む額 = 申告書の ㉜、taxable_income は総合課税の分だけ = 第三表の (78))。
  国税庁「譲渡所得の申告のしかた」の記載例と同じ数字になることを、テストにした
- e-Tax (koa020.ts・mapping.ts separateToReturnData): 第三表 (KOA020-3。短期・長期の一般分・特例適用条文・所得の生ずる場所)。
  第三表を付ける年は、第一表の ㉛ を空欄にして ㉜ に (94) を書く。第四表を付ける年は第三表を出さず、第四表 (一) の分離譲渡の行
  (通算した後の額を上の段・通算する前の額を下の段に括弧書き bracketedAmount)・第四表の (79) 特別控除額の合計額と
  特例適用条文・(93) に書く (番号は帳票ごと。第三表の (79) は、短期の課税される所得金額)。
  確認用 PDF (pdf.ts)・確定申告ページの PDF 出力 (pdf-export.ts) にも出す。台帳が計算の後で変わった時は知らせる
  (cross-check.ts crossCheckSeparateTransfers・確定申告ページの separateStale)
- 譲渡所得の内訳書【総合譲渡用】(etax/koc020.ts): 確定申告ページで保存した内訳 (transfer_detail) から、資産ごとに 1 枚
  (taxReturnToTransferStatements・transferStatements)。特別控除 50 万円は、短期の益から先に、益のある資産に割り当てる。
  同じ資産の事業の分と家事の分は 1 枚にまとめる。RKO0010 の中で KOB210 の後ろに並べる
- 純損失の繰戻し還付請求書 (etax/koz090.ts。手続き PKO0220・帳票 KOZ090): 還付金額は請求書の計算書の順 (income-tax-return.ts
  lossCarrybackClaim: ⑬・㉑ は百円未満切捨て・⑮ は千円未満切捨て・㉒ = ⑬ − ㉑ と ⑭ の少ない方)。⑭ に分離課税の税額を入れない
  (taxBeforeWithholdingForCarryback)。e-Tax ページに計算と「繰戻し還付請求書を作る」(作る直前に、両方の年の申告を読み直す)。
  作れない時 (純損失が無い・繰り戻す額が無い・還付が 0 円など) は、ファイルを作らずに理由を出す (lossCarrybackClaimProblems)
- 還付金の受取口座 (etax/refund-account.ts・settings/etax): 納税者情報 (app_settings の taxpayer_info の refund_account) に、
  銀行など / ゆうちょ銀行の口座。税金が戻る申告書 (所得税 ABB00950・消費税 AAI00190 / ABH00190) と請求書 (FJJ00000) の時だけ、
  IT 部に KANPU_KINYUKIKAN を出して帳票から指す (incomeReturnHasRefund・shohiHasRefund)。名前の終わりの「銀行」「支店」は、
  種類の属性に任せて外す。途中まで入れた口座は、口座ごと出さない。納税者情報の保存は setSetting を通す (失敗を投げる)
- 明細を消す (bank-journal.ts): deleteStatementRows (1 件ずつ。まだ何もしていない明細だけ)・deleteUnrecordedStatementRows
  (取り込みの記録が無い明細をまとめて)。undoStatementImport も同じ処理を通る。消す前の値を undo-stack (statement_delete_undo) に
  積み、「削除を取り消す」(undoStatementDelete) で、同じ id・状態・取り込みの記録のまま戻す。消した後に同じ CSV を取り込み直して
  あれば、二重にしない。明細が 1 件も残らなくなる取り込みの記録は、一緒に消す (請求額の突き合わせに使われ続けないように)
- まとめた引き落とし (card-settlement.ts findCombinedEvidence・basis = combined): 同じ支払いの回 (支払日が 3 日以内。支払日が
  分からない時は、利用の期間を合わせて 31 日以内) の明細 2〜3 回分を足した額と同じ出金。1 回分とそのまま合う出金・明細は、
  足す組に使わない。同じ数の組が 2 つあって決められない時は、根拠にしない
- 読める形式 (bank-csv.ts): 法人向けネットバンキングの入出金明細照会 (anser-ib)・三菱UFJ銀行 BizSTATION (入出金明細と、
  見出しの無い明細照会 readBizStationRecords)・オリコカード・ライフカード / 2 桁の年は、令和として読んだ日付が「10 年前〜明日」に
  入れば令和 (shortYear) / 摘要が空の行の代わりの列 (descFallback)・取消の印 (flag)・キャッシング (kind)・形式ごとの明細の
  終わり (endsAt)
- 架空データ (preview-seed.sql に、家族カードとまとめた引き落とし・取り込みの記録が無い明細・短期の損になる倉庫を追加) で、
  確定申告 (特別控除と所在地 → 計算 → DB と手計算) → e-Tax の XTX (第三表の年・第四表の年・還付になる年を、WebKit で作って
  xmllint) → 繰戻し還付請求書 (PKO0220 の XSD に通す) → 納税者情報の口座の保存 / 明細取込 (1 件ずつ消す・まとめて消す・
  CSV の取り込みを取り消す、のどれも「削除を取り消す」で DB が元に戻る。まとめた引き落としを未払金の支払いに) を確かめた
- 画面で見つけて直したもの: 台帳の日付・金額から使えないと分かる特別控除 (35 条の 2・35 条の 3) が選択肢に出る /
  条文の表記の空白 (「34 条の 2第 1 項」) / 確定申告ページ・固定資産台帳に「e-Tax 用のファイルには入りません」「計算には
  入れません」の古い案内が残っていた / 取り込みの記録が無い明細が、すべて処理済みの時の説明 / 選べない選択欄が、WebKit では
  選べる時と同じ見た目
- migration v17〜v22 は、実データのコピー (16 版) に当てて通ることを確かめた (integrity_check・foreign_key_check・件数が
  変わらない)。デバッグ版を空のホームで起動して、22 件が当たることも確かめた
- テスト 1081 → 1165 件 (Rust 14 件は変わらず)

### ✓ Round 41 で完了した項目 (履歴) — テーマ「明細 (CSV) の読み方の作り直し / カードの請求額との突き合わせ / 車の維持費の按分・残価設定ローン・土地と建物」(未リリース)
- 明細の読み方 (bank-csv.ts を書き直し): 見出しの行を先頭 40 行から探し、見出しの名前から列を決める (detectBankColumns /
  detectCardColumns。何列目かの決め打ちをしない)。日付が年・月・日の 3 列 / 摘要の続きの列 (DESC_CONTINUATIONS) /
  金額ではない列を除く語 (notUsageAmount) / 払い戻しの列 / 行ごとの請求額の列 (billed) / 見出しの前の支払日・請求額 (readPreamble) /
  見出しの無い形式 (readVpassStyle・readHeaderlessCard) / 別の節の見出しで止める (bodyRows)。確かめた形式 (FORMATS・VPASS_FORMATS) に
  当たれば名前を付け、当たらなければ「汎用 (列の名前から判別)」。口座の種類と違う明細は mismatch で返して、取り込まない。
  CSV の分け方 (csv-import.ts parseCSV): 引用符の中の改行・カンマ・`""`。引用符が閉じないファイルは、1 行ずつ読み直す
- 取り込む前の検算 (statement-check.ts): 銀行 = 残高の列で、入金・出金と残高の動きを全部の行で確かめる (checkBalances。
  逆に読めた時は reverseDirections で入れ替えて知らせる) / 直前の行の内訳を外す (bank-csv.ts dropBreakdownRows) /
  カード = 見出しの前・合計の行の請求額と、行ごとの請求額の合計・利用の合計を比べる / 読めなかった行・日付の無い行・
  前回の引き落としの行・先の日付を知らせる (statementCheckNotes)
- 取込済みとの重なり (bank-journal.ts matchStatementRows): 残高のある明細は日付・金額・向き・残高で比べ、摘要が詳しくなった時は
  取込済みの摘要を直す。片方に残高が無い時だけ、摘要も比べる
- 取り込みの記録 (migration v21: bank_statement_imports・bank_transactions.import_id): CSV ごとに形式・期間・件数・合計・請求額・
  支払日を残す (loadStatementImports)。「取り消す」は、まだ何もしていない明細だけを消す (undoStatementImport)。「除外」→「戻す」
- カードの請求額と引き落とし (card-settlement.ts): 銀行口座の出金と同じ金額を、カードの明細の請求額 (statement_total) →
  その取り込みの利用の合計 (import) → 締め日ごとの利用の合計 (period) の順に探す (findSettlementEvidence・loadSettlementEvidence・
  loadImportSettlements)。明細取込の行・仕訳のダイアログ (settlementHint)・カードの口座の取り込みの記録に出す。
  摘要の判定: 濁点が別の 1 文字の摘要 (normalizeStatementText)・カード会社のカナ書き / デビット・ローン・ATM・振込は除く
  (cannotBeCardSettlementText)
- 家事按分 (allocations.ts): 摘要の文字で絞る按分 (migration v21: biz_allocations.match_text。allocationMatcher が、明細ごとに
  当たる按分を 1 つに決める。長い文字が先・文字の無い按分は「それ以外の分」)。消費税 (consumption-tax.ts) も同じ決め方で、
  明細ごとに事業の割合を掛ける。車両費のほかの科目の、車の維持費らしい支払いを候補に出す (vehicleCostCandidates)
- 残価設定ローン (fixed-assets.ts・depreciation.ts): 手放し方に「返した」(return)。譲渡価額 = 据え置いた額 − 精算金 (returnPriceOf)。
  仕訳は 借方 長期借入金 (据え置いた額) / 貸方 資産 (帳簿価額)、差額は事業主借・事業主貸、精算金と費用は払った所から。
  譲渡所得 (総合課税) と消費税の課税売上にも入る (isTransferKind)。ダイアログに長期借入金の残高 (loadLoanBalance)
- 土地・建物 (fixed-assets.ts separateTransferPartsForYear・isLongTermRealEstate): 売った年の確定申告ページに、分離課税の内訳を出す
  (税額の計算・e-Tax のファイルには入れない)
- 架空データ (preview-seed.sql に、取り込みの記録・請求額と同じ金額の引き落とし・摘要で絞った按分・車の税金と保険・
  残価設定ローンの車・売った土地と建物を追加) で、CSV の読み取りと検算 (カードの形・口座情報の行と内訳の行がある銀行の形・
  入出金が逆・読めない行・口座の種類の違い・明細ではないファイル) → 取り込み → 取り消し (DB が元に戻る) / 金額で見つけた
  引き落としを未払金の支払いに (行のボタン・仕訳のダイアログ) / 除外 → 戻す / 台帳の「返した」→「取り消す」(DB が元に戻る) /
  按分の追加 → 再計算 → 削除 / 土地・建物の内訳 / 2025 年分の消費税 (建物は課税売上・土地は非課税売上) を確かめた。
  金額は手計算と照らした
- 公開されている見本のファイルで、新しい読み方を確かめた (銀行 5 つ・カード 4 つ)。見本の行はリポジトリに入れていない
  (テストは、形だけを写した架空の値)。利用者自身の CSV は、手元に無かったので試していない
- 画面で見つけて直したもの: 消費税ページが、家事でも使う固定資産の家事の分を「家事按分の家事の分」に足して出していた
  (按分の無い年にも出ていた) / 家事按分の表が、最小の窓幅で枠より広い / 取り込みの記録が増え続ける (新しい 3 件だけ出す) /
  台帳の「返した (残価設定ローン) (代金 …)」と、かっこが 2 つ並ぶ / 家事按分の削除ボタンに名前が無い
- migration v17〜v21 は、実データのコピー (16 版) に当てて通ることを確かめた (integrity_check・foreign_key_check・件数が
  変わらない)。デバッグ版を空のホームで起動して、21 件が当たることも確かめた
- テスト 964 → 1081 件 (Rust 14 件は変わらず)

### ✓ Round 40 で完了した項目 (履歴) — テーマ「家族の控除・寄附金 / 繰戻し還付 / 簡易課税で 2 種類以上の事業・貸倒れ / 手放した時の続き」(未リリース)
- 家族の控除 (family-deductions.ts・components/tax-return/FamilyCard.tsx): 配偶者・親族の生年月日と合計所得金額・障害・本人の区分
  (寡婦・ひとり親) から、配偶者控除・配偶者特別控除・扶養控除 (特定・老人・同居老親等)・特定親族特別控除 (2025 年分から)・
  障害者控除・寡婦控除・ひとり親控除を、本人の合計所得金額とあわせて計算する (computeFamilyDeductions)。所得の要件は年分で
  変わる (dependentIncomeLimit: 2020〜2024 年分 48 万円・2025 年分 58 万円・2026 年分から 62 万円)。家族を入れない年は、
  これまでどおり控除の額を入れる。入力の不足・食い違い (problems) は注意に、決まりどおりで受けられない理由 (notes) は説明に出す
- 寄附金控除 (income-tax-return.ts donationDeductionOf・DonationsCard.tsx): 合計と総所得金額等の 40% の少ない方 − 2,000 円。
  ふるさと納税の額は、第二表の「都道府県、市区町村への寄附」(ABI00240) にも書く
- migration v20: 税区分 BD10・BD08R (貸倒れ) / fixed_assets の disposal_cost・disposal_private_taxable・disposal_buyer /
  tax_returns の specific_relative_deduction・disability_deduction・single_parent_deduction・donation_deduction・
  deduction_detail (家族と寄附金の JSON)・loss_carryback
- 純損失の繰戻し (estimateLossCarryback): 繰り戻す額を入れると、前の年の申告から還付の見込みを出す (前の年の課税される
  所得金額まで)。繰り戻した分は、翌年の繰越しから除く (carriedLossesFromReturns)。前の年の申告を後から直した時の食い違いを、
  確定申告ページと e-Tax ページで知らせる (carriedLossMismatches・crossCheckCarriedLosses)。還付請求書は作らない
- e-Tax (koa020.ts・mapping.ts・codes.ts): 第一表の各控除・給与の「区分」(所得金額調整控除。ABB00075)・配偶者の合計所得金額 /
  第二表の本人・配偶者・親族に関する事項と寄附金控除に関する事項 / 第四表 (一) の総合譲渡の行と損益の通算 (lossFormAmounts) /
  全額を繰り戻す年も第四表を付ける / 生年月日の和暦 (birthdayToWareki) / 確認用 PDF に家族・寄附金・譲渡・第四表の内訳。
  Round 39 のまちがいを直した: 第一表の総合譲渡 短期 (ケ)・長期 (コ) に収入金額を書いていた → 特別控除の後の所得 (transferForReturn)
- 簡易課税で 2 種類以上の事業 (consumption-tax.ts computeSimplifiedCredit・salesByKubunOf): 売上の科目ごとに事業区分を選ぶ
  (consumption_tax_choices の kubunByAccount)。付表 5-3 と同じに、税率の列ごとに原則計算と特例計算 (1 種類で 75% 以上・
  2 種類で 75% 以上) を求め、控除が一番多い計算を選ぶ。固定資産を売った代金は第四種。e-Tax の申告書 (事業区分ごとの課税売上高は
  千円未満四捨五入 toThousandYen)・付表 5-3 に、事業区分ごとの欄と選んだ計算を書く
- 貸倒れ (tax-classes.ts の bad_debt): 税区分「貸倒れ」の額に含まれる消費税額を、貸倒れに係る税額として差し引く (本則・簡易・
  2 割特例。申告書 ⑥ と付表にも)。他社ソフトの「課税売倒」などを取り込む (journal-commit.ts)。貸倒金 (617) に税区分「貸倒れ」が
  無い額は、消費税ページで知らせる。売上の返品・値引きは、売上から差し引く経理のまま
- 手放した時 (fixed-assets.ts・depreciation.ts・income-tax-return.ts): 譲渡費用 (代金から差し引かれた・口座・現金・個人のお金で
  払った。事業の経費にせず、譲渡所得から差し引く) / 売った相手 / 代金をローンの返済に充てた (長期借入金 241) /
  「家事で使っていた割合の分も、譲渡所得に入れる」の印 (privateTransferPartOf。取得費は、耐用年数の 1.5 倍の年数・旧定額法で
  減った分を引く nonBusinessDepreciation。家事の分の損は、ほかの譲渡の益からだけ差し引く) / 確定申告ページに資産ごとの内訳 /
  明細取込で、下取りに出した額が未収入金の残高より多い時の注意 (JournalizeDialog.tsx)
- 架空データ (preview-seed.sql に、貸倒れ・2 つ目の売上科目・家族と寄附金のある前の年の申告・赤字の年とその前の黒字の年・
  譲渡費用と家事の分のある手放した資産を追加) で、消費税ページ (事業区分・付表 5-3 の計算・試算) / 確定申告 (家族を写す・寄附金・
  繰戻し・繰越損失の食い違いの案内 → 直す) / 台帳の「手放す」(譲渡費用・家事の分・ローン) →「取り消す」(DB が元の値に戻る) /
  明細取込の下取りの注意 / e-Tax の XTX (WebKit で作って xmllint: 所得税 = 第一表〜第四表・決算書、消費税 = 簡易課税用 +
  付表 4-3・5-3) / 確認用 PDF を確かめた。金額は手計算と照らした
- 画面で見つけて直したもの: 金額を変えた試算が、事業区分ごとの売上を捨てて税額が 3 倍になる / 決まりどおりの上限 (寄附金の 40%・
  家族の所得の上限) を「この計算結果は、そのまま申告に使えません」の枠に出していた / 前の年を繰戻しに変えた後、翌年分の
  繰越損失が古い額のままでも案内が出ない / 家族から判定した所得金額調整控除が、利用者の印として読み戻される /
  譲渡所得の説明に資産の名前が 2 回出る / 確認用 PDF で、長い名前が隣の列に重なる・見出しの線が最初の行の文字に掛かる /
  補助金の明細書の案内が、台帳で入れられるようになった項目も「e-Tax の画面で」と言っていた
- コードを読んで見つけて直したもの: 決算書の減価償却の取得年月・補助金の明細書の日付の元号を、年だけで決めていた
  (2019 年 1〜4 月が令和 1 年になる。etax/codes.ts isoToWareki・yearMonthToWareki)
- migration v17〜v20 は、実データのコピー (16 版) に sqlite3 で当てて通ることを確かめた (integrity_check・foreign_key_check)。
  デバッグ版を空のホームで起動して、20 件が当たることも確かめた
- テスト 863 → 964 件 (Rust 14 件は変わらず)

### ✓ Round 39 で完了した項目 (履歴) — テーマ「2 割特例の申告書 / 車などを手放した時 / インボイスの無い仕入」(未リリース)
- 消費税の申告書 (etax/shohi-fuhyo.ts・rsh0010.ts・rsh0030.ts・mapping.ts): 2 割特例 = 一般用 (RSH0010) + 付表 6 (SHB070。
  consumptionResultToSpecialData) / 本則 = 付表 1-3 (SHB017)・2-3 (SHB033) / 簡易 = 付表 4-3 (SHB047)・5-3 (SHB067) /
  中間納付 (消費税ページで年分ごとに保存 = app_settings consumption_tax_interim。申告書の中間納付税額・中間納付還付税額) /
  3 割特例は様式が無いので作らない (案内だけ)。すべて xsd-conformance.test.ts で xmllint に通す
- インボイスの無い仕入 (tax-classes.ts・consumption-tax.ts・invoice-review.ts): migration v19 で税区分 P10N・P08RN /
  控除は仕入の日で経過措置の割合 (noInvoiceCreditPercent: 2023-10 から 80%・2026-10 から 70%・2028-10 から 50%・
  2030-10 から 30%・2031-10 から 0) を税率ごとに掛ける (transitionalCredit)・付表 2-3 にも分けて書く /
  他社ソフトの「課対仕入(控80)10%」などを取り込む (journal-commit.ts normalizeTaxCode) /
  帳簿の見直しの「インボイス」タブ (components/review/InvoiceReviewTab.tsx): 登録番号 (T + 13 桁) が本文にも取引先マスタにも
  無い 1 万円以上の領収書の仕訳を出す (少額特例 2029-09 まで・2023-09 までの仕入は出さない)。税区分だけを付け替え
  (税額の欄は変えない)、取り消しは undo-stack (自分が書いた値のままの行だけ戻す)。「このままでよい」は金額と組で覚える /
  消費税ページに件数と案内
- 車などを手放した時 (fixed-assets.ts・depreciation.ts・income-tax-return.ts): migration v19 (fixed_assets の disposal_kind・
  disposal_price・disposal_journal_id・expense_rule・subsidy_grantor_kind・subsidy_fixed_on / tax_returns の transfer_income・
  transfer_detail) / 台帳の「手放す」(planDisposal → disposeFixedAsset): 手放した月までの償却を仕訳化 (年末の償却を仕訳化済み
  なら作り直す・後の年を仕訳化済みなら断る) + 手放した時の仕訳 (売った = 代金 / 下取り = 未収入金 122 / 売却益・売却損は
  事業主借・事業主貸 / 廃車 = 固定資産除却損 625 (事業の割合の分) と事業主貸) / 「手放したのを取り消す」(cancelDisposal) /
  譲渡所得 (総合課税): 事業の割合の分の収入 − 取得費、5 年以内は短期 (isLongTermTransfer)、特別控除 50 万円 (短期から)、
  長期の 1/2 (computeTransferIncome・combineWithTransfer)。e-Tax 第一表 ⑪・第二表の内訳 (KOA020 ABX00000) /
  消費税: 売った・下取りの代金の事業の割合の分を課税売上に (addAssetSales) / 一括償却資産 (lump_sum・3 年で均等。手放しても
  続ける) と少額減価償却資産の特例 (small_business・30 万円未満、2026-04 から 40 万円未満・年 300 万円まで。smallBusinessTotal) /
  国庫補助金等の明細書の「交付した者の区分」(BUM00000。kubun_CD で包む)・「返還を要しないことが確定した日」
- 明細取込 (bank-journal.ts・JournalizeDialog.tsx): 資産を買った時の下取り (未収入金 122)・ローン (長期借入金 241) で
  取得価額を全額に / 長期借入金を選んだ出金は、元本と利息 (利子割引料 615・非課税) に分ける / 結び付けの候補に、手放した資産を
  出さない
- 家事按分 (allocations.ts sharedVehicles): 事業で使う割合が 100% でない車を出し、車両費 (623) を同じ割合で按分に追加する
- 架空データ (preview-seed.sql に登録番号の無い領収書・売った車と前の年までの残高・一括償却・少額特例を追加) で、
  インボイスの見直し (付け替え・このままでよい・取り消し) / 確定申告の譲渡所得と繰越損失 / e-Tax の XTX (WebKit で作って
  xmllint: 第二表の譲渡所得・第四表・手放した資産の減価償却の欄・2 割特例の申告書 + 付表 6) / 明細取込の下取り・ローン・
  ローンの返済 / 台帳の「手放す」→「取り消す」(DB が元の値に戻る) / 家事按分の車の案内 を確かめた
- 画面で見つけて直したもの: 明細取込の「登録済みの資産に結び付ける」に、売った車が出る / 固定資産台帳の合計の行に
  期末残高が無い / e-Tax ページの説明が「消費税の付表は入っていない」のまま / 家事の割合の分の譲渡を「税金はかからない」と
  言い切っていた (レジャーにも使う車は課税) / 第四表と譲渡所得が重なる年の注意が e-Tax ページに出ない
- migration v17〜v19 は、実データのコピー (16 版) に sqlite3 で当てて通ることを確かめた (integrity_check・foreign_key_check)
- テスト 808 → 863 件 (Rust 14 件は変わらず)

### ✓ Round 38 で完了した項目 (履歴) — テーマ「車などを買った時 / 所得税の続き / 明細取込・自動登録ルール」(未リリース)
- 固定資産を買った時 (fixed-assets.ts・bank-journal.ts・components/transactions/JournalizeDialog.tsx): 明細取込の
  「科目を確かめて仕訳にする」(科目・税区分・摘要を選ぶ。10 万円以上の出金に固定資産を案内) / 資産の科目で仕訳すると
  台帳に登録、または登録済みの資産に結び付け (fixed_assets.purchase_journal_id) / 税区分は taxCodeForBankChoice
  (買った時は課税仕入・土地は非課税・資産への入金は対象外) / 補助金 (migration v18 の subsidy_*): 取得価額から差し引いて
  償却 (depreciableCost)・入金を資産の科目で仕訳すると補助金として記録 (addSubsidyToAsset)・e-Tax に国庫補助金等の明細書
  (etax/kob210.ts)・決算書の減価償却の欄に差し引いた額と摘要 / 補助金らしい入金 (looksLikeSubsidyText) は雑収入・不課税を
  候補に / 家事共用資産は、買った時の仕訳と結び付いていれば事業の割合だけを課税仕入に (consumption-tax.ts assetPurchases) /
  台帳: 中古の耐用年数 (簡便法)・台帳と帳簿の年末の照合 (compareLedgerWithBooks)・作り直す (findStalePostings)
- 所得税 (income-tax-return.ts・tax-calculator.ts): 公的年金等 (calculatePensionIncome。年金以外の所得が 1,000 万・
  2,000 万円を超える時の減額) / 所得金額調整控除 (子ども等は印を付けて・年金と給与は自動) / 純損失の繰越し (3 年・青色だけ・
  古い年から・carriedLossesFromReturns で前の年の申告から求める・基礎控除は繰越控除の前の合計所得で) / 住宅借入金等特別控除
  (百円未満切捨て・所得税が上限・復興特別所得税は控除後の額から) / 配偶者控除の上限の注意 (spouseDeductionCap) /
  migration v18 (withholding_slips を作り直して CHECK に pension・pension_over_65 / tax_returns に合計所得・純損失・繰越・
  住宅・調整控除・年金の列。既存の行の合計所得・純損失は保存済みの額から求める)
- e-Tax: 第四表 (KOA020-4・KOA020-5。繰越損失を使う年・純損失が出た年) / 第一表の公的年金等の所得 (ABB01060)・
  公的年金等以外の合計所得金額 (ABB00775)・雑所得の源泉徴収税額 (ABB00810)・繰越損失額 (ABB00830) / 所得の内訳に
  「雑（公的年金等）」/ 確認用 PDF に第四表 / 辻褄チェックに年金の源泉徴収票・調整控除・住宅ローン控除の案内
- 明細取込・ルール (bank-csv.ts・auto-rules.ts・recurring.ts・card-settlement.ts): CSV は見出しから列を探して読む
  (出金欄のマイナス・カードの返品・見出しが 1 行目に無い・年の無い日付・列の並び) / ルールは正規化した文字で当てる
  (ruleTextMatches) / 見直したほうがよいルール (findStaleRules) とまとめて無効化 / 画面で出した候補の採用・却下を数える
  (choice.ruleId) / 仕訳の画面から自動登録ルールを作る (createRuleFromChoice) / 定期取引の入金 (pickRecurringLine) /
  手で入れたカードの引き落としの仕訳も見直しに出す
- 架空データ (preview-seed.sql に固定資産・補助金・車の代金と補助金の明細・公的年金・自動登録ルール・前の年の赤字を追加) で、
  確定申告の計算 (DB と手計算) → e-Tax の XTX (WebKit で作って xmllint で XSD に通す: 第四表・国庫補助金等の明細書・
  減価償却の欄・貸借対照表) / 明細取込で車の代金を台帳に登録 → 補助金の入金を資産に記録 / 減価償却の仕訳化 /
  ルールの見直し を確かめた
- 画面で見つけて直したもの: 固定資産台帳が、後の年に買った資産を前の年分に「償却済み」として出し合計に入れる /
  資産の名前の既定が明細の摘要 (決算書に載る) / 科目を選び直しても候補の出所の説明が残る / 補助金の入金の候補が売上高 /
  自動登録ルールの表 (9 列 → 5 列に) と固定資産台帳の表 (取得日を名前の下に) で、長い科目名・資産名があると右端の
  削除ボタンが枠の外に出る
- migration v17・v18 は、実データのコピー (16 版) に sqlite3 で当てて通ることを確かめた (integrity_check・foreign_key_check)
- テスト 680 → 808 件 (Rust 14 件は変わらず)

### ✓ Round 37 で完了した項目 (履歴) — テーマ「貸借対照表 / 給与所得のある年の申告 / カードの引き落とし」(未リリース)
- 貸借対照表 (etax/mapping.ts buildBalanceSheet): 元入金 = 期首の資産 − 負債 / 事業主貸・事業主借 (その年の分) /
  青色申告特別控除前の所得金額 (損益計算書の aoiro_mae) を負債・資本の側に / 決算書に欄の無い科目は追加の行
  (KOA210 の AMG00025・AMG00460>AMG00465。資産・負債それぞれ 7 行まで、超えた分は「その他」) / 棚卸資産 (500・502) を
  売上原価の期首・期末に / 科目の名前・区分は AccountDirectory (accounts.ts loadAccountDirectory。マスタ取込の科目も引ける)。
  e-Tax ページの辻褄チェック (cross-check.ts) に、貸借の不一致・マイナスの現金や未払金・年の途中の元入金の動きを足し、
  印刷用 PDF の貸借対照表に全部の欄を出す。balance-sheet.test.ts で「資産の合計 = 負債・資本の合計」を期首・期末に確かめる
- 給与 (income-tax-return.ts): migration v17 (withholding_slips.income_kind = salary / business・shumoku /
  tax_returns.salary_revenue・salary_income・extra_social_insurance・extra_withholding。これまでの入力から源泉徴収票の分を
  差し引いて extra_* に移す) / 給与所得控除の表 (tax-calculator.ts calculateSalaryIncome。2024 年分まで・2025・2026–27・2028〜) /
  computeIncomeTaxReturn (確定申告ページの計算を切り出し: 損益通算・基礎控除は合計所得で・源泉徴収票の保険料控除で空欄を補う・
  注意書き) / 源泉徴収票ページの作り直し (種類・種目・所在地・直す・削除・報酬らしい「給与」の注意) /
  KOA020 の給与欄 (ABB00080・ABB00370・ABB00410。赤字はマイナスのまま) と所得の内訳 (給与 / 営業等) /
  cross-check に、所得の内訳の給与と申告書の給与の収入の照合・源泉徴収税額の内訳
- カードの引き落とし (card-settlement.ts): 摘要を正規化 (NFKC・長音・空白・小さいカナ) してカード会社の名前で判定。
  デビット・ATM・振込・ローンなどは除く / 「カード」だけの行 (通帳の ATM 引き出し) は数えない /
  bank-journal.ts journalizeBankTransaction(asCardSettlement) で 借方 未払金 (210) / 貸方 口座 (税区分 OUT) /
  明細取込に案内と、引き落としを経費で仕訳しようとした時の確認 / 見直しの支払元タブに「経費で仕訳したカードの引き落とし」
  (reassignLines で 210 へ。取り消し可)
- 架空データ (preview-seed.sql に源泉徴収票・カードの引き落とし・ATM の行を追加) で、源泉徴収票の登録・直す・種類の付け替え →
  確定申告の計算 (DB と手計算) → e-Tax の XTX (WebKit で作って xmllint で XSD に通す・給与欄と所得の内訳) /
  明細取込の「未払金の支払いとして仕訳」/ 見直しの「未払金の支払いに直す」→ 取り消し (元の科目・税区分・税額に戻る) を確かめた
- migration v17 は、実データのコピー (16 版) に sqlite3 で当て、空のホームで起動した新しいビルドで 17 件が当たることを確かめた
- テスト 617 → 680 件 (Rust 14 件は変わらず)

### ✓ Round 36 で完了した項目 (履歴) — テーマ「支払元 / 消費税の計算 / e-Tax の XSD 適合」
- 支払元 (payment-source.ts): これから登録する領収書の支払元 (仕訳の貸方) を選ぶ — 事業用の現金 / 個人のお金で立て替える
  (事業主借) / 支払方法ごと (現金・カード・電子マネー・読み取れない → 現金・事業主借・未払金・普通預金)。未設定はこれまでどおり現金。
  支払方法は領収書の「支払いの行」からだけ読む (お釣り → 現金 / クレジット・売上票 → カード / 交通系 IC・QR → 電子マネー)。
  写真からの取り込み (auto-journal.ts) と手動登録 (receipts/new。選び直せる・読んだ根拠を出す) で使う。設定画面と見直しタブに同じ部品
- 帳簿の見直しに「支払元」タブ (PaymentSourceTab.tsx): 読み取れた支払方法 × いまの支払元でまとめ、まとめて付け替える
  (account-reassign.ts の付け替え・取り消しの履歴を共用)。設定どおりの分は隠す・根拠の行と領収書の画像を 1 件ずつ見られる
- 明細と領収書の結び付け (statement-receipt-match.ts): 同じ金額・近い日付 (領収書の 1 日前〜7 日後) の領収書の仕訳を、
  明細取込に候補として出す。「領収書に結び付ける」は新しい仕訳を作らず、支払元をその口座の科目 (カード = 未払金 /
  銀行 = 普通預金) にする。「外す」で戻る。明細から作った仕訳と領収書の仕訳が両方ある支払い (二重計上) を見直しタブに出し、
  「1 つにする」で明細側の仕訳を消して結び付ける。削除・結び付け・支払元の付け替えは 1 つの操作として取り消しの履歴に入る
  (auto-journal.ts prepareJournalDelete / restoreDeletedJournals)
- 消費税 (consumption-tax.ts、画面は作り直し): 仕訳の税区分ごと・税率ごとに集計し、申告書と同じ順番・端数処理で計算
  (本則 = 割戻し・課税売上割合 95% 未満は一括比例配分 / 簡易 6 区分 / 2 割特例 2023–2026 / 3 割特例 2027–2028 (個人))。
  課税方式は年分ごとに保存 (app_settings consumption_tax_choices。前の年分を引き継ぐ・tax_returns にも写す)。
  方式ごとの比較・金額を変えた試算 (保存しない)。家事按分を反映した科目は家事分を課税仕入から除く /
  旧 8%・税抜経理 (仮払・仮受消費税)・事業専用割合 100% 未満の固定資産は注意書き。旧ページは「売上合計・経費合計 × 10%」で、
  軽減税率・輸出免税・課税仕入にならない経費 (租税公課・保険料など)・2 割特例を扱えていなかった
- 売上・経費の判定を科目表から (accounts.ts incomeExpenseDelta): ダッシュボード・月次・年度サマリ (journal-export.ts)。
  マスタ取込の科目 (A9xx) が集計から消えていた。年度サマリの経費の内訳は返品・家事按分を差し引く (月次の合計と合わなかった)
- e-Tax (src/lib/etax/**。裏の作業で進め、止まった所から引き継いだ): RKO0010 (IT 部・KOA020・KOA210)・RSH0010 (SHA010)・
  RSH0030 (SHA020) を国税庁の XSD に xmllint で通す (xsd-conformance.test.ts 21 件。XSD は specs/etax・git 管理外で、
  無い環境 (CI) では skip)。DATA に名前空間 / IT 部の要素名・順・gen: の名前空間・元号コード / KOA020 を IDREF と入れ物で書き直し・
  次葉 / KOA210 のタグの割り当て・事業期間・次葉 / SHA010・SHA020 を第一表・第二表のタグで (以前は別の帳票の中身だった)。
  消費税の申告書は消費税ページと同じ計算結果から作る (税率ごとの金額)。e-Tax ページ: 予定納税額 (年分ごとに保存)・
  第 3 期分の税額 / 年分を切り替えても前の年分の入力・ファイルを持ち越さない / 申告書と決算書の辻褄 (cross-check.ts) /
  使えない文字・分けられない電話番号の警告 / 青色申告特別控除は控除前の所得が上限・申告納税額は百円未満切捨て
- 画面から作った XTX (所得税・消費税の一般用・簡易課税用。架空の納税者と仕訳) を xmllint で XSD に通し、
  消費税の欄の金額を手計算と照らした。明細の結び付け・外す・1 つにする・取り消し、支払元の設定・付け替え・取り消しを
  WebKit で動かして DB と照合
- 全ページの WebKit 確認で見つけて直したもの: 仕訳帳の上の操作ボタンが、一括削除の「取り消す」が出ている時に最小の窓幅で
  窓の外へはみ出す (折り返す) / 予定納税額を入れた直後に生成ボタンを押すと、保存が UNIQUE で失敗する (app-settings.ts
  setSetting を、同じ設定への書き込みを順番に行う形に)
- テスト 444 → 617 件 (Rust 14 件は変わらず)

### ✓ Round 35 で完了した項目 (履歴) — テーマ「科目と日付の自動判定を直す + 帳簿の見直し」
- 科目の当て推量を作り直し (accounts.ts KEYWORD_RULES): 領収書の本文全体ではなく店名・品目名だけに当てる /
  他の語の一部になりやすい短い語を外す / 判定順は 利用者が決めた取引先の科目 → AI の答え → 辞書 → 雑費
  (suggestAccountForOcrResult。出所は suggested_account_source に持つ)
- 当て推量を取引先の既定にしない: migration v16 (partners.default_account_source = 'user' / 'auto')。
  それまでに入っていた既定は 'auto' にして判定から外した。既定を書くのは「帳簿の見直し」と取引先マスタだけ
- AI に科目も答えさせる + 日付の読み方を指示 (api-server/lib/ocr-prompt.ts。本番デプロイ済み・アプリ更新なしで反映)。
  架空の領収書 7 枚で新旧を比較: 旧は「26年12月01日」「26.11.03」を 2014 年と読んだ。新は 7 枚とも日付・科目が正しい
- 日付の確認 (receipt-date.ts): 撮影日 (+1 日 〜 −460 日) と本文の日付に照らし、根拠があれば直す・無ければ要確認
- 帳簿の見直し (/review、旧 ㊀ を含む): 取引先ごとの科目・未分類 (account-reassign.ts) / 日付 (date-review.ts)。
  変更前の値を app_settings に保存してから書き、失敗時も「取り消す」も同じ保存値から戻す
  (戻すのは、自分が書いた値のままの行だけ = その後に利用者が直した行は触らない)。
  履歴は直近 10 回分を積み、新しい方から 1 回ずつ取り消す (undo-stack.ts)。見直しで登録した取引先は、取り消す時に
  登録ごと取り消す (備考がそのまま・どこからも参照されていない時だけ)
- 見直しの細部: 「未分類」は科目表に無い科目すべて (classifyAccountCode が null) / 税区分は、事業主貸・預金などへは対象外に、
  固定資産などへは変えない (taxAfterReassign) / 撮影日の無い書類 (ファイル取込) は取り込んだ日が基準なので、
  日付を自動では直さず候補だけ出す (receipt-date.ts referenceKind) / 直せる日付は 2000-01-01 〜 明日 (dateFixProblem)
- 導線: サイドバー / コマンドパレット / ダッシュボード / 確定申告の警告 / 申告の準備状況 (readiness.ts) /
  取引先マスタの「領収書の既定の科目」
- scripts/preview-db-server.mjs (画面を操作して確かめる)。実データのコピーで画面を動かして見つけて直したもの:
  科目ピッカーが Card に切られて操作できない / 日付の表が窓からはみ出して操作ボタンが隠れる /
  他社ソフトの証憑番号が店名として数百行並ぶ / 決めた科目と違う行があると、最小の窓幅で操作ボタンが切れる /
  取り消した後に、科目を決めていない取引先が残る / 絞り込んでいた科目が、後の付け替えで突然また効く
- テスト 269 → 444 件 (Rust 14 件は変わらず)
- リリース前の WebKit 確認 (scripts/webkit-drive.swift / webkit-check.mjs / preview-seed.sql を追加):
  見直しの 3 タブと、付け替え・日付の修正・取り消しを WebKit で動かして DB まで照合。全 36 ページを 2 つの窓幅で開き、
  見つけて直したもの: 取引先マスタ・仕訳帳で、長い店名・摘要・科目名があると編集・削除ボタンが枠の外に出る /
  取引先マスタの「区分」に余計な「0」が出る / 月で絞り込む欄が、何も書かれていない入力欄になっている /
  見直しの日付タブで長い店名が切れる
- v0.3.7 として 2026-12-06 にリリース (release.sh・両アーキ公証付き・手元のアプリは差し替えていない)。
  公証を待つ間に、出来上がった Apple Silicon 版を空のホームで起動して確かめてから公開した
  (マイグレーション 16 件・エラーなし)。公開後に直したもの: verify-release.sh が毎回「公証ステープル失敗」と
  警告していた (誤検知) / Intel 用 DMG と自動アップデート用ファイルを確かめていなかった
  → scripts/verify-updater.mjs を追加し、release.sh が公開前に、verify-release.sh が公開後に呼ぶ

### ✓ Round 34 で完了した項目 (履歴) — 利用者の要望: 期間指定スキャン / 取り込んだ写真を写真アプリから削除
- 期間指定スキャン: photos.rs scan_recent に until を追加 / photo-scanner.ts scanPeriod (2 週間ごとの区間に分けて
  進捗表示・中断) / resolveScanPeriod・splitScanWindows・cursorAfterScan (純関数 + テスト) /
  終わりを区切った期間では「次回の起点」を動かさない・過去へ戻さない
- 写真アプリからの削除: photos.rs delete_assets (PHAssetChangeRequest.deleteAssets、OS の確認ダイアログ) /
  photo-originals.ts (対象は「取り込み済み + 領収書がアプリ側の画像を参照」だけ) / Rust 側でもアプリ側の画像の実在を確認 /
  migration v15 (photo_inbox.source_deleted_at) / 設定「写真アプリの整理」+ 一括仕訳化後の自動確認 (既定オフ)
- 写真の権限レベルを readWrite (2) に修正 (従来は addOnly の 1 を「読み取り」と誤認していた)
- api-server (アプリ更新なしで反映): Gemini を 3.5-flash-lite へ移行 / 残高切れ (402) を 503 + code で返す
- テスト 235 → 269 件、Rust 11 → 14 件。**実機での写真削除は未検証** (検証用インスタンスは本物の写真ライブラリに
  繋がるため実行していない。利用者が少数の写真で確認する)

### ✓ Round 33 で完了した項目 (履歴) — テーマ「全体レビュー: 失わない / 二重にしない / 引っ越せる」
- バックアップ・復元を Rust (backup.rs) に移設: VACUUM INTO スナップショット / 復元は次回起動時に適用 /
  別 Mac 向けの絶対パス書き換え / 新しいスキーマの拒否 / 自動バックアップも同方式で 7 世代
- 申告: 基礎控除の表を更新 (2025 / 2026–27 / 2028+)・青色控除後の合計所得で判定・青色控除は利益が上限 /
  科目の区分を科目表から判定 (classifyAccountCode)・未分類を警告 / e-Tax 経費・BS マッピング作り直し
- 仕訳: journal-save.ts (新規・編集を安全な順序で) / bulkDeleteJournals + Undo / 受信箱の二重仕訳化防止・
  失敗時ロールバック / CSV 取込の重複判定・別名解決・伝票番号 + 日付で束ねる
- 写真: migration v14 (photo_inbox.state_changed_at + トリガ) / OCR 失敗写真を残す / 重複統合は全文一致 /
  領収書が参照する画像は purge しない
- 家事按分 (allocations.ts) / 明細取込 (bank-journal.ts) / 請求書 (invoice-save.ts) / マスタ取込 /
  自動ルールの収支判定 — いずれもテスト付きでライブラリに切り出し
- 領収書: PDF 複数ページ + CMap 同梱 + 原本保持 / スマホ取込の一覧を実ファイルから作る・トークン必須・遅延起動
- プライバシー: AI OCR の同意チェックを全経路の入口に / サンプルの個人情報を架空データに
- 日付: 「今日」をローカル日付に (18 箇所) / 最小 macOS 11.0
- 配布: updater tarball の AppleDouble 混入を修正 (これまで自動アップデートは必ず失敗していた) /
  release.sh のタグ・バージョン検査 / CI を Node 24 + vitest に
- テスト 49 → 228 件 (実マイグレーションを当てたインメモリ SQLite: src/test-stubs/test-db.ts)、Rust 11 件

### ✓ Round 31–32 で完了した項目 (履歴、v0.3.2)
- 領収書発行 (doc_type) / 勘定科目ピッカー / PDF 領収書の画像化 / 請求書の税込入力と源泉徴収 /
  window.confirm → confirmDialog 全面移行 / 既存 raw PDF 領収書の JPEG 化移行
- v0.3.1・v0.3.2 は release.sh で公証付きリリース済み (旧 ㊗ は完了)

### ✓ Round 30 で完了した項目 (履歴) — テーマ「申告ロジックの正しさ + 品質基盤」
- ㊕ 固定資産「N年分を仕訳化」: 12/31 付の償却仕訳 (611 事業分 + 190 家事分 / 資産科目) 一括作成
  + fixed_asset_depreciations 記録 + 重複ガード。これまで台帳表示のみで申告に流れていなかった
- ㊖ 減価償却を税法整合に: 国税庁償却率表 (ceil(1000/n)/1000)・備忘価額1円・償却限度額繰越。
  旧実装は最終年一括計上で限度額超過だった (depreciation.ts 全面書き直し)
- ㊗ e-Tax 減価償却明細: 事業専用割合 ×100 バグ修正 + 月数月割り + 率表準拠 (etax/mapping.ts)
- ㊘ 基礎控除の令和7年度改正対応 (2025 年分以降 58〜95 万の新テーブル、年 param 追加)
- ㊙ vitest 導入 + 金額系ユニットテスト 49 件 (`npm run test`)。@tauri-apps/* は src/test-stubs/ で差し替え
- ㊚ localDb ネスト select パーサを localdb-parse.ts に純関数抽出 + 回帰テスト。
  `.single()` 0 件時に [] ではなく null を返すよう修正 (Supabase 互換)
- ㊛ 月次推移 PL に対象外科目のゼロ行が混ざるのを修正 (reports.ts)
- ㊜ settings/page.tsx を 8 コンポーネントに分割 (1,269 → 約 100 行、src/components/settings/)。
  バックアップ meta.json の version "0.1.0" 固定を実バージョン取得に
- ㊝ eslint ignore 追加 (src-tauri/target 等の偽エラー 2,500+ 件 → 実エラー 19 件に)
- ㊞ (Round 29.5) v0.3.1 prep: version 3 ファイル + CHANGELOG + release.sh DRY_RUN 検証

### ✓ Round 29 で完了した項目 (履歴)
- 巨大ファイル分割 (inbox/page.tsx 2,216 → 1,417 行、src/components/inbox/)
- AI OCR 使用量モニタ (ai-ocr-usage.ts + 設定画面 UsageStatsRow)
- Vision フォールバック (AI OCR 失敗時に Vision OCR で仮仕訳)
- Gemini quota バナー / Tier 1 課金キー切替 / 429 明示エラー (f408b31, 517921d, 8e03798)
- x86_64 ビルド修復 (cocoa BOOL ABI ヘルパ) + release.sh 修正 5 連発 (notarytool profile 等)

### ✓ Round 28 で完了した項目 (履歴)
- 軽い積み残し: AI OCR 文言を Gemini ベースに統一 ("Claude OCR" → "AI OCR" 一括置換)
- ㊦ 定期取引候補をワンクリックで auto_rules に登録 (recurring.ts createAutoRuleFromCandidate + dashboard ボタン)
- ㊧ 仕訳エクスポートに freee 振替形式 / マネーフォワード仕訳帳形式 (journal-export.ts)
- ⓐ /journals?from=&to= で前年同期比較 (summarizeByDateRange + shiftYear)
- ⓑ partner 統合の Undo (partner-cleanup.ts mergePartnerVariant/undoPartnerMerge + snapshot stack)
- ⓒ 受信箱「失敗」タブで failure bucket 別件数 + クリックフィルタ (classifyOcrError ベース)
- ⓓ readiness カードを設定画面から通年表示 (ReadinessCard in settings)
- ⓔ verify-app.sh demo-scenario に bulk delete + Undo (新 demo action demo-bulk-delete-undo)
- ⓕ updater 失敗フォールバックを GitHub Releases /latest に固定
- ⓖ inbox bulk 再 OCR に進捗バー (done/total/ok/fail + 上部固定 progress)
- ㊗ v0.3.0 公証付きリリース: 持ち越し (要・対話的 credential セットアップ)

### ✓ Round 27 で完了した項目 (履歴)
- ㊤ 定期取引候補の自動検出 (lib/recurring.ts + dashboard widget)
- ㊥ OCR 信頼度推定 (ocrConfidence — vendor/amount/date/items 充足率)
- ⓐ partner 表記ゆれ検出 + 統合 (detectPartnerVariants + mergeVariantPair)
- ⓑ 破棄タブでフィルタ中の N 件を candidate に一括復元
- ⓒ 月次グラフ年度比較 (前年同月の薄い棒を重ねる)
- ⓓ 受信箱 bulk Vision OCR 再実行 (selected を loop で reocrInboxRow)
- ⓔ verify-app.sh autorun に release.sh DRY_RUN プレビュー追記
- ⓕ 古い receipt_failed (30 日経過) を自動 stale_failure dismissed
- ⓖ ScoreSignalsBadge ESC キーで sticky popover を閉じる

### ✓ Round 26 で完了した項目 (履歴)
- ㊢ 過去サジェストを partner 連動に (selector + filter)
- ㊣ partner-cleanup: 1 ヶ月に 1 回 toast 通知 (新規 lib/partner-cleanup.ts)
- ⓐ readiness check に receipt_failed (state) を追加
- ⓑ 破棄 reason 別 click filter (Badge クリックで toggle)
- ⓒ 月次グラフ tooltip に年間平均/中央値 + 平均比デルタ
- ⓓ 仕訳 bulk delete + Undo (BULK_DELETE_UNDO_KEY スタック)
- ⓔ verify-release.sh で LP に v<TAG> が含まれるかチェック
- ⓕ inbox dismissed タブに「最終物理削除」日時表示
- ⓖ updater 再試行 (transient エラーは 10 秒後 1 回 retry)

### ✓ Round 25 で完了した項目 (履歴)
- ㊠ 確定申告期 (1/1〜3/15) 準備状況カード (etax/readiness.ts + dashboard 統合)
- ㊡ 過去 90 日の仕訳から複製サジェスト (journals/new に History Card)
- ⓐ partner 一覧の使用回数 Badge (0 = 未使用、>0 = 使用 N)
- ⓑ 破棄タブで reason 別件数バッジ (期限切れ/重複/過去類似/手動)
- ⓒ 月次グラフドリルダウンを from/to レンジに (URL クエリ対応)
- ⓓ 仕訳 bulk toolbar に借方/貸方合計表示
- ⓔ verify-release.sh で docs サイト導線確認 (DMG リンク含有チェック)
- ⓕ 90 日超 dismissed の物理削除 (purgeOldDismissed in boot.tsx)
- ⓖ ScoreSignalsBadge を click でもトグル (touch/keyboard 対応)

### ✓ Round 24 で完了した項目 (履歴)
- ㊞ 取引先名 → 勘定科目の自動補完 (suggestAccountForVendor)
- ㊟ ダッシュ「要確認の仕訳」ウィジェット (amber Card → /journals?incomplete=1)
- ⓐ 重複検出に file_hash (SHA-256) を追加 (file_hash → ocr_text → なし の順)
- ⓑ 領収書一覧 bulk delete + CSV export
- ⓒ updater「今すぐ確認」ボタン (UpdaterCheckCard in 設定)
- ⓓ smoke-report に _sqlx_migrations 状態を追加
- ⓔ 月次グラフ年度切替セレクタ (chartYear state + availableYears)
- ⓕ tax_classes / accounts マスタ画面 + マスタ index ページ
- ⓖ 受信箱「破棄」タブで expired_30d フィルタ

### ✓ Round 23 で完了した項目 (履歴)
- ㊜ 30 日経過の未閲覧 candidate を自動 dismissed (boot.tsx で 1 日 1 回 sweep)
- ㊝ AI OCR 失敗の自動リトライ (network/server bucket だけ 1 回)
- ⓐ 重複領収書の自動統合 (ocr_text 先頭 60 文字一致 + 過去 90 日)
- ⓑ 月次リマインダー (LaunchAgent 経由、月末/2月15日/3月10日)
- ⓒ 仕訳の検索バー (摘要 + 金額レンジ)
- ⓓ 不完全な仕訳の amber Badge + 「要確認のみ」フィルタ
- ⓔ 年度サマリ PDF に issuer_settings (屋号/owner/住所/インボイス番号)
- ⓕ 連写バーストの代表のみ取り込み (representsBurst)
- ⓖ 受信箱上部に直近スキャンサマリーバー (取込/除外/重複統合 + 設定リンク)
- 写真スキャン厳格フィルタ (常時 ON、設定トグル無し) — Round 22.5 で対応済み

### ✓ Round 22 で完了した項目 (履歴)
- ㊚ updater 失敗時 404=未公開 を error 扱いしない (auto-updater + UpdateBanner 二重ガード)
- ㊛ 仕訳タグの一括操作 (bulk select + BulkTagModal + ワンクリック「経費精算済」)
- ⓐ ダッシュボード月次グラフを CSV 出力 (summarizeByMonth + buildMonthlySummaryCsv)
- ⓑ 取引先一覧で auto-learned バッジ + 一括承認/削除 (notes ベース判定)
- ⓒ 受信箱「全部既読」ボタン (markInboxAllViewed)
- ⓓ 月次グラフドリルダウン (棒クリック → /journals?month=YYYY-MM)
- ⓔ 年度サマリ PDF (exportFiscalYearSummaryPdf + buildFiscalYearSummary)
- ⓕ verify-app.sh autorun + watch に cmd_extract_log_errors 組込
- ⓖ 受信箱 ScoreSignalsBadge (hover popover、改行 + 色付き)

### ✓ Round 21 で完了した項目 (履歴)
- ㊘ tauri-plugin-updater 本格導入 (Cargo + lib.rs + tauri.conf.json + UI)
- ㊙ release.sh で latest.json + .app.tar.gz + .sig を Release 同梱
- ⓐ PHAsset.isFavorite を classifier の領収書スコアにブースト
- ⓑ photo_inbox 既読/未読 (migration v8 + 未確認バッジ + markInboxViewed)
- ⓒ journals tags (migration v9 + chip UI + TagEditModal)
- ⓓ ダッシュボード月次グラフ (12ヶ月の売上/経費 棒グラフ)
- ⓔ 仕訳の年度別 CSV エクスポート (会計年度 1/1〜12/31)
- ⓕ 取引先 OCR 自動学習 (vendor_name → partners 自動 INSERT + [auto-learned] notes)
- ⓖ verify-app.sh tail-stream サブコマンド (tail -F)

## 学習済みアンチパターン (再発防止メモ)

- **Vision の `VNRequestTextRecognitionLevel` 値**: `Accurate = 0`, `Fast = 1`。逆に書くと OCR が常に 0 行を返す事故になる。Apple ヘッダの `NS_ENUM` の宣言順がそのまま raw value
- **iPhone カメラ写真は HEIC**: PHImageManager から取った原本データを `.jpg` 拡張子で保存しても中身は HEIC。WebView 表示が壊れるので CIImage で JPEG に再エンコードする (photos.rs `ensure_jpeg`)
- **Tauri の asset プロトコル `$APPDATA` スコープ**: 絶対パスとの比較で NFD/NFC 等の細かい不整合があり信頼性が低い。`read_image_file` Rust コマンド + Blob URL に統一して回避
- **next.config.ts の `output: "export"` 不在**: `next build` が `out/` を作らず `tauri build` がコケる。今は明示設定済み
- **scanner の stderr が消える**: `open --args` 経由で起動された子プロセスの stdio は plist の StandardErrorPath には届かない。scanner 自身がログファイル (`~/Library/Logs/KAIKEI LOCAL/scan.log`) に追記する設計に
- **VNDetectDocumentSegmentationRequest は false positive 多い**: 「文書らしい矩形」は壁掛け絵・PC モニタ画面・ガジェットラベル等にも反応する。これだけで「領収書」判定するのは無理 → 必ず VNRecognizeText のキーワード判定と組み合わせる
- **NSPredicate の variadic format**: `predicateWithFormat:`+可変長は Rust FFI 不可。`predicateWithFormat:argumentArray:` (NSArray) 経由必須
- **DB migration が UI 起動なしで走らない**: tauri-plugin-sql は最初の `Database.load(...)` 呼出時にマイグレーション。CLI scanner が migration 当たってない DB を触ると table 不在エラー → CLI 側で `sqlite_master` チェックして graceful exit する設計に
- **sqlx の checksum mismatch**: `_sqlx_migrations` に記録された hash と現在の SCHEMA_SQL の hash が違うと sqlx は「migration N was previously applied but has been modified」を投げて、それ以降のマイグレーションが一切走らない。Round 3 ⓐ で `db_repair_migration_checksum` Tauri command + localDb.ts の自動復旧を実装済み (DB 自動バックアップ → `_sqlx_migrations` クリア → 再 load)。SCHEMA_SQL を「絶対に既存版数の中身を変えない」運用が原則 (新規版数を追加するのみ)
- **SQLite で CHECK 制約を変えるにはテーブル再作成必要**: ALTER TABLE ... DROP CHECK は無いので、新テーブル作成 → INSERT SELECT → DROP → RENAME。Round 2 v4 で `state` enum 拡張時に採用
- **cocoa 0.26 の `BOOL` は Rust の `bool` 型エイリアス**: `BOOL != 0` 等の i32 比較で書くと `error[E0277]: can't compare bool with integer` が出る。`let b: BOOL = msg_send![..., isFavorite];` のように直接 `bool` として扱う (Round 21 ⓐ で踏んだ)
- **`npm install <pkg>` は package.json に無い既存依存を prune する**: tauri-plugin の dist が node_modules に「先に置かれている」運用 (= package.json 未記載) だと、`npm install` 1 回で `@tauri-apps/plugin-fs` 等が消える事故になる。Round 21 で plugin-process / plugin-updater を入れた瞬間、plugin-dialog/fs/log/shell/sql が全部消えて next build がコケた。対策: 全部の tauri-plugin を package.json に明示
- **tauri-plugin-updater の pubkey は tauri.conf.json plugins.updater.pubkey 必須**: 環境変数 TAURI_SIGNING_PRIVATE_KEY と対応する公開鍵を embed しないと「Could not fetch a valid release JSON」と「verify failed」のどちらかで失敗する。鍵生成は `npx -p @tauri-apps/cli tauri signer generate --ci -p "" -w ~/.kaikei-updater.key -f` で非対話化可能
- **Next 16 static export で `useSearchParams()` には Suspense boundary 必須**: 直接呼ぶと `useSearchParams() should be wrapped in a suspense boundary` で `next build` がコケる。static export (Tauri アプリ) なら `window.location.search` を `useEffect` 内で読む方がシンプル (Round 22 ⓓ で踏んだ)
- **photo_inbox の「未判定」雪崩問題**: 写真ライブラリ全件を素直に取り込むと、家族写真・風景・チャットスクショが全部 candidate になって受信箱が詰まる。Round 23 で **常時 ON のフィルタ** を導入: photos.rs Stage 0 で isHidden / 短辺<600px / アスペクト比>1:5 を弾き、photo-scanner.ts と scanner.rs で「OCR テキスト空 + classifier.score==0」を photo_inbox に INSERT すらしない (file も削除)。設定トグルは出さない (= ユーザに判断を求めない、付加価値が下がるため)。scan 結果に `skipped` 件数を返して toast に併記
- **PHAsset.isFavorite (♥) は強シグナル扱いしない**: Round 21 ⓐ で classifier に +0.10 のスコアブーストを入れたのは妥当だが、Round 23 当初に追加した「♥なら厳格フィルタ免除」は誤り。♥は家族写真・思い出・友人スナップにも付くので「領収書として必ず取り込む」根拠にはならない。score ブーストは「OCR で何か読めた時の弱い positive シグナル」として残し、フィルタ免除は外す
- **localDb は例外を投げない**: `await db.from(..).insert(..)` は失敗しても `{ data: null, error }` を返すだけ。`error` を見ないコードは「保存できたつもり」で先へ進む (マスタ取込は 1 件も保存せず「成功」と表示していた)。書き込みは必ず `const { error } = await ...; if (error) throw error;`
- **localDb にトランザクションは無い**: 「全部消してから入れ直す」は途中で失敗すると空になる。**新しい行を入れる → 参照を付け替える → 古い行を消す** の順にし、失敗時は新しい方を消して戻す (journal-save.ts / invoice-save.ts / allocations.ts が手本)
- **SQLite の真偽値は 0/1 で返る**: `rule.is_income !== tx.is_income` のように boolean と === で比べると常に不一致。比べる前に両辺を `Boolean()` に通す
- **localDb の insert は id を自動付与する**: id 列の無い表 (accounts / tax_classes は code が主キー) は `TABLES_WITHOUT_ID` に入れないと INSERT が必ず失敗する
- **使用中の kaikei.db をコピー・上書きしない**: WAL モードなので、ファイルコピーには直近のコミットが入らず、開いたままの DB を上書きすると次のチェックポイントで壊れる/巻き戻る。取り出しは `VACUUM INTO`、差し替えは次回起動時 (SQL プラグインが開く前) に行う
- **科目の区分をコードの先頭の数字で判定しない**: 取込で付く 999 (未分類) や A9xx (マスタ取込の採番) が売上にも経費にも入らず集計から消える。必ず `classifyAccountCode()` (科目表から引く) を使い、null は「未分類」として利用者に見せる
- **集計に自分が生成した仕訳を含めない**: 家事按分の「年間合計」に前回の按分仕訳が入っていて、再計算のたびに金額が変わっていた。生成物は id で除外してから集計する
- **「今日」に `new Date().toISOString().slice(0, 10)` を使わない**: UTC なので日本時間の 0〜9 時は前日になる。`todayLocal()` (date-utils.ts) を使う
- **金額の掛け算を浮動小数のままやらない**: `2.3 * 1500` は 3449.99… で切り捨てると 1 円欠ける。数量を整数に直してから掛ける (`lineAmount()`)
- **消費税の端数処理は「請求書ごと・税率ごとに 1 回」**: 行ごとに切り捨てて足すのは適格請求書の要件を満たさない
- **macOS の tar は AppleDouble (`._*`) を別エントリで書く**: tauri-plugin-updater は先頭のパス要素を落として展開するので、`._KAIKEI LOCAL.app` が混ざると展開先が壊れてアップデートが必ず失敗する。`COPYFILE_DISABLE=1 tar --no-mac-metadata` で作り、中身を検査する (release.sh)
- **伝票番号だけで仕訳を束ねない**: 番号が月ごと・年ごとに振り直される CSV では「同じ番号・別の日付」が後勝ちで上書きされて消える。番号 + 日付で束ねる
- **実機の画面を録った動画・スクリーンショットを公開物に入れない**: verify-app.sh の画面キャプチャは「窓の位置が取れない時は全画面」にフォールバックしていて、デスクトップ全体 (メモ・チャット・ファイル名) が写ったデモ動画を自動で commit + push し、LP (docs/) とアプリ (public/ → 全ユーザのオンボーディング) に同梱してしまった (v0.3.0〜v0.3.3)。公開する素材は必ずデモデータ (scripts/capture-lp-screenshots.mjs) で作り、**中身を人が見てから** 手で追加する。`public/` に置いたものは全部アプリに埋め込まれて配布される
- **サンプルデータ・placeholder に実在の個人情報を書かない**: 動作確認用プリセットや入力例に本人の氏名・住所・電話番号・利用者識別番号を書くと、公開リポジトリの履歴と配布バイナリ (placeholder は本番ビルドにも残る) の両方に入る。架空の値 (山田太郎 / 東京都千代田区千代田1-1-1 / 1234567890123456) だけを使う
- **api-server のエラー文言は、配布済みのアプリが正規表現で分類している**: 文言に「上限」「超過」「本日」「接続」などが入ると、別の原因 (ライセンス上限・当日枠切れ・ネットワーク不調) として案内される (classifyOcrError / isQuotaError)。文言を足す・変える時は gemini-errors.test.ts のように取り違えないことをテストし、機械判定用の `code` を付ける
- **PHAccessLevel は addOnly = 1 / readWrite = 2**: 「1 = 読み取り」ではない。ライブラリを読む・写真を消すには 2 を渡す (photos.rs)。Apple の NS_ENUM は宣言順がそのまま値になるので、定数を書く時はヘッダを確認する
- **PhotoKit は HOME を差し替えても本物の写真ライブラリに繋がる**: 「実データに触れない検証」の別インスタンスでも、写真の取得・削除は利用者の本物のライブラリが相手になる。写真を消す経路 (photos_delete_assets) は検証用インスタンスで実行しない。起動時に `--env KAIKEI_DISABLE_PHOTO_DELETE=1` を付けると Rust 側で必ず拒否する。OS の確認ダイアログを利用者の代わりに押さない
- **消したら戻せない操作は、下の層でもう一度確かめる**: 写真の削除は、画面側 (photo-originals.ts) で対象を選んだうえで、Rust 側 (has_local_copy) でも「アプリ側の画像が実在して中身がある」ものだけに絞る。結果は OS の返す成否ではなく、操作後のライブラリの状態から求める
- **Gemini のモデル ID と thinking の指定は組で変える**: 2.5 系は `thinkingConfig.thinkingBudget: 0`、3.x 系は `thinkingConfig.thinkingLevel: "minimal"`。逆の組み合わせはどちらも 400 になる。Google は廃止するモデルへのリクエストを後継モデルへ自動で回すので、古い指定を残していると切り替えの日に全リクエストが落ちる (2.5-flash → 3.5-flash-lite は 2026-12-01)。廃止日は https://ai.google.dev/gemini-api/docs/deprecations で確認し、モデルを変える時は架空の領収書画像で実際に通す
- **AI 読み取りの不調は、まずサーバのログで上流のエラーを見る**: アプリには「AI 読み取りに失敗しました」としか出ない失敗でも、上流 (Gemini) の本文に原因が書いてある。`cd api-server && vercel logs --environment production --since 30m --no-branch --no-follow --expand`。本番で試す時は架空の領収書画像だけを送る
- **領収書の本文全体にキーワードを当てない**: レシートの定型文 (「印紙税申告納付につき…承認済」「本日は…」
  「駐車場サービス」「バーコード決済」) に反応して、店と無関係な科目 (租税公課・新聞図書費・地代家賃・接待交際費) が付いた。
  当てる相手は店名・品目名・明細の摘要のような短い文字列だけ。「本」「バー」「バス」「au」「ガス」「保険」のように
  他の語の一部になる短い語は辞書に載せない (account-suggest.test.ts が戻っていないことを検査する)
- **当て推量を「利用者が決めたこと」として保存しない**: 自動で付けた科目を partners.default_account_code に保存していて、
  一度の誤判定が同じ店の以降の領収書すべてに広がった。推定値を保存する時は出所 (source) を一緒に持ち、
  次回の判定に使うのは利用者が決めた値だけにする
- **AI が読んだ日付は、撮影日と本文に照らして確かめる**: 「26年4月14日」を平成 26 年 (2014 年) と読む・令和の変換を誤る・
  有効期限を拾う、で年がずれる。年がずれた仕訳は、その年の集計から黙って消える。指示文に今日の日付と
  2 桁の年の読み方を書き (ocr-prompt.ts)、アプリ側でも範囲を確かめる (receipt-date.ts)。直すのは本文に根拠がある時だけ
- **正規表現の後読み `(?<=…)` `(?<!…)` を使わない**: 最小 macOS 11 の WebKit (Safari 14) は構文エラーになり、
  その JS ファイル全体が読み込めず画面が真っ白になる (対応は Safari 16.4 から)。前後の文字は捕捉グループで見る
- **Card の中にポップオーバーを置く時は `overflow-visible` を付ける**: Card の既定は overflow-hidden。科目ピッカーの一覧が
  枠で切れ、検索欄へのフォーカスで枠の中身がスクロールして、操作そのものが出来なくなった。
  ダイアログの中で Esc を処理する部品は stopPropagation する (しないとダイアログごと閉じる)
- **表は最小の窓幅 (1024px → 中身 704px) でも操作の列が見えるようにする**: Table は横スクロールになるだけなので、
  右端のボタンが隠れていても気づけない。列を減らす (補足は名前の下に小さく出す)・操作を折り返せる欄にまとめる
- **集計・まとめ直しの画面は、実データのコピーで一度見る**: テストデータでは気づけない値が入っている
  (他社ソフトの証憑から取り込んだ領収書は、店名の欄が `[freee_file_no:123]` だった)。件数だけでなく、並んだ中身を見る
- **書き換える前の値を先に保存し、戻す時は「自分が書いた値のままの行」だけを戻す**: localDb にトランザクションは無い。
  まとめて書き換える操作 (account-reassign.ts / date-review.ts) は、変更前の値を app_settings に保存 → 書く →
  失敗したら保存値から戻す。戻す条件に「いまの値 = 自分が書いた値」を付けておくと、失敗時の巻き戻しと
  利用者の「取り消す」を同じ処理で安全に扱える (その後に利用者が直した行を上書きしない)
- **「取り消す」の履歴を 1 回分だけにしない**: 次の操作 (「このままでよい」のような小さなものでも) をした時点で、
  その前の大きな付け替えが取り消せなくなる。失敗して巻き戻した操作が、前の操作の履歴を消すこともあった。
  履歴は積んで持ち (undo-stack.ts)、新しい方から 1 回ずつ戻す。失敗した操作は、自分の分だけを履歴から外す
- **取り消しは、その操作が作った行も片付ける**: 見直しで登録した取引先を残すと、科目を決めていないのに
  「科目を決めた取引先」が一覧に残る。作った行は印 (created) を付けて覚え、取り消す時に「作った時のまま・
  どこからも参照されていない」ことを確かめてから消す。確かめられない時は消さない
- **`new Date(年, 月, 日)` に 0〜99 の年を渡さない**: 1900 年代として扱われるので、「0026-04-14」が実在する日付として通る。
  年の範囲を先に確かめる (date-review.ts dateFixProblem)
- **撮影日の代わりに取り込んだ日を使う時は、日付を自動で直さない**: 取り込んだ日は書類の日付から何年も離れることがある。
  本文の「26年」が今年の読み違いなのか、平成 26 年の古い書類なのかを決められないので、候補として見せるだけにする
- **付け替え先が資産の時に、税区分を一律「対象外」にしない**: 固定資産・棚卸資産の購入は課税仕入。対象外にするのは、
  事業主貸・現金・預金・売掛金・負債・資本のように、買い物ではない科目だけ (account-reassign.ts taxAfterReassign)
- **表の名前の列は、切らずに折り返せるようにする**: 自動レイアウトの表では、`max-w-*` を付けたセルも中身の幅より縮まない。
  折り返せる列 (`whitespace-normal`) が 1 つあると、窓が狭い時はその列が縮み、右端の操作ボタンが枠に収まる。
  店名は終わりの方でしか見分けられないことが多いので、`truncate` で切らない
- **絞り込みの条件を、見かけだけ外さない**: 絞り込んでいた科目の行が無くなった時に「表示だけ全件」にすると、
  後でその科目の行が出来た瞬間に、一覧が突然その科目だけになる。条件そのもの (state) を外す
- **表のセルの中を `flex flex-wrap` にしても、名前は折り返さない**: TableCell の既定は `whitespace-nowrap`。
  バッジは次の行へ回るが、名前そのものは 1 行のままなので、長い店名・摘要が列を押し広げて右端のボタンを枠の外へ出す
  (取引先マスタ・仕訳帳)。セルに `min-w-40 whitespace-normal`、名前に `[overflow-wrap:anywhere] [word-break:break-word]`
- **DB の 0 / 1 を、JSX の `&&` にそのまま掛けない**: `{p.is_customer && <Badge/>}` は、値が 0 の時に「0」という文字を描く
  (取引先マスタの「区分」に出ていた)。`Boolean()` を通すか、三項演算子で書く
- **`<input type="month">` は、WebKit ではただの入力欄**: 月を選ぶ部品が出るのは Chromium だけ。アプリでは
  何も書かれていない枠になり、何を入れる欄か分からない。`type="week"` も同じ。`type="date"` `type="time"` は
  macOS 11.3 (Safari 14.1) から。ブラウザのプレビューで見えた入力欄の見た目を、アプリでもそうだと思わない
- **画面の確認データに、長い値を混ぜる**: 短い店名だけで見ていると、表のはみ出しに気づけない。
  実際の店名 (OCR が 1 行まるごと読んだもの) は 40 文字を超えることがある。scripts/preview-seed.sql に入れておく
- **画面の自動確認で行を隠して測らない**: rowSpan のある表で先頭の行だけ `display: none` にすると、残った行のセルが
  左へずれて列の幅が変わり、ありもしない崩れを測ることになる。確認データの方を変える
- **検査の合否を、コマンドの出力の文言で決めない**: verify-release.sh は `stapler validate` の成功を
  「ready to be distributed」という文言で探していたが、stapler はその文言を出さない (成功時は
  「The validate action worked!」)。公証済みの DMG に、毎回「公証なし」と警告していた。終了コードで判定する。
  毎回出る警告は読まれなくなり、本当の警告が埋もれるので、誤検知は見つけた時に直す
- **利用者に届く経路は、公開する前に同じ手順で確かめる**: 自動アップデートは「latest.json を読む → tar.gz を取る →
  アプリに埋め込んだ公開鍵で署名を確かめる → 展開する」。どれか 1 つでも合わないと、利用者の側で失敗するだけで
  こちらからは見えない (tar に AppleDouble が混ざっていた時は、何か月も気づかなかった)。
  scripts/verify-updater.mjs が、公開前 (release.sh) と公開後 (verify-release.sh) に同じ検査をする
- **zsh で `$変数:文字列` と書かない**: `"$t:src-tauri/…"` は `:s` が置換の修飾子として解釈され、別の文字列になる
  (`git show "$t:path"` が壊れた)。`${t}:path` と書く
- **消費税を「売上の合計・経費の合計 × 10%」で計算しない**: 課税仕入にならない経費 (租税公課・保険料・給料・減価償却費)・
  軽減税率・輸出免税・非課税の売上が混ざる。仕訳の税区分ごと・税率ごとに集計し、課税標準額 (税率ごとに千円未満切捨て) →
  国税 7.8% / 6.24% → 差引税額 (百円未満切捨て) → 地方消費税 × 22/78 (百円未満切捨て) の順に、申告書と同じ端数処理で計算する
  (consumption-tax.ts)。国税と地方税をまとめて 10% で計算すると、申告書と端数が合わない
- **税の特例は年分で判定する**: 2 割特例は 2026 年分まで。2027・2028 年分は個人事業者に限り 3 割特例 (令和 8 年度改正)。
  年分を見ずに「2 割特例」を出し続けない (specialRuleFor)
- **家事按分の仕訳は税区分「対象外」で振り替えるので、消費税の集計からは家事分が消えない**: 按分を反映した科目は、
  課税仕入に事業の割合を掛けて、家事分を別に除く
- **内訳の集計で、マイナスの行を 1 行ずつ捨てない**: 返品・家事按分の貸方を捨てると、経費の内訳が月次の合計より大きくなる。
  科目ごとに符号付きで足してから、合計が正のものだけを出す (journal-export.ts buildFiscalYearSummary)
- **1 つの操作で複数の表を変える時は、取り消しも 1 つの履歴にまとめる**: 二重計上を「1 つにする」操作は、仕訳の削除を
  仕訳帳の取り消し (3 回分)、結び付けと支払元を見直しの取り消し、と別々の履歴に入れていた。片方だけを戻すと、明細が
  領収書に結び付いたまま明細側の仕訳も戻り、気づけない二重計上になる。続けてまとめると、最初の削除は戻せなくなっていた。
  削除の控え (prepareJournalDelete) を、結び付けと同じ履歴に入れる
- **`<details>` の `open` を React の state で制御しない**: 利用者が開閉した状態と state が食い違い、再描画で勝手に閉じる。
  `open` は渡さず、開閉はブラウザに任せる
- **localDb に `.not()` は無い**: 使える否定は `neq` だけ。Supabase の書き方をそのまま写さない (取ってきてから JavaScript で絞る)
- **支払方法は「支払いの行」からだけ読む**: 「クレジットカードがご利用いただけます」「電子マネー対応」のような案内・宣伝の語に
  反応しない。金額と同じ行・項目名だけの短い行・カード売上票の項目だけを見る。両方ある時は決めずに利用者に任せる (payment-source.ts)
- **XTX は XSD に xmllint で通してから出す**: 以前は DATA に名前空間が無く、どの様式も XSD の 1 行目で落ちていた
  (コメントには「e-Tax で表示できた」と書かれていた)。xsd-conformance.test.ts が様式ごとに通す。
  XSD に通るのは必要条件で、e-Tax の受付・帳票どうしの金額の照合は別 (利用者が「内容確認」で試す)
- **税抜で記帳した帳簿に、税込前提の計算を黙って当てない**: 仮払消費税・仮受消費税に金額がある時は、消費税の計算が小さく出る。
  気づけるように注意書きを出す
- **「読んで、無ければ insert」を同時に 2 回走らせない**: setSetting は select → insert/update なので、まだ無い設定を
  同時に保存すると (入力欄の blur での保存と、続けて押したボタンでの保存) 後の方が UNIQUE で失敗する。localDb は失敗を
  トーストでも出すので、失敗してから直すのでは足りない。同じキーへの書き込みは順番に行う (app-settings.ts pendingWrites)
- **個人の貸借対照表は、元入金を帳簿の残高から取らない**: 元入金は「期首の資産 − 期首の負債」、事業主貸・事業主借は
  その年の分だけ、負債・資本の側に「青色申告特別控除前の所得金額」を入れて、初めて資産の合計と負債・資本の合計が合う
  (前の年の利益・事業主貸・事業主借は、翌年の元入金に入る)。帳簿の 300 の残高を元入金に書くと、ほぼ必ず合わない。
  合うかどうかは、テストで両方の合計を比べて確かめる (balance-sheet.test.ts)
- **給与所得控除は年分ごとに表が違い、低い収入の所は計算式ではなく表の値**: 2026・2027 年分は 219 万円前後の数行が
  表の値 (1,451,000 / 1,453,000 / 1,456,000)、2024 年分までは 1,619,000〜1,628,000 円の行が表の値。
  境目の金額 (650,000 / 651,000・2,190,999 / 2,191,000 など) をテストに入れる (tax-calculator.test.ts)
- **同じ金額を 2 か所から足さない**: 源泉徴収票の社会保険料・源泉徴収税額と、確定申告ページの入力欄 (以前は
  源泉徴収票の分も含めて入れる欄だった) を両方足すと二重になる。入力欄の意味を変える時は、マイグレーションで既存の値を
  新しい意味に直す (v17 は「入力 − 源泉徴収票の合計」を extra_* に移した)
- **銀行の明細は、小さいカナを大きく書く**: 「ｸﾚｼﾞﾂﾄ」「ﾃﾞﾋﾞﾂﾄ」「ｷﾔﾂｼﾕｶｰﾄﾞ」。摘要の語を探す時は、両方を大きいカナに
  揃えてから比べる (card-settlement.ts normalizeStatementText)。また通帳では ATM で引き出した行が「カード」とだけ
  書かれるので、「カード」の 1 語だけでカード会社への支払いと決めない
- **ダイアログのフォームを、閉じる時に空に戻さない**: 閉じるアニメーションの間、消えていく窓に空のフォームと
  別の見出し (「登録」) が一瞬見える。フォームの中身は開く時に用意する (withholding/page.tsx)
- **明細を、科目を見せずに仕訳にしない / 資産の科目を「対象外」のまま仕訳しない**: 「仕訳」を押すと、ルールが無い時は
  雑費で作っていたので、車・パソコンの代金が一度に経費になった。資産の科目を選んでも、科目の既定の税区分
  (defaultTaxCodeForAccountCode) は対象外で、買った時の消費税 (車 1 台で数十万円) を控除できない。明細の仕訳は科目・税区分を
  見せて選び直せるようにし、税区分は taxCodeForBankChoice (出金 = 課税仕入・土地 = 非課税・入金 = 対象外) で決める
- **補助金・給付金の入金の既定を、売上高 (課税売上) にしない**: 補助金は不課税。売上にすると消費税を余計に納める。
  資産を買うための補助金は、資産の科目で仕訳して取得価額から差し引く (所得税法 42 条)
- **決算書・申告書に載る名前の既定に、明細の摘要を入れない**: 「ﾌﾘｺﾐ ｶ)…」が資産の名前として減価償却の欄に載る。空にして入れてもらう
- **年で切り替える一覧は、その年の末までにあった行だけを出す**: 固定資産台帳が、後の年に買った資産を前の年分に
  「償却済み」として出し、合計にも入れていた
- **候補の出所の説明は、利用者が選び直したら消す / 採用・却下は、候補を出した経路すべてで数える**: 画面で選び直せるように
  した経路だけ、自動登録ルールの正答率を数えていなかった (journalizeBankTransaction の choice.ruleId)
- **自動登録ルールの文字は、摘要と同じ正規化をしてから比べる**: 銀行の摘要は半角カナで、小さいカナを大きく書く
  (normalizeStatementText)。全角で書いたルールが半角の摘要に当たらなかった
- **CSV の金額の符号を捨てない / 形式をありふれた見出しで決めつけない**: 出金の列にマイナスで書く銀行、返品をマイナスの
  利用額で書くカードがある。符号を捨てると出金が入金に、返金が経費になる。「日付・摘要・金額・残高」だけの CSV を特定の銀行と
  決めない。年の無い日付 (12/05) は今年、今日より先になる時は去年
- **入金の定期取引のルールで、借方の最大の行 (普通預金) を科目にしない**: 売上の行の科目と、口座に入った額で作る
- **見つけた件数が 0 の時に早く return して、後ろの探索を飛ばさない**: カードの引き落としの見直しで、明細の候補が 0 件だと
  手で入れた仕訳を探していなかった
- **繰越損失を使う年・純損失が出た年は、確定申告書に第四表を付ける**: 第一表の「本年分で差し引く繰越損失額」だけでは
  帳票どうしの検算が通らない。申告の種類 (SHINKOKU_KBN) は「確定」のまま
- **合計所得金額は、繰越損失を引く前の額**: 基礎控除・配偶者控除の判定はこの額で行う。繰越損失は所得控除の前に引く
- **公的年金等控除の判定に使う「年金以外の合計所得」は、所得金額調整控除 (年金と給与) の前の額**: 調整控除は年金の所得から
  求めるので、後の額を使うと循環する
- **復興特別所得税は、税額控除 (住宅借入金等特別控除など) を引いた後の所得税額に 2.1%**
- **XSD の「区分」の型の欄に、値をそのまま書かない**: 国庫補助金等の明細書の「交付した者の区分」(BUM00000) は
  `<BUM00000><kubun_CD>3</kubun_CD></BUM00000>`。区分の型は子要素 kubun_CD に値を入れる。テストの期待値を推測で書かず、
  XSD の型と xmllint で確かめる
- **決算書の減価償却の欄に出るのは、その年の償却を仕訳化した資産だけ**: fixedAssetsToDepreciationItems は
  fixed_asset_depreciations の記録が無い資産を飛ばす。テストの資産には、その年の償却の記録を付ける
- **事業用の資産を売った益・損を、事業所得 (雑収入・雑損失) にしない**: 総合課税の譲渡所得 (仕訳は事業主借・事業主貸で受け、
  確定申告で譲渡所得に)。廃車 (除却) の損だけが事業の経費。消費税は、売った代金 (下取りの額も) の事業の割合の分が課税売上
- **インボイスの有無は税区分で持ち、仕訳の税額の欄は変えない**: 控除できる割合 (経過措置) は消費税の計算で仕入の日から決める。
  税額を 80% に書き換えると、割合が変わる日 (2026-10-01 など) をまたぐ時や、取り消す時に元へ戻せない
- **登録番号が見当たらないことだけで「インボイスなし」と決めない**: OCR の読み落としや、取引先マスタで分かることがある。
  1 万円未満 (少額特例)・電車やバスの運賃など、インボイスが無くても全額を控除できる仕入もある。候補として見せて利用者が決める
- **手放した資産を、新しい支払いの結び付け先の候補に出さない**: 売った車が「登録済みの資産に結び付ける」に出ていて、
  新しい車の代金を前の車に結び付けられた (JournalizeDialog の linkableAssets は status = active だけ)
- **家事でも使っていた資産の譲渡を「家事の分は非課税」と言い切らない**: 生活に通常必要な動産なら非課税だが、レジャーにも
  使う車は課税 (損は差し引けない)。計算していないことは「入れていません」と書き、言い切らない
- **譲渡所得の「取得の日以後 5 年以内」は取得した日を含めて数える**: 2021-06-17 に取得した資産は、2026-06-16 までの譲渡が
  短期、2026-06-17 からが長期 (isLongTermTransfer)
- **第一表の総合譲渡の欄 (ケ・コ) に、収入金額を書かない**: 「収入金額等」の並びにあるが、書くのは特別控除の後の所得
  (経常所得の赤字を差し引く年は、差し引いた後)。⑪ = ケ + コ × 1/2。Round 39 は収入を書いていた。欄に何を書くかは、
  欄の名前ではなく、手引きの転記の説明で確かめる (income-tax-return.ts transferForReturn)
- **和暦の元号を、年だけで決めない**: 2019-03-15 は平成 31 年、1989-01-07 は昭和 64 年。年だけで決めてよいのは年分だけ
  (2019 年分 = 令和元年分。etax/codes.ts yearToWareki)。日付は isoToWareki・birthdayToWareki、年月は yearMonthToWareki
  (減価償却資産の取得年月)。決算書の取得年月は、2019 年 1〜4 月に買った資産が「令和 1 年」になっていた (v0.3.7 まで)。
  e-Tax は、生年月日の元号と年から年齢を求める
- **vitest は型を見ない**: テストの入力から必須の項目を落としても、型のまちがいとしては出ない (実行して TypeError になるか、
  気づかないまま通る)。`npm run test` のほかに、`npx tsc --noEmit -p .` を必ず通す
- **e-Tax の仕様書は、税目・様式が違っても同じタグ名がある**: ABL00040 を探して、所得税の様式の項目を読んでいた。
  項目の意味は、その様式の XSD (xsd:appinfo の日本語名) と、その税目の仕様書で確かめる (所得税は specs/etax/e-tax09、
  消費税は e-tax11、帳票間のチェックは e-tax08。ファイル名は文字化けするので、フォルダと版の番号で探す)。
  端数処理 (千円未満四捨五入など) は、帳票間のチェックの方に書いてある
- **純損失の全額を繰り戻す年も、第四表を付ける**: 翌年に繰り越す額が 0 でも、第一表の合計がマイナスの損失申告。
  第四表 (二) の「翌年以後に繰り越す損失額」に 0 を書く
- **繰戻しは、前の年の課税される所得金額まで**: それを超えて繰り戻した額は、還付にもならず、翌年にも繰り越せない。
  画面で上限を知らせて、上限までにするボタンを出す
- **テストの期待値を、仮の値やコードの出力で埋めない**: 率の表・端数処理まで手計算してから書く。旧定額法のテストに仮の値
  (303,750) を置いていて、手計算は 283,500 だった (33 年 × 1.5 = 49 年・償却率 0.021)
- **簡易課税の控除は、税率の列ごとに計算してから足す**: 付表 5-3 は 7.8% と 6.24% の列ごとに原則計算・特例計算をする。
  合計額で計算すると数円ずれる。75% 以上かどうかは、切り捨てる前の売上高で比べる
- **機能を足したら、「できません」「e-Tax の画面で入れてください」と書いた案内文を探して直す**: 台帳で入れられるようになった
  項目・ファイルに入るようになった付表を、古い案内が「入っていません」と言い続けていた (Round 39・40 で 3 回)
- **決まりどおりで控除が無い・減ったことを、警告の枠に出さない**: 寄附金の 40% の上限・家族の所得の上限 (どちらも正しい計算) が
  「この計算結果は、そのまま申告に使えません」に出ていた。入力の不足・食い違い (problems) と、決まりどおりの理由 (notes) を
  分ける。正しい計算にも出る警告は読まれなくなり、本当の警告が埋もれる
- **判定の結果を、利用者が付けた印として保存・読み戻さない**: 所得金額調整控除の「当てはまる」を家族から判定して保存し、
  次に開いた時に利用者の印として読んでいた (家族を外しても印が残る)。読み戻すのは、利用者が入れた値だけ
- **前の年の申告を直すと、翌年分に保存した値が古くなる**: 繰越損失は、翌年分の行に額を保存している。前の年を計算し直す・
  繰戻しに変えると食い違い、同じ赤字を 2 回差し引く申告書が出来る。年をまたいで写した値は、開いた時と申告書を作る時に、
  元の年と比べる (carriedLossMismatches)。「元の年から求めた額が 1 件も無ければ案内しない」にしない (全額を繰り戻すと 0 件)
- **試算で、内訳を捨てない**: 金額を変えた試算が、事業区分ごとの売上を使わずに主な区分だけで計算し、税額が 3 倍になった。
  合計を変える時は、内訳を同じ割合で増減する (consumption-tax.ts scaleSalesByKubun)
- **PDF の表は、文字数ではなく幅で切る**: `.slice(0, 25)` は、全角 25 文字で隣の列に重なった。フォントの幅で測って切る
  (etax/pdf.ts fitText)。見出しの下の線は見出しのすぐ下に引く (行の近くに引くと、最初の行の文字に掛かる)。
  PDF は `pdftoppm -r 110 -png` で画像にして見る (粗い表示では、線と文字の重なりに気づけない)
- **形式を確かめずに「検証済み」と書かない**: 以前の bank-csv.ts は冒頭に「実 CSV サンプルで動作検証済み」と書いていたが、
  公開されている実際の形式の例と照らすと、多くの銀行・カードで合っていなかった (三菱UFJ銀行は入金の行をすべて捨てていた)。
  外の形式 (CSV・帳票) は、実物の見出しを確かめてから書き、確かめられなかったものは、そう書く。形式は予告なく変わるので、
  読み方が合っているかを、そのファイル自身の数字 (銀行は残高・カードは請求額) で検算して、取り込む前に画面に出す
- **CSV の列を「何列目」で決めない / 似た名前の列は、除く語も持って見分ける**: カードの明細には「利用金額」「支払総額」
  「当月請求額」「手数料」「海外通貨利用金額」「現地通貨額」が並ぶ。「金額を含む最初の列」で決めると、別の列を読む
  (bank-csv.ts notUsageAmount)。見出しの前に口座番号・支払日・請求額の行がある CSV も多いので、見出しは先頭の数十行から探す
- **カードの「利用金額」と「今回の請求額」は別の数字**: 経費にするのは利用金額、引き落としと比べるのは請求額
  (分割・リボ払い・繰り越しで違う)。請求額の列を利用額として読むと、分割払いの経費が回数分に割れる
- **口座の種類と違う明細を、そのまま読まない**: カードの明細を銀行口座に取り込むと、利用額がすべてその口座の出金になる。
  銀行の明細をカードとして読むと、入金の列を利用額にする。確かめた形式の種類と、出金・入金の両方の列があるかで見分けて、
  取り込まずに知らせる (CsvDetectionResult.mismatch)
- **内訳の行を、明細として足さない**: 利子の行の直後に、残高の無い「利子」「税金」の行が続く銀行がある。足すと二重になる。
  残高の無い行の合計が直前の行の額と合う時だけ外す (dropBreakdownRows)。残高の無い行が大半の CSV では、何もしない
- **取込済みとの重なりを、読み方で変わる値 (摘要) で比べない**: 読み方を直して摘要が詳しくなると、同じ明細がもう一度入る。
  残高のある明細は、日付・金額・向き・残高で比べる (bank-journal.ts matchStatementRows)
- **銀行の摘要の濁点・半濁点は、別の 1 文字のことがある**: 「カ－ト゛」の「゛」(U+309B) は、NFKC では前の文字と結合しない。
  先に結合用の濁点 (U+3099・U+309A) に置き換えてから正規化する (card-settlement.ts normalizeStatementText)
- **まとめて入れる操作には、まとめて戻す手段を付ける**: 口座を間違えて CSV を取り込むと、数百行を 1 行ずつ除外するしかなかった。
  取り込みごとに記録を残し、まだ何もしていない行だけを消す (undoStatementImport)。増え続ける記録は、新しい数件だけを出す
- **科目の全部を按分すると、関係ない支払いまで按分する**: 租税公課には事業税・印紙も入る。車の分だけなら、摘要の文字で絞る
  (biz_allocations.match_text)。1 つの明細を 2 つの按分に当てない (allocationMatcher)。同じ決め方を、消費税の計算でも使う
  (別々に決めると、所得の計算と消費税の計算で家事の分が食い違う)
- **残価設定ローンの車を返すのは、車を譲渡して借入金を返したこと (代物弁済)**: 「返しただけ」で何も起きないのではない。
  譲渡価額 = 据え置いた額 − 精算金。総合課税の譲渡所得と、消費税の課税売上になる
- **土地・建物の長期・短期は、譲渡した年の 1 月 1 日で数える**: 取得した日から 5 年 (車などの総合課税) とは数え方が違う
  (fixed-assets.ts isLongTermRealEstate)。2025 年中の譲渡は、2019 年までに取得していれば長期
- **注意書きの金額に、別の理由で除いた額を足さない**: 消費税ページの「家事按分の家事の分」に、家事でも使う固定資産の分が
  足されていた (按分をしていない年にも「家事按分で…」と出ていた)。合計を 1 つの変数で持つ時は、注意書きごとの内訳も持つ
- **外から取ってきた見本のファイルの行を、テストやリポジトリに写さない**: 形 (見出し・行の並び) だけを写し、値は架空にする。
  見本を読ませる一時的なテストは、結果の要約だけを出して、終わったら消す
- **第四表 (損失申告用) を付ける年は、第三表 (分離課税用) を出さない**: 土地・建物の譲渡は、第四表 (一) の「分離譲渡」の行に書く
  (通算した後の額を上の段・通算する前の額を下の段に括弧書き)。税額は手引きの計算書で求めて、第一表の ㉜ に書く。
  (93)「雑損控除、医療費控除及び寄附金控除の計算で使用する所得金額の合計額」(ABP01445) は、繰越損失を差し引く年のほかに、
  分離課税の益がある第四表の年にも書く (益を足した額)。帳票の組み合わせは、様式の XSD ではなく、その申告の手引き
  (損失申告用) で確かめる
- **土地・建物の譲渡の益 (特別控除の前) は、合計所得金額に入る**: 税額がかからなくても (特別控除で 0 でも)、基礎控除・
  配偶者控除・寄附金控除の 40% の判定が変わる。総合課税の赤字・繰り越した純損失は、この益からは差し引けない
- **繰戻し還付の上限 (⑭ 源泉徴収税額を差し引く前の所得税額) に、分離課税の税額を入れない**: 繰り戻せるのは、課税総所得金額
  などに対する税額だけ。保存した income_tax をそのまま使うと、土地を売った年を前の年とする還付が多く出る
- **特別控除の対象は、条文で確かめる**: 「土地等」の譲渡に限る特例 (34 条・34 条の 2・34 条の 3・35 条の 2・35 条の 3) は
  建物に使えない。取得の時期 (35 条の 2 = 平成 21・22 年)・譲渡の時期と価額 (35 条の 3) のように、台帳から決まる条件は
  選択肢に効かせる (選べるものを出して、後で「使えません」と知らせるのではなく、最初から出さない)。
  条文の期限は改正で延びる (35 条の 3 は令和 8 年度の改正で 2028 年末まで) ので、その年の条文を見る
- **テストの期待値を、出力に合わせて書かない (2)**: 「措法 34 条の 2第 1 項」と空白が抜けた出力を、そのまま期待値にしていた。
  人が読む文字列の期待値は、声に出して読める形かを見てから書く
- **欄の意味を、番号や前後の並びから推測して書かない**: メモに「(93) は繰り越す損失額の計算の基になる所得」と書きかけたが、
  XSD の名前は別のものだった。コメント・メモに欄の説明を書く時も、XSD の `xsd:appinfo` か仕様書の項目名を引く
- **税金が戻る時にだけ書く欄は、「戻るか」を 1 か所で決めて、IT 部と帳票の両方で使う**: 還付先の口座 (IT 部の
  KANPU_KINYUKIKAN) と、帳票の側の参照 (IDREF) は組。片方だけ出すと XSD に通らないか、納める申告書に口座が入る
  (incomeReturnHasRefund・shohiHasRefund・hasRefundAccount)。途中まで入れた口座は、一部だけを書かずに口座ごと出さない
- **金融機関・支店の名前の終わりの語を、種類の属性と二重に書かない**: e-Tax は「サンプル」+ 種類 (銀行) で表示する。
  名前に「銀行」「支店」が付いたまま書くと「サンプル銀行銀行」になる。名前が種類の語そのものの時は、外さない
- **別の手続きのファイルは、別のボタンと別の説明にする**: 繰戻し還付請求書 (PKO0220) は、確定申告 (RKO0010) の XTX には
  入れられない。「同じ期限までに、別に出す」ことを、確定申告ページ・e-Tax ページ・辻褄チェックの 3 か所で知らせる
- **消した行を戻す時は、消した時の id のまま入れる / 消した後に同じものが入っていないかを見る**: id が変わると、仕訳・
  取り込みの記録からの参照が切れる。消した後で同じ CSV を取り込み直してあれば、戻すと二重になる (消した時刻より後に
  入った同じ明細を数えて、その分は戻さない)。前からあった同じ内容の明細 (同じ日に同じ額が 2 回) は、別の明細として戻す
- **中身が無くなった記録を残さない**: 明細が 1 件も残っていない取り込みの記録が、カードの請求額と引き落としの突き合わせに
  使われ続ける。明細を消して空になる記録は一緒に消し、取り消す時は記録ごと戻す
- **足し合わせて一致を探す時は、組の数を絞り、決められない時は根拠にしない**: 2〜3 回分までの組だけを、同じ支払いの回
  (支払日が近い・期間が 1 か月に収まる) の明細から探す。同じ数の組が 2 つ以上あれば出さない。1 回分でそのまま合うものは
  先に決めて、足す組には使わない (それぞれ別に引き落とされた 2 枚の合計が、たまたま別の出金と同じ、を根拠にしない)
- **2 桁の年を、西暦と決めつけない**: 法人向けの明細は、和暦の YYMMDD で書く (「081105」= 令和 8 年 11 月 5 日)。
  令和として読んだ日付が「10 年前〜明日」に入る時は令和、入らない時は西暦 2000 年代 (bank-csv.ts shortYear)
- **明細の後に続く別の表を、明細として読まない**: カードの CSV には、明細の後に「消費税の内訳」「…内訳表」が続くものがある。
  見出しの形が似ていると、内訳の行が利用として入る。形式ごとに、明細の終わりの印 (endsAt) を持つ
- **枠を付けた `<select>` は、WebKit では disabled でも薄くならない**: `disabled:opacity-50 disabled:cursor-not-allowed` を付ける
  (Chromium では文字が薄くなるので、ブラウザのプレビューでは気づけない)
- **field-grep・annotate のような確認用のスクリプトは、リポジトリの直下で動かす / 長い出力は切る**: XSD の場所を相対パスで
  引くので、別のフォルダから動かすと何も出ない (「項目が無い」と読み違える)。XTX の 1 行は数万文字あるので、`cut -c` で切る
- **履歴は 2026-11-26 に書き換え済み (git filter-repo)**: それ以前のコミット ID は全部変わっている。このファイルや CHANGELOG に出てくる古いコミット ID (例: `ea22c7b`, `f408b31`) は現在の履歴には存在しない。作成者名は GitHub ユーザー名に統一 (このリポジトリの user.name / user.email を設定済み)
