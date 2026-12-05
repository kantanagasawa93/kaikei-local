#!/usr/bin/env bash
# ============================================================
# kaikei: GitHub Release を作ってDMGをアップロードする
#
# v0.3.0 から Apple Silicon + Intel 両アーキの DMG を 3 つアップロードする:
#   - KAIKEI_LOCAL.dmg          (Apple Silicon — デフォルト/latest 互換)
#   - KAIKEI_LOCAL_arm64.dmg    (Apple Silicon 明示)
#   - KAIKEI_LOCAL_x64.dmg      (Intel)
#
# Apple Silicon を default にする理由:
#   - 新規ユーザーの 95%+ が M1〜M4
#   - LP / install ガイドの既存リンク (KAIKEI_LOCAL.dmg) を温存できる
#
# 事前:
#   - ghコマンド (GitHub CLI) でログイン済み (gh auth status)
#   - Developer ID 証明書をお持ちなら scripts/build-signed.sh を先に使う
#   - ない場合は素の `npx tauri build --bundles dmg` で未署名DMGを作る
#
# 使い方:
#   scripts/release.sh v0.3.0                # 署名+公証で両アーキビルド
#   UNSIGNED=1 scripts/release.sh v0.3.0-beta # 未署名 (ARM のみ)
#   ARCH=arm64 scripts/release.sh v0.3.0     # ARM だけ作って x64 は省略
# ============================================================
set -euo pipefail
cd "$(dirname "$0")/.."

TAG="${1:-}"

# Round 18 ㊈: --help / -h で使い方一覧を表示
if [ "$TAG" = "--help" ] || [ "$TAG" = "-h" ]; then
  cat <<'HELP'
scripts/release.sh — KAIKEI LOCAL リリース発火

使い方:
  scripts/release.sh <tag>             公証付き正式リリース (推奨)
  UNSIGNED=1 scripts/release.sh <tag>  完全未署名 (arm64 のみ、Gatekeeper 警告あり)
  NOTARIZE_SKIP=1 scripts/release.sh   署名のみ / 公証 skip
  DRY_RUN=1 scripts/release.sh <tag>   ビルド以降を stub にして予告のみ

スキップ可能なステップ:
  SKIP_STATUS=1     冒頭の release-status 表示を省略
  SKIP_PRECHECK=1   release-precheck.sh を省略
  SKIP_PUSH_CHECK=1 git fetch + ahead/behind 判定を省略
  SKIP_PUSH=1       ahead でも push しない (gh release create が古い HEAD を指す可能性)
  SKIP_VERIFY=1     末尾の verify-release.sh を省略
  SKIP_LOCAL_INSTALL=1  ビルド後に手元の /Applications/KAIKEI LOCAL.app を差し替えない
                        (既定では起動中のアプリを終了して新ビルドに入れ替え、起動し直す)

事前準備 (1 回だけ):
  scripts/release-setup-credentials.sh   APPLE_ID + app-specific password を keychain に保存

関連スクリプト:
  scripts/release-status.sh             リリース動線の状況ダッシュボード
  scripts/release-precheck.sh <tag>     全項目の事前チェック (release.sh 冒頭で呼ばれる)
  scripts/verify-release.sh <tag>       公開後の URL probe + 公証チェック
  scripts/release-rollback.sh <tag>     ミスった時の取消し (--dry-run / FORCE=1)
  scripts/release-followup.sh [<tag>]   リリース後 DL 数 + やることチェックリスト
HELP
  exit 0
fi

if [ -z "$TAG" ]; then
  echo "ERROR: タグを指定してください (例: scripts/release.sh v0.1.0)"
  echo "       使い方は scripts/release.sh --help"
  exit 1
fi

# バージョン欄にタグ名から v を外して書き込む
VERSION="${TAG#v}"

# タグとアプリのバージョンが食い違ったままリリースすると、latest.json は
# 「$VERSION が最新」と告知するのに配布バイナリは古いバージョンを名乗るため、
# 利用者側で「アップデートあり」が永久に消えなくなる。必ず一致させる。
APP_VERSION=$(awk -F'"' '/"version"/ {print $4; exit}' package.json)
if [ "$VERSION" != "$APP_VERSION" ] && [ -z "${ALLOW_VERSION_MISMATCH:-}" ]; then
  echo "ERROR: タグ $TAG (version $VERSION) と package.json の version ($APP_VERSION) が一致しません"
  echo "       package.json / src-tauri/tauri.conf.json / src-tauri/Cargo.toml を $VERSION に上げてから再実行してください"
  exit 1
fi

# 既存タグが HEAD 以外を指している = そのバージョンは別のコミットで公開済み。
# このまま進めると、同じバージョン番号のまま中身だけ差し替わり、既に入れた人には
# 更新が届かない (バージョンが同じなので updater が動かない)。
if git rev-parse -q --verify "refs/tags/$TAG" >/dev/null 2>&1; then
  TAG_COMMIT=$(git rev-list -n1 "$TAG")
  HEAD_COMMIT=$(git rev-parse HEAD)
  if [ "$TAG_COMMIT" != "$HEAD_COMMIT" ] && [ -z "${ALLOW_RETAG:-}" ]; then
    echo "ERROR: タグ $TAG は既に別のコミット (${TAG_COMMIT:0:7}) を指しています (HEAD は ${HEAD_COMMIT:0:7})"
    echo "       公開済みバージョンの中身を差し替えることになるため中止します。新しいバージョン番号でリリースしてください"
    exit 1
  fi
fi

if ! command -v gh >/dev/null 2>&1; then
  echo "ERROR: GitHub CLI (gh) がインストールされていません"
  exit 1
fi

# Round 16 ㉾: release-status を release.sh 冒頭で自動表示。
# version 不一致 / behind / Apple 認証 未設定などを最速で見せる。
# SKIP_STATUS=1 で省略可能だが、通常は出した方が安心。
if [ -z "${SKIP_STATUS:-}" ]; then
  echo ""
  echo "==> -1. release-status (Round 15 ㉹ で導入したダッシュボード)"
  "$(dirname "$0")/release-status.sh" || true
fi

# precheck は APPLE_* env の有無を検査するので、~/.kaikei-release.env の読み込みは
# 必ず precheck より前に行う (後ろにあると素の `release.sh <tag>` が毎回 precheck で落ちる)。
# Round 11 ㉥: ユーザが既に release-setup-credentials.sh を実行済みなら
# ~/.kaikei-release.env が存在し、APPLE_* env が一発で揃う。
# UNSIGNED=1 / NOTARIZE_SKIP=1 が指定されている時は env なしで進める。
if [ -z "${UNSIGNED:-}" ] && [ -z "${NOTARIZE_SKIP:-}" ] && [ -z "${APPLE_SIGNING_IDENTITY:-}" ]; then
  if [ -f "$HOME/.kaikei-release.env" ]; then
    echo "==> ~/.kaikei-release.env を自動 source (Round 11 ㉥)"
    # shellcheck disable=SC1090
    source "$HOME/.kaikei-release.env"
  else
    cat <<EOF

⚠️  APPLE_* env が未設定で、~/.kaikei-release.env も見つかりません。

公証付きリリースを打つには、先に下記を 1 回だけ実行してください (対話的):
  scripts/release-setup-credentials.sh

それで以下が自動で揃います:
  - keychain に notarytool credential profile (AC_PASSWORD) を保存
  - ~/.kaikei-release.env に APPLE_SIGNING_IDENTITY / APPLE_ID /
    APPLE_PASSWORD (=@keychain:AC_PASSWORD) / APPLE_TEAM_ID を書き出し

完了後に再度このコマンド (scripts/release.sh $TAG) を打つと、
~/.kaikei-release.env が自動 source されます。

未署名で構わない場合は:
  UNSIGNED=1 scripts/release.sh $TAG          # 完全未署名 (arm64 のみ)
  NOTARIZE_SKIP=1 scripts/release.sh $TAG     # 署名はする / 公証だけ skip
EOF
    exit 1
  fi
fi

# 0. Round 4 ㊀ で導入: フル precheck を回して失敗してたら止める。
# SKIP_PRECHECK=1 で無効化可能だが、通常は必ず通すこと。
if [ -z "${SKIP_PRECHECK:-}" ]; then
  echo ""
  echo "==> 0. Precheck"
  if ! "$(dirname "$0")/release-precheck.sh" "$TAG"; then
    echo ""
    echo "ERROR: precheck が失敗しました。SKIP_PRECHECK=1 で強制発火できますが推奨しません"
    exit 1
  fi
fi

# 0.5 Round 12 ㉪: リモート main との同期確認。
# gh release create は HEAD の commit にタグを打つので、未 push の commit が
# あると「DMG はビルドされたが、release は古い commit を指している」事故が
# 起きる。事前に同期チェックして必要なら push する。
if [ -z "${SKIP_PUSH_CHECK:-}" ]; then
  echo ""
  echo "==> 0.5 リモート main との同期確認"
  git fetch origin >/dev/null 2>&1 || true
  AHEAD=$(git rev-list --count "@{u}..HEAD" 2>/dev/null || echo "0")
  BEHIND=$(git rev-list --count "HEAD..@{u}" 2>/dev/null || echo "0")
  if [ "$BEHIND" -gt 0 ]; then
    echo "ERROR: ローカルがリモートより $BEHIND コミット遅れています — git pull してから再実行"
    exit 1
  fi
  if [ "$AHEAD" -gt 0 ]; then
    echo "  ローカルがリモートより $AHEAD コミット進んでいます。push してから release を打ちます。"
    if [ -z "${SKIP_PUSH:-}" ]; then
      git push origin HEAD
    else
      echo "  (SKIP_PUSH=1 のため push を skip — gh release create が失敗する可能性大)"
    fi
  else
    echo "  ✓ リモートと同期済み"
  fi
fi

# Rust toolchain
if [ -f "$HOME/.cargo/env" ]; then
  # shellcheck disable=SC1090
  source "$HOME/.cargo/env"
fi

# Round 13 ㉯: DRY_RUN=1 でビルド以降を全部 stub にして、何が実行されるかだけ
# 表示する。precheck と push-check は通常通り走るので「リリース直前の最終確認」
# として使える。
if [ -n "${DRY_RUN:-}" ]; then
  cat <<DRY

==> DRY_RUN=1 — ビルド/署名/公証/upload は実行しません。

以下のステップが実行される予定です:
  1. tauri build --bundles app (--target x86_64-apple-darwin も)
  2. .app 署名 (codesign with ${APPLE_SIGNING_IDENTITY:-(未設定)})
  3. DMG 自前作成 (scripts/make-dmg.sh)
  4. notarytool submit + stapler staple
     ($([ -n "${NOTARIZE_SKIP:-}" ] && echo "(NOTARIZE_SKIP=1 — 公証 skip)" || echo "(公証あり)"))
  5. CHANGELOG.md から v$VERSION セクションを抽出 → release notes
  6. gh release create $TAG (or upload で既存 release に差し替え)
  7. verify-release.sh QUICK=1 で URL 200 健康診断

実打ちは DRY_RUN を外して再実行してください:
  scripts/release.sh $TAG

DRY
  exit 0
fi

# 1. ビルド
ASSETS=()
if [ -n "${UNSIGNED:-}" ]; then
  echo "==> 未署名ビルド (ARM only)"
  npx tauri build --bundles dmg
  # dmg/ には過去バージョンの DMG も残っているので、今回のバージョンを名指しする
  # (以前は `ls *.dmg | head -1` で、いちばん古い DMG を公開してしまっていた)
  DMG_SRC="src-tauri/target/release/bundle/dmg/KAIKEI LOCAL_${APP_VERSION}_aarch64.dmg"
  if [ ! -f "$DMG_SRC" ]; then
    echo "ERROR: DMG が見つかりません: $DMG_SRC"
    exit 1
  fi
  cp "$DMG_SRC" "/tmp/KAIKEI_LOCAL.dmg"
  cp "$DMG_SRC" "/tmp/KAIKEI_LOCAL_arm64.dmg"
  ASSETS+=("/tmp/KAIKEI_LOCAL.dmg" "/tmp/KAIKEI_LOCAL_arm64.dmg")
else
  echo "==> 署名+公証ビルド (scripts/build-all.sh — ARM + Intel)"
  ./scripts/build-all.sh

  # build-all.sh は /tmp/kaikei-built-dmgs.txt にパスを書き残してくれる
  if [ ! -f /tmp/kaikei-built-dmgs.txt ]; then
    echo "ERROR: /tmp/kaikei-built-dmgs.txt が見つかりません"
    exit 1
  fi

  # ARM DMG を /tmp/KAIKEI_LOCAL.dmg と /tmp/KAIKEI_LOCAL_arm64.dmg に
  # コピー (既存ダウンロード URL の互換性確保 + 明示 arch 名)
  ARM_DMG=$(grep aarch64 /tmp/kaikei-built-dmgs.txt | head -1 || true)
  X64_DMG=$(grep x64 /tmp/kaikei-built-dmgs.txt | head -1 || true)

  if [ -n "$ARM_DMG" ] && [ -f "$ARM_DMG" ]; then
    cp "$ARM_DMG" "/tmp/KAIKEI_LOCAL.dmg"        # latest 互換
    cp "$ARM_DMG" "/tmp/KAIKEI_LOCAL_arm64.dmg"   # 明示
    ASSETS+=("/tmp/KAIKEI_LOCAL.dmg" "/tmp/KAIKEI_LOCAL_arm64.dmg")
    echo "==> ARM DMG: $ARM_DMG"
  fi
  if [ -n "$X64_DMG" ] && [ -f "$X64_DMG" ]; then
    cp "$X64_DMG" "/tmp/KAIKEI_LOCAL_x64.dmg"
    ASSETS+=("/tmp/KAIKEI_LOCAL_x64.dmg")
    echo "==> Intel DMG: $X64_DMG"
  fi

  if [ ${#ASSETS[@]} -eq 0 ]; then
    echo "ERROR: 1 つも DMG が見つかりません"
    exit 1
  fi
fi

# 0.7. CHANGELOG.md からリリースノートを抽出 (NOTES_FILE を先に作る)
# latest.json 生成と gh release create の両方で参照するので、ここで初期化。
NOTES_FILE=$(mktemp)
trap 'rm -f "$NOTES_FILE"' EXIT
if [ -f CHANGELOG.md ]; then
  awk -v ver="$VERSION" '
    BEGIN { capturing = 0 }
    /^## v[0-9]/ {
      if (capturing) { exit }
      if ($0 ~ "^## v" ver "([^0-9]|$)") { capturing = 1; next }
    }
    capturing == 1 { print }
  ' CHANGELOG.md > "$NOTES_FILE"
fi
if [ ! -s "$NOTES_FILE" ]; then
  echo "KAIKEI LOCAL $VERSION" > "$NOTES_FILE"
fi

# ─────────────────────────────────────────────────────────────
# Round 21 ㊙: tauri-plugin-updater 用 latest.json + .app.tar.gz + .sig 生成
#
# Tauri 2 updater は GitHub Release の latest.json を fetch し、
# platforms.<platform>.url + signature を読んで .app.tar.gz をダウンロード→
# minisign で検証→自己交換→再起動する。
#
# やること:
#   1. tauri build 後の .app を tar.gz 化
#   2. tauri signer sign で .sig を作成 (TAURI_SIGNING_PRIVATE_KEY が必要)
#   3. 各アーキの .sig 内容を読んで latest.json に埋め込み
#   4. gh release upload に同梱
#
# UPDATER_SKIP=1 で全部 skip (鍵未設定 / 旧運用維持の時)
# ─────────────────────────────────────────────────────────────
if [ -z "${UNSIGNED:-}" ] && [ -z "${UPDATER_SKIP:-}" ]; then
  if [ -z "${TAURI_SIGNING_PRIVATE_KEY:-}" ]; then
    if [ -f "$HOME/.kaikei-updater.env" ]; then
      echo "==> ~/.kaikei-updater.env を自動 source (Round 21 ㊙)"
      # shellcheck disable=SC1090
      source "$HOME/.kaikei-updater.env"
    fi
  fi

  if [ -z "${TAURI_SIGNING_PRIVATE_KEY:-}" ]; then
    # latest.json なしで公開すると、既存の利用者には「最新です」としか見えず
    # 更新が届かない。意図して省く時だけ UPDATER_SKIP=1 を明示させる。
    echo "ERROR: TAURI_SIGNING_PRIVATE_KEY 未設定 — 自動アップデート用の署名ができません"
    echo "       ~/.kaikei-updater.env を用意するか (scripts/setup-updater-keys.sh)、"
    echo "       updater 抜きで出す場合は UPDATER_SKIP=1 を付けて再実行してください"
    exit 1
  else
    echo ""
    echo "==> 1.6 updater bundle (.app.tar.gz + .sig) 生成"
    REPO_OWNER_FOR_URL=$(gh repo view --json nameWithOwner -q .nameWithOwner)
    UPDATER_DIR=$(mktemp -d)
    UPDATER_ASSETS=()

    # 各アーキの .app からタールボール作成 → 署名
    for ARCH in aarch64 x64; do
      if [ "$ARCH" = "aarch64" ]; then
        APP_DIR="src-tauri/target/release/bundle/macos"
        TARGET_TRIPLE="darwin-aarch64"
      else
        APP_DIR="src-tauri/target/x86_64-apple-darwin/release/bundle/macos"
        TARGET_TRIPLE="darwin-x86_64"
      fi
      APP_PATH="$APP_DIR/KAIKEI LOCAL.app"
      if [ ! -d "$APP_PATH" ]; then
        echo "  - skip $ARCH (.app が見つからない: $APP_PATH)"
        continue
      fi
      TAR_NAME="KAIKEI_LOCAL_${ARCH}.app.tar.gz"
      TAR_PATH="$UPDATER_DIR/$TAR_NAME"
      echo "  - $ARCH: tar.gz 化 → $TAR_PATH"
      # macOS の tar は拡張属性 (com.apple.provenance 等) を AppleDouble (._*) という
      # 別エントリにして書き出す。tauri-plugin-updater は各エントリの先頭パス要素を
      # 落として展開するので、先頭の "._KAIKEI LOCAL.app" が「展開先ディレクトリ自身」
      # を指してしまい、アップデートのインストールが必ず失敗する。
      # → COPYFILE_DISABLE=1 と --no-mac-metadata の両方で ._* を作らせない。
      COPYFILE_DISABLE=1 tar --no-mac-metadata -czf "$TAR_PATH" -C "$APP_DIR" "KAIKEI LOCAL.app"
      # 念のため中身を検査 (先頭が .app 本体で、._* が 1 つも無いこと)
      if ! python3 - "$TAR_PATH" <<'PYCHECK'
import sys, tarfile
names = tarfile.open(sys.argv[1]).getnames()
bad = [n for n in names if n.split("/")[-1].startswith("._")]
ok = bool(names) and names[0] == "KAIKEI LOCAL.app" and not bad
if not ok:
    print(f"    tar の中身が不正: first={names[:1]} AppleDouble={len(bad)}件", file=sys.stderr)
sys.exit(0 if ok else 1)
PYCHECK
      then
        echo "ERROR: $TAR_NAME に AppleDouble (._*) が混入、または構造が想定外です。自動アップデートが壊れるため中止します"
        exit 1
      fi

      # tauri signer sign で .sig を生成 (空 password 前提)
      echo "  - $ARCH: 署名 (.sig)"
      npx -p @tauri-apps/cli tauri signer sign \
        --private-key "$TAURI_SIGNING_PRIVATE_KEY" \
        --password "${TAURI_SIGNING_PRIVATE_KEY_PASSWORD:-}" \
        "$TAR_PATH"

      if [ ! -f "$TAR_PATH.sig" ]; then
        echo "    ⚠️  .sig 生成失敗 — $ARCH の updater bundle は除外"
        rm -f "$TAR_PATH"
        continue
      fi

      SIG_CONTENT=$(cat "$TAR_PATH.sig" | tr -d '\n' | tr -d '\r')
      DOWNLOAD_URL="https://github.com/$REPO_OWNER_FOR_URL/releases/download/$TAG/$TAR_NAME"

      # latest.json platforms[$TARGET_TRIPLE] = { signature, url }
      eval "PLATFORM_${ARCH}_SIG=\"$SIG_CONTENT\""
      eval "PLATFORM_${ARCH}_URL=\"$DOWNLOAD_URL\""
      eval "PLATFORM_${ARCH}_TRIPLE=\"$TARGET_TRIPLE\""

      UPDATER_ASSETS+=("$TAR_PATH" "$TAR_PATH.sig")
    done

    if [ ${#UPDATER_ASSETS[@]} -gt 0 ]; then
      # latest.json 生成
      LATEST_JSON="$UPDATER_DIR/latest.json"
      PUB_DATE=$(date -u +"%Y-%m-%dT%H:%M:%SZ")
      # 手書きの echo で JSON を組むと、リリースノート中の \ やタブで壊れる。
      # 値は環境変数で渡して python の json に組ませる。
      LATEST_VERSION="$VERSION" LATEST_PUB_DATE="$PUB_DATE" LATEST_NOTES_FILE="$NOTES_FILE" \
      LATEST_AARCH64_URL="${PLATFORM_aarch64_URL:-}" LATEST_AARCH64_SIG="${PLATFORM_aarch64_SIG:-}" \
      LATEST_X64_URL="${PLATFORM_x64_URL:-}" LATEST_X64_SIG="${PLATFORM_x64_SIG:-}" \
      python3 - "$LATEST_JSON" <<'PYJSON'
import json, os, sys
platforms = {}
for triple, key in (("darwin-aarch64", "AARCH64"), ("darwin-x86_64", "X64")):
    url, sig = os.environ.get(f"LATEST_{key}_URL", ""), os.environ.get(f"LATEST_{key}_SIG", "")
    if url and sig:
        platforms[triple] = {"signature": sig, "url": url}
with open(os.environ["LATEST_NOTES_FILE"], encoding="utf-8") as f:
    notes = f.read().rstrip("\n")
doc = {
    "version": os.environ["LATEST_VERSION"],
    "notes": notes,
    "pub_date": os.environ["LATEST_PUB_DATE"],
    "platforms": platforms,
}
with open(sys.argv[1], "w", encoding="utf-8") as f:
    json.dump(doc, f, ensure_ascii=False, indent=2)
    f.write("\n")
PYJSON

      echo ""
      echo "==> latest.json 内容:"
      cat "$LATEST_JSON"
      echo ""

      # 公開する前に、署名・tar の中身・latest.json を確かめる。ここが合わないと、配布済みのアプリは
      # 更新を受け付けず (署名した鍵が、アプリに埋め込んだ公開鍵と違う時など)、こちらからは失敗が見えない。
      # 片方のアーキだけ署名に失敗した時も、ここで止まる (以前は、そのアーキ抜きで公開していた)
      echo "==> 1.7 updater bundle の確認 (scripts/verify-updater.mjs)"
      if ! node scripts/verify-updater.mjs "$UPDATER_DIR" --version "$VERSION"; then
        echo "ERROR: 自動アップデート用ファイルに問題があるため、公開を中止します"
        exit 1
      fi
      echo ""

      ASSETS+=("$LATEST_JSON")
      ASSETS+=("${UPDATER_ASSETS[@]}")
      echo "==> updater 用 ${#UPDATER_ASSETS[@]} ファイル + latest.json をリリースに同梱"
    else
      echo "  ⚠️  updater bundle が 1 つも生成されず — latest.json も生成しない"
    fi
  fi
fi

echo ""
echo "==> アップロード予定 (${#ASSETS[@]} 個):"
for f in "${ASSETS[@]}"; do
  echo "   $(basename "$f") ($(du -h "$f" | awk '{print $1}'))"
done

# 1.5. CHANGELOG.md の対応バージョンセクションを抜き出して release notes に。
#       Round 8 ㊔ で導入: ハードコード → CHANGELOG 連動 にして「リリースノートが
#       存在しないバージョンを誤公開する」事故を防ぐ。
# 注: NOTES_FILE は updater section (latest.json 生成) でも使うので
# 上の "0.7." セクションで先に初期化済み。ここではより精密な再抽出を行う。
: > "$NOTES_FILE"  # 既存内容を切り詰めて再抽出
if [ -f CHANGELOG.md ]; then
  # `## v0.3.0` から次の `## v` までを抽出 (awk で 1pass)
  awk -v ver="$VERSION" '
    BEGIN { capturing = 0 }
    # "## v0.3.0" or "## v0.3.0 <space>"
    /^## v[0-9]/ {
      if (capturing) { exit }
      if ($2 == "v" ver || index($0, "v" ver " ") > 0 || index($0, "v" ver "$") > 0) {
        capturing = 1
        print
        next
      }
    }
    capturing == 1 { print }
  ' CHANGELOG.md > "$NOTES_FILE"
fi

# CHANGELOG にセクションが無ければハードコードを fallback にする (壊さない)
if [ ! -s "$NOTES_FILE" ]; then
  cat > "$NOTES_FILE" <<EOF
KAIKEI LOCAL $VERSION

ダウンロード:
- Apple Silicon (M1〜M4): KAIKEI_LOCAL.dmg または KAIKEI_LOCAL_arm64.dmg
- Intel Mac: KAIKEI_LOCAL_x64.dmg

詳しい変更点は CHANGELOG.md または commit 履歴を参照してください。
EOF
  echo "==> CHANGELOG.md に v$VERSION のセクションが見つかりません。fallback notes を使用"
else
  # ダウンロードリンクを末尾に追記
  cat >> "$NOTES_FILE" <<EOF

---
**ダウンロード:**
- Apple Silicon (M1〜M4): \`KAIKEI_LOCAL.dmg\` / \`KAIKEI_LOCAL_arm64.dmg\`
- Intel Mac: \`KAIKEI_LOCAL_x64.dmg\`
EOF
  echo "==> CHANGELOG.md から v$VERSION のリリースノートを抽出しました ($(wc -l < "$NOTES_FILE") 行)"
fi

# Round 19 ㊍: タグが *-rc[0-9]* / *-beta[0-9]* / *-alpha[0-9]* なら自動的に
# pre-release フラグを付ける。/releases/latest からは除外され、ユーザーは
# 「正式版」とは認識しないので safety net として有用。
PRERELEASE_FLAG=""
if [[ "$TAG" =~ -(rc|beta|alpha)[0-9]*$ ]]; then
  PRERELEASE_FLAG="--prerelease"
  echo "==> $TAG は pre-release タグ (rc/beta/alpha) なので --prerelease を付けます"
fi

# 2. GitHub Release 作成 (既にあれば再利用)
if gh release view "$TAG" >/dev/null 2>&1; then
  echo ""
  echo "==> Release $TAG は既存。アセットを差し替えます"
  gh release upload "$TAG" "${ASSETS[@]}" --clobber
  # notes も更新
  gh release edit "$TAG" --notes-file "$NOTES_FILE" $PRERELEASE_FLAG >/dev/null
else
  echo ""
  echo "==> Release $TAG を新規作成"
  # shellcheck disable=SC2086
  gh release create "$TAG" \
    --title "KAIKEI LOCAL $VERSION" \
    --notes-file "$NOTES_FILE" \
    $PRERELEASE_FLAG \
    "${ASSETS[@]}"
fi

REPO_OWNER=$(gh repo view --json nameWithOwner -q .nameWithOwner)
echo ""
echo "✅ 完了"
echo "   Apple Silicon (latest 互換):"
echo "   https://github.com/$REPO_OWNER/releases/latest/download/KAIKEI_LOCAL.dmg"
echo "   Apple Silicon (明示):"
echo "   https://github.com/$REPO_OWNER/releases/latest/download/KAIKEI_LOCAL_arm64.dmg"
echo "   Intel Mac:"
echo "   https://github.com/$REPO_OWNER/releases/latest/download/KAIKEI_LOCAL_x64.dmg"

# Round 9 ㊙: リリース直後の自動健康診断。
# 公証なし版でも URL 200 と asset 3 種類の存在は確認できる。
# CDN 反映に少し遅延があるので 5 秒待ってから。
if [ -z "${SKIP_VERIFY:-}" ]; then
  echo ""
  echo "==> 5 秒待って verify-release.sh で健康診断"
  sleep 5
  if QUICK=1 "$(dirname "$0")/verify-release.sh" "$TAG"; then
    echo "✅ verify-release.sh: OK"
  else
    echo "⚠️  verify-release.sh: 警告あり — 手動で内容を確認してください"
    echo "   問題があれば: scripts/release-rollback.sh $TAG で取り消せます"
  fi
fi
