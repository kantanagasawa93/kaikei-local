#!/usr/bin/env node
/**
 * 検証用: ビルド済みの全ページを、アプリと同じ WebKit (WKWebView) で開いて確かめる。
 *
 * ブラウザのプレビュー (Chromium) とアプリの WebKit では、入力欄の見た目や表の幅の決まり方が違う。
 * このスクリプトは scripts/webkit-drive.swift (画面に窓を出さない WKWebView) で全ページを開き、
 * ページごとに次を調べて一覧にする:
 *   - 例外・拒否された Promise・console.error
 *   - 中身が空 (ページが落ちた)
 *   - ページ全体が横にはみ出している / 操作部品 (ボタン・入力欄・リンク) が窓の右に隠れている
 *   - 表の中の操作部品が、表の枠の外に出ている (横スクロールしないと押せない)
 * 問題が 1 つでもあれば終了コード 1。
 *
 * 使い方:
 *   npm run build
 *   node scripts/preview-db-server.mjs --db <スクラッチ>/kaikei.db --seed scripts/preview-seed.sql --port 4174
 *   node scripts/webkit-check.mjs                     # 最小の窓 (1024x700) と既定の窓 (1280x840) で全ページ
 *   node scripts/webkit-check.mjs --only /review/ --size 1024x700 --shots <スクラッチ>/shots
 *
 * 引数:
 *   --base <URL>      プレビューサーバ (既定 http://127.0.0.1:4174)。127.0.0.1 / localhost だけ開く
 *   --size <幅x高さ>  窓の大きさ。何度でも指定できる
 *   --only <文字列>   パスにこの文字列を含むページだけ
 *   --extra <パス>    追加で開くパス (例: "/invoices/edit/?type=receipt")。何度でも指定できる
 *   --shots <フォルダ> ページごとのスクリーンショットを保存する
 *   --wait <秒>       ページを開いてから調べるまでの待ち時間 (既定 2.5)
 *
 * 一覧に出ないページ:
 *   - /dashboard/ は直接開くと「前回のページ」へ戻されるので、最後にサイドバーから移動して調べる
 *   - /journals/edit/ と /receipts/view/ は、一覧の最初の 1 件を開いて調べる (データが無ければ飛ばす)
 *
 * 注意: 実データのコピーを開いている時は、--shots の画像をリポジトリや外部に出さない。
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const ROOT = path.resolve(import.meta.dirname, "..");
const args = process.argv.slice(2);
const values = (name) => args.flatMap((a, i) => (a === name && args[i + 1] ? [args[i + 1]] : []));

function fail(message) {
  console.error(`[webkit-check] ${message}`);
  process.exit(2);
}

const BASE = (values("--base")[0] ?? "http://127.0.0.1:4174").replace(/\/+$/, "");
{
  let host = "";
  try {
    host = new URL(BASE).hostname;
  } catch {
    fail(`--base の URL を読めません: ${BASE}`);
  }
  if (host !== "127.0.0.1" && host !== "localhost") fail("--base に渡せるのは 127.0.0.1 / localhost だけです");
}
const SIZES = (values("--size").length > 0 ? values("--size") : ["1024x700", "1280x840"]).map((s) => {
  const m = /^(\d{3,4})x(\d{3,4})$/.exec(s);
  if (!m) fail(`--size は 1024x700 の形で指定してください: ${s}`);
  return { width: Number(m[1]), height: Number(m[2]), name: s };
});
const ONLY = values("--only");
const EXTRA = values("--extra");
const SHOTS = values("--shots")[0] ? path.resolve(values("--shots")[0]) : null;
const WAIT = Number(values("--wait")[0] ?? "2.5");
if (!Number.isFinite(WAIT) || WAIT < 0) fail("--wait は 0 以上の秒数で指定してください");
const OUT_DIR = path.join(ROOT, "out");
if (!fs.existsSync(path.join(OUT_DIR, "index.html"))) fail("out/ に画面がありません。先に npm run build を実行してください");

/** 直接は開かないページ (下で別の開き方をする) */
const INDIRECT = new Set(["/404/", "/dashboard/", "/journals/edit/", "/receipts/view/"]);
/** 一覧ページから最初の 1 件を開いて調べる詳細ページ */
const DETAIL_FROM_LIST = { "/journals/": "/journals/edit/", "/receipts/": "/receipts/view/" };

function discoverRoutes() {
  const routes = [];
  const walk = (dir, rel) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith("_")) continue;
      const sub = `${rel}${entry.name}/`;
      if (fs.existsSync(path.join(dir, entry.name, "index.html"))) routes.push(sub);
      walk(path.join(dir, entry.name), sub);
    }
  };
  walk(OUT_DIR, "/");
  return routes.filter((r) => !INDIRECT.has(r)).sort();
}

/** ページの中で実行して、調べた結果を返す (関数の中身) */
const PROBE = `
const main = document.querySelector('main');
const CONTROLS = 'button, a, input, select, textarea';
const visible = (el) => { const r = el.getBoundingClientRect(); return r.width > 1 && r.height > 1; };
const nameOf = (el) => (el.textContent || el.getAttribute('aria-label') || el.getAttribute('title') || el.getAttribute('placeholder') || el.tagName)
  .trim().replace(/\\s+/g, ' ').slice(0, 16) || el.tagName;
const tables = Array.from(document.querySelectorAll('main table')).map((t) => {
  const frame = t.parentElement;
  const f = frame.getBoundingClientRect();
  const clipped = Array.from(t.querySelectorAll(CONTROLS)).filter((el) => {
    if (!visible(el)) return false;
    const r = el.getBoundingClientRect();
    return r.right > f.right + 0.5 || r.left < f.left - 0.5;
  }).map(nameOf);
  return { width: Math.round(t.getBoundingClientRect().width), frame: frame.clientWidth, clipped: clipped.slice(0, 4), clippedCount: clipped.length };
}).filter((t) => t.width > t.frame + 1 || t.clippedCount > 0);
const offscreen = main ? Array.from(main.querySelectorAll(CONTROLS)).filter((el) => {
  if (!visible(el) || el.closest('table')) return false;
  return el.getBoundingClientRect().right > window.innerWidth + 0.5;
}).map(nameOf) : [];
return {
  path: location.pathname + location.search,
  title: ((document.querySelector('main h1, main h2') || {}).textContent || '').trim().slice(0, 28),
  chars: main ? (main.innerText || '').trim().length : -1,
  pageOverflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
  offscreen: offscreen.slice(0, 4),
  offscreenCount: offscreen.length,
  tables,
};`;

/** 一覧の最初の 1 件へ移動する (無ければ null を返して、その場に留まる) */
const followFirst = (prefix) =>
  `const a = document.querySelector('main a[href*=${JSON.stringify(prefix)}]'); if (!a) return null;
   const href = a.getAttribute('href'); location.href = href; return href;`;

const TO_DASHBOARD = `const a = document.querySelector('a[href="/dashboard/"]'); if (!a) return null; a.click(); return 'clicked';`;

/** プレビューサーバ自身が出す、アプリの不具合ではないメッセージ */
const HARNESS_NOISE = [/プレビューでは、DB と同じフォルダの下の画像だけ読めます/];

const slug = (label) => label.replace(/[^a-z0-9]+/gi, "-").replace(/^-+|-+$/g, "") || "root";

function buildPlan(size, routes) {
  const steps = [];
  const pages = []; // 調べるページの名前 (出力の label)。順番どおり
  const probe = (label) => {
    pages.push(label);
    steps.push({ js: PROBE, label });
    if (SHOTS) steps.push({ shot: path.join(SHOTS, `${size.name}-${slug(label)}.png`) });
  };
  for (const route of routes) {
    steps.push({ nav: BASE + route }, { wait: WAIT });
    probe(route);
    const detail = DETAIL_FROM_LIST[route];
    if (detail) {
      steps.push({ js: followFirst(detail), label: `follow ${detail}` }, { wait: WAIT });
      probe(`${detail} (一覧の最初の 1 件)`);
    }
  }
  if (ONLY.length === 0 || ONLY.some((o) => "/dashboard/".includes(o))) {
    if (routes.length === 0) steps.push({ nav: `${BASE}/legal/` }, { wait: WAIT });
    steps.push({ js: TO_DASHBOARD, label: "to dashboard" }, { wait: WAIT });
    probe("/dashboard/ (サイドバーから)");
  }
  const seconds = steps.reduce((sum, s) => sum + (s.wait ?? 0) + (s.nav ? 4 : 0.5), 0);
  return { plan: { width: size.width, height: size.height, timeout: Math.ceil(seconds + 60), steps }, pages };
}

function runPlan(plan) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kaikei-webkit-"));
  const planPath = path.join(dir, "plan.json");
  fs.writeFileSync(planPath, JSON.stringify(plan));
  const res = spawnSync("swift", [path.join(ROOT, "scripts", "webkit-drive.swift"), planPath], {
    encoding: "utf-8",
    maxBuffer: 64 * 1024 * 1024,
    timeout: (plan.timeout + 90) * 1000,
  });
  fs.rmSync(dir, { recursive: true, force: true });
  if (res.error) fail(`swift を実行できません (Xcode のコマンドラインツールが必要です): ${res.error.message}`);
  const events = [];
  for (const line of res.stdout.split("\n")) {
    if (!line.trim()) continue;
    try {
      events.push(JSON.parse(line));
    } catch {
      events.push({ text: line });
    }
  }
  if (res.status !== 0) events.push({ driverExit: res.status, stderr: (res.stderr || "").slice(-400) });
  return events;
}

function judge(events, pages) {
  const results = [];
  const wanted = new Set(pages);
  let consoleLines = [];
  let navErrors = [];
  let followed = null; // 直前の「一覧の最初の 1 件へ移動」の結果
  let fatal = null;
  for (const e of events) {
    if (e.console) consoleLines.push(String(e.console));
    else if (e.navError) navErrors.push(String(e.navError));
    else if (e.timeout) fatal = "時間切れで中断しました";
    else if (e.driverExit !== undefined) fatal = fatal ?? `webkit-drive が異常終了しました (${e.driverExit}) ${e.stderr ?? ""}`.trim();
    else if (typeof e.label === "string" && e.label.startsWith("follow ")) {
      followed = e.result ?? null;
      consoleLines = [];
    } else if (typeof e.label === "string" && wanted.has(e.label)) {
      const problems = [];
      const notes = [];
      const isDetail = e.label.includes("一覧の最初の 1 件");
      const r = e.result ?? {};
      if (isDetail && !followed) {
        results.push({ label: e.label, title: "", skipped: "一覧にデータが無いので飛ばしました", problems, notes });
      } else {
        for (const n of navErrors) problems.push(`読み込めません: ${n}`);
        if (e.jsError) problems.push(`調べる処理が失敗: ${String(e.jsError).slice(0, 160)}`);
        else {
          // 見出しがあれば、短いページでも正常とみなす (データの無い一覧は「まだありません」の案内だけになる。
          // 新規インストール直後の取引先マスタは 38 文字)。落ちたページには main か見出しが無い
          const chars = r.chars ?? -1;
          if (chars < 0 || (!r.title && chars < 40)) {
            problems.push(`中身が空です (${chars} 文字・見出しなし)。ページが落ちた可能性があります`);
          }
          if (r.pageOverflowX) problems.push("ページ全体が横にはみ出しています");
          if (r.offscreenCount > 0) problems.push(`窓の右に隠れている操作部品 ${r.offscreenCount} 個: ${r.offscreen.join(" / ")}`);
          for (const t of r.tables ?? []) {
            if (t.clippedCount > 0) {
              problems.push(`表の枠の外に操作部品 ${t.clippedCount} 個: ${t.clipped.join(" / ")} (表 ${t.width}px・枠 ${t.frame}px)`);
            } else {
              notes.push(`表が横スクロールになっています (表 ${t.width}px・枠 ${t.frame}px)`);
            }
          }
        }
        for (const c of consoleLines) {
          (HARNESS_NOISE.some((re) => re.test(c)) ? notes : problems).push(`console: ${c.slice(0, 200)}`);
        }
        results.push({ label: e.label, title: r.title ?? "", problems, notes });
      }
      consoleLines = [];
      navErrors = [];
      if (isDetail) followed = null;
    }
  }
  const seen = new Set(results.map((r) => r.label));
  for (const p of pages) {
    if (!seen.has(p)) results.push({ label: p, title: "", problems: [fatal ?? "結果が返りませんでした"], notes: [] });
  }
  return results;
}

let routes = [...discoverRoutes(), ...EXTRA];
if (ONLY.length > 0) routes = routes.filter((r) => ONLY.some((o) => r.includes(o)));
if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });

let problemCount = 0;
for (const size of SIZES) {
  const { plan, pages } = buildPlan(size, routes);
  if (pages.length === 0) fail("調べるページがありません (--only の指定を確かめてください)");
  console.log(`\n== ${size.name} (${pages.length} ページ)`);
  const results = judge(runPlan(plan), pages);
  for (const r of results) {
    const mark = r.skipped ? "--" : r.problems.length > 0 ? "!!" : "ok";
    console.log(`${mark} ${r.label.padEnd(34)} ${r.title}`);
    if (r.skipped) console.log(`     ${r.skipped}`);
    for (const p of r.problems) console.log(`     ✗ ${p}`);
    for (const n of r.notes) console.log(`     · ${n}`);
    if (r.problems.length > 0) problemCount++;
  }
}
console.log(problemCount === 0 ? "\n問題は見つかりませんでした" : `\n問題のあるページ: ${problemCount} 件`);
if (problemCount > 0 && routes.length > 0) {
  console.log("(すべて「読み込めません」の時は、scripts/preview-db-server.mjs が起動しているかを確かめてください)");
}
process.exit(problemCount === 0 ? 0 : 1);
