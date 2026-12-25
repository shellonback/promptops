//! Local restore point of the interface (`ui-restore.json`).
//!
//! It captures what is needed to show the app as it was: open session,
//! agents panel, awake sessions and a copy of the layout and sidebar keys
//! of localStorage. The renderer writes it on every change; at boot it is
//! read once and injected into
//! the page before Angular.
//!
//! It does not decide which sessions exist (that stays with the session
//! store): it only says how they were arranged. Safety rules:
//! - atomic and synced write, with a `.bak` copy of the good file;
//! - a file from a newer version is never touched or read: a copy
//!   `ui-restore.v<N>.json` is kept before any write;
//! - a file from an older version is copied to
//!   `ui-restore.v<N>.json` and then migrated;
//! - an unreadable file is set aside as `.corrupt-<time>`, and the
//!   `.bak` is used;
//! - no backup or quarantined file is ever deleted from here.
//!
//! Emergency switch: `PROMPTOPS_UI_RESTORE=0`.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value as JsonValue};

use super::atomic_file;

pub const FILE_VERSION: u32 = 1;

/// The only localStorage keys allowed in the copy: layout and sidebar.
/// Never tokens, prompt text or the agents' stash.
const STORAGE_PREFIXES: &[&str] = &[
    "promptops_active_session",
    "promptops_workspace_expanded",
    "promptops_workspace_autocollapsed",
    "promptops_folder_expanded",
    "promptops_sidebar_folder",
    "promptops_sa_expanded",
    "promptops_sa_focused_role",
    "promptops_sa_pane_order",
    "promptops_sa_grid_weights",
    "promptops_layout_",
    "promptops_agent_order_v1_",
    "promptops_resize_state",
    "promptops_benched_",
    "promptops_locked_subagents_",
    "promptops_dismissed_mains",
    "po.saPanelTab",
];
const MAX_VALUE_BYTES: usize = 256 * 1024;
const MAX_STORAGE_KEYS: usize = 4000;

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActiveSessionRef {
    #[serde(default)]
    pub db_id: Option<String>,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub workspace_id: Option<String>,
    /// It was awake (live terminals) when it was captured.
    #[serde(default)]
    pub awake: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubAgentsPanel {
    #[serde(default)]
    pub expanded: bool,
    #[serde(default)]
    pub focused_role: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RestorePoint {
    #[serde(default)]
    pub version: u32,
    #[serde(default)]
    pub app_version: String,
    /// Increasing counter kept by the renderer (also in localStorage): if
    /// the one in the file is higher, localStorage has lost some writes.
    #[serde(default)]
    pub seq: u64,
    #[serde(default)]
    pub saved_at: String,
    #[serde(default)]
    pub pid: u32,
    /// `change` | `update` | `exit`.
    #[serde(default)]
    pub reason: String,
    #[serde(default)]
    pub active_session: Option<ActiveSessionRef>,
    #[serde(default)]
    pub sub_agents: Option<SubAgentsPanel>,
    #[serde(default)]
    pub awake_session_db_ids: Vec<String>,
    #[serde(default)]
    pub storage: BTreeMap<String, String>,
    /// Fields this version does not know: kept as they are.
    #[serde(flatten)]
    pub extra: Map<String, JsonValue>,
}

/// Outcome of the read at boot.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Loaded {
    /// `ok` | `missing` | `backup` | `migrated` | `newer` | `corrupt` |
    /// `corrupt-backup` | `disabled`.
    pub status: String,
    pub point: Option<RestorePoint>,
    /// File set aside (quarantine or copy of the previous version).
    pub kept_as: Option<String>,
}

impl Loaded {
    fn of(status: &str, point: Option<RestorePoint>, kept_as: Option<PathBuf>) -> Self {
        Loaded {
            status: status.into(),
            point,
            kept_as: kept_as.map(|p| p.to_string_lossy().into_owned()),
        }
    }
}

pub fn enabled() -> bool {
    std::env::var("PROMPTOPS_UI_RESTORE")
        .map(|v| v != "0")
        .unwrap_or(true)
}

/// The dev build (`tauri dev`) shares the data folder with the installed app
/// but has its own localStorage: a separate file keeps one from restoring
/// the keys of the other.
fn file_name() -> &'static str {
    if cfg!(debug_assertions) {
        "ui-restore-dev.json"
    } else {
        "ui-restore.json"
    }
}

fn default_path() -> PathBuf {
    crate::commands::hook::hook_data_dir().join(file_name())
}

fn sibling(path: &Path, suffix: &str) -> PathBuf {
    let name = path
        .file_name()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_default();
    path.with_file_name(format!("{name}{suffix}"))
}

fn bak_path(path: &Path) -> PathBuf {
    sibling(path, ".bak")
}

/// `ui-restore.json` → `ui-restore.v<N>.json`.
fn versioned_path(path: &Path, version: u64) -> PathBuf {
    let name = path
        .file_name()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_default();
    let stem = name.strip_suffix(".json").unwrap_or(&name);
    path.with_file_name(format!("{stem}.v{version}.json"))
}

pub fn storage_key_allowed(key: &str) -> bool {
    STORAGE_PREFIXES.iter().any(|p| key.starts_with(p))
}

/// Keeps only the allowed keys and values of a reasonable size.
pub fn sanitize_storage(storage: BTreeMap<String, String>) -> BTreeMap<String, String> {
    storage
        .into_iter()
        .filter(|(k, v)| storage_key_allowed(k) && v.len() <= MAX_VALUE_BYTES)
        .take(MAX_STORAGE_KEYS)
        .collect()
}

fn file_version(value: &JsonValue) -> u64 {
    value.get("version").and_then(|v| v.as_u64()).unwrap_or(0)
}

/// One migration step. Pure: it does not touch the disk.
/// v0 (file without `version`, flat shape of the first prototypes:
/// `activeSessionName`, `subAgentsExpanded`, `focusedSubAgentRole`, like
/// `desktop-state.json`) → v1.
fn migrate_step(mut value: JsonValue, from: u64) -> Option<JsonValue> {
    match from {
        0 => {
            let obj = value.as_object_mut()?;
            if !obj.contains_key("activeSession") {
                if let Some(name) = obj.remove("activeSessionName").filter(|v| v.is_string()) {
                    obj.insert("activeSession".into(), json!({ "name": name }));
                }
            }
            if !obj.contains_key("subAgents") {
                let expanded = obj.remove("subAgentsExpanded").and_then(|v| v.as_bool());
                let role = obj.remove("focusedSubAgentRole").filter(|v| v.is_string());
                if expanded.is_some() || role.is_some() {
                    obj.insert(
                        "subAgents".into(),
                        json!({ "expanded": expanded.unwrap_or(false), "focusedRole": role }),
                    );
                }
            }
            obj.insert("version".into(), json!(1));
            Some(value)
        }
        _ => None,
    }
}

/// Brings `value` to the current version, one step at a time.
pub fn migrate(mut value: JsonValue) -> Option<JsonValue> {
    let mut v = file_version(&value);
    while v < FILE_VERSION as u64 {
        value = migrate_step(value, v)?;
        v += 1;
    }
    Some(value)
}

fn parse_current(value: JsonValue) -> Option<RestorePoint> {
    if !value.is_object() {
        return None;
    }
    let mut point: RestorePoint = serde_json::from_value(value).ok()?;
    point.storage = sanitize_storage(std::mem::take(&mut point.storage));
    Some(point)
}

fn read_json(path: &Path) -> Option<JsonValue> {
    let raw = std::fs::read(path).ok()?;
    serde_json::from_slice::<JsonValue>(&raw)
        .ok()
        .filter(|v| v.is_object())
}

/// Copies `path` to `dest` without ever overwriting a copy already there.
fn keep_copy(path: &Path, dest: &Path) -> Option<PathBuf> {
    if dest.exists() {
        return Some(dest.to_path_buf());
    }
    let bytes = std::fs::read(path).ok()?;
    atomic_file::write(dest, &bytes, true).ok()?;
    Some(dest.to_path_buf())
}

/// Restore point from the `.bak`, only if it is of the current version or
/// older (can be migrated).
fn load_backup(path: &Path) -> Option<RestorePoint> {
    let value = read_json(&bak_path(path))?;
    if file_version(&value) > FILE_VERSION as u64 {
        return None;
    }
    parse_current(migrate(value)?)
}

/// Full read with every fallback. It never deletes anything.
pub fn load_from(path: &Path) -> Loaded {
    if !path.exists() {
        return match load_backup(path) {
            Some(point) => Loaded::of("backup", Some(point), None),
            None => Loaded::of("missing", None, None),
        };
    }
    let Some(value) = read_json(path) else {
        // Unreadable (truncated, not JSON): quarantined, never deleted.
        let stamp = chrono::Utc::now().format("%Y%m%dT%H%M%S%3fZ");
        let quarantine = sibling(path, &format!(".corrupt-{stamp}"));
        let kept = std::fs::rename(path, &quarantine).ok().map(|_| quarantine);
        return match load_backup(path) {
            Some(point) => Loaded::of("corrupt-backup", Some(point), kept),
            None => Loaded::of("corrupt", None, kept),
        };
    };
    let version = file_version(&value);
    if version > FILE_VERSION as u64 {
        // Written by a newer app (downgrade): it is not interpreted and a copy
        // is kept, because the next writes will replace it.
        let kept = keep_copy(path, &versioned_path(path, version));
        return Loaded::of("newer", None, kept);
    }
    if version < FILE_VERSION as u64 {
        let kept = keep_copy(path, &versioned_path(path, version));
        return match migrate(value).and_then(parse_current) {
            Some(point) => Loaded::of("migrated", Some(point), kept),
            None => match load_backup(path) {
                Some(point) => Loaded::of("corrupt-backup", Some(point), kept),
                None => Loaded::of("corrupt", None, kept),
            },
        };
    }
    match parse_current(value) {
        Some(point) => Loaded::of("ok", Some(point), None),
        None => match load_backup(path) {
            Some(point) => Loaded::of("corrupt-backup", Some(point), None),
            None => Loaded::of("corrupt", None, None),
        },
    }
}

/// Writes the restore point. The previous good file becomes `.bak`;
/// a file of a newer version is first copied aside.
pub fn save_to(path: &Path, mut point: RestorePoint, app_version: &str) -> Result<(), String> {
    point.version = FILE_VERSION;
    point.app_version = app_version.to_string();
    point.pid = std::process::id();
    point.saved_at = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    if point.reason.is_empty() {
        point.reason = "change".into();
    }
    point.storage = sanitize_storage(std::mem::take(&mut point.storage));
    // `version` & co. always win over any same-named keys that ended up in `extra`.
    for key in [
        "version",
        "appVersion",
        "seq",
        "savedAt",
        "pid",
        "reason",
        "activeSession",
        "subAgents",
        "awakeSessionDbIds",
        "storage",
    ] {
        point.extra.remove(key);
    }
    let bytes = serde_json::to_vec(&point).map_err(|e| e.to_string())?;

    if let Ok(previous) = std::fs::read(path) {
        match serde_json::from_slice::<JsonValue>(&previous) {
            Ok(value) if value.is_object() => {
                let version = file_version(&value);
                if version > FILE_VERSION as u64 {
                    keep_copy(path, &versioned_path(path, version));
                } else {
                    // Only a valid file becomes the backup: a broken one must not
                    // replace the last good backup.
                    atomic_file::write(&bak_path(path), &previous, true)
                        .map_err(|e| e.to_string())?;
                }
            }
            _ => {}
        }
    }
    atomic_file::write(path, &bytes, true).map_err(|e| e.to_string())
}

// ── Process state ───────────────────────────────────────────────────────

fn boot_cell() -> &'static OnceLock<Loaded> {
    static BOOT: OnceLock<Loaded> = OnceLock::new();
    &BOOT
}

fn write_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

/// Single read at boot, before any write of this run.
pub fn boot() -> &'static Loaded {
    boot_cell().get_or_init(|| {
        if !enabled() {
            return Loaded::of("disabled", None, None);
        }
        let loaded = load_from(&default_path());
        crate::commands::agents::lifecycle_note(
            "boot.ui_restore",
            &format!(
                "status={} reason={} seq={}",
                loaded.status,
                loaded
                    .point
                    .as_ref()
                    .map(|p| p.reason.as_str())
                    .unwrap_or("-"),
                loaded.point.as_ref().map(|p| p.seq).unwrap_or(0),
            ),
        );
        loaded
    })
}

/// Script line that exposes the boot outcome to the page, before the bridge.
pub fn init_script() -> String {
    let json = serde_json::to_string(boot()).unwrap_or_else(|_| "null".into());
    // U+2028/2029 are valid JSON but used to end the line in old JS engines.
    let json = json
        .replace('\u{2028}', "\\u2028")
        .replace('\u{2029}', "\\u2029");
    format!("window.__PROMPTOPS_UI_RESTORE__ = {json};\n")
}

/// ui_restore:boot — outcome of the read at boot (for warnings and reattach).
#[tauri::command]
pub fn ui_restore_boot() -> Loaded {
    boot().clone()
}

/// ui_restore:save — writes the restore point (main window only).
/// Off the main thread (two files with fsync); the web app queues the writes.
#[tauri::command(async)]
pub fn ui_restore_save(app: tauri::AppHandle, point: RestorePoint) -> Result<bool, String> {
    if !enabled() {
        return Ok(false);
    }
    // The boot read must come before the first write.
    let _ = boot();
    let _guard = write_lock().lock();
    save_to(
        &default_path(),
        point,
        &app.package_info().version.to_string(),
    )?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::atomic_file::test_dir;

    fn point(seq: u64) -> RestorePoint {
        let mut storage = BTreeMap::new();
        storage.insert(
            "promptops_workspace_expanded".to_string(),
            "{\"w1\":true}".to_string(),
        );
        storage.insert("promptops_layout_db-7".to_string(), "code".to_string());
        storage.insert("po.saPanelTab".to_string(), "agents".to_string());
        RestorePoint {
            seq,
            reason: "update".into(),
            active_session: Some(ActiveSessionRef {
                db_id: Some("db-7".into()),
                name: Some("api".into()),
                workspace_id: Some("w1".into()),
                awake: true,
            }),
            sub_agents: Some(SubAgentsPanel {
                expanded: true,
                focused_role: Some("reviewer".into()),
            }),
            awake_session_db_ids: vec!["db-7".into(), "db-9".into()],
            storage,
            ..Default::default()
        }
    }

    /// Comparison on just the fields the user sees restored.
    fn same_state(a: &RestorePoint, b: &RestorePoint) -> bool {
        a.seq == b.seq
            && a.reason == b.reason
            && a.active_session == b.active_session
            && a.sub_agents == b.sub_agents
            && a.awake_session_db_ids == b.awake_session_db_ids
            && a.storage == b.storage
    }

    #[test]
    fn round_trip_keeps_every_field() {
        let path = test_dir("uir-rt").join("ui-restore.json");
        save_to(&path, point(5), "2.2.11").unwrap();
        let loaded = load_from(&path);
        assert_eq!(loaded.status, "ok");
        let got = loaded.point.unwrap();
        assert!(same_state(&got, &point(5)));
        assert_eq!(got.version, FILE_VERSION);
        assert_eq!(got.app_version, "2.2.11");
    }

    /// Simulated update, Windows case: the process dies right after the
    /// write (no exit handler) and another version starts.
    #[test]
    fn simulated_update_restores_the_same_state() {
        let path = test_dir("uir-upd").join("ui-restore.json");
        save_to(&path, point(41), "2.2.11").unwrap();
        save_to(&path, point(42), "2.2.11").unwrap();
        // New process, new version: read-only access to the file.
        let loaded = load_from(&path);
        assert_eq!(loaded.status, "ok");
        let got = loaded.point.unwrap();
        assert!(same_state(&got, &point(42)));
        assert_eq!(got.reason, "update");
        // The new version rewrites: the state stays, only appVersion changes.
        save_to(&path, got.clone(), "2.2.12").unwrap();
        let again = load_from(&path).point.unwrap();
        assert!(same_state(&again, &point(42)));
        assert_eq!(again.app_version, "2.2.12");
    }

    #[test]
    fn missing_file_reports_missing() {
        let path = test_dir("uir-miss").join("ui-restore.json");
        let loaded = load_from(&path);
        assert_eq!(loaded.status, "missing");
        assert!(loaded.point.is_none());
    }

    #[test]
    fn missing_file_falls_back_to_backup() {
        let path = test_dir("uir-bak").join("ui-restore.json");
        save_to(&path, point(1), "2.2.11").unwrap();
        save_to(&path, point(2), "2.2.11").unwrap();
        std::fs::remove_file(&path).unwrap();
        let loaded = load_from(&path);
        assert_eq!(loaded.status, "backup");
        assert_eq!(loaded.point.unwrap().seq, 1);
    }

    #[test]
    fn corrupt_file_is_quarantined_and_backup_used() {
        let dir = test_dir("uir-corrupt");
        let path = dir.join("ui-restore.json");
        save_to(&path, point(1), "2.2.11").unwrap();
        save_to(&path, point(2), "2.2.11").unwrap();
        // Truncated halfway, as after an interrupted non-atomic write.
        let raw = std::fs::read(&path).unwrap();
        std::fs::write(&path, &raw[..raw.len() / 2]).unwrap();
        let loaded = load_from(&path);
        assert_eq!(loaded.status, "corrupt-backup");
        assert_eq!(loaded.point.unwrap().seq, 1);
        let kept = PathBuf::from(loaded.kept_as.unwrap());
        assert!(kept
            .file_name()
            .unwrap()
            .to_string_lossy()
            .contains(".corrupt-"));
        assert_eq!(std::fs::read(&kept).unwrap(), &raw[..raw.len() / 2]);
        assert!(!path.exists());
    }

    #[test]
    fn corrupt_file_without_backup_reports_corrupt() {
        let path = test_dir("uir-corrupt2").join("ui-restore.json");
        std::fs::write(&path, b"{not json").unwrap();
        let loaded = load_from(&path);
        assert_eq!(loaded.status, "corrupt");
        assert!(loaded.point.is_none());
        assert!(loaded.kept_as.is_some());
    }

    #[test]
    fn non_object_json_is_corrupt() {
        let path = test_dir("uir-arr").join("ui-restore.json");
        std::fs::write(&path, b"[1,2,3]").unwrap();
        assert_eq!(load_from(&path).status, "corrupt");
    }

    #[test]
    fn corrupt_file_never_replaces_a_good_backup() {
        let path = test_dir("uir-bakkeep").join("ui-restore.json");
        save_to(&path, point(1), "2.2.11").unwrap();
        save_to(&path, point(2), "2.2.11").unwrap();
        std::fs::write(&path, b"garbage").unwrap();
        // Write over a broken file: the good backup (seq 1) stays.
        save_to(&path, point(3), "2.2.11").unwrap();
        let bak: RestorePoint =
            serde_json::from_slice(&std::fs::read(bak_path(&path)).unwrap()).unwrap();
        assert_eq!(bak.seq, 1);
        assert_eq!(load_from(&path).point.unwrap().seq, 3);
    }

    #[test]
    fn partial_file_loads_with_defaults() {
        let path = test_dir("uir-partial").join("ui-restore.json");
        std::fs::write(
            &path,
            br#"{"version":1,"seq":9,"activeSession":{"name":"api"}}"#,
        )
        .unwrap();
        let loaded = load_from(&path);
        assert_eq!(loaded.status, "ok");
        let got = loaded.point.unwrap();
        assert_eq!(got.seq, 9);
        assert_eq!(got.active_session.unwrap().name.as_deref(), Some("api"));
        assert!(got.sub_agents.is_none());
        assert!(got.storage.is_empty());
    }

    #[test]
    fn wrong_field_types_fall_back_instead_of_panicking() {
        let path = test_dir("uir-types").join("ui-restore.json");
        std::fs::write(&path, br#"{"version":1,"seq":"nine","storage":[]}"#).unwrap();
        let loaded = load_from(&path);
        assert_eq!(loaded.status, "corrupt");
        // Readable as JSON: it stays where it is, neither moved nor deleted.
        assert!(path.exists());
    }

    #[test]
    fn newer_version_is_left_untouched_and_copied_before_overwrite() {
        let dir = test_dir("uir-newer");
        let path = dir.join("ui-restore.json");
        let newer = br#"{"version":7,"seq":100,"future":{"a":1}}"#;
        std::fs::write(&path, newer).unwrap();
        let loaded = load_from(&path);
        assert_eq!(loaded.status, "newer");
        assert!(loaded.point.is_none());
        assert_eq!(std::fs::read(&path).unwrap(), newer);
        let copy = dir.join("ui-restore.v7.json");
        assert_eq!(std::fs::read(&copy).unwrap(), newer);
        // The old version starts writing again: the copy stays, and the newer
        // file does not end up in the `.bak` (which this version would read).
        save_to(&path, point(1), "2.2.11").unwrap();
        assert_eq!(std::fs::read(&copy).unwrap(), newer);
        assert!(!bak_path(&path).exists());
        assert_eq!(load_from(&path).status, "ok");
    }

    #[test]
    fn newer_version_is_copied_even_without_a_prior_load() {
        let dir = test_dir("uir-newer2");
        let path = dir.join("ui-restore.json");
        std::fs::write(&path, br#"{"version":3}"#).unwrap();
        save_to(&path, point(1), "2.2.11").unwrap();
        assert_eq!(
            std::fs::read(dir.join("ui-restore.v3.json")).unwrap(),
            br#"{"version":3}"#
        );
    }

    #[test]
    fn older_version_is_copied_then_migrated() {
        let dir = test_dir("uir-old");
        let path = dir.join("ui-restore.json");
        let old = br#"{"activeSessionName":"api","subAgentsExpanded":true,"focusedSubAgentRole":"qa","seq":4}"#;
        std::fs::write(&path, old).unwrap();
        let loaded = load_from(&path);
        assert_eq!(loaded.status, "migrated");
        let got = loaded.point.unwrap();
        assert_eq!(got.version, 1);
        assert_eq!(got.seq, 4);
        assert_eq!(got.active_session.unwrap().name.as_deref(), Some("api"));
        assert_eq!(
            got.sub_agents.unwrap(),
            SubAgentsPanel {
                expanded: true,
                focused_role: Some("qa".into())
            }
        );
        // Reversible: the original is intact both in place and in the copy.
        assert_eq!(std::fs::read(dir.join("ui-restore.v0.json")).unwrap(), old);
        assert_eq!(std::fs::read(&path).unwrap(), old);
    }

    #[test]
    fn migrate_is_a_no_op_on_current_version() {
        let value = json!({ "version": 1, "seq": 2 });
        assert_eq!(migrate(value.clone()), Some(value));
    }

    #[test]
    fn orphan_tmp_from_an_interrupted_write_is_ignored() {
        let dir = test_dir("uir-tmp");
        let path = dir.join("ui-restore.json");
        save_to(&path, point(3), "2.2.11").unwrap();
        std::fs::write(
            dir.join("ui-restore.json.999.0.tmp"),
            b"{\"version\":1,\"seq\":",
        )
        .unwrap();
        let loaded = load_from(&path);
        assert_eq!(loaded.status, "ok");
        assert_eq!(loaded.point.unwrap().seq, 3);
    }

    #[test]
    fn unknown_fields_survive_a_rewrite() {
        let path = test_dir("uir-extra").join("ui-restore.json");
        std::fs::write(
            &path,
            br#"{"version":1,"seq":1,"windows":[{"id":"detached-1"}]}"#,
        )
        .unwrap();
        let got = load_from(&path).point.unwrap();
        save_to(&path, got, "2.2.12").unwrap();
        let raw: JsonValue = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(raw["windows"][0]["id"], "detached-1");
        assert_eq!(raw["version"], 1);
    }

    #[test]
    fn storage_keeps_only_layout_keys() {
        let mut p = point(1);
        p.storage.insert("auth_token".into(), "secret".into());
        p.storage.insert(
            "promptops_parked_subagents_db-7".into(),
            "prompt text".into(),
        );
        p.storage
            .insert("promptops_sessions_cache_v1".into(), "[]".into());
        p.storage.insert(
            "promptops_resize_state".into(),
            "x".repeat(MAX_VALUE_BYTES + 1),
        );
        let path = test_dir("uir-san").join("ui-restore.json");
        save_to(&path, p, "2.2.11").unwrap();
        let raw = String::from_utf8(std::fs::read(&path).unwrap()).unwrap();
        assert!(!raw.contains("secret"));
        assert!(!raw.contains("prompt text"));
        let got = load_from(&path).point.unwrap();
        assert_eq!(got.storage, point(1).storage);
    }

    #[test]
    fn many_sessions_round_trip() {
        let mut p = point(1);
        for i in 0..500 {
            p.awake_session_db_ids.push(format!("db-{i}"));
            p.storage
                .insert(format!("promptops_layout_db-{i}"), "code".into());
            p.storage.insert(
                format!("promptops_agent_order_v1_db-{i}"),
                "[\"dev|a\",\"qa|b\"]".into(),
            );
        }
        let path = test_dir("uir-many").join("ui-restore.json");
        save_to(&path, p.clone(), "2.2.11").unwrap();
        let got = load_from(&path).point.unwrap();
        assert!(same_state(&got, &p));
        // 3 base keys + 2 per session; `promptops_layout_db-7` was already there.
        assert_eq!(got.storage.len(), 1002);
    }

    #[cfg(unix)]
    #[test]
    fn file_and_backup_are_private() {
        use std::os::unix::fs::PermissionsExt;
        let path = test_dir("uir-mode").join("ui-restore.json");
        save_to(&path, point(1), "2.2.11").unwrap();
        save_to(&path, point(2), "2.2.11").unwrap();
        for p in [path.clone(), bak_path(&path)] {
            assert_eq!(
                std::fs::metadata(&p).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }
    }

    #[test]
    fn init_script_is_one_assignment() {
        let s = serde_json::to_string(&Loaded::of("ok", Some(point(1)), None)).unwrap();
        assert!(s.contains("\"status\":\"ok\""));
        assert!(s.contains("\"activeSession\""));
    }
}
