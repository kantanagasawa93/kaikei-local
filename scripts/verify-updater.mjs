#!/usr/bin/env node
/**
 * 自動アップデート用のファイル (latest.json + .app.tar.gz + .sig) を、公開する前・公開した後に確かめる。
 *
 * 入っているアプリは、latest.json を読んで .app.tar.gz を取りに行き、アプリに埋め込まれた公開鍵で署名を確かめてから
 * 展開する。ここが 1 つでも合わないと、利用者の側では「アップデートに失敗しました」としか出ず、こちらからは見えない
 * (過去には、tar に余計なエントリが混ざっていて、自動アップデートが毎回失敗していた)。
 *
 * 使い方:
 *   node scripts/verify-updater.mjs <フォルダ> [--version 0.3.7]
 *
 *   <フォルダ>: latest.json と、そこに書かれた .app.tar.gz・.app.tar.gz.sig が入っているフォルダ
 *               (release.sh が作る作業フォルダ、または公開済みのファイルをダウンロードしたフォルダ)
 *
 * 確かめること:
 *   - latest.json の version が、アプリの version (src-tauri/tauri.conf.json) と同じ
 *   - Apple Silicon 用・Intel 用の両方が載っていて、URL がそのバージョンのリリースを指している
 *   - latest.json の署名が、.sig ファイルの中身と同じ
 *   - 署名が、アプリに埋め込む公開鍵 (tauri.conf.json plugins.updater.pubkey) で検証できる
 *     = 署名に使った秘密鍵が、配布済みのアプリが信用する鍵と同じ
 *   - tar の先頭が「KAIKEI LOCAL.app」で、全部がその下にあり、AppleDouble (._*) が混ざっていない
 *
 * 終了コード: 0 = 問題なし / 1 = 問題あり / 2 = 引数・ファイルの不足
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const APP_DIR_NAME = "KAIKEI LOCAL.app";
const PLATFORMS = [
  ["darwin-aarch64", "Apple Silicon"],
  ["darwin-x86_64", "Intel"],
];

function usage(message) {
  if (message) console.error(`ERROR: ${message}`);
  console.error("usage: node scripts/verify-updater.mjs <フォルダ> [--version 0.3.7]");
  process.exit(2);
}

const args = process.argv.slice(2);
let dir = null;
let expectedVersion = null;
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--version") expectedVersion = args[++i] ?? usage("--version の値がありません");
  else if (args[i].startsWith("--")) usage(`知らない引数です: ${args[i]}`);
  else if (dir === null) dir = args[i];
  else usage(`フォルダは 1 つだけ指定してください: ${args[i]}`);
}
if (!dir) usage();
if (!fs.existsSync(path.join(dir, "latest.json"))) usage(`latest.json がありません: ${path.join(dir, "latest.json")}`);

/** minisign の公開鍵・署名は「コメント行 + base64 行」のテキストを、もう一度 base64 にしたもの */
function decodeMinisign(b64, what) {
  const lines = Buffer.from(b64, "base64").toString("utf-8").trim().split(/\r?\n/);
  if (lines.length < 2) throw new Error(`${what} の形式が読めません`);
  return lines;
}

/** tar.gz に入っているエントリの名前を、書かれた順に返す (pax・GNU の長い名前にも対応) */
function tarEntryNames(file) {
  const buf = zlib.gunzipSync(fs.readFileSync(file));
  const names = [];
  let offset = 0;
  let longName = null;
  while (offset + 512 <= buf.length) {
    const header = buf.subarray(offset, offset + 512);
    if (header.every((b) => b === 0)) break;
    const text = (start, end) => {
      const nul = header.indexOf(0, start);
      return header.toString("utf-8", start, nul >= start && nul < end ? nul : end);
    };
    const size = parseInt(text(124, 136).trim() || "0", 8);
    if (!Number.isFinite(size)) throw new Error(`tar のヘッダが読めません (offset ${offset})`);
    const type = header[156] === 0 ? "0" : String.fromCharCode(header[156]);
    const body = buf.subarray(offset + 512, offset + 512 + size);
    if (type === "L") {
      // GNU: 次のエントリの名前
      longName = body.toString("utf-8").replace(/\0+$/, "");
    } else if (type === "x") {
      // pax: "長さ キー=値\n" の並び。path があれば、次のエントリの名前
      const m = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(body.toString("utf-8"));
      if (m) longName = m[1];
    } else if (type !== "g") {
      const prefix = text(345, 500);
      names.push(longName ?? (prefix ? `${prefix}/${text(0, 100)}` : text(0, 100)));
      longName = null;
    }
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return names;
}

const problems = [];
const problem = (message) => {
  problems.push(message);
  console.log(`  ✗ ${message}`);
};
const ok = (message) => console.log(`  ✓ ${message}`);

const conf = JSON.parse(fs.readFileSync(path.join(ROOT, "src-tauri", "tauri.conf.json"), "utf-8"));
const latest = JSON.parse(fs.readFileSync(path.join(dir, "latest.json"), "utf-8"));
const wantVersion = expectedVersion ?? conf.version;

console.log(`自動アップデート用ファイルの確認 (${path.resolve(dir)})`);

if (latest.version === wantVersion) ok(`latest.json の version: ${latest.version}`);
else problem(`latest.json の version が ${latest.version} (期待は ${wantVersion})`);

// アプリが読みに行く場所 (…/releases/latest/download/latest.json) から、リリースの置き場所を求める
const endpoint = conf.plugins?.updater?.endpoints?.[0] ?? "";
const releaseBase = endpoint.replace(/\/releases\/latest\/download\/latest\.json$/, "");
if (!endpoint || releaseBase === endpoint) problem(`tauri.conf.json の updater の endpoints が想定と違います: ${endpoint}`);

let pubKey = null;
let pubKeyId = null;
try {
  const raw = Buffer.from(decodeMinisign(conf.plugins.updater.pubkey, "公開鍵")[1], "base64");
  if (raw.length !== 42) throw new Error(`公開鍵の長さが ${raw.length} バイト (期待は 42)`);
  pubKeyId = raw.subarray(2, 10).toString("hex");
  // Ed25519 の生の公開鍵 32 バイトを、SubjectPublicKeyInfo に包む
  pubKey = crypto.createPublicKey({
    key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), raw.subarray(10)]),
    format: "der",
    type: "spki",
  });
} catch (e) {
  problem(`tauri.conf.json の公開鍵を読めません: ${e.message}`);
}

for (const [triple, label] of PLATFORMS) {
  const entry = latest.platforms?.[triple];
  if (!entry) {
    problem(`${label} (${triple}) が latest.json に載っていません`);
    continue;
  }
  const fileName = path.basename(new URL(entry.url).pathname);
  const wantUrl = `${releaseBase}/releases/download/v${latest.version}/${fileName}`;
  if (entry.url !== wantUrl) problem(`${label}: URL が ${entry.url} (期待は ${wantUrl})`);

  const file = path.join(dir, fileName);
  if (!fs.existsSync(file) || !fs.existsSync(`${file}.sig`)) {
    problem(`${label}: ${fileName} または ${fileName}.sig がフォルダにありません`);
    continue;
  }
  if (fs.readFileSync(`${file}.sig`, "utf-8").replace(/[\r\n]/g, "") !== entry.signature) {
    problem(`${label}: latest.json の署名が ${fileName}.sig の中身と違います`);
  }

  if (pubKey) {
    try {
      const lines = decodeMinisign(entry.signature, "署名");
      const raw = Buffer.from(lines[1], "base64");
      if (raw.length !== 74) throw new Error(`署名の長さが ${raw.length} バイト (期待は 74)`);
      const algorithm = raw.subarray(0, 2).toString("latin1");
      const keyId = raw.subarray(2, 10).toString("hex");
      const signature = raw.subarray(10);
      const data = fs.readFileSync(file);
      // "ED" は BLAKE2b-512 のハッシュに、"Ed" はファイルそのものに署名している
      const message = algorithm === "ED" ? crypto.createHash("blake2b512").update(data).digest() : data;
      if (keyId !== pubKeyId) {
        problem(`${label}: 署名した鍵が、アプリに埋め込む公開鍵と違います (配布済みのアプリは、この更新を受け付けません)`);
      } else if (!crypto.verify(null, message, pubKey, signature)) {
        problem(`${label}: 署名を検証できません (ファイルが署名した時と違います)`);
      } else {
        // 4 行目は「署名 + trusted comment」への署名
        const trusted = (lines[2] ?? "").replace(/^trusted comment: /, "");
        const globalSignature = Buffer.from(lines[3] ?? "", "base64");
        if (!crypto.verify(null, Buffer.concat([signature, Buffer.from(trusted, "utf-8")]), pubKey, globalSignature)) {
          problem(`${label}: 署名のコメント部分を検証できません`);
        } else {
          ok(`${label}: 署名 OK (${fileName}・${(data.length / 1048576).toFixed(1)} MB)`);
        }
      }
    } catch (e) {
      problem(`${label}: 署名を読めません: ${e.message}`);
    }
  }

  try {
    const names = tarEntryNames(file).map((n) => n.replace(/\/+$/, ""));
    const appleDouble = names.filter((n) => path.basename(n).startsWith("._"));
    const outside = names.filter((n) => n !== APP_DIR_NAME && !n.startsWith(`${APP_DIR_NAME}/`));
    if (names[0] !== APP_DIR_NAME) problem(`${label}: tar の先頭が「${names[0] ?? "(空)"}」(期待は「${APP_DIR_NAME}」)`);
    else if (appleDouble.length > 0) problem(`${label}: tar に AppleDouble (._*) が ${appleDouble.length} 件混ざっています`);
    else if (outside.length > 0) problem(`${label}: tar に「${APP_DIR_NAME}」の外のエントリがあります: ${outside[0]}`);
    else if (!names.includes(`${APP_DIR_NAME}/Contents/MacOS/kaikei`)) problem(`${label}: tar に実行ファイルがありません`);
    else ok(`${label}: tar の中身 OK (${names.length} エントリ)`);
  } catch (e) {
    problem(`${label}: tar を読めません: ${e.message}`);
  }
}

if (problems.length > 0) {
  console.log(`NG: ${problems.length} 件の問題があります。このまま公開すると、自動アップデートが失敗します`);
  process.exit(1);
}
console.log("OK: 自動アップデート用ファイルに問題はありません");
