//! Agents — the main session is no longer a category.
//!
//! From the first spawn the session PTY is an agent like the others: the "lead".
//! This module keeps the metadata that makes that true at runtime, without
//! touching the stored session (the `sessions` record stays container + identity of the
//! original lead):
//!
//! - `lead_closed`: the user closed the session PTY. Sub-agents stay
//!   alive, the session stays active (no standby_at), the wake does NOT
//!   respawn it. It is reopened only explicitly (`agents_reopen_lead`), with the
//!   provider resume of the normal wake.
//! - `lead_id`: lead preference (None = session PTY). The EFFECTIVE lead
//!   is resolved by the renderer on the live roster: if the preference no longer exists,
//!   lead = first remaining pane ("the last one left becomes the main").
//! - `order`: pane order (reserved, not used by the UI yet).
//!
//! Key = stored dbId when known (stable across runs: on restart the local id
//! changes), otherwise the local id. Persisted in `agents-meta.json` inside
//! `hook_data_dir()`.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, OnceLock};

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::Emitter;

use crate::commands::session::{SessionManager, SessionSummary};

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentsMeta {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lead_id: Option<String>,
    /// Stable identity (`role|title`) of the chosen lead. A sub-agent's id
    /// changes on every respawn (restart, wake from standby): without this the
    /// lead preference was lost and fell back to the first pane.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lead_key: Option<String>,
    #[serde(default)]
    pub order: Vec<String>,
    #[serde(default)]
    pub lead_closed: bool,
}

fn meta_path() -> PathBuf {
    crate::commands::hook::hook_data_dir().join("agents-meta.json")
}

fn load_from_disk() -> HashMap<String, AgentsMeta> {
    std::fs::read_to_string(meta_path())
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

fn store() -> &'static Mutex<HashMap<String, AgentsMeta>> {
    static STORE: OnceLock<Mutex<HashMap<String, AgentsMeta>>> = OnceLock::new();
    STORE.get_or_init(|| Mutex::new(load_from_disk()))
}

fn persist(map: &HashMap<String, AgentsMeta>) {
    let path = meta_path();
    if let Some(dir) = path.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    let Ok(json) = serde_json::to_string_pretty(map) else {
        return;
    };
    // Atomic and synced write: never a half-written file in case of a crash.
    // The temporary file is unique per process (two app builds can share the
    // folder).
    let _ = crate::commands::atomic_file::write(&path, json.as_bytes(), false);
}

/// Meta keys of a session: (resolved local id, dbId if known). The canonical
/// key is the dbId (stable across runs); the local id is used only until the
/// dbId exists.
fn meta_keys(manager: &SessionManager, session_id: &str) -> (String, Option<String>) {
    let local = manager
        .resolve_local_id(session_id)
        .unwrap_or_else(|| session_id.to_string());
    let db = manager.db_id_of(&local);
    (local, db)
}

/// A meta written when the dbId was not known yet lives under the local id,
/// which changes on restart: without migration the "lead closed" was lost and the
/// main reappeared. As soon as the dbId is known we move it under the dbId.
fn migrate_local_key(map: &mut HashMap<String, AgentsMeta>, local: &str, db: Option<&str>) -> bool {
    let Some(db) = db else { return false };
    if local == db || !map.contains_key(local) {
        return false;
    }
    let from_local = map.remove(local).unwrap_or_default();
    map.entry(db.to_string()).or_insert(from_local);
    true
}

pub fn meta_for(manager: &SessionManager, session_id: &str) -> AgentsMeta {
    let (local, db) = meta_keys(manager, session_id);
    let mut map = store().lock();
    *map = load_from_disk(); // small file, shared between instances: disk = truth
    if migrate_local_key(&mut map, &local, db.as_deref()) {
        persist(&map);
    }
    let mut meta = db
        .as_deref()
        .and_then(|k| map.get(k))
        .or_else(|| map.get(&local))
        .cloned()
        .unwrap_or_default();
    // Belt and braces: a "lead closed" recorded under ANY key of the
    // session (local, dbId, id passed by the renderer) wins. Better a
    // lead that stays closed than a main that reappears on its own.
    if !meta.lead_closed {
        meta.lead_closed = [Some(local.as_str()), db.as_deref(), Some(session_id)]
            .into_iter()
            .flatten()
            .any(|k| map.get(k).is_some_and(|m| m.lead_closed));
    }
    meta
}

/// Called as soon as the local store assigns the dbId to a session created in this
/// run: immediately moves the meta from the local id (which changes on restart) to the dbId.
/// Without it, a lead closed before the sync was lost on restart and the main
/// reappeared.
pub fn adopt_db_id(local: &str, db: &str) {
    let mut map = store().lock();
    *map = load_from_disk();
    if migrate_local_key(&mut map, local, Some(db)) {
        persist(&map);
    }
}

/// Read by the wake (session.rs) and by the restore stash poll (subagent.rs).
pub fn is_lead_closed(manager: &SessionManager, session_id: &str) -> bool {
    meta_for(manager, session_id).lead_closed
}

fn update<F: FnOnce(&mut AgentsMeta)>(
    manager: &SessionManager,
    session_id: &str,
    f: F,
) -> AgentsMeta {
    let (local, db) = meta_keys(manager, session_id);
    let mut map = store().lock();
    // The file is shared between instances (installed app + dev build): start again from
    // disk before writing, or one instance's stale map would wipe out
    // the closures made by the other.
    *map = load_from_disk();
    migrate_local_key(&mut map, &local, db.as_deref());
    let entry = map.entry(db.unwrap_or(local)).or_default();
    f(entry);
    let out = entry.clone();
    persist(&map);
    out
}

fn emit_changed(app: &tauri::AppHandle, session_id: &str, meta: &AgentsMeta) {
    let _ = app.emit(
        "agents:changed",
        serde_json::json!({ "sessionId": session_id, "meta": meta }),
    );
}

#[tauri::command]
pub fn agents_meta_get(
    manager: tauri::State<'_, Arc<SessionManager>>,
    session_id: String,
) -> AgentsMeta {
    meta_for(&manager, &session_id)
}

#[tauri::command]
pub fn agents_set_lead(
    app: tauri::AppHandle,
    manager: tauri::State<'_, Arc<SessionManager>>,
    session_id: String,
    lead_id: Option<String>,
    lead_key: Option<String>,
) -> AgentsMeta {
    let meta = update(&manager, &session_id, |m| {
        // With no chosen lead, no identity is left dangling.
        m.lead_key = lead_id.as_ref().and(lead_key);
        m.lead_id = lead_id;
    });
    emit_changed(&app, &session_id, &meta);
    meta
}

#[tauri::command]
pub fn agents_set_order(
    app: tauri::AppHandle,
    manager: tauri::State<'_, Arc<SessionManager>>,
    session_id: String,
    order: Vec<String>,
) -> AgentsMeta {
    let meta = update(&manager, &session_id, |m| m.order = order);
    emit_changed(&app, &session_id, &meta);
    meta
}

/// Closes the session PTY (the lead) leaving the sub-agents alive. The flag must
/// be written BEFORE the kill: if a concurrent wake arrived in between it must not
/// respawn the PTY that was just closed.
#[tauri::command]
pub async fn agents_close_lead(
    app: tauri::AppHandle,
    manager: tauri::State<'_, Arc<SessionManager>>,
    session_id: String,
) -> Result<AgentsMeta, String> {
    let mgr = manager.inner().clone();
    let meta = update(&mgr, &session_id, |m| m.lead_closed = true);
    let app2 = app.clone();
    let sid = session_id.clone();
    // spawn_blocking: killing the child may wait (same as standby).
    tauri::async_runtime::spawn_blocking(move || mgr.close_own_pty(&app2, &sid))
        .await
        .map_err(|e| e.to_string())?;
    emit_changed(&app, &session_id, &meta);
    Ok(meta)
}

/// Reopens the lead: revokes the flag and respawns the session PTY reusing the
/// wake (provider check + conversation resume). The only way back —
/// no automation reopens a closed lead.
#[tauri::command]
pub async fn agents_reopen_lead(
    app: tauri::AppHandle,
    manager: tauri::State<'_, Arc<SessionManager>>,
    session_id: String,
    on_output: Channel<InvokeResponseBody>,
    cols: Option<u16>,
    rows: Option<u16>,
) -> Result<Option<SessionSummary>, String> {
    let mgr = manager.inner().clone();
    lifecycle_note(
        "reopen_lead.start",
        &format!(
            "session={session_id} known={} standby={:?} pty={:?}",
            mgr.resolve_local_id(&session_id).is_some(),
            mgr.standby_of(&session_id),
            mgr.session_pty_live(&session_id),
        ),
    );
    let meta = update(&mgr, &session_id, |m| m.lead_closed = false);
    emit_changed(&app, &session_id, &meta);
    let app2 = app.clone();
    let sid = session_id.clone();
    let mgr2 = mgr.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        mgr2.mark_for_respawn(&sid);
        crate::commands::session::wake_session_impl(&app2, &mgr2, &sid, on_output, cols, rows)
    })
    .await
    .map_err(|e| e.to_string())?;

    // Check: the lead is "open" only if the session PTY really exists.
    // Without it, a no-op wake (session not yet known to Rust, not parked)
    // or a failed spawn left the flag open on a PTY that does not exist:
    // black terminal until a session switch redid the wake.
    let pty = mgr.session_pty_live(&session_id);
    let failure = match (&result, pty) {
        (_, Some(true)) => None,
        (Err(e), _) => Some(format!("spawn_error: {e}")),
        (Ok(None), _) => Some("session_not_found".to_string()),
        (Ok(Some(_)), None) => Some("session_not_found".to_string()),
        (Ok(Some(_)), Some(false)) => Some("no_pty_after_wake".to_string()),
    };
    match failure {
        None => {
            lifecycle_note("reopen_lead.ok", &format!("session={session_id}"));
            result
        }
        Some(reason) => {
            lifecycle_note(
                "reopen_lead.failed",
                &format!("session={session_id} reason={reason}"),
            );
            let meta = update(&mgr, &session_id, |m| m.lead_closed = true);
            emit_changed(&app, &session_id, &meta);
            Err(format!("lead_reopen_failed: {reason}"))
        }
    }
}

/// Self-repair of the OPEN session: awake, lead not closed, but without a
/// PTY (e.g. after a machine restart with a failed Reopen). Landing and
/// Cmd+R never wake anything, so a black terminal stayed until a session
/// switch redid the wake. Here the same wake is redone (resume included)
/// ONLY if `lead_respawn_check` allows it; otherwise no-op.
/// Ok(true) = PTY born now.
#[tauri::command]
pub async fn agents_ensure_lead(
    app: tauri::AppHandle,
    manager: tauri::State<'_, Arc<SessionManager>>,
    session_id: String,
    on_output: Channel<InvokeResponseBody>,
    cols: Option<u16>,
    rows: Option<u16>,
) -> Result<bool, String> {
    let mgr = manager.inner().clone();
    if is_lead_closed(&mgr, &session_id) {
        return Ok(false);
    }
    if let Err(reason) = mgr.lead_respawn_check(&session_id) {
        // The normal case (live PTY, paused session) is not logged.
        if !matches!(reason, "pty_live" | "parked") {
            lifecycle_note(
                "ensure_lead.skip",
                &format!("session={session_id} reason={reason}"),
            );
        }
        return Ok(false);
    }
    lifecycle_note("ensure_lead.respawn", &format!("session={session_id}"));
    let sid = session_id.clone();
    let mgr2 = mgr.clone();
    let app2 = app.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        // Re-check on the same thread: between the check and here a concurrent
        // wake may already have respawned (mark_for_respawn is a no-op if the
        // PTY exists, and so is wake_session_impl if standby_at was already taken).
        if mgr2.lead_respawn_check(&sid).is_err() {
            return Ok(None);
        }
        mgr2.mark_for_respawn(&sid);
        crate::commands::session::wake_session_impl(&app2, &mgr2, &sid, on_output, cols, rows)
    })
    .await
    .map_err(|e| e.to_string())?;
    let live = mgr.session_pty_live(&session_id) == Some(true);
    match &result {
        Ok(Some(s)) if live && s.respawned != Some(false) => {
            lifecycle_note("ensure_lead.ok", &format!("session={session_id}"));
            Ok(true)
        }
        Err(e) => {
            lifecycle_note(
                "ensure_lead.failed",
                &format!("session={session_id} err={e}"),
            );
            Err(e.clone())
        }
        _ => Ok(false),
    }
}

/// Local lifecycle log (codes and ids only, never content): the stderr
/// logs of the installed app go nowhere, and boot/wake bugs do not
/// reproduce in hot reload. 512 KB cap, one rotation.
pub(crate) fn lifecycle_note(event: &str, detail: &str) {
    use std::io::Write;
    let path = crate::commands::hook::hook_data_dir().join("lifecycle.log");
    if std::fs::metadata(&path)
        .map(|m| m.len() > 512 * 1024)
        .unwrap_or(false)
    {
        let _ = std::fs::rename(&path, path.with_extension("log.1"));
    }
    let ts = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    if let Ok(mut f) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
    {
        let _ = writeln!(f, "{ts} {event} {detail}");
    }
}

/// Self-healing kill-switch: if the webapp starts with the agents model OFF
/// (`promptops_agents_v2=off`) it revokes every `lead_closed`, so the classic
/// flow sees all the mains again on the next wake (respawn + resume) instead
/// of a black terminal on a session whose PTY was killed.
#[tauri::command]
pub fn agents_clear_lead_closed_all() -> usize {
    let mut map = store().lock();
    *map = load_from_disk();
    let mut n = 0usize;
    for meta in map.values_mut() {
        if meta.lead_closed {
            meta.lead_closed = false;
            n += 1;
        }
    }
    if n > 0 {
        persist(&map);
    }
    n
}
