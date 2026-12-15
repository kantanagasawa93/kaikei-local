mod lan_server;
mod migrations;

#[cfg(target_os = "macos")]
mod photos;

#[cfg(target_os = "macos")]
mod vision;

#[cfg(target_os = "macos")]
mod classifier;

#[cfg(target_os = "macos")]
mod scanner;

#[cfg(target_os = "macos")]
mod launchd;

#[cfg(target_os = "macos")]
mod backup;

use tauri::menu::{AboutMetadataBuilder, MenuBuilder, MenuItemBuilder, PredefinedMenuItem, SubmenuBuilder};
use tauri::Manager;
use tauri_plugin_sql::{Migration, MigrationKind};

/// スマホ取込用の LAN サーバを (未起動なら) 起動して接続情報を返す。
///
/// 以前はアプリ起動のたびに全インターフェースの 17777 番で待ち受けを開始していた。
/// スマホ取込を使わない人の Mac でもポートが開きっぱなしになり、ファイアウォール
/// 有効時は初回起動で「受信接続を許可しますか」が出ていた。待ち受けは
/// スマホ取込ページを開いた時 (= このコマンドが呼ばれた時) に初めて始める。
#[tauri::command]
fn get_lan_upload_info(app: tauri::AppHandle) -> Option<lan_server::LanInfo> {
    if let Ok(dir) = app.path().app_data_dir() {
        let receipts_dir = dir.join("receipts");
        let _ = std::fs::create_dir_all(&receipts_dir);
        lan_server::start(receipts_dir); // 起動済みなら何もしない
    }
    lan_server::current_info()
}

/// スマホから受信して receipts/ に保存済みのファイル一覧。
/// 読んでも消えない (登録済みかどうかの判定は画面側が DB と突き合わせて行う)。
#[tauri::command]
fn list_pending_lan_uploads(app: tauri::AppHandle) -> Vec<lan_server::PendingUpload> {
    match app.path().app_data_dir() {
        Ok(dir) => lan_server::list_pending(&dir.join("receipts")),
        Err(_) => Vec::new(),
    }
}

// ────────────────────────────────────────────────────────────
// 確認ダイアログ (Round 33)
//
// tauri-plugin-dialog は init-iife.js で window.confirm を
// `plugin:dialog|confirm` の invoke に上書きするが、クレート側 (〜2.7.2) は
// confirm コマンドを登録していないため常に reject する。さらに上書き後の
// window.confirm は async なので、同期前提の `if (!confirm(...))` は
// コマンドの有無に関わらず確認をすり抜ける。
// → フロントは lib/confirm.ts の confirmDialog() (await 前提) に統一し、
//   実体はこのコマンドがネイティブの OK/キャンセル ダイアログを出す。
// ────────────────────────────────────────────────────────────

#[tauri::command]
async fn confirm_dialog(
    app: tauri::AppHandle,
    message: String,
    title: Option<String>,
) -> bool {
    use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};
    // blocking_show はスレッドをブロックするので async ランタイムから逃がす
    tokio::task::spawn_blocking(move || {
        app.dialog()
            .message(&message)
            .title(title.as_deref().unwrap_or("確認"))
            .buttons(MessageDialogButtons::OkCancelCustom(
                "OK".to_string(),
                "キャンセル".to_string(),
            ))
            .blocking_show()
    })
    .await
    .unwrap_or(false)
}

// ────────────────────────────────────────────────────────────
// Photos.framework (macOS) 連携コマンド
//   - 写真ライブラリへのアクセス権限の確認・リクエスト
//   - 指定日時以降の写真をスキャンして、画像を inbox/ にコピー
//   - inbox/ のパスを Vec で返却し、Vision OCR / 領収書フィルタは別レイヤで処理
//
// 非 macOS では未対応エラーを返す stub。
// ────────────────────────────────────────────────────────────

#[tauri::command]
fn photos_authorization_status() -> String {
    #[cfg(target_os = "macos")]
    {
        photos::authorization_status().to_string()
    }
    #[cfg(not(target_os = "macos"))]
    {
        "unsupported".to_string()
    }
}

#[tauri::command]
async fn photos_request_authorization() -> String {
    #[cfg(target_os = "macos")]
    {
        // ダイアログ表示は同期的にブロックする可能性があるので spawn_blocking で逃がす
        tokio::task::spawn_blocking(|| photos::request_authorization().to_string())
            .await
            .unwrap_or_else(|_| "unknown".to_string())
    }
    #[cfg(not(target_os = "macos"))]
    {
        "unsupported".to_string()
    }
}

/// sqlx の "migration N was previously applied but has been modified"
/// エラーを自動復旧する Tauri command。
///
/// 経緯:
///   - sqlx は `_sqlx_migrations` に各マイグレーションの SHA384 を記録
///   - SQL を一切いじっていなくても、sqlx のバージョン違い・改行コード混入・
///     ビルド時のエンコーディング変動などで checksum が変わるケースがあり、
///     一度 mismatch が起きると tauri-plugin-sql は Database.load 時点で
///     例外を投げて「全マイグレーション停止」する
///   - Round 1 → Round 2 で v3 を追加した時に開発機で発症し、v4 が適用されない
///     事故が起きた。Round 2 では手動で `DELETE FROM _sqlx_migrations` で復旧。
///     end user 環境では JS から Database.load できないので JS だけでは直せない
///
/// この関数は:
///   1. rusqlite で kaikei.db を直接開く (tauri-plugin-sql を経由しない)
///   2. `kaikei.db.bak-<unix>` にコピーバックアップ (失われたら困るので必ず取る)
///   3. `_sqlx_migrations` の全行を DELETE (idempotent な SCHEMA_SQL に依存)
///   4. 再度 Database.load("sqlite:kaikei.db") を JS から呼び直すと、
///      sqlx は記録なし → 全マイグレーション再適用 (CREATE IF NOT EXISTS で安全)
///
/// 結果は { ok: bool, backup_path?: string, error?: string } で返す。
#[tauri::command]
async fn db_repair_migration_checksum(
    app: tauri::AppHandle,
) -> Result<serde_json::Value, String> {
    #[cfg(target_os = "macos")]
    {
        let app_data = app
            .path()
            .app_data_dir()
            .map_err(|e| format!("app data dir: {}", e))?;
        let db_path = app_data.join("kaikei.db");
        if !db_path.exists() {
            // DB が無い時は復旧不要 — 次の load で新規作成される
            return Ok(serde_json::json!({
                "ok": true,
                "skipped": "db_not_found",
            }));
        }
        // tokio のブロッキング外しに spawn_blocking
        let result = tokio::task::spawn_blocking(move || -> Result<String, String> {
            let ts = chrono::Local::now().format("%Y%m%dT%H%M%S").to_string();
            let backup = db_path.with_file_name(format!("kaikei.db.bak-{}", ts));
            // WAL に残っているコミットも含めて退避する。DB が壊れていて VACUUM INTO が
            // 通らない時だけ、従来どおりファイルコピーにフォールバック。
            if backup::snapshot_db(&db_path, &backup).is_err() {
                std::fs::copy(&db_path, &backup).map_err(|e| format!("backup: {}", e))?;
            }

            let conn = rusqlite::Connection::open(&db_path)
                .map_err(|e| format!("open db: {}", e))?;
            // _sqlx_migrations が無ければ何もしないで OK (新規 DB)
            let exists: bool = conn
                .query_row(
                    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='_sqlx_migrations'",
                    [],
                    |row| row.get::<_, i64>(0),
                )
                .map(|_| true)
                .unwrap_or(false);
            if exists {
                conn.execute("DELETE FROM _sqlx_migrations", [])
                    .map_err(|e| format!("delete: {}", e))?;
            }
            Ok(backup.to_string_lossy().to_string())
        })
        .await
        .map_err(|e| format!("join: {}", e))?;

        match result {
            Ok(backup) => Ok(serde_json::json!({
                "ok": true,
                "backup_path": backup,
            })),
            Err(e) => Ok(serde_json::json!({
                "ok": false,
                "error": e,
            })),
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = app;
        Err("db_repair_migration_checksum is only supported on macOS".into())
    }
}

// ────────────────────────────────────────────────────────────
// バックアップ / 復元 (backup.rs)
//
// kaikei.db は WAL モードなので、WebView 側からファイルを直接読み書きしては
// いけない (直近の入力が欠ける / 復元した DB が終了時に壊れる)。必ずここを通す。
// ────────────────────────────────────────────────────────────

/// 一貫スナップショット + receipts/ + inbox/ を ZIP に書き出す。
#[tauri::command]
async fn backup_create(
    app: tauri::AppHandle,
    dest_path: String,
) -> Result<serde_json::Value, String> {
    #[cfg(target_os = "macos")]
    {
        let app_data = app
            .path()
            .app_data_dir()
            .map_err(|e| format!("app data dir: {}", e))?;
        let version = app.package_info().version.to_string();
        let summary = tokio::task::spawn_blocking(move || {
            backup::create_backup(&app_data, std::path::Path::new(&dest_path), &version)
        })
        .await
        .map_err(|e| format!("join: {}", e))??;
        Ok(serde_json::to_value(summary).unwrap_or(serde_json::Value::Null))
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, dest_path);
        Err("backup is only supported on macOS".into())
    }
}

/// バックアップを検証してステージング領域に展開する (今のデータには触れない)。
/// 実際の差し替えは次回起動時に行われる。
#[tauri::command]
async fn restore_stage(
    app: tauri::AppHandle,
    src_path: String,
) -> Result<serde_json::Value, String> {
    #[cfg(target_os = "macos")]
    {
        let app_data = app
            .path()
            .app_data_dir()
            .map_err(|e| format!("app data dir: {}", e))?;
        let max_schema = sql_migrations().len() as i64;
        let staged = tokio::task::spawn_blocking(move || {
            backup::stage_restore(&app_data, std::path::Path::new(&src_path), max_schema)
        })
        .await
        .map_err(|e| format!("join: {}", e))??;
        Ok(serde_json::to_value(staged).unwrap_or(serde_json::Value::Null))
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, src_path);
        Err("restore is only supported on macOS".into())
    }
}

/// 復元の予約を取り消す。
#[tauri::command]
async fn restore_cancel(app: tauri::AppHandle) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let app_data = app
            .path()
            .app_data_dir()
            .map_err(|e| format!("app data dir: {}", e))?;
        backup::cancel_staged_restore(&app_data)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = app;
        Ok(())
    }
}

/// 予約済みの復元 (再起動待ち) があればその概要を返す。
#[tauri::command]
async fn restore_pending(app: tauri::AppHandle) -> Result<serde_json::Value, String> {
    #[cfg(target_os = "macos")]
    {
        let app_data = app
            .path()
            .app_data_dir()
            .map_err(|e| format!("app data dir: {}", e))?;
        Ok(serde_json::to_value(backup::pending_restore(&app_data))
            .unwrap_or(serde_json::Value::Null))
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = app;
        Ok(serde_json::Value::Null)
    }
}

/// 起動時に適用された復元の結果を 1 度だけ返す (UI での結果表示用)。
#[tauri::command]
async fn restore_take_result(app: tauri::AppHandle) -> Result<serde_json::Value, String> {
    #[cfg(target_os = "macos")]
    {
        let app_data = app
            .path()
            .app_data_dir()
            .map_err(|e| format!("app data dir: {}", e))?;
        Ok(serde_json::to_value(backup::take_restore_result(&app_data))
            .unwrap_or(serde_json::Value::Null))
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = app;
        Ok(serde_json::Value::Null)
    }
}

/// 日次スナップショット用: `snapshots/<name>` に一貫スナップショットを作る。
/// name はファイル名のみ許可 (パス区切りを含むものは拒否)。
#[tauri::command]
async fn db_snapshot(app: tauri::AppHandle, name: String) -> Result<u64, String> {
    #[cfg(target_os = "macos")]
    {
        if name.is_empty()
            || name.contains('/')
            || name.contains('\\')
            || name.contains("..")
            || !name.ends_with(".db")
        {
            return Err(format!("invalid snapshot name: {}", name));
        }
        let app_data = app
            .path()
            .app_data_dir()
            .map_err(|e| format!("app data dir: {}", e))?;
        tokio::task::spawn_blocking(move || {
            backup::snapshot_db(
                &app_data.join(backup::DB_FILE),
                &app_data.join("snapshots").join(name),
            )
        })
        .await
        .map_err(|e| format!("join: {}", e))?
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, name);
        Err("snapshot is only supported on macOS".into())
    }
}

/// Round 15 ㉻: アプリ設定画面から呼ぶ「データ全消去」Tauri command。
///
/// app_data_dir 配下を:
///   1. dev.kaikei.app.bak-<ts> にコピー (cp -R)
///   2. std::fs::remove_dir_all で削除
///   3. JSON {ok, backup_path, removed_size_bytes} を返す
///
/// UI 側は呼出前に「DELETE と入力してください」など二重確認を要求する想定。
/// CLI の `--wipe-data --yes` (Round 14 ㉷) と同じ動きを Tauri 経由で。
#[tauri::command]
async fn wipe_app_data(app: tauri::AppHandle) -> Result<serde_json::Value, String> {
    #[cfg(target_os = "macos")]
    {
        let app_data = app
            .path()
            .app_data_dir()
            .map_err(|e| format!("app data dir: {}", e))?;
        if !app_data.exists() {
            return Ok(serde_json::json!({ "ok": true, "skipped": "not_exists" }));
        }
        let result = tokio::task::spawn_blocking(move || -> Result<(String, u64), String> {
            // バックアップ
            let ts = chrono::Local::now().format("%Y%m%dT%H%M%S").to_string();
            let backup = app_data.with_file_name(format!("dev.kaikei.app.bak-{}", ts));
            let status = std::process::Command::new("cp")
                .arg("-R")
                .arg(&app_data)
                .arg(&backup)
                .status()
                .map_err(|e| format!("cp spawn: {}", e))?;
            if !status.success() {
                return Err("cp -R 失敗".into());
            }

            // サイズ集計
            let mut total: u64 = 0;
            if let Ok(read) = std::fs::read_dir(&app_data) {
                for e in read.flatten() {
                    total += e.metadata().ok().map(|m| m.len()).unwrap_or(0);
                }
            }

            // 削除
            std::fs::remove_dir_all(&app_data).map_err(|e| format!("remove_dir_all: {}", e))?;
            Ok((backup.to_string_lossy().to_string(), total))
        })
        .await
        .map_err(|e| format!("join: {}", e))?;

        match result {
            Ok((backup, total)) => Ok(serde_json::json!({
                "ok": true,
                "backup_path": backup,
                "removed_size_bytes": total,
            })),
            Err(e) => Ok(serde_json::json!({ "ok": false, "error": e })),
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = app;
        Err("wipe_app_data is only supported on macOS".into())
    }
}

/// Round 15 ㉽: `_sqlx_migrations` の現在状態を JSON で返す。
///
/// UI / verify-app.sh から「DB が v7 まで適用されているか」を確認する用途。
/// Round 3 ⓐ の auto-recovery が動いた直後の状況確認にも使える。
#[tauri::command]
async fn migrations_status(app: tauri::AppHandle) -> Result<serde_json::Value, String> {
    #[cfg(target_os = "macos")]
    {
        let app_data = app
            .path()
            .app_data_dir()
            .map_err(|e| format!("app data dir: {}", e))?;
        let db_path = app_data.join("kaikei.db");
        if !db_path.exists() {
            return Ok(serde_json::json!({ "ok": true, "rows": [], "skipped": "db_not_found" }));
        }
        let result = tokio::task::spawn_blocking(move || -> Result<Vec<serde_json::Value>, String> {
            let conn = rusqlite::Connection::open(&db_path)
                .map_err(|e| format!("open db: {}", e))?;
            let exists: bool = conn
                .query_row(
                    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='_sqlx_migrations'",
                    [],
                    |row| row.get::<_, i64>(0),
                )
                .map(|_| true)
                .unwrap_or(false);
            if !exists {
                return Ok(vec![]);
            }
            let mut stmt = conn
                .prepare(
                    "SELECT version, description, installed_on, success, execution_time \
                     FROM _sqlx_migrations ORDER BY version",
                )
                .map_err(|e| format!("prepare: {}", e))?;
            let mut rows = stmt.query([]).map_err(|e| format!("query: {}", e))?;
            let mut out = Vec::new();
            while let Ok(Some(row)) = rows.next() {
                let version: i64 = row.get(0).unwrap_or(0);
                let description: String = row.get(1).unwrap_or_default();
                let installed_on: String = row.get(2).unwrap_or_default();
                let success: i64 = row.get(3).unwrap_or(0);
                let exec_us: i64 = row.get(4).unwrap_or(0);
                out.push(serde_json::json!({
                    "version": version,
                    "description": description,
                    "installed_on": installed_on,
                    "success": success == 1,
                    "execution_us": exec_us,
                }));
            }
            Ok(out)
        })
        .await
        .map_err(|e| format!("join: {}", e))?;

        match result {
            Ok(rows) => Ok(serde_json::json!({ "ok": true, "rows": rows, "count": rows.len() })),
            Err(e) => Ok(serde_json::json!({ "ok": false, "error": e })),
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = app;
        Err("migrations_status is only supported on macOS".into())
    }
}

/// 起動中のアプリが「ルート遷移すべきターゲット」を取りに行く。
/// `--navigate=/route` CLI が書いた `~/Library/Application Support/dev.kaikei.app/.navigate-target`
/// を読み、空文字を含めずに返したら呼出側 (Frontend NavigateBridge) で
/// router.push する → 直後に navigate_clear で消す。
#[tauri::command]
async fn navigate_target_get(app: tauri::AppHandle) -> Result<String, String> {
    let app_data = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("app data dir: {}", e))?;
    let target = app_data.join(".navigate-target");
    if !target.exists() {
        return Ok(String::new());
    }
    match std::fs::read_to_string(&target) {
        Ok(s) => Ok(s.trim().to_string()),
        Err(_) => Ok(String::new()),
    }
}

#[tauri::command]
async fn navigate_target_clear(app: tauri::AppHandle) -> Result<(), String> {
    let app_data = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("app data dir: {}", e))?;
    let target = app_data.join(".navigate-target");
    let _ = std::fs::remove_file(&target);
    Ok(())
}

/// Round 17 ㊇: demo action target getter / clear.
/// `--simulate-action=<name>` が書く `.demo-action-target` を読み出す。
#[tauri::command]
async fn demo_action_get(app: tauri::AppHandle) -> Result<String, String> {
    let app_data = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("app data dir: {}", e))?;
    let target = app_data.join(".demo-action-target");
    if !target.exists() {
        return Ok(String::new());
    }
    Ok(std::fs::read_to_string(&target).unwrap_or_default().trim().to_string())
}

#[tauri::command]
async fn demo_action_clear(app: tauri::AppHandle) -> Result<(), String> {
    let app_data = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("app data dir: {}", e))?;
    let target = app_data.join(".demo-action-target");
    let _ = std::fs::remove_file(&target);
    Ok(())
}

/// 画像ファイルを生バイトで読み出す。tauri-plugin-fs のスコープ/権限に依存せず、
/// Rust 側 (フルディスクアクセス) で std::fs::read する。
///
/// 用途: フロントから `src/lib/localDb.ts:resolveLocalImageUrl` で呼び、
/// 戻り値を Blob → ObjectURL に変換して <img> に渡す。
///
/// セキュリティ: app_data_dir / ホームディレクトリ配下のみ許可。それ以外は弾く。
#[tauri::command]
async fn read_image_file(
    app: tauri::AppHandle,
    path: String,
) -> Result<Vec<u8>, String> {
    use std::path::PathBuf;
    let p = PathBuf::from(&path);
    let canonical = p.canonicalize().map_err(|e| format!("canonicalize: {}", e))?;

    // 許可するディレクトリを決定
    let app_data = app.path().app_data_dir().ok();
    let home = dirs::home_dir();

    let allowed = [app_data.as_ref(), home.as_ref()]
        .iter()
        .filter_map(|x| *x)
        .any(|root| canonical.starts_with(root));

    if !allowed {
        return Err(format!("path not allowed: {}", canonical.display()));
    }

    std::fs::read(&canonical).map_err(|e| format!("read: {}", e))
}

/// Vision.framework で画像のテキストを認識して返す。完全ローカル、ネット送信なし。
/// 結果: { lines: string[], joined: string, language: "ja"|"en" }
///
/// Round 10 ㉡: 第 2 引数 customWords (Optional) で取引先名・店名等の
/// 固有名詞をバイアス用辞書として渡せる。指定なしなら従来挙動。
/// Round 13 ㉲: 第 3 引数 twoPass=true で日英両言語の独立 OCR を結合 (約 2 倍遅い)。
/// Round 15 ㉺: 第 4 引数 lang ("ja"|"en") で単一言語モード。指定があると
/// twoPass より優先 (ja-only / en-only での再 OCR を選択できる)。
#[tauri::command]
async fn vision_recognize_text(
    file_path: String,
    custom_words: Option<Vec<String>>,
    two_pass: Option<bool>,
    lang: Option<String>,
) -> Result<serde_json::Value, String> {
    #[cfg(target_os = "macos")]
    {
        let words = custom_words.unwrap_or_default();
        let two_pass = two_pass.unwrap_or(false);
        let lang = lang.unwrap_or_default();
        let result = tokio::task::spawn_blocking(move || {
            // lang 指定が "ja" / "en" なら単一言語モード優先
            match lang.as_str() {
                "ja" => vision::recognize_text_single_lang(&file_path, &words, "ja-JP"),
                "en" => vision::recognize_text_single_lang(&file_path, &words, "en-US"),
                _ => {
                    if two_pass {
                        vision::recognize_text_two_pass(&file_path, &words)
                    } else {
                        vision::recognize_text_with_words(&file_path, &words)
                    }
                }
            }
        })
        .await
        .map_err(|e| format!("join: {}", e))??;
        Ok(serde_json::to_value(result).unwrap_or(serde_json::Value::Null))
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (file_path, custom_words, two_pass, lang);
        Err("vision OCR is only supported on macOS".into())
    }
}

#[tauri::command]
async fn photos_scan_recent(
    app: tauri::AppHandle,
    since_unix: i64,
    until_unix: Option<i64>,
) -> Result<Vec<serde_json::Value>, String> {
    #[cfg(target_os = "macos")]
    {
        let app_data = app
            .path()
            .app_data_dir()
            .map_err(|e| format!("app data dir: {}", e))?;
        let inbox_dir = app_data.join("inbox");
        let result = tokio::task::spawn_blocking(move || photos::scan_recent(since_unix, until_unix, &inbox_dir))
            .await
            .map_err(|e| format!("join: {}", e))??;
        let json = result
            .into_iter()
            .map(|p| serde_json::to_value(p).unwrap_or(serde_json::Value::Null))
            .collect();
        Ok(json)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, since_unix, until_unix);
        Err("photos scan is only supported on macOS".into())
    }
}

/// 指定した写真のうち、いまも「写真」ライブラリに残っているものの ID を返す。
/// 利用者が写真アプリ側で自分で消した分を、受信箱の記録に反映するために使う。
#[tauri::command]
async fn photos_existing_asset_ids(asset_ids: Vec<String>) -> Result<Vec<String>, String> {
    #[cfg(target_os = "macos")]
    {
        tokio::task::spawn_blocking(move || photos::existing_asset_ids(&asset_ids))
            .await
            .map_err(|e| format!("join: {}", e))?
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = asset_ids;
        Err("photos is only supported on macOS".into())
    }
}

/// 削除を依頼する写真 1 枚分。`file_path` はアプリ側に持っている画像 (inbox/ の下)。
#[derive(serde::Deserialize)]
struct DeleteAssetItem {
    asset_id: String,
    file_path: String,
}

/// アプリ側に、その写真の画像が確かに残っているか。
/// アプリのデータフォルダの下にある、中身のあるファイルだけを「残っている」とみなす。
fn has_local_copy(app_data: &std::path::Path, file_path: &str) -> bool {
    let (Ok(real), Ok(base)) = (
        std::path::Path::new(file_path).canonicalize(),
        app_data.canonicalize(),
    ) else {
        return false;
    };
    real.starts_with(&base)
        && std::fs::metadata(&real)
            .map(|m| m.is_file() && m.len() > 0)
            .unwrap_or(false)
}

/// 取り込み済みの写真を「写真」ライブラリから削除する (OS が確認ダイアログを出す)。
///
/// 画面側でも対象を選別しているが、消したら戻せない操作なので、ここでも
/// 「アプリ側に画像が残っているもの」だけに絞る。残っていないものは `skipped_no_copy` で返す。
#[tauri::command]
async fn photos_delete_assets(
    app: tauri::AppHandle,
    items: Vec<DeleteAssetItem>,
) -> Result<serde_json::Value, String> {
    #[cfg(target_os = "macos")]
    {
        let app_data = app
            .path()
            .app_data_dir()
            .map_err(|e| format!("app data dir: {}", e))?;
        let mut ids: Vec<String> = Vec::new();
        let mut skipped: Vec<String> = Vec::new();
        for it in items {
            if has_local_copy(&app_data, &it.file_path) {
                ids.push(it.asset_id);
            } else {
                skipped.push(it.asset_id);
            }
        }
        let outcome = tokio::task::spawn_blocking(move || photos::delete_assets(&ids))
            .await
            .map_err(|e| format!("join: {}", e))??;
        let mut json = serde_json::to_value(outcome).map_err(|e| format!("serialize: {}", e))?;
        if let Some(obj) = json.as_object_mut() {
            obj.insert("skipped_no_copy".into(), serde_json::json!(skipped));
        }
        Ok(json)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, items);
        Err("photos delete is only supported on macOS".into())
    }
}

/// macOS で指定パスを Finder で開く (reveal)。他 OS では open で既定アプリで開く。
fn open_in_finder(path: &std::path::Path) {
    // 親ディレクトリ無ければ作る
    let _ = std::fs::create_dir_all(path);
    #[cfg(target_os = "macos")]
    {
        let _ = std::process::Command::new("open").arg(path).spawn();
    }
    #[cfg(not(target_os = "macos"))]
    {
        // Windows: explorer / Linux: xdg-open 相当
        // Tauri アプリは Mac 限定なので通常到達しないが安全策
        let cmd = if cfg!(target_os = "windows") {
            "explorer"
        } else {
            "xdg-open"
        };
        let _ = std::process::Command::new(cmd).arg(path).spawn();
    }
}

/// アプリのデータ関連フォルダを Finder で開く。
///
/// 画面側は以前 `plugin:shell|open` にパスを渡していたが、tauri-plugin-shell の
/// 既定の検証 (mailto / tel / http(s) のみ許可) で必ず拒否され、ボタンを押しても
/// 何も起きなかった。任意パスを開けるようにはせず、開けるフォルダを名前で限定する。
#[tauri::command]
async fn open_app_folder(app: tauri::AppHandle, which: String) -> Result<(), String> {
    let base = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("app data dir: {}", e))?;
    let target = match which.as_str() {
        "data" => base,
        "receipts" => base.join("receipts"),
        "inbox" => base.join("inbox"),
        "snapshots" => base.join("snapshots"),
        "logs" => app
            .path()
            .app_log_dir()
            .map_err(|e| format!("log dir: {}", e))?,
        other => return Err(format!("unknown folder: {}", other)),
    };
    open_in_finder(&target);
    Ok(())
}

/// システム設定の「プライバシーとセキュリティ → 写真」を開く。
#[tauri::command]
async fn open_photos_privacy_settings() -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg("x-apple.systempreferences:com.apple.preference.security?Privacy_Photos")
            .spawn()
            .map(|_| ())
            .map_err(|e| format!("open: {}", e))
    }
    #[cfg(not(target_os = "macos"))]
    {
        Err("only supported on macOS".into())
    }
}


// ────────────────────────────────────────────────────────────
// LaunchAgent / 定期スキャン管理コマンド
// ────────────────────────────────────────────────────────────

#[tauri::command]
fn launchd_status() -> serde_json::Value {
    #[cfg(target_os = "macos")]
    {
        serde_json::to_value(launchd::status()).unwrap_or(serde_json::Value::Null)
    }
    #[cfg(not(target_os = "macos"))]
    {
        serde_json::json!({ "installed": false, "supported": false })
    }
}

#[tauri::command]
fn launchd_install(time: String) -> Result<serde_json::Value, String> {
    #[cfg(target_os = "macos")]
    {
        let cfg = launchd::install(&time)?;
        Ok(serde_json::to_value(cfg).unwrap_or(serde_json::Value::Null))
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = time;
        Err("LaunchAgent is only supported on macOS".into())
    }
}

#[tauri::command]
fn launchd_uninstall() -> Result<serde_json::Value, String> {
    #[cfg(target_os = "macos")]
    {
        let cfg = launchd::uninstall()?;
        Ok(serde_json::to_value(cfg).unwrap_or(serde_json::Value::Null))
    }
    #[cfg(not(target_os = "macos"))]
    {
        Err("LaunchAgent is only supported on macOS".into())
    }
}

/// Round 28: 発注書 PDF を PNG (1 ページ目) に変換して base64 で返す.
///
/// 一部の PDF (日本語フォントの ToUnicode マップが欠けたテキストレイヤ等) は
/// Gemini が PDF として直接読むと文字化けして「中身が空っぽ」になる。
/// macOS の `sips` でラスタライズしてから画像として渡すと安定して OCR できる。
///
/// 引数 / 戻り値とも base64 文字列 (data: ヘッダなし)。失敗時は Err(理由)。
#[tauri::command]
fn pdf_to_png_base64(pdf_base64: String) -> Result<String, String> {
    #[cfg(target_os = "macos")]
    {
        use base64::Engine;
        use std::process::Command;

        let bytes = base64::engine::general_purpose::STANDARD
            .decode(pdf_base64.trim())
            .map_err(|e| format!("base64 デコードに失敗: {e}"))?;
        if bytes.is_empty() {
            return Err("PDF データが空です".into());
        }
        // 簡易チェック: PDF マジックバイト
        if !bytes.starts_with(b"%PDF") {
            return Err("PDF ファイルではないようです (先頭が %PDF でない)".into());
        }

        let id = uuid::Uuid::new_v4();
        let tmp = std::env::temp_dir();
        let pdf_path = tmp.join(format!("kaikei-po-{id}.pdf"));
        let png_path = tmp.join(format!("kaikei-po-{id}.png"));
        std::fs::write(&pdf_path, &bytes).map_err(|e| format!("一時 PDF の書き込みに失敗: {e}"))?;

        // sips でラスタライズ。--resampleHeightWidthMax で長辺 2400px 程度に。
        let out = Command::new("/usr/bin/sips")
            .args([
                "-s",
                "format",
                "png",
                "--resampleHeightWidthMax",
                "2400",
            ])
            .arg(&pdf_path)
            .arg("--out")
            .arg(&png_path)
            .output();

        let result = (|| -> Result<String, String> {
            let out = out.map_err(|e| format!("sips の起動に失敗: {e}"))?;
            if !out.status.success() {
                return Err(format!(
                    "PDF の変換に失敗しました (sips: {})",
                    String::from_utf8_lossy(&out.stderr).trim()
                ));
            }
            let png = std::fs::read(&png_path).map_err(|e| format!("変換後 PNG の読み込みに失敗: {e}"))?;
            if png.is_empty() {
                return Err("変換後 PNG が空でした (PDF が暗号化されている可能性があります)".into());
            }
            Ok(base64::engine::general_purpose::STANDARD.encode(&png))
        })();

        // 後始末 (ベストエフォート)
        let _ = std::fs::remove_file(&pdf_path);
        let _ = std::fs::remove_file(&png_path);
        result
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = pdf_base64;
        Err("PDF 変換は macOS のみ対応です".into())
    }
}

/// `--auto-scan` 起動時のヘッドレススキャン処理。GUI を立ち上げずに
/// scanner::run_once() を呼んで通知を出して exit する。
#[cfg(target_os = "macos")]
fn run_auto_scan_and_exit() -> ! {
    use std::path::PathBuf;
    let app_data = dirs::data_dir()
        .map(|d| d.join("dev.kaikei.app"))
        .unwrap_or_else(|| PathBuf::from("/tmp/dev.kaikei.app"));

    scanner::log_line(&format!("[auto-scan] start (app_data={})", app_data.display()));

    match scanner::run_once(&app_data) {
        Ok(s) => {
            // Round 23: skipped 件数も付記 (厳格フィルタの効果が見えるように)
            let skip_suffix = if s.skipped > 0 {
                format!(" / 対象外 {} 枚を除外", s.skipped)
            } else {
                String::new()
            };
            let body = if s.new_photos == 0 && s.skipped == 0 {
                "新規の写真はありませんでした".to_string()
            } else if s.new_photos == 0 {
                format!("新規 0 枚{}", skip_suffix)
            } else if s.receipts > 0 {
                format!(
                    "新規 {} 枚 (うち領収書 {} 枚) を受信箱に追加しました{}",
                    s.new_photos, s.receipts, skip_suffix
                )
            } else {
                format!(
                    "新規 {} 枚を受信箱に追加しました{}",
                    s.new_photos, skip_suffix
                )
            };
            scanner::log_line(&format!("[auto-scan] {}", body));
            scanner::post_notification("KAIKEI LOCAL", &body);

            // Round 23 ⓑ: 月次リマインダー
            // 月末 (28-31 日) または確定申告期 (2/15, 3/10) に未仕訳/未判定が
            // 1 件以上あれば追加で通知。auto-scan のついでなので本体スキャンと
            // 重複しないよう日付判定で limit。
            maybe_post_monthly_reminder(&app_data);
        }
        Err(e) => {
            scanner::log_line(&format!("[auto-scan] error: {}", e));
            scanner::post_notification(
                "KAIKEI LOCAL — スキャン失敗",
                &format!("詳細はログを確認してください: {}", e),
            );
        }
    }
    // launchd 上では即 exit すれば次回まで再実行されない
    std::process::exit(0);
}

/// Round 23 ⓑ: 月次リマインダー判定。
///
/// 月末 (28-31 日) または確定申告期 (2/15, 3/10) に photo_inbox の
/// state='receipt' (= 仕訳化されてないが領収書と分かってる) と
/// state='candidate' (未判定) を集計し、合計が 1 件以上なら通知を出す。
///
/// 1 日に 1 回までに抑制 (app_settings.last_reminder_date='YYYY-MM-DD' で記録)。
#[cfg(target_os = "macos")]
fn maybe_post_monthly_reminder(app_data: &std::path::Path) {
    use chrono::{Datelike, Local};
    let now = Local::now();
    let day = now.day();
    let month = now.month();
    let is_reminder_day = day >= 28
        || (month == 2 && day == 15)
        || (month == 3 && day == 10);
    if !is_reminder_day {
        return;
    }

    let db_path = app_data.join("kaikei.db");
    if !db_path.exists() {
        return;
    }
    let conn = match rusqlite::Connection::open(&db_path) {
        Ok(c) => c,
        Err(e) => {
            scanner::log_line(&format!("[reminder] open db failed: {}", e));
            return;
        }
    };

    // 1 日 1 回チェック
    let today = now.format("%Y-%m-%d").to_string();
    let last_date: String = conn
        .query_row(
            "SELECT value FROM app_settings WHERE id='last_reminder_date'",
            [],
            |row| row.get(0),
        )
        .unwrap_or_default();
    if last_date == today {
        return;
    }

    let receipt_count: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM photo_inbox WHERE state='receipt'",
            [],
            |r| r.get(0),
        )
        .unwrap_or(0);
    let candidate_count: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM photo_inbox WHERE state='candidate' AND last_viewed_at IS NULL",
            [],
            |r| r.get(0),
        )
        .unwrap_or(0);

    if receipt_count == 0 && candidate_count == 0 {
        return;
    }

    let body = match (receipt_count, candidate_count) {
        (r, 0) if r > 0 => format!("未仕訳の領収書が {} 件あります", r),
        (0, c) if c > 0 => format!("未確認の写真が {} 件あります", c),
        (r, c) => format!("未仕訳 {} 件 / 未確認 {} 件 — 確認しておきましょう", r, c),
    };
    let title = if month == 2 && day == 15 {
        "KAIKEI LOCAL — 確定申告期リマインダー"
    } else if month == 3 && day == 10 {
        "KAIKEI LOCAL — 確定申告まで残りわずか"
    } else {
        "KAIKEI LOCAL — 月次リマインダー"
    };
    scanner::log_line(&format!("[reminder] {} / {}", title, body));
    scanner::post_notification(title, &body);

    // 通知済みフラグを記録
    let now_iso = now.to_rfc3339();
    let _ = conn.execute(
        "INSERT INTO app_settings (id, value, updated_at) VALUES ('last_reminder_date', ?, ?)
         ON CONFLICT(id) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
        rusqlite::params![today, now_iso],
    );
}

/// 自律検証ハーネス用ヘルパ: ~/Library/Application Support/dev.kaikei.app
#[cfg(target_os = "macos")]
fn verify_app_data_dir() -> std::path::PathBuf {
    use std::path::PathBuf;
    dirs::data_dir()
        .map(|d| d.join("dev.kaikei.app"))
        .unwrap_or_else(|| PathBuf::from("/tmp/dev.kaikei.app"))
}

/// `--simulate-scan` ヘッドレスでスキャンを実行し、結果を JSON で stdout に吐く。
/// `--auto-scan` と挙動はほぼ同じだが、通知は出さず JSON だけ返すので
/// シェル経由で結果を assert できる。
#[cfg(target_os = "macos")]
fn run_simulate_scan_and_exit() -> ! {
    let app_data = verify_app_data_dir();
    let result = scanner::run_once(&app_data);
    let json = match &result {
        Ok(s) => serde_json::json!({
            "ok": true,
            "scanned": s.scanned,
            "new_photos": s.new_photos,
            "receipts": s.receipts,
            // Round 23: 厳格フィルタで弾いた件数 (= 取り込まなかった対象外画像)
            "skipped": s.skipped,
            "errors": s.errors,
        }),
        Err(e) => serde_json::json!({
            "ok": false,
            "error": e,
        }),
    };
    println!("{}", serde_json::to_string_pretty(&json).unwrap_or_default());
    std::process::exit(if result.is_ok() { 0 } else { 1 });
}

/// `--db-dump=<table>` 指定テーブルの全行を JSON 配列で stdout に吐く。
/// 許可テーブル: photo_inbox / photo_scan_log / ai_ocr_log / app_settings /
/// receipts / journals / journal_lines。
#[cfg(target_os = "macos")]
fn run_db_dump_and_exit(table: &str) -> ! {
    const ALLOWED: &[&str] = &[
        "photo_inbox",
        "photo_scan_log",
        "ai_ocr_log",
        "app_settings",
        "receipts",
        "journals",
        "journal_lines",
    ];
    if !ALLOWED.contains(&table) {
        eprintln!(
            "table not allowed: {} (許可テーブル: {})",
            table,
            ALLOWED.join(", ")
        );
        std::process::exit(2);
    }
    let app_data = verify_app_data_dir();
    let db_path = app_data.join("kaikei.db");
    if !db_path.exists() {
        eprintln!("db not found: {}", db_path.display());
        std::process::exit(2);
    }

    let conn = match rusqlite::Connection::open(&db_path) {
        Ok(c) => c,
        Err(e) => {
            eprintln!("open db: {}", e);
            std::process::exit(1);
        }
    };
    // テーブル存在チェック (migration が当たってないと crash する)
    let exists: bool = conn
        .query_row(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name = ? LIMIT 1",
            rusqlite::params![table],
            |row| row.get::<_, i64>(0),
        )
        .map(|_| true)
        .unwrap_or(false);
    if !exists {
        eprintln!("table {} not yet created (open KAIKEI LOCAL.app once for migration)", table);
        std::process::exit(2);
    }

    let sql = format!("SELECT * FROM {}", table);
    let mut stmt = match conn.prepare(&sql) {
        Ok(s) => s,
        Err(e) => {
            eprintln!("prepare: {}", e);
            std::process::exit(1);
        }
    };
    let cols: Vec<String> = stmt.column_names().iter().map(|s| (*s).to_string()).collect();
    let mut out: Vec<serde_json::Value> = Vec::new();
    let mut rows = stmt.query([]).expect("query");
    while let Ok(Some(row)) = rows.next() {
        let mut obj = serde_json::Map::new();
        for (i, name) in cols.iter().enumerate() {
            let v = match row.get_ref(i) {
                Ok(rusqlite::types::ValueRef::Null) => serde_json::Value::Null,
                Ok(rusqlite::types::ValueRef::Integer(n)) => serde_json::Value::from(n),
                Ok(rusqlite::types::ValueRef::Real(f)) => serde_json::Value::from(f),
                Ok(rusqlite::types::ValueRef::Text(t)) => {
                    serde_json::Value::String(String::from_utf8_lossy(t).into_owned())
                }
                Ok(rusqlite::types::ValueRef::Blob(b)) => {
                    serde_json::Value::String(format!("<blob {} bytes>", b.len()))
                }
                Err(_) => serde_json::Value::Null,
            };
            obj.insert(name.clone(), v);
        }
        out.push(serde_json::Value::Object(obj));
    }
    println!("{}", serde_json::to_string_pretty(&out).unwrap_or_default());
    std::process::exit(0);
}

/// `--tail-scan-log[=N]` ~/Library/Logs/KAIKEI LOCAL/scan.log の末尾 N 行を表示。
#[cfg(target_os = "macos")]
fn run_tail_scan_log_and_exit(n: usize) -> ! {
    let path = dirs::home_dir()
        .map(|h| h.join("Library/Logs/KAIKEI LOCAL/scan.log"))
        .unwrap_or_else(|| std::path::PathBuf::from("/tmp/kaikei-scan.log"));
    if !path.exists() {
        // log が無いのは「まだ scanner が一度も走っていない」だけ。終了 0 で空出力。
        std::process::exit(0);
    }
    let content = match std::fs::read_to_string(&path) {
        Ok(s) => s,
        Err(e) => {
            eprintln!("read log: {}", e);
            std::process::exit(1);
        }
    };
    let lines: Vec<&str> = content.lines().collect();
    let start = lines.len().saturating_sub(n);
    for line in &lines[start..] {
        println!("{}", line);
    }
    std::process::exit(0);
}

/// Round 8 ㊘: `--tail-app-log[=N]` で
/// `~/Library/Logs/dev.kaikei.app/kaikei.log` (Tauri plugin-log の出力先) を
/// tail する。`error-reporter.ts` が webview の console.error /
/// unhandledrejection を全部ここに流しているので、Claude が CLI から
/// アプリ実行時エラーを拾える。
///
/// `--errors-only` を別 flag で同時に受けると ERR / WARN の行のみフィルタ。
#[cfg(target_os = "macos")]
fn run_tail_app_log_and_exit(n: usize, errors_only: bool) -> ! {
    let path = dirs::home_dir()
        .map(|h| h.join("Library/Logs/dev.kaikei.app/kaikei.log"))
        .unwrap_or_else(|| std::path::PathBuf::from("/tmp/kaikei.log"));
    if !path.exists() {
        std::process::exit(0);
    }
    let content = match std::fs::read_to_string(&path) {
        Ok(s) => s,
        Err(e) => {
            eprintln!("read app log: {}", e);
            std::process::exit(1);
        }
    };
    let mut lines: Vec<&str> = content.lines().collect();
    if errors_only {
        lines.retain(|l| l.contains("[ERROR]") || l.contains("[WARN]") || l.contains("[ERR]"));
    }
    let start = lines.len().saturating_sub(n);
    for line in &lines[start..] {
        println!("{}", line);
    }
    std::process::exit(0);
}

/// DB マイグレーション一覧 (バージョン昇順)。
///
/// 追加する時は migrations.rs に SQL 定数を足し、ここの末尾に 1 件追加する。
/// 既存バージョンの SQL は絶対に書き換えないこと (sqlx の checksum 不一致で起動不能になる)。
fn sql_migrations() -> Vec<Migration> {
    vec![
        Migration {
            version: 1,
            description: "initial_schema",
            sql: migrations::SCHEMA_SQL,
            kind: MigrationKind::Up,
        },
        Migration {
            version: 2,
            description: "invoices_and_settings",
            sql: migrations::SCHEMA_V2_SQL,
            kind: MigrationKind::Up,
        },
        Migration {
            version: 3,
            description: "photo_inbox_and_scan_log",
            sql: migrations::SCHEMA_V3_SQL,
            kind: MigrationKind::Up,
        },
        Migration {
            version: 4,
            description: "photo_inbox_claude_result_and_retry",
            sql: migrations::SCHEMA_V4_SQL,
            kind: MigrationKind::Up,
        },
        Migration {
            version: 5,
            description: "photo_inbox_v4_cleanup",
            sql: migrations::SCHEMA_V5_SQL,
            kind: MigrationKind::Up,
        },
        Migration {
            version: 6,
            description: "photo_inbox_auto_dismissed_reason",
            sql: migrations::SCHEMA_V6_SQL,
            kind: MigrationKind::Up,
        },
        Migration {
            version: 7,
            description: "photo_inbox_score_signals_json",
            sql: migrations::SCHEMA_V7_SQL,
            kind: MigrationKind::Up,
        },
        Migration {
            version: 8,
            description: "photo_inbox_last_viewed_at",
            sql: migrations::SCHEMA_V8_SQL,
            kind: MigrationKind::Up,
        },
        Migration {
            version: 9,
            description: "journals_tags",
            sql: migrations::SCHEMA_V9_SQL,
            kind: MigrationKind::Up,
        },
        Migration {
            version: 10,
            description: "invoices_withholding_tax",
            sql: migrations::SCHEMA_V10_SQL,
            kind: MigrationKind::Up,
        },
        Migration {
            version: 11,
            description: "partners_postal_code",
            sql: migrations::SCHEMA_V11_SQL,
            kind: MigrationKind::Up,
        },
        Migration {
            version: 12,
            description: "invoices_doc_type",
            sql: migrations::SCHEMA_V12_SQL,
            kind: MigrationKind::Up,
        },
        Migration {
            version: 13,
            description: "invoices_tax_inclusive_and_withholding_mode",
            sql: migrations::SCHEMA_V13_SQL,
            kind: MigrationKind::Up,
        },
        Migration {
            version: 14,
            description: "photo_inbox_state_changed_at",
            sql: migrations::SCHEMA_V14_SQL,
            kind: MigrationKind::Up,
        },
        Migration {
            version: 15,
            description: "photo_inbox_source_deleted_at",
            sql: migrations::SCHEMA_V15_SQL,
            kind: MigrationKind::Up,
        },
        Migration {
            version: 16,
            description: "partners_default_account_source",
            sql: migrations::SCHEMA_V16_SQL,
            kind: MigrationKind::Up,
        },
        Migration {
            version: 17,
            description: "salary_income_and_withholding_kind",
            sql: migrations::SCHEMA_V17_SQL,
            kind: MigrationKind::Up,
        },
        Migration {
            version: 18,
            description: "fixed_asset_subsidy_pension_loss_carryforward",
            sql: migrations::SCHEMA_V18_SQL,
            kind: MigrationKind::Up,
        },
        Migration {
            version: 19,
            description: "no_invoice_tax_classes_asset_disposal_transfer_income",
            sql: migrations::SCHEMA_V19_SQL,
            kind: MigrationKind::Up,
        },
        Migration {
            version: 20,
            description: "bad_debt_tax_classes_disposal_cost_family_deductions",
            sql: migrations::SCHEMA_V20_SQL,
            kind: MigrationKind::Up,
        },
        Migration {
            version: 21,
            description: "allocation_match_text_statement_imports",
            sql: migrations::SCHEMA_V21_SQL,
            kind: MigrationKind::Up,
        },
        Migration {
            version: 22,
            description: "separate_transfer_tax",
            sql: migrations::SCHEMA_V22_SQL,
            kind: MigrationKind::Up,
        },
    ]
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // CLI/LaunchAgent 経由で `--auto-scan` が来た場合は GUI を立ち上げず即スキャン
    let args: Vec<String> = std::env::args().collect();
    if args.iter().any(|a| a == "--auto-scan") {
        #[cfg(target_os = "macos")]
        run_auto_scan_and_exit();
        #[cfg(not(target_os = "macos"))]
        {
            eprintln!("--auto-scan is only supported on macOS");
            std::process::exit(2);
        }
    }

    // 自律検証ハーネス用 CLI (GUI 起動を伴わない、JSON 出力で assert 可能)
    #[cfg(target_os = "macos")]
    {
        if args.iter().any(|a| a == "--simulate-scan") {
            run_simulate_scan_and_exit();
        }
        if let Some(arg) = args.iter().find(|a| a.starts_with("--db-dump=")) {
            let table = arg.strip_prefix("--db-dump=").unwrap_or("");
            run_db_dump_and_exit(table);
        }
        if let Some(arg) = args.iter().find(|a| a == &"--tail-scan-log" || a.starts_with("--tail-scan-log=")) {
            let n: usize = arg
                .strip_prefix("--tail-scan-log=")
                .and_then(|s| s.parse().ok())
                .unwrap_or(50);
            run_tail_scan_log_and_exit(n);
        }
        if let Some(arg) = args.iter().find(|a| a == &"--tail-app-log" || a.starts_with("--tail-app-log=")) {
            let n: usize = arg
                .strip_prefix("--tail-app-log=")
                .and_then(|s| s.parse().ok())
                .unwrap_or(50);
            let errors_only = args.iter().any(|a| a == "--errors-only");
            run_tail_app_log_and_exit(n, errors_only);
        }
        // --navigate=/route — 起動中のアプリに「次の polling でこのルートに遷移して」
        // と control file 経由で指示。CLI なので別プロセスから webview に直接命令
        // できないため、~/Library/Application Support/dev.kaikei.app/.navigate-target
        // にルートを書いて、Frontend の NavigateBridge が 1 秒ごとに読む。
        if let Some(arg) = args.iter().find(|a| a.starts_with("--navigate=")) {
            let route = arg.strip_prefix("--navigate=").unwrap_or("/");
            let app_data = verify_app_data_dir();
            let _ = std::fs::create_dir_all(&app_data);
            let target = app_data.join(".navigate-target");
            match std::fs::write(&target, route) {
                Ok(_) => {
                    println!("navigate target = {} (written to {})", route, target.display());
                    std::process::exit(0);
                }
                Err(e) => {
                    eprintln!("failed to write navigate target: {}", e);
                    std::process::exit(1);
                }
            }
        }

        // Round 17 ㊇ --simulate-action=<name> — exit して、起動中アプリに
        // 名前付きアクションを実行させる (例: "scan-now")。
        // 内部実装は navigate と同じく control file 経由 (.demo-action-target)。
        // セキュリティ: Frontend は allowlist された action 名 のみ実行する。
        if let Some(arg) = args.iter().find(|a| a.starts_with("--simulate-action=")) {
            let name = arg.strip_prefix("--simulate-action=").unwrap_or("");
            if name.is_empty() {
                eprintln!("--simulate-action: 空の name");
                std::process::exit(2);
            }
            let app_data = verify_app_data_dir();
            let _ = std::fs::create_dir_all(&app_data);
            let target = app_data.join(".demo-action-target");
            match std::fs::write(&target, name) {
                Ok(_) => {
                    println!("demo action target = {} (written to {})", name, target.display());
                    std::process::exit(0);
                }
                Err(e) => {
                    eprintln!("simulate-action: failed: {}", e);
                    std::process::exit(1);
                }
            }
        }

        // Round 12 ㉬ --start-route=/route — exit せず、起動完了後に
        // NavigateBridge が control file を pickup する形で初回ナビゲート。
        // 用途: dev 中に `kaikei --start-route=/inbox` で起動直後に受信箱を開く。
        // last_route 復元 (Round 11 ㉩) よりも優先 (NavigateBridge poll で
        // 上書きされる)。
        if let Some(arg) = args.iter().find(|a| a.starts_with("--start-route=")) {
            let route = arg.strip_prefix("--start-route=").unwrap_or("/");
            let app_data = verify_app_data_dir();
            let _ = std::fs::create_dir_all(&app_data);
            let target = app_data.join(".navigate-target");
            if let Err(e) = std::fs::write(&target, route) {
                eprintln!("--start-route: failed to write navigate target: {}", e);
            } else {
                eprintln!("[start-route] {} (control file = {})", route, target.display());
            }
            // exit せず通常の Builder フローに進む
        }

        // Round 14 ㉷ --wipe-data: アンインストール補助。
        // app_data_dir 配下 (kaikei.db / inbox/ / receipts/ / snapshots/ / 等) を
        // バックアップしてから削除。--wipe-data --yes で確認 skip。
        if args.iter().any(|a| a == "--wipe-data") {
            let confirmed = args.iter().any(|a| a == "--yes" || a == "-y");
            let app_data = verify_app_data_dir();
            if !app_data.exists() {
                println!("app data dir が存在しません: {}", app_data.display());
                std::process::exit(0);
            }
            // 中身を一覧
            let mut total_bytes: u64 = 0;
            let mut entries: Vec<String> = Vec::new();
            if let Ok(read) = std::fs::read_dir(&app_data) {
                for e in read.flatten() {
                    let p = e.path();
                    let name = p.file_name().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
                    let size = e.metadata().ok().map(|m| m.len()).unwrap_or(0);
                    total_bytes += size;
                    entries.push(format!("  - {} ({} bytes)", name, size));
                }
            }
            println!("削除対象: {}", app_data.display());
            for e in &entries {
                println!("{}", e);
            }
            println!("合計: {} bytes ({:.1} MB)", total_bytes, total_bytes as f64 / 1024.0 / 1024.0);

            if !confirmed {
                println!();
                println!("これらを完全削除します。実行する場合は --yes を付けて再実行してください:");
                println!("  kaikei --wipe-data --yes");
                println!();
                println!("バックアップが欲しい場合は手動で:");
                println!("  cp -R \"{}\" \"{}.bak-$(date +%s)\"", app_data.display(), app_data.display());
                std::process::exit(0);
            }

            // バックアップを必ず取る
            let ts = chrono::Local::now().format("%Y%m%dT%H%M%S").to_string();
            let backup = app_data.with_file_name(format!("dev.kaikei.app.bak-{}", ts));
            match std::process::Command::new("cp")
                .arg("-R")
                .arg(&app_data)
                .arg(&backup)
                .status()
            {
                Ok(s) if s.success() => {
                    println!("バックアップ: {}", backup.display());
                }
                _ => {
                    eprintln!("バックアップ失敗 — 中止");
                    std::process::exit(1);
                }
            }

            // 削除
            match std::fs::remove_dir_all(&app_data) {
                Ok(_) => {
                    println!("削除完了: {}", app_data.display());
                    println!("(バックアップ: {})", backup.display());
                    std::process::exit(0);
                }
                Err(e) => {
                    eprintln!("削除失敗: {}", e);
                    std::process::exit(1);
                }
            }
        }

        if args.iter().any(|a| a == "--verify-help") {
            println!(
                "{}",
                concat!(
                    "KAIKEI LOCAL — 自律検証 CLI\n\n",
                    "  --auto-scan              ヘッドレススキャン (LaunchAgent 互換、通知付き)\n",
                    "  --simulate-scan          ヘッドレススキャン (JSON 出力、検証用)\n",
                    "  --db-dump=<table>        DB テーブルを JSON 配列で出力\n",
                    "                           対象: photo_inbox / photo_scan_log / ai_ocr_log /\n",
                    "                                 app_settings / receipts / journals / journal_lines\n",
                    "  --tail-scan-log[=N]      ~/Library/Logs/KAIKEI LOCAL/scan.log の末尾 N 行 (既定 50)\n",
                    "  --tail-app-log[=N]       ~/Library/Logs/dev.kaikei.app/kaikei.log の末尾 N 行\n",
                    "                           [+ --errors-only で WARN/ERR 行のみ]\n",
                    "  --navigate=<route>       起動中のアプリに次のルートへ遷移するよう指示\n",
                    "                           (例: --navigate=/inbox)\n",
                    "  --start-route=<route>    GUI 起動時に直接そのルートに飛ぶ\n",
                    "                           (例: --start-route=/inbox)\n",
                    "  --simulate-action=<name> 起動中アプリで allowlist された action を発火\n",
                    "                           (scan-now / journalize-all-receipts / open-help / demo-bulk-delete-undo)\n",
                    "  --test-ocr=<path>        画像を Vision OCR にかけて結果を表示\n",
                    "  --test-doc=<path>        画像に文書矩形が検出されるか表示\n",
                    "  --launchd-status         LaunchAgent の状態を JSON 表示\n",
                    "  --install-launchd=HH:MM  LaunchAgent を指定時刻でインストール\n",
                    "  --uninstall-launchd      LaunchAgent をアンインストール\n",
                    "  --wipe-data [--yes]      app data dir をバックアップしてから完全削除\n",
                    "                           (DB / inbox / receipts / snapshots) アンインストール補助\n",
                ),
            );
            std::process::exit(0);
        }
    }

    // ops / 検証用: LaunchAgent の install/uninstall を CLI から叩ける
    #[cfg(target_os = "macos")]
    {
        if let Some(arg) = args.iter().find(|a| a.starts_with("--install-launchd=")) {
            let time = arg.strip_prefix("--install-launchd=").unwrap_or("21:00");
            match launchd::install(time) {
                Ok(cfg) => {
                    println!("{}", serde_json::to_string_pretty(&cfg).unwrap_or_default());
                    std::process::exit(0);
                }
                Err(e) => {
                    eprintln!("install failed: {}", e);
                    std::process::exit(1);
                }
            }
        }
        if args.iter().any(|a| a == "--uninstall-launchd") {
            match launchd::uninstall() {
                Ok(cfg) => {
                    println!("{}", serde_json::to_string_pretty(&cfg).unwrap_or_default());
                    std::process::exit(0);
                }
                Err(e) => {
                    eprintln!("uninstall failed: {}", e);
                    std::process::exit(1);
                }
            }
        }
        if args.iter().any(|a| a == "--launchd-status") {
            let cfg = launchd::status();
            println!("{}", serde_json::to_string_pretty(&cfg).unwrap_or_default());
            std::process::exit(0);
        }
        // --test-ocr=<path> : 任意のファイルを Vision OCR にかけて結果を出す
        if let Some(arg) = args.iter().find(|a| a.starts_with("--test-ocr=")) {
            let path = arg.strip_prefix("--test-ocr=").unwrap_or("");
            match vision::recognize_text(path) {
                Ok(r) => {
                    println!("---OCR OK---");
                    println!("language: {}", r.language);
                    println!("lines: {}", r.lines.len());
                    println!("joined:\n{}", r.joined);
                    std::process::exit(0);
                }
                Err(e) => {
                    eprintln!("OCR failed: {}", e);
                    std::process::exit(1);
                }
            }
        }
        // --test-doc=<path> : 文書検出だけ走らせる
        if let Some(arg) = args.iter().find(|a| a.starts_with("--test-doc=")) {
            let path = arg.strip_prefix("--test-doc=").unwrap_or("");
            match vision::has_document(path) {
                Ok(b) => {
                    println!("has_document: {}", b);
                    std::process::exit(0);
                }
                Err(e) => {
                    eprintln!("has_document failed: {}", e);
                    std::process::exit(1);
                }
            }
        }
    }

    // GUI 起動時、SQL プラグインが DB を開く前にやっておくこと。
    #[cfg(target_os = "macos")]
    {
        let app_data = verify_app_data_dir();
        // (1) 設定画面で予約された復元を適用 (WAL/SHM ごと差し替え)
        if let Some(result) = backup::apply_pending_restore(&app_data) {
            if result.ok {
                eprintln!(
                    "[restore] applied: journals={} receipts={} files={}",
                    result.journals, result.receipts, result.file_count
                );
            } else {
                eprintln!("[restore] failed: {}", result.error.unwrap_or_default());
            }
        }
        // (2) DB 内の絶対パスをこの Mac のデータフォルダ基準に揃える。
        //     データフォルダを別の Mac / 別ユーザーへ手でコピーした場合の救済。
        //     既に揃っていれば何も書き換えない。
        match backup::rebase_stored_paths(&app_data.join(backup::DB_FILE), &app_data) {
            Ok(n) if n > 0 => eprintln!("[paths] rebased {} stored path(s) to {}", n, app_data.display()),
            Ok(_) => {}
            Err(e) => eprintln!("[paths] rebase skipped: {}", e),
        }
    }

    let sql_migrations = sql_migrations();

    tauri::Builder::default()
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_shell::init())
        // Round 21 ㊘: tauri-plugin-updater (latest.json + 署名検証 + 自己交換)
        // Frontend は @tauri-apps/plugin-updater から check() / downloadAndInstall()
        // を呼ぶ。pubkey は tauri.conf.json の plugins.updater.pubkey を参照。
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .plugin(
            tauri_plugin_log::Builder::default()
                .level(log::LevelFilter::Info)
                .targets([
                    tauri_plugin_log::Target::new(tauri_plugin_log::TargetKind::Stdout),
                    tauri_plugin_log::Target::new(tauri_plugin_log::TargetKind::LogDir {
                        file_name: Some("kaikei".into()),
                    }),
                ])
                .build(),
        )
        .plugin(
            tauri_plugin_sql::Builder::default()
                .add_migrations("sqlite:kaikei.db", sql_migrations)
                .build(),
        )
        .setup(|app| {

            // receipts ディレクトリを作成
            let app_data_dir = app.path().app_data_dir().ok();
            if let Some(dir) = app_data_dir {
                let receipts_dir = dir.join("receipts");
                let _ = std::fs::create_dir_all(&receipts_dir);
                // LAN サーバはここでは起動しない (get_lan_upload_info で必要時に起動)
            }

            // ── メニューバー ──
            // macOS では画面上部に App 名 / ファイル / 編集 / ウインドウ のメニューが出る。
            // ファイルメニューに「データフォルダを開く」「領収書フォルダを開く」を追加し、
            // クラッシュで UI が開かなくなった時でも Finder で中身にアクセスできるようにする。
            {
                let handle = app.handle();
                let about_metadata = AboutMetadataBuilder::new()
                    .name(Some("KAIKEI LOCAL"))
                    .version(Some(env!("CARGO_PKG_VERSION")))
                    .copyright(Some("© 2026 KAIKEI LOCAL"))
                    .build();

                let app_submenu = SubmenuBuilder::new(handle, "KAIKEI LOCAL")
                    .item(&PredefinedMenuItem::about(
                        handle,
                        Some("KAIKEI LOCAL について"),
                        Some(about_metadata),
                    )?)
                    .separator()
                    .item(&PredefinedMenuItem::hide(handle, Some("KAIKEI LOCAL を隠す"))?)
                    .item(&PredefinedMenuItem::hide_others(handle, Some("ほかを隠す"))?)
                    .item(&PredefinedMenuItem::show_all(handle, Some("すべてを表示"))?)
                    .separator()
                    .item(&PredefinedMenuItem::quit(handle, Some("KAIKEI LOCAL を終了"))?)
                    .build()?;

                let open_data_item = MenuItemBuilder::with_id("open_data_dir", "データフォルダを開く")
                    .build(handle)?;
                let open_receipts_item =
                    MenuItemBuilder::with_id("open_receipts_dir", "領収書フォルダを開く")
                        .build(handle)?;
                let open_snapshots_item =
                    MenuItemBuilder::with_id("open_snapshots_dir", "自動バックアップフォルダを開く")
                        .build(handle)?;
                let open_logs_item =
                    MenuItemBuilder::with_id("open_logs_dir", "ログフォルダを開く")
                        .build(handle)?;

                let file_submenu = SubmenuBuilder::new(handle, "ファイル")
                    .item(&open_data_item)
                    .item(&open_receipts_item)
                    .item(&open_snapshots_item)
                    .separator()
                    .item(&open_logs_item)
                    .build()?;

                let edit_submenu = SubmenuBuilder::new(handle, "編集")
                    .item(&PredefinedMenuItem::undo(handle, None)?)
                    .item(&PredefinedMenuItem::redo(handle, None)?)
                    .separator()
                    .item(&PredefinedMenuItem::cut(handle, None)?)
                    .item(&PredefinedMenuItem::copy(handle, None)?)
                    .item(&PredefinedMenuItem::paste(handle, None)?)
                    .item(&PredefinedMenuItem::select_all(handle, None)?)
                    .build()?;

                let window_submenu = SubmenuBuilder::new(handle, "ウインドウ")
                    .item(&PredefinedMenuItem::minimize(handle, None)?)
                    .item(&PredefinedMenuItem::maximize(handle, None)?)
                    .separator()
                    .item(&PredefinedMenuItem::close_window(handle, None)?)
                    .build()?;

                let menu = MenuBuilder::new(handle)
                    .items(&[&app_submenu, &file_submenu, &edit_submenu, &window_submenu])
                    .build()?;

                app.set_menu(menu)?;
                app.on_menu_event(|app_handle, event| {
                    let id = event.id().as_ref();
                    match id {
                        "open_data_dir" => {
                            if let Ok(base) = app_handle.path().app_data_dir() {
                                open_in_finder(&base);
                            }
                        }
                        "open_receipts_dir" => {
                            if let Ok(base) = app_handle.path().app_data_dir() {
                                open_in_finder(&base.join("receipts"));
                            }
                        }
                        "open_snapshots_dir" => {
                            if let Ok(base) = app_handle.path().app_data_dir() {
                                open_in_finder(&base.join("snapshots"));
                            }
                        }
                        "open_logs_dir" => {
                            // ~/Library/Logs/dev.kaikei.app/
                            if let Ok(logs) = app_handle.path().app_log_dir() {
                                open_in_finder(&logs);
                            }
                        }
                        _ => {}
                    }
                });
            }

            // macOS: ウィンドウを Full Screen / Split View 対応にする
            #[cfg(target_os = "macos")]
            {
                use cocoa::base::id;
                use objc::{msg_send, sel, sel_impl};
                // NSWindowCollectionBehaviorFullScreenPrimary         = 1 << 7  = 0x080
                // NSWindowCollectionBehaviorFullScreenAllowsTiling    = 1 << 11 = 0x800
                const BEHAVIOR_FULLSCREEN_PRIMARY: u64 = 1 << 7;
                const BEHAVIOR_FULLSCREEN_ALLOWS_TILING: u64 = 1 << 11;
                if let Some(window) = app.get_webview_window("main") {
                    if let Ok(ns_window) = window.ns_window() {
                        unsafe {
                            let ns: id = ns_window as id;
                            let current: u64 = msg_send![ns, collectionBehavior];
                            let new_behavior =
                                current | BEHAVIOR_FULLSCREEN_PRIMARY | BEHAVIOR_FULLSCREEN_ALLOWS_TILING;
                            let _: () = msg_send![ns, setCollectionBehavior: new_behavior];
                        }
                    }
                }
            }

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_lan_upload_info,
            list_pending_lan_uploads,
            confirm_dialog,
            photos_authorization_status,
            photos_request_authorization,
            photos_scan_recent,
            photos_delete_assets,
            photos_existing_asset_ids,
            vision_recognize_text,
            read_image_file,
            launchd_status,
            launchd_install,
            launchd_uninstall,
            db_repair_migration_checksum,
            navigate_target_get,
            navigate_target_clear,
            demo_action_get,
            demo_action_clear,
            wipe_app_data,
            migrations_status,
            pdf_to_png_base64,
            backup_create,
            restore_stage,
            restore_cancel,
            restore_pending,
            restore_take_result,
            db_snapshot,
            open_app_folder,
            open_photos_privacy_settings,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

#[cfg(test)]
mod local_copy_tests {
    use super::has_local_copy;
    use std::fs;

    fn scratch(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "kaikei-local-copy-{}-{}",
            name,
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("inbox")).unwrap();
        dir
    }

    #[test]
    fn accepts_a_non_empty_file_under_app_data() {
        let app = scratch("ok");
        let f = app.join("inbox").join("a.jpg");
        fs::write(&f, b"jpeg").unwrap();
        assert!(has_local_copy(&app, &f.to_string_lossy()));
        let _ = fs::remove_dir_all(&app);
    }

    #[test]
    fn rejects_missing_and_empty_files() {
        let app = scratch("missing");
        let missing = app.join("inbox").join("gone.jpg");
        assert!(!has_local_copy(&app, &missing.to_string_lossy()));
        let empty = app.join("inbox").join("empty.jpg");
        fs::write(&empty, b"").unwrap();
        assert!(!has_local_copy(&app, &empty.to_string_lossy()));
        // フォルダはファイルではない
        assert!(!has_local_copy(&app, &app.join("inbox").to_string_lossy()));
        let _ = fs::remove_dir_all(&app);
    }

    #[test]
    fn rejects_files_outside_app_data() {
        let app = scratch("inside");
        let other = scratch("outside");
        let f = other.join("inbox").join("a.jpg");
        fs::write(&f, b"jpeg").unwrap();
        // アプリのデータフォルダの外にあるファイルは「アプリ側の画像」とみなさない
        assert!(!has_local_copy(&app, &f.to_string_lossy()));
        // `..` で外へ出る指定も、実体の場所で判定する
        let sneaky = app.join("inbox").join("..").join("..").join(other.file_name().unwrap()).join("inbox").join("a.jpg");
        assert!(!has_local_copy(&app, &sneaky.to_string_lossy()));
        let _ = fs::remove_dir_all(&app);
        let _ = fs::remove_dir_all(&other);
    }
}
