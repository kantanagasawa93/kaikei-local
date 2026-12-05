#!/usr/bin/env bash
# ============================================================
# scripts/verify-release.sh <tag>
#
# scripts/release.sh で公開した GitHub Release が
# 「ユーザーがダウンロードして問題なくインストールできる状態」になっているかを
# 完全自動で検証する Round 6 ㊊ 用ツール。
#
# 検証項目:
#   1. gh release view で release が存在する
#   2. 各 DMG asset の URL (latest/download) が HTTP 200 を返す
#   3. arm64 / x64 / latest 互換 の 3 ファイルが揃っている
#   4. ダウンロードした DMG (Apple Silicon 用・Intel 用) が:
#      - 署名済み (spctl --assess --type install)
#      - 公証ステープル済み (xcrun stapler validate)
#      - 期待したアーキテクチャ・バージョンの .app が中に入っている
#   5. 自動アップデート用ファイル (latest.json + .app.tar.gz + .sig) が:
#      - 入っているアプリが読みに行く latest.json に、このバージョンが載っている
#      - 署名が、アプリに埋め込んだ公開鍵で検証できる / tar の中身が正しい (scripts/verify-updater.mjs)
#   6. docs サイトからダウンロードできる
#
# 使い方:
#   scripts/verify-release.sh v0.3.0
#   QUICK=1 scripts/verify-release.sh v0.3.0   # ダウンロードして調べる検査を省く (URL と latest.json だけ)
# ============================================================
set -euo pipefail
cd "$(dirname "$0")/.."

TAG="${1:-}"
if [ -z "$TAG" ]; then
  echo "ERROR: タグを指定してください (例: scripts/verify-release.sh v0.3.0)"
  exit 2
fi

PASS_COLOR="\033[32m"
FAIL_COLOR="\033[31m"
WARN_COLOR="\033[33m"
RESET="\033[0m"
failures=0
warnings=0
pass() { printf "  ${PASS_COLOR}✓${RESET} %s\n" "$1"; }
fail() { printf "  ${FAIL_COLOR}✗${RESET} %s\n" "$1"; failures=$((failures+1)); }
warn() { printf "  ${WARN_COLOR}!${RESET} %s\n" "$1"; warnings=$((warnings+1)); }

REPO=$(gh repo view --json nameWithOwner -q .nameWithOwner 2>/dev/null || echo "?/?")
LATEST_BASE="https://github.com/${REPO}/releases/latest/download"
# このタグ自身のファイル (latest は、あとで別のバージョンを公開すると中身が変わる)
TAG_BASE="https://github.com/${REPO}/releases/download/${TAG}"
TAG_BARE="${TAG#v}"  # v0.3.0 → 0.3.0
latest_tag=""

TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT

echo ""
echo "==> 1. GitHub Release の存在確認 (tag=$TAG)"
if gh release view "$TAG" >/dev/null 2>&1; then
  pass "Release $TAG が存在"
  RELEASE_INFO=$(gh release view "$TAG" --json assets,publishedAt,isDraft,isPrerelease -q ".")
  is_draft=$(echo "$RELEASE_INFO" | python3 -c "import json,sys; print(json.load(sys.stdin).get('isDraft', False))")
  is_pre=$(echo "$RELEASE_INFO" | python3 -c "import json,sys; print(json.load(sys.stdin).get('isPrerelease', False))")
  if [ "$is_draft" = "True" ]; then
    fail "isDraft = True — Release が draft 状態。publish が必要"
  fi
  if [ "$is_pre" = "True" ]; then
    warn "isPrerelease = True — pre-release のため latest/download には向かない"
  fi
  # Latest 判定は GitHub API の /releases/latest を直接叩いて判別
  latest_tag=$(gh api "repos/$REPO/releases/latest" -q .tag_name 2>/dev/null || echo "")
  if [ "$latest_tag" = "$TAG" ]; then
    pass "/releases/latest = $TAG"
  else
    warn "/releases/latest = $latest_tag (この検査対象 $TAG ではない)"
  fi
else
  fail "Release $TAG が見つかりません — まず scripts/release.sh $TAG で作ってください"
  echo ""
  printf "${FAIL_COLOR}NG${RESET}: 致命エラー $failures 件\n"
  exit 1
fi

echo ""
echo "==> 2. 期待されるアセット 3 つの存在確認"
expected_assets=("KAIKEI_LOCAL.dmg" "KAIKEI_LOCAL_arm64.dmg" "KAIKEI_LOCAL_x64.dmg")
asset_names=$(echo "$RELEASE_INFO" | python3 -c "
import json,sys
info = json.load(sys.stdin)
for a in info.get('assets', []):
    print(a['name'])
")
for asset in "${expected_assets[@]}"; do
  if echo "$asset_names" | grep -qx "$asset"; then
    size_bytes=$(echo "$RELEASE_INFO" | python3 -c "
import json,sys
info = json.load(sys.stdin)
for a in info.get('assets', []):
    if a['name'] == '$asset':
        print(a.get('size', 0))
        break
")
    size_mb=$(awk "BEGIN { printf \"%.1f\", $size_bytes / 1024 / 1024 }")
    if [ "$(awk "BEGIN { print ($size_mb < 5) }")" = "1" ]; then
      warn "$asset: ${size_mb} MB しかありません — 壊れた DMG?"
    else
      pass "$asset (${size_mb} MB)"
    fi
  else
    fail "$asset が release に存在しません"
  fi
done

echo ""
echo "==> 3. 公開 URL (latest/download) が 200 を返すか"
for asset in "${expected_assets[@]}"; do
  url="${LATEST_BASE}/${asset}"
  # GitHub は redirects するので -L で追う。-I HEAD で速く
  status=$(curl -sILo /dev/null -w "%{http_code}" "$url" -L --max-time 30 || echo "000")
  if [ "$status" = "200" ]; then
    pass "$asset → HTTP $status"
  else
    fail "$asset → HTTP $status (URL: $url)"
  fi
done

if [ -n "${QUICK:-}" ]; then
  echo ""
  echo "==> 4. DL + 公証チェックは QUICK=1 のためスキップ"
else
  echo ""
  echo "==> 4. DMG をダウンロードして、公証・署名・中の .app を確かめる"
  # $1 = ファイル名 / $2 = 中の実行ファイルに期待するアーキテクチャ
  check_dmg() {
    local asset="$1" want_arch="$2"
    local dmg="$TMP/$asset"
    if ! curl -fsSL --max-time 300 "${TAG_BASE}/${asset}" -o "$dmg" 2>/dev/null; then
      warn "$asset: ダウンロードできませんでした (中身の検査を省略)"
      return
    fi
    pass "$asset: DL 完了 ($(du -h "$dmg" | awk '{print $1}'))"

    # 公証のチケットが付いているか。出力の文言ではなく終了コードで判定する
    # (以前は "ready to be distributed" を探していたが、stapler はその文言を出さないので、毎回「失敗」と警告していた)
    if xcrun stapler validate "$dmg" >/dev/null 2>&1; then
      pass "$asset: stapler validate — 公証ステープル済み"
    else
      warn "$asset: stapler validate 失敗 — 公証なし or staple 未実行 (Gatekeeper 警告が出る可能性)"
    fi

    # spctl で Gatekeeper 受け入れチェック
    if spctl -a -vv --type install "$dmg" 2>&1 | grep -q "accepted"; then
      pass "$asset: spctl — Gatekeeper accepted"
    else
      warn "$asset: spctl — Gatekeeper not accepted (未署名 / 公証なしの可能性)"
    fi

    # マウントして、中の .app のアーキテクチャとバージョンを確かめる
    # (マウント先はタブ区切りの最後の欄。同じ名前のボリュームが既にあると "… 1" のように空白が入る)
    local mount_point
    mount_point=$(hdiutil attach -nobrowse -noverify -noautoopen -readonly "$dmg" 2>/dev/null | tail -1 | awk -F'\t' '{print $NF}' || true)
    if [ -n "$mount_point" ] && [ -d "$mount_point" ]; then
      local app="$mount_point/KAIKEI LOCAL.app"
      if [ -x "$app/Contents/MacOS/kaikei" ]; then
        local archs app_version
        archs=$(lipo -archs "$app/Contents/MacOS/kaikei" 2>/dev/null || echo "?")
        app_version=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$app/Contents/Info.plist" 2>/dev/null || echo "?")
        if [ "$archs" = "$want_arch" ]; then
          pass "$asset: 中の .app は $archs"
        else
          fail "$asset: 中の .app が $want_arch ではない ($archs)"
        fi
        if [ "$app_version" = "$TAG_BARE" ]; then
          pass "$asset: 中の .app のバージョンは $app_version"
        else
          fail "$asset: 中の .app のバージョンが $app_version (タグは $TAG)"
        fi
      else
        fail "$asset: DMG の中に KAIKEI LOCAL.app (実行ファイル) が見つかりません"
      fi
      hdiutil detach -quiet "$mount_point" 2>/dev/null || true
    else
      warn "$asset: DMG をマウントできませんでした (中身の検査を省略)"
    fi
  }
  check_dmg "KAIKEI_LOCAL_arm64.dmg" "arm64"
  check_dmg "KAIKEI_LOCAL_x64.dmg" "x86_64"
fi

echo ""
echo "==> 5. 自動アップデート用ファイル (入っているアプリに更新が届くか)"
if ! echo "$asset_names" | grep -qx "latest.json"; then
  # UPDATER_SKIP=1 / UNSIGNED=1 で公開したリリースには無い
  warn "このリリースに latest.json がありません — 入っているアプリには、このバージョンの更新が届きません"
else
  # 入っているアプリは ${LATEST_BASE}/latest.json を読む。ここが古いままだと「最新です」としか出ない
  served_version=$(curl -fsSL --max-time 60 "${LATEST_BASE}/latest.json" 2>/dev/null | python3 -c "import json,sys; print(json.load(sys.stdin).get('version', ''))" 2>/dev/null || echo "")
  if [ -z "$served_version" ]; then
    fail "latest.json を取得できません (${LATEST_BASE}/latest.json) — 入っているアプリに更新が届きません"
  elif [ "$served_version" = "$TAG_BARE" ]; then
    pass "アプリが読む latest.json は $served_version"
  elif [ "$latest_tag" = "$TAG" ]; then
    fail "アプリが読む latest.json が $served_version のまま ($TAG が最新のリリースなのに、更新が届きません)"
  else
    warn "アプリが読む latest.json は $served_version ($TAG は最新のリリースではない)"
  fi

  if [ -n "${QUICK:-}" ]; then
    echo "  (署名と tar の中身の検査は QUICK=1 のためスキップ)"
  else
    mkdir -p "$TMP/updater"
    updater_ok=1
    for f in latest.json KAIKEI_LOCAL_aarch64.app.tar.gz KAIKEI_LOCAL_aarch64.app.tar.gz.sig KAIKEI_LOCAL_x64.app.tar.gz KAIKEI_LOCAL_x64.app.tar.gz.sig; do
      if ! curl -fsSL --max-time 300 "${TAG_BASE}/${f}" -o "$TMP/updater/$f" 2>/dev/null; then
        fail "$f をダウンロードできません (${TAG_BASE}/${f})"
        updater_ok=0
      fi
    done
    if [ "$updater_ok" = "1" ]; then
      if node scripts/verify-updater.mjs "$TMP/updater" --version "$TAG_BARE"; then
        pass "署名・tar の中身・latest.json: 問題なし"
      else
        fail "自動アップデート用ファイルに問題があります (上の ✗ を参照)"
      fi
    fi
  fi
fi

echo ""
echo "==> 6. docs サイト (kantanagasawa93.github.io) の導線確認"
# Round 25 ⓔ + Round 26 ⓔ: install.html / index.html で
#  - DMG リンク (latest/download or releases/download) が含まれてるか
#  - リリースタグ (= $TAG) が body 内に文字列として現れるか
#    → 古いバージョンが LP に残っていないかの「最新追従」確認
DOCS_BASE="https://kantanagasawa93.github.io/kaikei-local"
for path in "/install.html" "/"; do
  url="${DOCS_BASE}${path}"
  status=$(curl -sILo /dev/null -w "%{http_code}" "$url" -L --max-time 30 || echo "000")
  if [ "$status" = "200" ]; then
    body=$(curl -fsSL --max-time 30 "$url" 2>/dev/null || echo "")
    if echo "$body" | grep -q "KAIKEI_LOCAL.dmg\|releases/latest/download\|releases/download"; then
      pass "${path} — ページ表示 + DMG リンクあり"
    else
      warn "${path} — 200 だが DMG リンクが見つからない (LP 更新忘れ?)"
    fi
    # Round 26 ⓔ: 古いバージョンの表記が残っていないか。
    # バージョンを書いていないページ (latest の URL だけを使う) は古くならないので、警告しない
    # (以前は「このタグが本文に無い」だけで毎回警告していて、本当の警告が埋もれていた)
    other_versions=$(echo "$body" | grep -oE 'v[0-9]+\.[0-9]+\.[0-9]+' | sort -u | grep -vxF "v${TAG_BARE}" | tr '\n' ' ' || true)
    if echo "$body" | grep -qF "v${TAG_BARE}"; then
      pass "${path} — リリース v${TAG_BARE} が LP に反映されている"
    elif [ -z "$other_versions" ]; then
      pass "${path} — バージョンの表記なし (latest の URL を使っているので、古くならない)"
    else
      warn "${path} — 古いバージョンの表記が残っている: ${other_versions}"
    fi
  elif [ "$status" = "404" ]; then
    if [ "$path" = "/" ]; then
      fail "${path} → HTTP $status (LP が公開されていない)"
    else
      warn "${path} → HTTP 404 (このページは未公開)"
    fi
  else
    warn "${path} → HTTP $status"
  fi
done

echo ""
echo "============================================================"
if [ "$failures" -eq 0 ]; then
  printf "${PASS_COLOR}OK${RESET}: 致命エラー 0 件 / 警告 ${warnings} 件\n"
  echo "ユーザは https://github.com/${REPO}/releases/latest からダウンロードできます。"
  exit 0
else
  printf "${FAIL_COLOR}NG${RESET}: 致命エラー ${failures} 件 / 警告 ${warnings} 件 — リリースに不備があります\n"
  exit 1
fi
