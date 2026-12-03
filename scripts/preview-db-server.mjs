#!/usr/bin/env node
/**
 * 検証用: ビルド済みの画面 (out/) を、ブラウザから SQLite に繋いで動かすサーバ。
 *
 * Tauri の窓は裏にあると描画が止まり、スクリーンショットも操作もできない。
 * このサーバは out/ を配り、各ページに「Tauri の代わり」になる小さなスクリプトを差し込んで、
 * SQL プラグインの呼び出しをこのプロセスの SQLite に流す。画面のクリックや入力まで確かめられる。
 *
 * 使い方:
 *   npm run build
 *   node scripts/preview-db-server.mjs --db <スクラッチ>/kaikei.db [--port 4174] [--seed scripts/preview-seed.sql]
 *   → http://127.0.0.1:4174/review/
 *
 *   --seed: 新しく作る DB に、画面確認用の架空のデータを入れる (既にある DB には入れない)
 *
 * 安全のための決まり:
 *   - 127.0.0.1 でだけ待ち受ける。呼び出しには専用ヘッダが要り、Host が 127.0.0.1 / localhost 以外の
 *     リクエストは断る (ほかのサイトのページからは呼べない)
 *   - 本物のアプリの DB (~/Library/Application Support/dev.kaikei.app) は開かない。
 *     実データで試す時は `sqlite3 "file:…/kaikei.db?immutable=1" "VACUUM INTO '<スクラッチ>/kaikei.db'"`
 *     で作ったコピーを渡す
 *   - --db のファイルが無ければ、空の DB を作る (= 新規インストールの再現)
 *   - まだ当たっていないマイグレーションは、本番と同じ SQL (src-tauri/src/migrations.rs) を当てる
 *
 * 再現していないもの: 写真・ファイル選択・バックアップ・アップデートなど OS に触る機能
 * (呼ばれたら null か空を返す)。確認ダイアログは常に「OK」を返す。
 *
 * 使う時の注意:
 *   - 画面に出るのは渡した DB の中身。実データのコピーを開いたまま、スクリーンショットを
 *     リポジトリや外部へ出さない
 *   - /dashboard/ を直接開くと「前回のページ」(app_settings.last_route) へ戻される (アプリの仕様)。
 *     ほかのページは URL で直接開ける。ダッシュボードはサイドバーから移動する
 *   - 画面を直したら npm run build し直して再読み込みする (このサーバは out/ を毎回ディスクから読む)
 */

import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const ROOT = path.resolve(import.meta.dirname, "..");
const args = process.argv.slice(2);
const argOf = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};

const PORT = Number(argOf("--port", process.env.PORT ?? "4174"));
const OUT_DIR = path.resolve(ROOT, argOf("--out", "out"));
const DB_PATH = path.resolve(
  argOf("--db", process.env.KAIKEI_PREVIEW_DB ?? path.join(os.tmpdir(), "kaikei-preview", "kaikei.db")),
);
const DATA_DIR = path.dirname(DB_PATH);
const SEED_PATH = argOf("--seed", null);
const REAL_DATA_DIR = path.join(os.homedir(), "Library", "Application Support", "dev.kaikei.app");

function fail(message) {
  console.error(`[preview-db] ${message}`);
  process.exit(1);
}

if (!fs.existsSync(path.join(OUT_DIR, "index.html"))) {
  fail(`${OUT_DIR} に画面がありません。先に npm run build を実行してください`);
}
const inside = (dir, file) => {
  const rel = path.relative(dir, file);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
};
const realpathOrSelf = (p) => {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
};
{
  // フォルダを作る前に確かめる (まだ無いフォルダは、実在する一番近い親をたどって実体のパスに直す)
  let existing = DATA_DIR;
  while (!fs.existsSync(existing) && path.dirname(existing) !== existing) existing = path.dirname(existing);
  const resolved = path.join(realpathOrSelf(existing), path.relative(existing, DATA_DIR));
  if (inside(realpathOrSelf(REAL_DATA_DIR), resolved)) {
    fail("本物のアプリのデータフォルダは開きません。VACUUM INTO で作ったコピーを --db に渡してください");
  }
}
if (SEED_PATH) {
  // 架空のデータは、このサーバが新しく作る DB にだけ入れる (実データのコピーに混ぜない)
  if (fs.existsSync(DB_PATH)) fail("--seed は新しく作る DB にだけ使えます。--db に、まだ無いファイルを指定してください");
  if (!fs.existsSync(path.resolve(SEED_PATH))) fail(`--seed のファイルがありません: ${path.resolve(SEED_PATH)}`);
}
fs.mkdirSync(DATA_DIR, { recursive: true });

// ---------------------------------------------------------------------------
// DB (本番と同じマイグレーションを当てる)
// ---------------------------------------------------------------------------

function loadMigrations() {
  const rustDir = path.join(ROOT, "src-tauri", "src");
  const migrationsRs = fs.readFileSync(path.join(rustDir, "migrations.rs"), "utf-8");
  const libRs = fs.readFileSync(path.join(rustDir, "lib.rs"), "utf-8");
  const sqlByConst = new Map();
  for (const m of migrationsRs.matchAll(/pub const (\w+): &str = r#"([\s\S]*?)"#;/g)) sqlByConst.set(m[1], m[2]);
  const defs = [];
  for (const m of libRs.matchAll(
    /Migration\s*\{\s*version:\s*(\d+),\s*description:\s*"([^"]+)",\s*sql:\s*migrations::(\w+),/g,
  )) {
    defs.push({ version: Number(m[1]), description: m[2], sql: sqlByConst.get(m[3]) });
  }
  return defs;
}

const db = new DatabaseSync(DB_PATH);
db.exec("PRAGMA foreign_keys = ON;");
{
  const hasTable = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '_sqlx_migrations'")
    .get();
  const applied = new Set(hasTable ? db.prepare("SELECT version FROM _sqlx_migrations").all().map((r) => Number(r.version)) : []);
  // このサーバ自身が当てた版 (sqlx の表には書かない: チェックサムを作れないので)
  db.exec("CREATE TABLE IF NOT EXISTS _preview_migrations (version INTEGER PRIMARY KEY)");
  for (const r of db.prepare("SELECT version FROM _preview_migrations").all()) applied.add(Number(r.version));
  for (const m of loadMigrations()) {
    if (applied.has(m.version)) continue;
    db.exec(m.sql);
    db.prepare("INSERT INTO _preview_migrations (version) VALUES (?)").run(m.version);
    console.log(`[preview-db] migration v${m.version} (${m.description}) を適用`);
  }
}
if (SEED_PATH) {
  db.exec(fs.readFileSync(path.resolve(SEED_PATH), "utf-8"));
  console.log(`[preview-db] 架空のデータを入れました (${path.relative(ROOT, path.resolve(SEED_PATH))})`);
}

/** sqlx 流の $1 を SQLite の ?1 に読み替える (文字列リテラルの中の $ は対象外) */
function rewritePlaceholders(sql) {
  let out = "";
  let inString = false;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    if (ch === "'") {
      inString = !inString;
      out += ch;
    } else if (!inString && ch === "$" && /\d/.test(sql[i + 1] ?? "")) {
      out += "?";
    } else {
      out += ch;
    }
  }
  return out;
}

const bindable = (v) => {
  if (v === undefined || v === null) return null;
  if (typeof v === "boolean") return v ? 1 : 0;
  if (typeof v === "number" || typeof v === "string") return v;
  return JSON.stringify(v);
};

// ---------------------------------------------------------------------------
// Tauri コマンドの代わり
// ---------------------------------------------------------------------------

const unknownSeen = new Set();

function invoke(cmd, a) {
  switch (cmd) {
    case "plugin:sql|load":
      return a.db;
    case "plugin:sql|select":
      return db.prepare(rewritePlaceholders(a.query)).all(...(a.values ?? []).map(bindable));
    case "plugin:sql|execute": {
      const r = db.prepare(rewritePlaceholders(a.query)).run(...(a.values ?? []).map(bindable));
      return [Number(r.changes), Number(r.lastInsertRowid)];
    }
    case "plugin:sql|close":
      return true;
    case "plugin:path|resolve_directory":
      return DATA_DIR;
    case "plugin:app|version":
      return "0.0.0-preview";
    case "plugin:event|listen":
      return 0;
    case "confirm_dialog":
      console.log(`[preview-db] 確認ダイアログ (自動で OK): ${String(a.message).replace(/\s+/g, " ").slice(0, 80)}`);
      return true;
    case "read_image_file": {
      // 画像は、DB と同じフォルダの下にあるものだけ読む
      const file = realpathOrSelf(path.resolve(String(a.path)));
      if (!inside(realpathOrSelf(DATA_DIR), file)) throw new Error("プレビューでは、DB と同じフォルダの下の画像だけ読めます");
      return [...fs.readFileSync(file)];
    }
    case "photos_scan_recent":
    case "list_pending_lan_uploads":
    case "migrations_status":
      return [];
    case "photos_authorization_status":
      return 0;
    case "launchd_status":
      // 定期スキャンは未設定として返す (null だと設定 → 写真スキャンのページが開けない)
      return { installed: false };
    default:
      if (!unknownSeen.has(cmd)) {
        unknownSeen.add(cmd);
        console.log(`[preview-db] 再現していないコマンド: ${cmd} (null を返します)`);
      }
      return null;
  }
}

const MOCK_JS = `(() => {
  const call = async (cmd, args) => {
    const res = await fetch("/__invoke", {
      method: "POST",
      headers: { "content-type": "application/json", "x-kaikei-preview": "1" },
      body: JSON.stringify({ cmd, args: args ?? {} }),
    });
    const body = await res.json();
    if (!res.ok) throw body.error ?? "invoke failed";
    return body.result;
  };
  let nextCallback = 1;
  window.__TAURI_INTERNALS__ = {
    invoke: (cmd, args) => call(cmd, args),
    transformCallback: (callback, once) => {
      const id = nextCallback++;
      window["_" + id] = (...a) => {
        if (once) delete window["_" + id];
        return callback && callback(...a);
      };
      return id;
    },
    convertFileSrc: (p) => p,
    metadata: { currentWindow: { label: "main" }, currentWebview: { windowLabel: "main", label: "main" } },
    plugins: {},
  };
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener: () => {} };
  window.__KAIKEI_PREVIEW__ = true;
})();`;

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
  ".wasm": "application/wasm",
  ".map": "application/json; charset=utf-8",
};

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf-8")));
    req.on("error", reject);
  });
}

const ALLOWED_HOSTS = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`]);

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", `http://127.0.0.1:${PORT}`);
  const send = (status, type, body) => {
    res.writeHead(status, { "content-type": type, "cache-control": "no-store" });
    res.end(body);
  };
  // 別の名前でこのサーバに届いたリクエストは受けない (DNS リバインディング対策)
  if (!ALLOWED_HOSTS.has(req.headers.host ?? "")) return send(403, "text/plain", "forbidden");

  if (url.pathname === "/__invoke") {
    // 専用ヘッダの無い呼び出しは受けない (ほかのサイトのページは、このヘッダを付けて送れない)
    if (req.method !== "POST" || req.headers["x-kaikei-preview"] !== "1") {
      return send(403, "application/json", JSON.stringify({ error: "forbidden" }));
    }
    try {
      const { cmd, args: a } = JSON.parse(await readBody(req));
      const result = invoke(String(cmd), a ?? {});
      return send(200, "application/json", JSON.stringify({ result: result ?? null }));
    } catch (e) {
      // Tauri と同じく、エラーは文字列で返す
      return send(500, "application/json", JSON.stringify({ error: e instanceof Error ? e.message : String(e) }));
    }
  }
  if (url.pathname === "/__tauri-mock.js") return send(200, MIME[".js"], MOCK_JS);

  let rel = decodeURIComponent(url.pathname);
  if (rel.endsWith("/")) rel += "index.html";
  let file = path.join(OUT_DIR, rel);
  if (!inside(OUT_DIR, file)) return send(403, "text/plain", "forbidden");
  if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    const asDir = path.join(OUT_DIR, rel, "index.html");
    if (fs.existsSync(asDir)) file = asDir;
    else return send(404, MIME[".html"], fs.readFileSync(path.join(OUT_DIR, "404.html")));
  }
  const ext = path.extname(file);
  if (ext === ".html") {
    const html = fs.readFileSync(file, "utf-8").replace("<head>", '<head><script src="/__tauri-mock.js"></script>');
    return send(200, MIME[".html"], html);
  }
  return send(200, MIME[ext] ?? "application/octet-stream", fs.readFileSync(file));
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`[preview-db] http://127.0.0.1:${PORT}/  (DB: ${DB_PATH})`);
});
