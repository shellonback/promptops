//! Browser agent — mirror of the REAL Chrome inside the app ("Browser" page).
//!
//! Chrome runs with `--remote-debugging-port` (dedicated profile: since Chrome 136
//! the default profile rejects remote debugging). The right panel
//! of the Browser page is a CDP screencast (`Page.startScreencast`) of the
//! chosen tab: JPEG frames arrive on the Channel, mouse/keyboard/URL go
//! back as CDP commands (`Input.*`, `Page.navigate`…). The provider
//! (Claude Code / Codex) works on the same tab through its Chrome
//! extension, so the user sees in the app exactly what the agent is doing.

use futures_util::{SinkExt, StreamExt};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use tauri::ipc::Channel;
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::Message;
use uuid::Uuid;

pub const DEFAULT_PORT: u16 = 9222;

// ─────────────────────────────────────────────────────────────────────────
// State
// ─────────────────────────────────────────────────────────────────────────

struct Mirror {
    tx: mpsc::UnboundedSender<String>,
    task: tokio::task::JoinHandle<()>,
}

#[derive(Default)]
pub struct BrowserMirrorManager {
    mirrors: Mutex<HashMap<String, Mirror>>,
    /// "Window" mirror (My Chrome mode): stop flag for the capture loop.
    window_mirrors: Mutex<HashMap<String, Arc<std::sync::atomic::AtomicBool>>>,
}

impl BrowserMirrorManager {
    pub fn new() -> Self {
        Self::default()
    }
}

// ─────────────────────────────────────────────────────────────────────────
// DTO
// ─────────────────────────────────────────────────────────────────────────

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChromeTarget {
    pub id: String,
    pub title: String,
    pub url: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub web_socket_debugger_url: Option<String>,
    /// PromptOps session that owns the tab (`None` = nobody's).
    #[serde(default)]
    pub session_id: Option<String>,
}

// ── Tabs per session ─────────────────────────────────────────────────
// There is a single Chrome, but each session sees and drives only its own tabs: this
// remembers who opened what (on disk: Chrome survives an app restart).

fn tab_owners() -> &'static Mutex<HashMap<String, String>> {
    static OWNERS: std::sync::OnceLock<Mutex<HashMap<String, String>>> = std::sync::OnceLock::new();
    OWNERS.get_or_init(|| {
        let saved = std::fs::read_to_string(tab_owners_file())
            .ok()
            .and_then(|raw| serde_json::from_str(&raw).ok());
        Mutex::new(saved.unwrap_or_default())
    })
}

fn tab_owners_file() -> PathBuf {
    home_dir().join(".promptops").join("browser-tabs.json")
}

fn save_tab_owners(owners: &HashMap<String, String>) {
    let file = tab_owners_file();
    if let Some(dir) = file.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    let _ = std::fs::write(file, serde_json::to_string(owners).unwrap_or_default());
}

/// Assigns the tab to the session (empty string = no assignment).
pub fn claim_tab(target_id: &str, session_id: &str) {
    if session_id.is_empty() || target_id.is_empty() {
        return;
    }
    let mut owners = tab_owners().lock();
    if owners
        .insert(target_id.to_string(), session_id.to_string())
        .as_deref()
        != Some(session_id)
    {
        save_tab_owners(&owners);
    }
}

/// Writes the owner on every tab; tabs opened by a page (popup,
/// `target=_blank`) inherit that of the tab that opened them.
async fn assign_owners(port: u16, targets: &mut [ChromeTarget]) {
    let known = |targets: &mut [ChromeTarget]| {
        let owners = tab_owners().lock();
        for t in targets.iter_mut() {
            t.session_id = owners.get(&t.id).cloned();
        }
    };
    known(targets);
    if targets.iter().any(|t| t.session_id.is_none())
        && targets.iter().any(|t| t.session_id.is_some())
    {
        if let Some(mut cdp) = QuietCdp::browser(port).await {
            if let Some(res) = cdp.call("Target.getTargets", json!({})).await {
                let mut owners = tab_owners().lock();
                let mut changed = false;
                for info in res["targetInfos"].as_array().into_iter().flatten() {
                    let (Some(id), Some(opener)) =
                        (info["targetId"].as_str(), info["openerId"].as_str())
                    else {
                        continue;
                    };
                    if owners.contains_key(id) {
                        continue;
                    }
                    if let Some(owner) = owners.get(opener).cloned() {
                        owners.insert(id.to_string(), owner);
                        changed = true;
                    }
                }
                if changed {
                    save_tab_owners(&owners);
                }
            }
        }
        known(targets);
    }
    // Closed tabs leave the registry.
    let mut owners = tab_owners().lock();
    let before = owners.len();
    owners.retain(|id, _| targets.iter().any(|t| &t.id == id));
    if owners.len() != before {
        save_tab_owners(&owners);
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChromeStatus {
    pub reachable: bool,
    pub port: u16,
    pub browser: Option<String>,
    pub targets: Vec<ChromeTarget>,
    pub error: Option<String>,
    /// Chrome binary found on the system.
    pub chrome_installed: bool,
    /// A Chrome process is running (even without a debug port).
    pub chrome_running: bool,
    /// Why it is NOT reachable, in words (null when reachable).
    pub reason: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
// The fields go in camelCase as the web app reads them (`deviceWidth`…): without it, the pane
// does not know the page size and discards every click.
#[serde(
    tag = "kind",
    rename_all = "lowercase",
    rename_all_fields = "camelCase"
)]
pub enum MirrorEvent {
    /// Base64 JPEG frame + CSS viewport geometry (Input.* coordinates).
    Frame {
        data: String,
        device_width: f64,
        device_height: f64,
        page_scale: f64,
        scroll_x: f64,
        scroll_y: f64,
    },
    /// Main frame navigation (address bar URL).
    Nav { url: String },
    /// The main frame started / finished loading (progress bar).
    Loading { loading: bool },
    /// Reply to a command sent with `browser_mirror_send` (same id).
    Result { id: u64, result: Value },
    /// Window mirror status (no Chrome window, missing permission…).
    Status { message: String, permission: bool },
    /// Socket closed / target gone.
    Closed { reason: String },
}

// ─────────────────────────────────────────────────────────────────────────
// Chrome: status + launch
// ─────────────────────────────────────────────────────────────────────────

fn devtools_base(port: u16) -> String {
    format!("http://127.0.0.1:{port}")
}

/// browser_chrome_status — `GET /json/list` + `/json/version` on the DevTools
/// endpoint. `reachable=false` = Chrome not listening on the port.
#[tauri::command]
pub async fn browser_chrome_status(port: Option<u16>) -> Result<ChromeStatus, String> {
    let port = port.unwrap_or(DEFAULT_PORT);
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_millis(1500))
        .build()
        .map_err(|e| e.to_string())?;
    let base = devtools_base(port);
    let list = client.get(format!("{base}/json/list")).send().await;
    let list = match list {
        Ok(r) => r,
        Err(e) => {
            let chrome_installed = chrome_binary().is_some();
            let chrome_running = chrome_process_running();
            let reason = if !chrome_installed {
                "Google Chrome is not installed (no binary found). Install Chrome, then launch the agent profile from here.".to_string()
            } else if chrome_running {
                format!("Chrome is running, but without remote debugging on port {port}. Chrome ≥ 136 ignores --remote-debugging-port on the default profile, so launch the dedicated agent profile from here (it runs side by side with your normal Chrome).")
            } else {
                format!("Chrome is not running: nothing listens on port {port}. Launch the agent profile from here.")
            };
            return Ok(ChromeStatus {
                reachable: false,
                port,
                browser: None,
                targets: Vec::new(),
                error: Some(e.to_string()),
                chrome_installed,
                chrome_running,
                reason: Some(reason),
            });
        }
    };
    let targets: Vec<ChromeTarget> = list.json().await.map_err(|e| e.to_string())?;
    let mut targets: Vec<ChromeTarget> = targets.into_iter().filter(|t| t.kind == "page").collect();
    assign_owners(port, &mut targets).await;
    let browser = match client.get(format!("{base}/json/version")).send().await {
        Ok(r) => r.json::<Value>().await.ok().and_then(|v| {
            v.get("Browser")
                .and_then(|b| b.as_str())
                .map(|s| s.to_string())
        }),
        Err(_) => None,
    };
    Ok(ChromeStatus {
        reachable: true,
        port,
        browser,
        targets,
        error: None,
        chrome_installed: true,
        chrome_running: true,
        reason: None,
    })
}

/// A live Chrome/Chromium process (sysinfo), excluding our own binary.
fn chrome_process_running() -> bool {
    use sysinfo::System;
    let Ok(sys) = System::new_all() else {
        return false;
    };
    sys.processes().values().any(|p| {
        let n = p.name().to_string_lossy().to_lowercase();
        (n.contains("google chrome")
            || n == "chrome"
            || n == "chrome.exe"
            || n.starts_with("chromium"))
            && !n.contains("crashpad")
            && !n.contains("helper")
    })
}

/// Chrome binary per platform (first one that exists).
fn chrome_binary() -> Option<PathBuf> {
    let candidates: Vec<PathBuf> = if cfg!(target_os = "macos") {
        vec![
            PathBuf::from("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"),
            PathBuf::from(
                "/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary",
            ),
            PathBuf::from("/Applications/Chromium.app/Contents/MacOS/Chromium"),
        ]
    } else if cfg!(target_os = "windows") {
        let mut v = Vec::new();
        for base in ["PROGRAMFILES", "PROGRAMFILES(X86)", "LOCALAPPDATA"] {
            if let Ok(dir) = std::env::var(base) {
                v.push(PathBuf::from(&dir).join("Google/Chrome/Application/chrome.exe"));
            }
        }
        v
    } else {
        [
            "google-chrome",
            "google-chrome-stable",
            "chromium",
            "chromium-browser",
        ]
        .iter()
        .filter_map(|name| which_on_path(name))
        .collect()
    };
    candidates.into_iter().find(|p| p.exists())
}

/// Copy of Chrome the agent browser starts from. With the same bundle macOS
/// considers Chrome "already open": clicking its icon brings the agent browser
/// back to the front instead of opening the user's Chrome with their profiles.
/// From another path the two instances are distinct. The copy is an APFS clone
/// (no extra space), stays signed by Google and is redone when Chrome updates.
/// `None` = the copy failed: the original Chrome is used.
#[cfg(target_os = "macos")]
fn agent_chrome_copy(root: &std::path::Path, binary: &std::path::Path) -> Option<PathBuf> {
    use std::process::Command;
    // `…/Google Chrome.app/Contents/MacOS/Google Chrome` → the bundle.
    let bundle = binary.ancestors().nth(3)?;
    let out = Command::new("/usr/bin/plutil")
        .args(["-extract", "CFBundleShortVersionString", "raw", "-o", "-"])
        .arg(bundle.join("Contents/Info.plist"))
        .output()
        .ok()?;
    let version = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if !out.status.success()
        || version.is_empty()
        || !version.chars().all(|c| c.is_ascii_digit() || c == '.')
    {
        return None;
    }
    let copies = root.join("chrome-agent-app");
    let dir = copies.join(&version);
    let copied = dir
        .join(bundle.file_name()?)
        .join(binary.strip_prefix(bundle).ok()?);
    if copied.is_file() {
        return Some(copied);
    }
    // Copy into a temporary folder: an interrupted copy is never used.
    let tmp = copies.join(format!("tmp-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&tmp);
    std::fs::create_dir_all(&tmp).ok()?;
    let done = Command::new("/bin/cp")
        .arg("-cR")
        .arg(bundle)
        .arg(&tmp)
        .status()
        .is_ok_and(|st| st.success());
    if !done || std::fs::rename(&tmp, &dir).is_err() {
        let _ = std::fs::remove_dir_all(&tmp);
        return copied.is_file().then_some(copied);
    }
    // Drop the copies of earlier versions.
    for old in std::fs::read_dir(&copies).into_iter().flatten().flatten() {
        if old.path() != dir {
            let _ = std::fs::remove_dir_all(old.path());
        }
    }
    Some(copied)
}

fn which_on_path(name: &str) -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;
    std::env::split_paths(&path)
        .map(|d| d.join(name))
        .find(|p| p.is_file())
}

/// Chrome profile dedicated to the agent (Chrome ≥136 rejects remote
/// debugging on the default profile). The provider's extension must be installed
/// ONCE in this profile.
fn agent_profile_dir(app: &tauri::AppHandle) -> PathBuf {
    profile_dir_for(app, &active_profile_id(app))
}

// ─────────────────────────────────────────────────────────────────────────
// Browser profiles: the agent's clean one + copies of the user's Chrome
// profiles (cookies only). Each profile is its own user-data-dir: a single
// agent Chrome at a time, switching profile restarts it.
// ─────────────────────────────────────────────────────────────────────────

const AGENT_PROFILE_ID: &str = "agent";
const ACTIVE_PROFILE_FILE: &str = "browser-profile.json";
const PROFILE_META_FILE: &str = "promptops-profile.json";

fn browser_data_root(app: &tauri::AppHandle) -> PathBuf {
    use tauri::Manager;
    app.path()
        .app_data_dir()
        .unwrap_or_else(|_| std::env::temp_dir().join(crate::APP_DIR_NAME))
}

/// Id of an imported profile: `chrome-<source folder with dashes>`.
fn safe_profile_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 64 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
}

fn profile_dir_for(app: &tauri::AppHandle, id: &str) -> PathBuf {
    let base = browser_data_root(app);
    if id == AGENT_PROFILE_ID || !safe_profile_id(id) {
        base.join("chrome-agent-profile")
    } else {
        base.join("chrome-profiles").join(id)
    }
}

fn active_profile_id(app: &tauri::AppHandle) -> String {
    let id = std::fs::read_to_string(browser_data_root(app).join(ACTIVE_PROFILE_FILE))
        .ok()
        .and_then(|t| serde_json::from_str::<Value>(&t).ok())
        .and_then(|v| v["active"].as_str().map(str::to_string))
        .unwrap_or_default();
    if safe_profile_id(&id) && id != AGENT_PROFILE_ID && profile_dir_for(app, &id).is_dir() {
        id
    } else {
        AGENT_PROFILE_ID.to_string()
    }
}

fn set_active_profile(app: &tauri::AppHandle, id: &str) -> Result<(), String> {
    let root = browser_data_root(app);
    std::fs::create_dir_all(&root).map_err(|e| e.to_string())?;
    std::fs::write(
        root.join(ACTIVE_PROFILE_FILE),
        json!({ "active": id }).to_string(),
    )
    .map_err(|e| e.to_string())
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserProfile {
    pub id: String,
    pub name: String,
    pub imported: bool,
    /// Folder of the Chrome profile the cookies come from.
    pub source: Option<String>,
    /// Last cookie copy (Unix seconds).
    pub imported_at: Option<u64>,
    /// Cookies accepted by the browser at the last copy.
    pub cookies: Option<u64>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChromeSourceProfile {
    pub dir: String,
    pub name: String,
    pub email: String,
    pub last_used: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserProfiles {
    pub active: String,
    pub profiles: Vec<BrowserProfile>,
    pub chrome: Vec<ChromeSourceProfile>,
}

/// Profiles of the user's Chrome (name and email from `Local State`, no profile data).
fn chrome_source_profiles() -> Vec<ChromeSourceProfile> {
    let root = chrome_user_data_dir();
    let local_state: Value = std::fs::read_to_string(root.join("Local State"))
        .ok()
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or(Value::Null);
    let last_used = local_state["profile"]["last_used"]
        .as_str()
        .unwrap_or("Default")
        .to_string();
    let mut out = Vec::new();
    let Ok(entries) = std::fs::read_dir(&root) else {
        return out;
    };
    for e in entries.flatten() {
        let dir = e.file_name().to_string_lossy().into_owned();
        if !(dir == "Default" || dir.starts_with("Profile ")) || !e.path().is_dir() {
            continue;
        }
        let info = &local_state["profile"]["info_cache"][&dir];
        out.push(ChromeSourceProfile {
            name: info["name"].as_str().unwrap_or(&dir).to_string(),
            email: info["user_name"].as_str().unwrap_or("").to_string(),
            last_used: dir == last_used,
            dir,
        });
    }
    out.sort_by(|a, b| b.last_used.cmp(&a.last_used).then(a.dir.cmp(&b.dir)));
    out
}

fn list_profiles(app: &tauri::AppHandle) -> BrowserProfiles {
    let mut profiles = vec![BrowserProfile {
        id: AGENT_PROFILE_ID.into(),
        name: "Agent".into(),
        imported: false,
        source: None,
        imported_at: None,
        cookies: None,
    }];
    if let Ok(entries) = std::fs::read_dir(browser_data_root(app).join("chrome-profiles")) {
        for e in entries.flatten() {
            let id = e.file_name().to_string_lossy().into_owned();
            if !safe_profile_id(&id) || !e.path().is_dir() {
                continue;
            }
            let meta: Value = std::fs::read_to_string(e.path().join(PROFILE_META_FILE))
                .ok()
                .and_then(|t| serde_json::from_str(&t).ok())
                .unwrap_or(Value::Null);
            profiles.push(BrowserProfile {
                name: meta["name"].as_str().unwrap_or(&id).to_string(),
                imported: true,
                source: meta["source"].as_str().map(str::to_string),
                imported_at: meta["importedAt"].as_u64(),
                cookies: meta["cookies"].as_u64(),
                id,
            });
        }
    }
    profiles[1..].sort_by(|a, b| a.name.cmp(&b.name));
    BrowserProfiles {
        active: active_profile_id(app),
        profiles,
        chrome: chrome_source_profiles(),
    }
}

/// Stops the Chrome of the active profile and waits for the port to be free.
async fn stop_agent_chrome(app: &tauri::AppHandle, port: u16) -> Result<(), String> {
    if browser_chrome_status(Some(port)).await?.reachable {
        kill_agent_chrome(&agent_profile_dir(app));
        for _ in 0..25 {
            tokio::time::sleep(std::time::Duration::from_millis(200)).await;
            if !browser_chrome_status(Some(port)).await?.reachable {
                return Ok(());
            }
        }
        return Err(format!(
            "the browser on port {port} did not stop: close it and retry"
        ));
    }
    Ok(())
}

#[tauri::command]
pub fn browser_profiles_list(app: tauri::AppHandle) -> BrowserProfiles {
    list_profiles(&app)
}

/// browser_profile_use — restarts the browser on another profile.
#[tauri::command]
pub async fn browser_profile_use(
    app: tauri::AppHandle,
    id: String,
    port: Option<u16>,
) -> Result<BrowserProfiles, String> {
    let port = port.unwrap_or(DEFAULT_PORT);
    if id != AGENT_PROFILE_ID && !(safe_profile_id(&id) && profile_dir_for(&app, &id).is_dir()) {
        return Err("unknown browser profile".into());
    }
    stop_agent_chrome(&app, port).await?;
    set_active_profile(&app, &id)?;
    browser_chrome_launch(
        app.clone(),
        Some("https://www.google.com".into()),
        Some(port),
        None,
    )
    .await?;
    Ok(list_profiles(&app))
}

/// browser_profile_import_cookies — creates (or updates) the PromptOps profile
/// that mirrors one of the user's Chrome profiles, activates it and hands it the
/// decrypted cookies and the site data (localStorage, IndexedDB). No passwords,
/// history or extensions.
#[tauri::command]
pub async fn browser_profile_import_cookies(
    app: tauri::AppHandle,
    source_dir: String,
    port: Option<u16>,
) -> Result<BrowserProfiles, String> {
    let port = port.unwrap_or(DEFAULT_PORT);
    let source = chrome_source_profiles()
        .into_iter()
        .find(|p| p.dir == source_dir)
        .ok_or_else(|| "Chrome profile not found".to_string())?;
    let id = format!("chrome-{}", source.dir.replace(' ', "-"));
    if !safe_profile_id(&id) {
        return Err("invalid Chrome profile".into());
    }
    // Cookies are read first: if the user denies the Keychain nothing changes.
    let keys = tokio::task::spawn_blocking(super::browser_cookies::system_keys)
        .await
        .map_err(|e| e.to_string())??;
    let read =
        super::browser_cookies::read_profile(&chrome_user_data_dir().join(&source.dir), &keys)
            .await?;
    if read.cookies.is_empty() {
        return Err(format!(
            "no cookie of this Chrome profile could be read ({} unreadable)",
            read.skipped
        ));
    }
    stop_agent_chrome(&app, port).await?;
    let dst_root = profile_dir_for(&app, &id);
    // The mirror profile may still be running if it was not the active one on the port.
    kill_agent_chrome(&dst_root);
    std::fs::create_dir_all(&dst_root).map_err(|e| e.to_string())?;
    // Many sites keep the login outside cookies (token in localStorage, Firebase in IndexedDB):
    // without this data the session does not carry over. It is not encrypted: copying it
    // while Chrome is stopped is enough.
    for store in ["Local Storage", "IndexedDB"] {
        let from = chrome_user_data_dir().join(&source.dir).join(store);
        if !from.is_dir() {
            continue;
        }
        let to = dst_root.join("Default").join(store);
        let _ = std::fs::remove_dir_all(&to);
        if let Err(e) = copy_dir_all(&from, &to) {
            eprintln!("[browser] {store} not copied: {e}");
        }
    }
    set_active_profile(&app, &id)?;
    browser_chrome_launch(
        app.clone(),
        Some("https://www.google.com".into()),
        Some(port),
        None,
    )
    .await?;
    let accepted = super::browser_ctl::set_cookies(read.cookies).await?;
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let name = if source.email.is_empty() {
        source.name.clone()
    } else {
        format!("{} ({})", source.name, source.email)
    };
    std::fs::write(
        dst_root.join(PROFILE_META_FILE),
        json!({ "name": name, "source": source.dir, "importedAt": now, "cookies": accepted, "skipped": read.skipped }).to_string(),
    )
    .map_err(|e| e.to_string())?;
    Ok(list_profiles(&app))
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChromeLaunchResult {
    pub binary: String,
    pub profile_dir: String,
    pub port: u16,
}

/// browser_chrome_launch — starts Chrome with the agent profile and remote
/// debugging on the port. Idempotent from the user's side: if Chrome is already listening,
/// it only opens a new tab.
#[tauri::command]
pub async fn browser_chrome_launch(
    app: tauri::AppHandle,
    url: Option<String>,
    port: Option<u16>,
    session_id: Option<String>,
) -> Result<ChromeLaunchResult, String> {
    let port = port.unwrap_or(DEFAULT_PORT);
    let url = url.unwrap_or_else(|| "about:blank".to_string());
    // The URL is the last argv entry: one starting with `-` would be a Chrome
    // switch (`--renderer-cmd-prefix=…` runs a program).
    if url.trim_start().starts_with('-') {
        return Err("Invalid URL".to_string());
    }
    if browser_chrome_status(Some(port)).await?.reachable {
        browser_chrome_open_tab(Some(url), Some(port), session_id).await?;
        return Ok(ChromeLaunchResult {
            binary: String::new(),
            profile_dir: agent_profile_dir(&app).to_string_lossy().into_owned(),
            port,
        });
    }
    let binary = chrome_binary().ok_or_else(|| {
        "Google Chrome not found — install Chrome or launch it manually with --remote-debugging-port".to_string()
    })?;
    #[cfg(target_os = "macos")]
    let binary = {
        let (root, original) = (browser_data_root(&app), binary.clone());
        tokio::task::spawn_blocking(move || agent_chrome_copy(&root, &original))
            .await
            .ok()
            .flatten()
            .unwrap_or(binary)
    };
    let profile = agent_profile_dir(&app);
    std::fs::create_dir_all(&profile).map_err(|e| e.to_string())?;
    let mut cmd = crate::commands::util_cmd::cmd(&binary);
    cmd.arg(format!("--remote-debugging-port={port}"))
        .arg(format!("--user-data-dir={}", profile.display()))
        .arg("--no-first-run")
        .arg("--no-default-browser-check")
        // No --remote-allow-origins: the mirror connects from Rust without an
        // Origin header, so web pages stay unable to open the DevTools socket.
        // No keep-awake flags (`--disable-backgrounding-occluded-windows` and
        // the like): they kept every tab painting nonstop with nobody watching.
        // Covered windows sleep; whoever watches or drives a tab keeps it awake
        // with `WAKE_METHOD` for as long as it stays attached.
        // End of switches: whatever follows is a URL, never an option.
        .arg("--")
        .arg(&url)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    // Chrome comes to the front by itself at launch: if the user was on PromptOps
    // we give the focus back as soon as the window is parked.
    let main_window = tauri::Manager::get_webview_window(&app, "main");
    let had_focus = main_window
        .as_ref()
        .and_then(|w| w.is_focused().ok())
        .unwrap_or(false);
    AGENT_LAUNCHED_AT.store(now_secs(), Ordering::Relaxed);
    cmd.spawn()
        .map_err(|e| format!("Cannot launch Chrome: {e}"))?;
    // Waits for the DevTools endpoint to respond (max ~8s).
    for _ in 0..40 {
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        let status = browser_chrome_status(Some(port)).await?;
        if status.reachable {
            // The tabs Chrome starts with belong to whoever launched it.
            for t in &status.targets {
                claim_tab(&t.id, session_id.as_deref().unwrap_or(""));
            }
            break;
        }
    }
    park_all_windows(port).await;
    if had_focus {
        if let Some(w) = main_window {
            let _ = w.set_focus();
        }
    }
    Ok(ChromeLaunchResult {
        binary: binary.to_string_lossy().into_owned(),
        profile_dir: profile.to_string_lossy().into_owned(),
        port,
    })
}

// ── Chrome out of sight ──────────────────────────────────────────────
// The mirror lives in the Browser tab: the real window must neither show up
// nor steal the focus. Hiding or minimizing it stops the screencast (page
// `hidden`, zero frames), so it stays a normal window but parked beyond the
// edge of the screen (Chrome leaves ~40 px of it visible) and never
// activated. The viewport is set by the mirror (Emulation.setDeviceMetricsOverride),
// so the window can be small.

/// Keeps the tab visible and painted even when its window is covered. It holds
/// while the CDP socket that asked for it is open: on detach the tab rests again.
pub(crate) const WAKE_METHOD: &str = "Emulation.setFocusEmulationEnabled";

const PARK_BOUNDS: (i64, i64, i64, i64) = (-30000, 200, 500, 375);
const QUIET_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(4);

struct QuietCdp {
    ws: tokio_tungstenite::WebSocketStream<
        tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
    >,
    next: u64,
}

impl QuietCdp {
    async fn connect(ws_url: &str) -> Option<Self> {
        let (ws, _) = tokio::time::timeout(QUIET_TIMEOUT, tokio_tungstenite::connect_async(ws_url))
            .await
            .ok()?
            .ok()?;
        Some(Self { ws, next: 1 })
    }

    /// Socket of the browser (not of a tab): `webSocketDebuggerUrl` from `/json/version`.
    async fn browser(port: u16) -> Option<Self> {
        let v: Value = reqwest::get(format!("{}/json/version", devtools_base(port)))
            .await
            .ok()?
            .json()
            .await
            .ok()?;
        Self::connect(v.get("webSocketDebuggerUrl")?.as_str()?).await
    }

    async fn call(&mut self, method: &str, params: Value) -> Option<Value> {
        let id = self.next;
        self.next += 1;
        self.ws
            .send(Message::Text(cdp_msg(id, method, params).into()))
            .await
            .ok()?;
        let deadline = tokio::time::Instant::now() + QUIET_TIMEOUT;
        loop {
            let msg = tokio::time::timeout_at(deadline, self.ws.next())
                .await
                .ok()??
                .ok()?;
            let Message::Text(text) = msg else { continue };
            let Ok(v) = serde_json::from_str::<Value>(&text) else {
                continue;
            };
            if v.get("id").and_then(Value::as_u64) != Some(id) {
                continue;
            }
            if v.get("error").is_some() {
                return None;
            }
            return Some(v.get("result").cloned().unwrap_or(Value::Null));
        }
    }

    async fn park(&mut self, target_id: &str) {
        let Some(win) = self
            .call(
                "Browser.getWindowForTarget",
                json!({ "targetId": target_id }),
            )
            .await
        else {
            return;
        };
        let Some(window_id) = win.get("windowId").and_then(Value::as_i64) else {
            return;
        };
        // A maximized or fullscreen window rejects position and size.
        if win["bounds"]["windowState"]
            .as_str()
            .is_some_and(|s| s != "normal")
        {
            let _ = self
                .call(
                    "Browser.setWindowBounds",
                    json!({ "windowId": window_id, "bounds": { "windowState": "normal" } }),
                )
                .await;
        }
        let (left, top, width, height) = PARK_BOUNDS;
        let _ = self
            .call("Browser.setWindowBounds", json!({ "windowId": window_id, "bounds": { "left": left, "top": top, "width": width, "height": height } }))
            .await;
    }
}

/// Moves every window of the agent Chrome off screen (after launch).
async fn park_all_windows(port: u16) {
    let Ok(status) = browser_chrome_status(Some(port)).await else {
        return;
    };
    let Some(mut cdp) = QuietCdp::browser(port).await else {
        return;
    };
    for t in status.targets.iter().filter(|t| t.kind == "page") {
        cdp.park(&t.id).await;
    }
}

/// New tab in its own window, created in the background and already parked:
/// it stays the active tab of its window (the screencast runs) without ever
/// bringing Chrome to the front. `None` = CDP not available, the fallback is used.
async fn open_tab_quiet(port: u16, url: &str) -> Option<ChromeTarget> {
    let mut cdp = QuietCdp::browser(port).await?;
    let created = cdp
        .call(
            "Target.createTarget",
            json!({ "url": url, "newWindow": true, "background": true }),
        )
        .await?;
    let target_id = created.get("targetId")?.as_str()?.to_string();
    cdp.park(&target_id).await;
    let list: Vec<ChromeTarget> = reqwest::get(format!("{}/json/list", devtools_base(port)))
        .await
        .ok()?
        .json()
        .await
        .ok()?;
    list.into_iter().find(|t| t.id == target_id)
}

async fn tab_is_visible(port: u16, target_id: &str) -> bool {
    let Some(mut cdp) =
        QuietCdp::connect(&format!("ws://127.0.0.1:{port}/devtools/page/{target_id}")).await
    else {
        return false;
    };
    // A resting tab wakes up by itself when someone attaches: it counts as
    // visible, activating it would bring Chrome to the front for nothing.
    if cdp
        .call(WAKE_METHOD, json!({ "enabled": true }))
        .await
        .is_none()
    {
        return false;
    }
    for _ in 0..5 {
        let state = cdp
            .call(
                "Runtime.evaluate",
                json!({ "expression": "document.visibilityState", "returnByValue": true }),
            )
            .await;
        if state.is_some_and(|v| v["result"]["value"].as_str() == Some("visible")) {
            return true;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    false
}

/// browser_chrome_open_tab — `PUT /json/new?url` (Chrome ≥ 100 requires PUT).
#[tauri::command]
pub async fn browser_chrome_open_tab(
    url: Option<String>,
    port: Option<u16>,
    session_id: Option<String>,
) -> Result<ChromeTarget, String> {
    let port = port.unwrap_or(DEFAULT_PORT);
    let url = url.unwrap_or_else(|| "about:blank".to_string());
    let session = session_id.unwrap_or_default();
    if let Some(mut target) = open_tab_quiet(port, &url).await {
        claim_tab(&target.id, &session);
        target.session_id = Some(session).filter(|s| !s.is_empty());
        return Ok(target);
    }
    // Fallback: classic HTTP endpoint (brings Chrome to the front).
    let client = reqwest::Client::new();
    let mut target: ChromeTarget = client
        .put(format!("{}/json/new?{}", devtools_base(port), url))
        .send()
        .await
        .map_err(|e| e.to_string())?
        .json()
        .await
        .map_err(|e| e.to_string())?;
    claim_tab(&target.id, &session);
    target.session_id = Some(session).filter(|s| !s.is_empty());
    Ok(target)
}

/// browser_chrome_adopt_tabs — nobody's tabs (opened before the registry
/// existed, or by a profile switch) go to the session that is watching them.
#[tauri::command]
pub async fn browser_chrome_adopt_tabs(
    session_id: String,
    port: Option<u16>,
) -> Result<usize, String> {
    let status = browser_chrome_status(Some(port.unwrap_or(DEFAULT_PORT))).await?;
    let orphans: Vec<&ChromeTarget> = status
        .targets
        .iter()
        .filter(|t| t.session_id.is_none())
        .collect();
    for t in &orphans {
        claim_tab(&t.id, &session_id);
    }
    Ok(orphans.len())
}

/// browser_chrome_close_tab — `GET /json/close/<id>`.
#[tauri::command]
pub async fn browser_chrome_close_tab(target_id: String, port: Option<u16>) -> Result<(), String> {
    let port = port.unwrap_or(DEFAULT_PORT);
    reqwest::get(format!("{}/json/close/{target_id}", devtools_base(port)))
        .await
        .map_err(|e| e.to_string())?;
    Ok(())
}

/// browser_chrome_release — the user closed the browser: Chrome must not
/// stay among the open programs with nobody watching it.
/// With `session_id` it closes the tabs of that session; Chrome stays alive only
/// if other sessions with the pane open (`keep`) still have tabs. Without
/// `session_id` it quits only if no tab is left. Returns `true` if it quit.
#[tauri::command]
pub async fn browser_chrome_release(
    app: tauri::AppHandle,
    session_id: Option<String>,
    keep: Option<Vec<String>>,
    port: Option<u16>,
) -> Result<bool, String> {
    let port = port.unwrap_or(DEFAULT_PORT);
    let status = browser_chrome_status(Some(port)).await?;
    if !status.reachable {
        return Ok(false);
    }
    let keep = keep.unwrap_or_default();
    let in_use = match &session_id {
        Some(sid) => status.targets.iter().any(|t| {
            t.session_id
                .as_ref()
                .is_some_and(|o| o != sid && keep.contains(o))
        }),
        None => !status.targets.is_empty(),
    };
    if in_use {
        if let Some(sid) = &session_id {
            for t in status
                .targets
                .iter()
                .filter(|t| t.session_id.as_ref() == Some(sid))
            {
                let _ = browser_chrome_close_tab(t.id.clone(), Some(port)).await;
            }
        }
        return Ok(false);
    }
    stop_agent_chrome(&app, port).await?;
    Ok(true)
}

/// browser_chrome_activate_tab — brings the tab to the front in the real Chrome.
#[tauri::command]
pub async fn browser_chrome_activate_tab(
    target_id: String,
    port: Option<u16>,
) -> Result<(), String> {
    let port = port.unwrap_or(DEFAULT_PORT);
    // Activating brings Chrome in front of everything: needed only if the tab is covered by
    // another one in the same window (the screencast of a hidden tab is stopped).
    if tab_is_visible(port, &target_id).await {
        return Ok(());
    }
    reqwest::get(format!("{}/json/activate/{target_id}", devtools_base(port)))
        .await
        .map_err(|e| e.to_string())?;
    Ok(())
}

// ─────────────────────────────────────────────────────────────────────────
// Mirror (screencast CDP)
// ─────────────────────────────────────────────────────────────────────────

/// Minimum distance between two mirror frames (~30 per second).
const MIRROR_FRAME_GAP: std::time::Duration = std::time::Duration::from_millis(33);

static NEXT_CMD_ID: AtomicU64 = AtomicU64::new(1);

fn cdp_msg(id: u64, method: &str, params: Value) -> String {
    json!({ "id": id, "method": method, "params": params }).to_string()
}

/// browser_mirror_start — opens the tab's WS and starts the screencast.
/// Returns the mirror id for `browser_mirror_send` / `browser_mirror_stop`.
#[tauri::command]
pub async fn browser_mirror_start(
    manager: tauri::State<'_, Arc<BrowserMirrorManager>>,
    ws_url: String,
    max_width: Option<u32>,
    max_height: Option<u32>,
    quality: Option<u32>,
    on_event: Channel<MirrorEvent>,
) -> Result<String, String> {
    // Only the local DevTools endpoint: the webview must not be able to point
    // the backend at an arbitrary socket.
    let parsed = reqwest::Url::parse(&ws_url).map_err(|_| "Invalid DevTools URL".to_string())?;
    let local = matches!(parsed.host_str(), Some("127.0.0.1" | "localhost" | "[::1]"));
    if parsed.scheme() != "ws" || !local || !parsed.path().starts_with("/devtools/") {
        return Err("Only the local Chrome DevTools socket can be mirrored".to_string());
    }
    let id = Uuid::new_v4().to_string();
    let (ws, _) = tokio_tungstenite::connect_async(ws_url.as_str())
        .await
        .map_err(|e| format!("CDP connect failed: {e}"))?;
    let (mut write, mut read) = ws.split();
    let (tx, mut rx) = mpsc::unbounded_channel::<String>();

    // Setup: awake tab + Page.enable + screencast.
    let setup = [
        cdp_msg(
            NEXT_CMD_ID.fetch_add(1, Ordering::Relaxed),
            WAKE_METHOD,
            json!({ "enabled": true }),
        ),
        cdp_msg(
            NEXT_CMD_ID.fetch_add(1, Ordering::Relaxed),
            "Page.enable",
            json!({}),
        ),
        cdp_msg(
            NEXT_CMD_ID.fetch_add(1, Ordering::Relaxed),
            "Page.startScreencast",
            json!({
                "format": "jpeg",
                "quality": quality.unwrap_or(65),
                "maxWidth": max_width.unwrap_or(1600),
                "maxHeight": max_height.unwrap_or(1200),
                "everyNthFrame": 1
            }),
        ),
    ];
    for m in setup {
        write
            .send(Message::Text(m.into()))
            .await
            .map_err(|e| e.to_string())?;
    }

    let task = tokio::spawn(async move {
        // Main frame id (from the first frameNavigated without a parent): iframe
        // loads do not turn the progress bar on.
        let mut main_frame: Option<String> = None;
        // Chrome sends the next frame only once the previous one is acknowledged:
        // delaying the ack caps the frame rate (otherwise it follows the display,
        // 90+ per second).
        let mut acks: std::collections::VecDeque<(tokio::time::Instant, String)> =
            Default::default();
        let mut next_ack = tokio::time::Instant::now();
        let reason = loop {
            let ack_at = acks.front().map_or(next_ack, |(at, _)| *at);
            tokio::select! {
                _ = tokio::time::sleep_until(ack_at), if !acks.is_empty() => {
                    if let Some((_, ack)) = acks.pop_front() {
                        if write.send(Message::Text(ack.into())).await.is_err() { break "ack failed".to_string(); }
                    }
                }
                out = rx.recv() => match out {
                    Some(text) => {
                        if write.send(Message::Text(text.into())).await.is_err() {
                            break "send failed".to_string();
                        }
                    }
                    None => break "stopped".to_string(),
                },
                incoming = read.next() => {
                    let msg = match incoming {
                        Some(Ok(Message::Text(t))) => t,
                        Some(Ok(Message::Close(_))) | None => break "socket closed".to_string(),
                        Some(Ok(_)) => continue,
                        Some(Err(e)) => break e.to_string(),
                    };
                    let v: Value = match serde_json::from_str(&msg) { Ok(v) => v, Err(_) => continue };
                    match v.get("method").and_then(|m| m.as_str()) {
                        Some("Page.screencastFrame") => {
                            let p = &v["params"];
                            let session_id = p["sessionId"].as_i64().unwrap_or(0);
                            let meta = &p["metadata"];
                            let ev = MirrorEvent::Frame {
                                data: p["data"].as_str().unwrap_or("").to_string(),
                                device_width: meta["deviceWidth"].as_f64().unwrap_or(0.0),
                                device_height: meta["deviceHeight"].as_f64().unwrap_or(0.0),
                                page_scale: meta["pageScaleFactor"].as_f64().unwrap_or(1.0),
                                scroll_x: meta["scrollOffsetX"].as_f64().unwrap_or(0.0),
                                scroll_y: meta["scrollOffsetY"].as_f64().unwrap_or(0.0),
                            };
                            if on_event.send(ev).is_err() { break "channel closed".to_string(); }
                            let ack = cdp_msg(
                                NEXT_CMD_ID.fetch_add(1, Ordering::Relaxed),
                                "Page.screencastFrameAck",
                                json!({ "sessionId": session_id }),
                            );
                            next_ack = tokio::time::Instant::now().max(next_ack + MIRROR_FRAME_GAP);
                            acks.push_back((next_ack, ack));
                        }
                        Some("Page.frameNavigated") => {
                            let f = &v["params"]["frame"];
                            if f.get("parentId").is_none() {
                                if let Some(fid) = f["id"].as_str() { main_frame = Some(fid.to_string()); }
                                if let Some(url) = f["url"].as_str() {
                                    let _ = on_event.send(MirrorEvent::Nav { url: url.to_string() });
                                }
                            }
                        }
                        Some(m @ ("Page.frameStartedLoading" | "Page.frameStoppedLoading")) => {
                            let fid = v["params"]["frameId"].as_str().unwrap_or("");
                            if main_frame.as_deref().is_none_or(|mf| mf == fid) {
                                let loading = m == "Page.frameStartedLoading";
                                let _ = on_event.send(MirrorEvent::Loading { loading });
                            }
                        }
                        Some("Page.navigatedWithinDocument") => {
                            if let Some(url) = v["params"]["url"].as_str() {
                                let _ = on_event.send(MirrorEvent::Nav { url: url.to_string() });
                            }
                        }
                        Some(_) => {}
                        None => {
                            // Reply to a command: forwarded to the renderer (id ≥ 1000 = user).
                            if let Some(id) = v.get("id").and_then(|i| i.as_u64()) {
                                if id >= 1000 {
                                    let result = v.get("result").cloned()
                                        .or_else(|| v.get("error").cloned())
                                        .unwrap_or(Value::Null);
                                    let _ = on_event.send(MirrorEvent::Result { id, result });
                                }
                            }
                        }
                    }
                }
            }
        };
        let _ = on_event.send(MirrorEvent::Closed { reason });
    });

    manager
        .mirrors
        .lock()
        .insert(id.clone(), Mirror { tx, task });
    Ok(id)
}

/// browser_mirror_send — passthrough CDP (Input.dispatchMouseEvent,
/// Input.dispatchKeyEvent, Page.navigate, Page.reload, Runtime.evaluate…).
/// Returns the command id: the reply arrives as `MirrorEvent::Result`.
#[tauri::command]
pub fn browser_mirror_send(
    manager: tauri::State<'_, Arc<BrowserMirrorManager>>,
    id: String,
    method: String,
    params: Option<Value>,
) -> Result<u64, String> {
    let mirrors = manager.mirrors.lock();
    let m = mirrors
        .get(&id)
        .ok_or_else(|| "mirror not found".to_string())?;
    // User ids ≥ 1000 so they don't collide with internal commands (setup/ack).
    let cmd_id = 1000 + NEXT_CMD_ID.fetch_add(1, Ordering::Relaxed);
    m.tx.send(cdp_msg(
        cmd_id,
        &method,
        params.unwrap_or_else(|| json!({})),
    ))
    .map_err(|_| "mirror closed".to_string())?;
    Ok(cmd_id)
}

/// browser_mirror_stop — closes the screencast and the socket.
#[tauri::command]
pub fn browser_mirror_stop(
    manager: tauri::State<'_, Arc<BrowserMirrorManager>>,
    id: String,
) -> Result<(), String> {
    if let Some(m) = manager.mirrors.lock().remove(&id) {
        let _ = m.tx.send(cdp_msg(
            NEXT_CMD_ID.fetch_add(1, Ordering::Relaxed),
            "Page.stopScreencast",
            json!({}),
        ));
        drop(m.tx);
        // The task exits on its own when rx closes; abort = safety net.
        // SYNCHRONOUS command (main thread, no tokio runtime in scope):
        // `tokio::spawn` here panics → app abort. We go through
        // Tauri's runtime, valid from any thread.
        let task = m.task;
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(500)).await;
            task.abort();
        });
    }
    Ok(())
}

// ─────────────────────────────────────────────────────────────────────────
// Provider integration: CLI + extension in the agent profile + MCP
// ─────────────────────────────────────────────────────────────────────────

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtensionInfo {
    pub id: String,
    pub name: String,
    pub version: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IntegrationProbe {
    pub provider: String,
    pub cli_installed: bool,
    pub cli_command: String,
    /// Provider extension found in the agent's Chrome profile.
    pub extension: Option<ExtensionInfo>,
    /// All extensions of the agent profile (for the guide).
    pub extensions: Vec<ExtensionInfo>,
    /// A browser MCP (chrome-devtools / playwright) is configured for the CLI.
    pub mcp_configured: bool,
    pub mcp_config_path: String,
    /// Bundled MCP config (Chrome DevTools MCP → agent Chrome) written for
    /// mirror mode; empty if not writable.
    pub bundled_mcp_path: String,
    pub profile_dir: String,
    /// Profiles of the user's NORMAL Chrome where the extension is already
    /// installed (explains "it works from the terminal") — importable into the agent profile.
    pub extension_elsewhere: Vec<ChromeProfileHit>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChromeProfileHit {
    /// Folder name (`Default`, `Profile 9`…).
    pub dir: String,
    /// Visible profile name (Local State info_cache).
    pub name: String,
    pub last_used: bool,
    pub extension: ExtensionInfo,
}

/// User data dir of the normal Chrome (per platform).
fn chrome_user_data_dir() -> PathBuf {
    if cfg!(target_os = "macos") {
        home_dir().join("Library/Application Support/Google/Chrome")
    } else if cfg!(target_os = "windows") {
        std::env::var_os("LOCALAPPDATA")
            .map(PathBuf::from)
            .unwrap_or_else(|| home_dir().join("AppData/Local"))
            .join("Google/Chrome/User Data")
    } else {
        home_dir().join(".config/google-chrome")
    }
}

/// Profiles of the normal Chrome that have an extension matching one of the keywords.
fn extension_in_user_profiles(keywords: &[&str]) -> Vec<ChromeProfileHit> {
    let root = chrome_user_data_dir();
    let local_state: Value = std::fs::read_to_string(root.join("Local State"))
        .ok()
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or(Value::Null);
    let last_used = local_state["profile"]["last_used"]
        .as_str()
        .unwrap_or("Default")
        .to_string();
    let mut out = Vec::new();
    let Ok(entries) = std::fs::read_dir(&root) else {
        return out;
    };
    for e in entries.flatten() {
        let dir = e.file_name().to_string_lossy().into_owned();
        if !(dir == "Default" || dir.starts_with("Profile ")) || !e.path().is_dir() {
            continue;
        }
        let hit = profile_extensions(&e.path()).into_iter().find(|x| {
            let n = x.name.to_lowercase();
            keywords.iter().any(|k| n.contains(k))
        });
        if let Some(extension) = hit {
            let name = local_state["profile"]["info_cache"][&dir]["name"]
                .as_str()
                .unwrap_or(&dir)
                .to_string();
            out.push(ChromeProfileHit {
                last_used: dir == last_used,
                dir,
                name,
                extension,
            });
        }
    }
    // The active profile first: it is the one the user wants to import.
    out.sort_by_key(|h| !h.last_used);
    out
}

fn home_dir() -> PathBuf {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("/"))
}

/// "Human" name of a manifest (resolves `__MSG_key__` from _locales).
fn manifest_name(ext_dir: &std::path::Path, manifest: &Value) -> String {
    let raw = manifest["name"].as_str().unwrap_or("").to_string();
    let Some(key) = raw
        .strip_prefix("__MSG_")
        .and_then(|k| k.strip_suffix("__"))
    else {
        return raw;
    };
    let default_locale = manifest["default_locale"]
        .as_str()
        .unwrap_or("en")
        .to_string();
    for loc in [default_locale.as_str(), "en", "en_US"] {
        let p = ext_dir.join("_locales").join(loc).join("messages.json");
        if let Ok(txt) = std::fs::read_to_string(&p) {
            if let Ok(v) = serde_json::from_str::<Value>(&txt) {
                // Chrome compares message keys case-insensitively.
                let found = v.as_object().and_then(|o| {
                    o.iter()
                        .find(|(k, _)| k.eq_ignore_ascii_case(key))
                        .and_then(|(_, m)| m["message"].as_str().map(|s| s.to_string()))
                });
                if let Some(m) = found {
                    return m;
                }
            }
        }
    }
    raw
}

/// Extensions installed in a Chrome profile (`<profile>/Extensions/<id>/<ver>/manifest.json`).
/// `profile` is the profile folder (`…/Default`, `…/Profile 9`), NOT the user data dir.
fn profile_extensions(profile: &std::path::Path) -> Vec<ExtensionInfo> {
    let mut out = Vec::new();
    let root = profile.join("Extensions");
    let Ok(ids) = std::fs::read_dir(&root) else {
        return out;
    };
    for id_entry in ids.flatten() {
        let id = id_entry.file_name().to_string_lossy().into_owned();
        let Ok(vers) = std::fs::read_dir(id_entry.path()) else {
            continue;
        };
        // Latest version (lexicographic order is enough for the badge).
        let mut best: Option<ExtensionInfo> = None;
        for v in vers.flatten() {
            let mp = v.path().join("manifest.json");
            let Ok(txt) = std::fs::read_to_string(&mp) else {
                continue;
            };
            let Ok(m) = serde_json::from_str::<Value>(&txt) else {
                continue;
            };
            let info = ExtensionInfo {
                id: id.clone(),
                name: manifest_name(&v.path(), &m),
                version: m["version"].as_str().unwrap_or("").to_string(),
            };
            if best
                .as_ref()
                .map(|b| info.version > b.version)
                .unwrap_or(true)
            {
                best = Some(info);
            }
        }
        if let Some(b) = best {
            out.push(b);
        }
    }
    out
}

/// browser_integration_probe — for the chosen provider: CLI on PATH (same
/// probe as sessions), extension in the agent profile, browser MCP
/// configured (`~/.claude.json` / `~/.codex/config.toml`).
#[tauri::command]
pub async fn browser_integration_probe(
    app: tauri::AppHandle,
    provider: String,
) -> Result<IntegrationProbe, String> {
    let check =
        crate::commands::session::provider_check(app.clone(), provider.clone(), None, None).await;
    let profile = agent_profile_dir(&app);
    let extensions = profile_extensions(&profile.join("Default"));
    let keywords: &[&str] = match provider.as_str() {
        "claude-code-cli" => &["claude"],
        "codex" => &["codex", "chatgpt", "openai"],
        _ => &[],
    };
    let extension = extensions
        .iter()
        .find(|e| {
            let n = e.name.to_lowercase();
            keywords.iter().any(|k| n.contains(k))
        })
        .cloned();
    let (mcp_path, mcp_configured) = match provider.as_str() {
        "claude-code-cli" => {
            let p = home_dir().join(".claude.json");
            let txt = std::fs::read_to_string(&p).unwrap_or_default();
            (
                p,
                txt.contains("chrome-devtools")
                    || txt.contains("playwright")
                    || txt.contains("browser-mcp"),
            )
        }
        "codex" => {
            let p = home_dir().join(".codex").join("config.toml");
            let txt = std::fs::read_to_string(&p).unwrap_or_default();
            (
                p,
                txt.contains("chrome-devtools")
                    || txt.contains("playwright")
                    || txt.contains("browser"),
            )
        }
        _ => (PathBuf::new(), false),
    };
    let extension_elsewhere = if extension.is_none() {
        extension_in_user_profiles(keywords)
    } else {
        Vec::new()
    };
    let bundled_mcp_path = browser_agent_dir(&app)
        .map(|d| d.join(BUNDLED_MCP_FILE).to_string_lossy().into_owned())
        .unwrap_or_default();
    Ok(IntegrationProbe {
        provider,
        cli_installed: check.installed,
        cli_command: check.command,
        extension,
        extensions,
        mcp_configured,
        mcp_config_path: mcp_path.to_string_lossy().into_owned(),
        bundled_mcp_path,
        profile_dir: profile.to_string_lossy().into_owned(),
        extension_elsewhere,
    })
}

// ─────────────────────────────────────────────────────────────────────────
// Import of the extension from the user's Chrome profile into the agent profile
// ─────────────────────────────────────────────────────────────────────────
//
// Copies ONLY what Chrome needs to consider the extension installed:
// the extension folder, its storage (`Local Extension Settings`),
// `Extension State`, the `extensions` section of `Preferences` (Web Store
// install signature) and `Secure Preferences` (install record
// with the MACs, valid on the same machine). No cookies, passwords, history,
// autofill data: the user logs into the agent Chrome as in a
// fresh browser, and the login stays in the agent profile.

fn copy_dir_all(src: &std::path::Path, dst: &std::path::Path) -> std::io::Result<()> {
    std::fs::create_dir_all(dst)?;
    for entry in std::fs::read_dir(src)? {
        let entry = entry?;
        let ft = entry.file_type()?;
        let name = entry.file_name();
        if ft.is_symlink() || name == "LOCK" {
            continue;
        }
        if ft.is_dir() {
            copy_dir_all(&entry.path(), &dst.join(&name))?;
        } else {
            // A DB being written may refuse reads: Chrome regenerates it.
            let _ = std::fs::copy(entry.path(), dst.join(&name));
        }
    }
    Ok(())
}

/// Terminates the agent profile's Chrome (browser process launched by us).
fn kill_agent_chrome(profile: &std::path::Path) -> bool {
    use sysinfo::System;
    let marker = format!("--user-data-dir={}", profile.display());
    let Ok(sys) = System::new_all() else {
        return false;
    };
    let mut killed = false;
    for p in sys.processes().values() {
        let cmd = p.cmd();
        let is_browser = cmd.iter().any(|a| a.to_string_lossy() == marker)
            && !cmd
                .iter()
                .any(|a| a.to_string_lossy().starts_with("--type="));
        if is_browser {
            killed |= p.kill();
        }
    }
    killed
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtensionImportResult {
    pub source_dir: String,
    pub extension_id: String,
    pub relaunched: bool,
}

/// browser_profile_import_extension — imports the `extension_id` extension from the
/// `source_dir` profile of the normal Chrome into the agent profile and relaunches the
/// agent Chrome. The normal Chrome can stay open.
#[tauri::command]
pub async fn browser_profile_import_extension(
    app: tauri::AppHandle,
    source_dir: String,
    extension_id: String,
    port: Option<u16>,
) -> Result<ExtensionImportResult, String> {
    let port = port.unwrap_or(DEFAULT_PORT);
    let safe = |s: &str| !s.is_empty() && s.chars().all(|c| c.is_ascii_alphanumeric() || c == ' ');
    if !safe(&source_dir) || !safe(&extension_id) {
        return Err("invalid profile or extension id".into());
    }
    let src = chrome_user_data_dir().join(&source_dir);
    if !src.join("Extensions").join(&extension_id).is_dir() {
        return Err(format!(
            "extension {extension_id} not found in Chrome profile '{source_dir}'"
        ));
    }
    let agent = agent_profile_dir(&app);

    // 1) Agent Chrome down: Chrome would rewrite the Preferences on exit.
    if browser_chrome_status(Some(port)).await?.reachable {
        kill_agent_chrome(&agent);
        for _ in 0..25 {
            tokio::time::sleep(std::time::Duration::from_millis(200)).await;
            if !browser_chrome_status(Some(port)).await?.reachable {
                break;
            }
        }
    }

    // 2) Targeted copy (blocking: LevelDB + extension folder).
    let agent_c = agent.clone();
    let ext_id = extension_id.clone();
    tokio::task::spawn_blocking(move || -> Result<(), String> {
        let dst = agent_c.join("Default");
        std::fs::create_dir_all(&dst).map_err(|e| e.to_string())?;
        copy_dir_all(
            &src.join("Extensions").join(&ext_id),
            &dst.join("Extensions").join(&ext_id),
        )
        .map_err(|e| format!("extension files: {e}"))?;
        let les = src.join("Local Extension Settings").join(&ext_id);
        if les.is_dir() {
            let _ = copy_dir_all(&les, &dst.join("Local Extension Settings").join(&ext_id));
        }
        if src.join("Extension State").is_dir() {
            let _ = copy_dir_all(&src.join("Extension State"), &dst.join("Extension State"));
        }
        // Preferences: only the `extensions` section (Web Store signature included).
        let src_prefs: Value = std::fs::read_to_string(src.join("Preferences"))
            .ok()
            .and_then(|t| serde_json::from_str(&t).ok())
            .unwrap_or_else(|| json!({}));
        let mut dst_prefs: Value = std::fs::read_to_string(dst.join("Preferences"))
            .ok()
            .and_then(|t| serde_json::from_str(&t).ok())
            .unwrap_or_else(|| json!({}));
        if let (Some(ext), Some(obj)) = (src_prefs.get("extensions"), dst_prefs.as_object_mut()) {
            obj.insert("extensions".into(), ext.clone());
        }
        std::fs::write(dst.join("Preferences"), dst_prefs.to_string())
            .map_err(|e| e.to_string())?;
        // Secure Preferences: install record + MAC (same machine).
        std::fs::copy(
            src.join("Secure Preferences"),
            dst.join("Secure Preferences"),
        )
        .map_err(|e| format!("Secure Preferences: {e}"))?;
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())??;

    // 3) Relaunch the agent Chrome on the home page.
    let relaunched =
        browser_chrome_launch(app, Some("https://www.google.com".into()), Some(port), None)
            .await
            .is_ok();
    Ok(ExtensionImportResult {
        source_dir,
        extension_id,
        relaunched,
    })
}

// ─────────────────────────────────────────────────────────────────────────
// Browser terminal working folder, already "trusted" for the CLIs
// ─────────────────────────────────────────────────────────────────────────

/// "Bundled" MCP config for mirror mode (`<app_data>/browser-agent/`):
/// the CLI starts with the Chrome DevTools MCP attached to the AGENT Chrome
/// (CDP port), so it surely acts in the mirrored tab — even if
/// the "Claude in Chrome" extension (also) lives in the normal Chrome, where the
/// `--chrome` CLI would end up attaching.
pub const BUNDLED_MCP_FILE: &str = "chrome-devtools.mcp.json";

/// Working folder of the Browser page, with the bundled MCP config always
/// up to date (rewritten only if it changes).
fn browser_agent_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    use tauri::Manager;
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("browser-agent");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let cfg = json!({
        "mcpServers": {
            "chrome-devtools": {
                "command": "npx",
                "args": ["-y", "chrome-devtools-mcp@1.10.1", "--browserUrl", format!("http://127.0.0.1:{DEFAULT_PORT}")]
            }
        }
    });
    let txt = serde_json::to_string_pretty(&cfg).unwrap_or_default();
    let file = dir.join(BUNDLED_MCP_FILE);
    if std::fs::read_to_string(&file).ok().as_deref() != Some(txt.as_str()) {
        std::fs::write(&file, txt).map_err(|e| e.to_string())?;
    }
    Ok(dir)
}

/// browser_terminal_cwd — dedicated folder (`<app_data>/browser-agent`),
/// marked as trusted for Claude Code (`~/.claude.json`) and Codex
/// (`~/.codex/config.toml`): the CLI starts without the "Do you trust…" dialog
/// (default "No, exit"), so the user can type the request right away.
#[tauri::command]
pub fn browser_terminal_cwd(app: tauri::AppHandle, provider: String) -> Result<String, String> {
    let dir = browser_agent_dir(&app)?;
    let path = dir.to_string_lossy().into_owned();
    match provider.as_str() {
        "claude-code-cli" => trust_claude_project(&path),
        "codex" => trust_codex_project(&path),
        _ => {}
    }
    Ok(path)
}

/// `projects["<path>"].hasTrustDialogAccepted = true` in ~/.claude.json
/// (same effect as answering "Yes" to the dialog).
pub(crate) fn trust_claude_project(path: &str) {
    let trust = TrustFiles::user();
    if !trust.trust_claude(path) {
        eprintln!("[browser] ~/.claude.json left as it is: Claude will ask to trust {path}");
    }
}

/// `[projects."<path>"] trust_level = "trusted"` in ~/.codex/config.toml.
fn trust_codex_project(path: &str) {
    TrustFiles::user().trust_codex(path);
}

/// When an agent spawns, its working folder (the session workspace, already
/// picked by the user in PromptOps) is marked as trusted in the config of the
/// account the CLI starts with: no "Do you trust…" dialog blocking the first
/// prompt. `account` = (env var, config dir) resolved for the spawn; with an
/// alias the config lives elsewhere, so nothing is written and the dialog
/// stays. Never fails: if the write is skipped, the dialog shows up as before.
pub(crate) fn pretrust_spawn_folder(
    provider: &str,
    path: &str,
    account: Option<(Option<&str>, &str)>,
) {
    if path.is_empty() || !std::path::Path::new(path).is_dir() {
        return;
    }
    let dir = match account {
        None => None,
        Some((Some(_), dir)) if !dir.is_empty() => Some(PathBuf::from(dir)),
        Some(_) => return,
    };
    let mut trust = TrustFiles::user();
    match provider {
        "claude-code-cli" => {
            if let Some(d) = dir {
                trust.claude_json = d.join(".claude.json");
            }
            // Claude keys projects with forward slashes, on Windows too.
            let key = if cfg!(windows) {
                path.replace('\\', "/")
            } else {
                path.to_string()
            };
            trust.trust_claude(&key);
        }
        "codex" => {
            if let Some(d) = dir {
                trust.codex_toml = d.join("config.toml");
            }
            trust.trust_codex(path);
        }
        _ => {}
    }
}

/// System cleanup: takes out the trust entries PromptOps added. Returns the
/// files that changed.
pub(crate) fn untrust_projects() -> Vec<PathBuf> {
    TrustFiles::user().untrust_all()
}

/// Folders PromptOps marked as trusted, so System cleanup can undo exactly
/// those entries and nothing the user set.
#[derive(Default, Serialize, Deserialize)]
struct TrustLedger {
    #[serde(default)]
    claude: Vec<ClaudeTrust>,
    #[serde(default)]
    codex: Vec<String>,
}

#[derive(Clone, PartialEq, Serialize, Deserialize)]
struct ClaudeTrust {
    path: String,
    /// The project entry did not exist before (removed again on cleanup);
    /// otherwise only `hasTrustDialogAccepted` is set back to false.
    created: bool,
}

/// The files the trust entries live in (the user's, or a test folder).
struct TrustFiles {
    claude_json: PathBuf,
    codex_toml: PathBuf,
    ledger: PathBuf,
    backups: PathBuf,
}

impl TrustFiles {
    fn user() -> Self {
        let home = home_dir();
        Self {
            claude_json: home.join(".claude.json"),
            codex_toml: home.join(".codex").join("config.toml"),
            ledger: crate::commands::hook::hook_data_dir().join("trusted-projects.json"),
            backups: crate::commands::hook::config_backups_dir(),
        }
    }

    fn ledger(&self) -> TrustLedger {
        std::fs::read(&self.ledger)
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or_default()
    }

    fn save_ledger(&self, ledger: &TrustLedger) {
        if let Some(dir) = self.ledger.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        if let Ok(body) = serde_json::to_vec_pretty(ledger) {
            let _ = crate::commands::hook::write_atomic(&self.ledger, body);
        }
    }

    /// Edits ~/.claude.json in place: the one project entry changes, every
    /// other key keeps its value and its position (serde_json
    /// `preserve_order`). A file that is not a JSON object is the user's
    /// problem to fix, never ours to replace: it is left alone (`false`).
    /// The running `claude` rewrites this file often: when it changed between
    /// our read and our write, the edit starts over from the new content.
    fn trust_claude(&self, path: &str) -> bool {
        for _ in 0..3 {
            let before = match std::fs::read(&self.claude_json) {
                Ok(bytes) => Some(bytes),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
                Err(_) => return false,
            };
            let mut root: Value = match &before {
                None => json!({}),
                Some(bytes) => match serde_json::from_slice::<Value>(bytes) {
                    Ok(v) if v.is_object() => v,
                    _ => return false,
                },
            };
            let Some(root_obj) = root.as_object_mut() else {
                return false;
            };
            let projects = root_obj.entry("projects").or_insert_with(|| json!({}));
            let Some(projects) = projects.as_object_mut() else {
                return false;
            };
            let created = !projects.contains_key(path);
            let entry = projects
                .entry(path.to_string())
                .or_insert_with(|| json!({}));
            let Some(o) = entry.as_object_mut() else {
                return false;
            };
            if o.get("hasTrustDialogAccepted").and_then(|v| v.as_bool()) == Some(true) {
                return true;
            }
            o.insert("hasTrustDialogAccepted".into(), Value::Bool(true));
            o.entry("allowedTools").or_insert_with(|| json!([]));
            let Ok(body) = serde_json::to_string_pretty(&root) else {
                return false;
            };
            // Recorded before the write: a crash in between leaves a record of
            // an entry that may not exist, which cleanup tolerates.
            let mut ledger = self.ledger();
            let record = ClaudeTrust {
                path: path.to_string(),
                created,
            };
            if !ledger.claude.iter().any(|t| t.path == path) {
                ledger.claude.push(record);
                self.save_ledger(&ledger);
            }
            if before.is_some()
                && crate::commands::hook::backup_before_change(&self.backups, &self.claude_json)
                    .is_err()
            {
                return false;
            }
            if std::fs::read(&self.claude_json).ok() != before {
                continue;
            }
            return crate::commands::hook::write_atomic(&self.claude_json, body).is_ok();
        }
        false
    }

    fn trust_codex(&self, path: &str) {
        let txt = match std::fs::read_to_string(&self.codex_toml) {
            Ok(t) => t,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => String::new(),
            Err(_) => return,
        };
        let header = codex_trust_header(path);
        if txt.contains(&header) {
            return;
        }
        if let Some(parent) = self.codex_toml.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let mut ledger = self.ledger();
        if !ledger.codex.iter().any(|p| p == path) {
            ledger.codex.push(path.to_string());
            self.save_ledger(&ledger);
        }
        let mut out = txt;
        if !out.is_empty() && !out.ends_with('\n') {
            out.push('\n');
        }
        out.push_str(&format!(
            "{}{header}\n{CODEX_TRUST_LINE}\n",
            CODEX_TRUST_SEPARATOR
        ));
        let _ = crate::commands::hook::write_atomic(&self.codex_toml, out);
    }

    fn untrust_all(&self) -> Vec<PathBuf> {
        let ledger = self.ledger();
        let mut changed = Vec::new();
        if !ledger.claude.is_empty() && self.untrust_claude(&ledger.claude) {
            changed.push(self.claude_json.clone());
        }
        if !ledger.codex.is_empty() && self.untrust_codex(&ledger.codex) {
            changed.push(self.codex_toml.clone());
        }
        let _ = std::fs::remove_file(&self.ledger);
        let _ = std::fs::remove_file(crate::commands::hook::backup_path(
            &self.backups,
            &self.claude_json,
        ));
        changed
    }

    fn untrust_claude(&self, entries: &[ClaudeTrust]) -> bool {
        for _ in 0..3 {
            let Ok(before) = std::fs::read(&self.claude_json) else {
                return false;
            };
            let Ok(mut root) = serde_json::from_slice::<Value>(&before) else {
                return false;
            };
            let Some(projects) = root.get_mut("projects").and_then(|p| p.as_object_mut()) else {
                return false;
            };
            let mut touched = false;
            for t in entries {
                if t.created {
                    touched |= projects.shift_remove(&t.path).is_some();
                } else if let Some(o) = projects.get_mut(&t.path).and_then(|e| e.as_object_mut()) {
                    o.insert("hasTrustDialogAccepted".into(), Value::Bool(false));
                    touched = true;
                }
            }
            if !touched {
                return false;
            }
            let Ok(body) = serde_json::to_string_pretty(&root) else {
                return false;
            };
            if std::fs::read(&self.claude_json).ok().as_deref() != Some(before.as_slice()) {
                continue;
            }
            return crate::commands::hook::write_atomic(&self.claude_json, body).is_ok();
        }
        false
    }

    /// Removes exactly the block `trust_codex` appended for each path.
    fn untrust_codex(&self, paths: &[String]) -> bool {
        let Ok(mut txt) = std::fs::read_to_string(&self.codex_toml) else {
            return false;
        };
        let original = txt.clone();
        for path in paths {
            let block = format!("{}\n{CODEX_TRUST_LINE}\n", codex_trust_header(path));
            if let Some(at) = txt.find(&block) {
                let mut start = at;
                if txt[..start].ends_with(CODEX_TRUST_SEPARATOR) {
                    start -= CODEX_TRUST_SEPARATOR.len();
                }
                txt.replace_range(start..at + block.len(), "");
            }
        }
        txt != original && crate::commands::hook::write_atomic(&self.codex_toml, txt).is_ok()
    }
}

const CODEX_TRUST_SEPARATOR: &str = "\n";
const CODEX_TRUST_LINE: &str = "trust_level = \"trusted\"";

/// TOML "basic" string key: backslashes and quotes escaped.
fn codex_trust_header(path: &str) -> String {
    let key = path.replace('\\', "\\\\").replace('"', "\\\"");
    format!("[projects.\"{key}\"]")
}

// ─────────────────────────────────────────────────────────────────────────
// Mirror of the normal Chrome WINDOW ("My Chrome" mode, macOS)
// ─────────────────────────────────────────────────────────────────────────
//
// Chrome ≥136 rejects remote debugging on the default profile, so the
// user's Chrome (where the extension lives and where the agent really acts)
// cannot be mirrored via CDP. We capture its window with `screencapture
// -l <CGWindowID>` at a few fps: it works even if the window is covered by
// PromptOps. Requires the Screen Recording permission (system prompt).

/// PID of the agent profile's Chrome browser (to exclude: here we want the
/// user's NORMAL Chrome).
fn agent_chrome_pids(profile: &std::path::Path) -> Vec<u32> {
    use sysinfo::System;
    let marker = format!("--user-data-dir={}", profile.display());
    let Ok(sys) = System::new_all() else {
        return Vec::new();
    };
    sys.processes()
        .iter()
        .filter(|(_, p)| p.cmd().iter().any(|a| a.to_string_lossy() == marker))
        .map(|(pid, _)| pid.as_u32())
        .collect()
}

/// Visible Chrome windows, frontmost first: (CGWindowID, pid, title).
#[cfg(target_os = "macos")]
fn chrome_windows() -> Vec<(u32, u32, String)> {
    use core_foundation::base::{CFType, TCFType};
    use core_foundation::dictionary::{CFDictionary, CFDictionaryRef};
    use core_foundation::number::CFNumber;
    use core_foundation::string::CFString;
    use core_graphics::window::{
        copy_window_info, kCGNullWindowID, kCGWindowListExcludeDesktopElements,
        kCGWindowListOptionOnScreenOnly,
    };
    let mut out = Vec::new();
    let Some(list) = copy_window_info(
        kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements,
        kCGNullWindowID,
    ) else {
        return out;
    };
    for i in 0..list.len() {
        let Some(item) = list.get(i) else { continue };
        let dict: CFDictionary<CFString, CFType> =
            unsafe { CFDictionary::wrap_under_get_rule(*item as CFDictionaryRef) };
        let get_str = |k: &str| {
            dict.find(CFString::new(k))
                .and_then(|v| v.downcast::<CFString>())
                .map(|s| s.to_string())
        };
        let get_i64 = |k: &str| {
            dict.find(CFString::new(k))
                .and_then(|v| v.downcast::<CFNumber>())
                .and_then(|n| n.to_i64())
        };
        if get_str("kCGWindowOwnerName").as_deref() != Some("Google Chrome") {
            continue;
        }
        if get_i64("kCGWindowLayer").unwrap_or(0) != 0 {
            continue;
        }
        let id = get_i64("kCGWindowNumber").unwrap_or(0) as u32;
        let pid = get_i64("kCGWindowOwnerPID").unwrap_or(0) as u32;
        // Popups/tooltips have tiny windows: keep them out.
        let bounds = dict
            .find(CFString::new("kCGWindowBounds"))
            .and_then(|v| v.downcast::<CFDictionary>());
        if let Some(b) = bounds {
            let b: CFDictionary<CFString, CFType> =
                unsafe { CFDictionary::wrap_under_get_rule(b.as_concrete_TypeRef()) };
            let w = b
                .find(CFString::new("Width"))
                .and_then(|v| v.downcast::<CFNumber>())
                .and_then(|n| n.to_f64())
                .unwrap_or(0.0);
            let h = b
                .find(CFString::new("Height"))
                .and_then(|v| v.downcast::<CFNumber>())
                .and_then(|n| n.to_f64())
                .unwrap_or(0.0);
            if w < 300.0 || h < 200.0 {
                continue;
            }
        }
        out.push((id, pid, get_str("kCGWindowName").unwrap_or_default()));
    }
    out
}

#[cfg(not(target_os = "macos"))]
fn chrome_windows() -> Vec<(u32, u32, String)> {
    Vec::new()
}

/// Screen Recording permission: `true` if already granted; otherwise asks
/// (system prompt, once) and opens the Privacy pane.
#[cfg(target_os = "macos")]
fn ensure_screen_capture_access() -> bool {
    use core_graphics::access::ScreenCaptureAccess;
    let access = ScreenCaptureAccess;
    if access.preflight() {
        return true;
    }
    let granted = access.request();
    if !granted {
        let _ = std::process::Command::new("open")
            .arg("x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture")
            .spawn();
    }
    granted
}

#[cfg(not(target_os = "macos"))]
fn ensure_screen_capture_access() -> bool {
    false
}

/// browser_window_mirror_start — periodic capture of the frontmost normal Chrome
/// window; JPEG frames on the Channel (`MirrorEvent::Frame`).
#[tauri::command]
pub async fn browser_window_mirror_start(
    app: tauri::AppHandle,
    manager: tauri::State<'_, Arc<BrowserMirrorManager>>,
    fps: Option<u32>,
    on_event: Channel<MirrorEvent>,
) -> Result<String, String> {
    if !cfg!(target_os = "macos") {
        return Err("Live view of your Chrome window is macOS-only for now".into());
    }
    let id = format!("win-{}", Uuid::new_v4());
    let stop = Arc::new(std::sync::atomic::AtomicBool::new(false));
    manager
        .window_mirrors
        .lock()
        .insert(id.clone(), stop.clone());
    let agent_profile = agent_profile_dir(&app);
    let interval = std::time::Duration::from_millis((1000 / fps.unwrap_or(3).clamp(1, 8)) as u64);
    let tmp = std::env::temp_dir().join(format!("promptops-chrome-{id}.jpg"));

    tauri::async_runtime::spawn(async move {
        use base64::Engine;
        use std::sync::atomic::Ordering;
        if !ensure_screen_capture_access() {
            let _ = on_event.send(MirrorEvent::Status {
                message: "PromptOps needs Screen Recording permission to show your Chrome window: allow it in System Settings → Privacy & Security → Screen Recording, then restart the app.".into(),
                permission: true,
            });
        }
        let mut agent_pids = agent_chrome_pids(&agent_profile);
        let mut ticks: u32 = 0;
        let mut last_missing = false;
        while !stop.load(Ordering::Relaxed) {
            ticks += 1;
            if ticks.is_multiple_of(20) {
                agent_pids = agent_chrome_pids(&agent_profile);
            }
            let win = chrome_windows()
                .into_iter()
                .find(|(_, pid, _)| !agent_pids.contains(pid));
            let Some((win_id, _, _)) = win else {
                if !last_missing {
                    let _ = on_event.send(MirrorEvent::Status {
                        message: "No Chrome window on screen — open (or un-minimize) your Chrome."
                            .into(),
                        permission: false,
                    });
                    last_missing = true;
                }
                tokio::time::sleep(interval).await;
                continue;
            };
            last_missing = false;
            let ok = tokio::process::Command::new("/usr/sbin/screencapture")
                .arg("-x")
                .arg("-o")
                .arg(format!("-l{win_id}"))
                .arg("-t")
                .arg("jpg")
                .arg(&tmp)
                .status()
                .await
                .map(|s| s.success())
                .unwrap_or(false);
            if ok {
                if let Ok(bytes) = tokio::fs::read(&tmp).await {
                    let (w, h) = image::load_from_memory(&bytes)
                        .map(|img| (img.width() as f64, img.height() as f64))
                        .unwrap_or((0.0, 0.0));
                    let ev = MirrorEvent::Frame {
                        data: base64::engine::general_purpose::STANDARD.encode(&bytes),
                        device_width: w,
                        device_height: h,
                        page_scale: 1.0,
                        scroll_x: 0.0,
                        scroll_y: 0.0,
                    };
                    if on_event.send(ev).is_err() {
                        break;
                    }
                }
            }
            tokio::time::sleep(interval).await;
        }
        let _ = tokio::fs::remove_file(&tmp).await;
        let _ = on_event.send(MirrorEvent::Closed {
            reason: "stopped".into(),
        });
    });
    Ok(id)
}

/// browser_window_mirror_stop — stops the capture loop.
#[tauri::command]
pub fn browser_window_mirror_stop(
    manager: tauri::State<'_, Arc<BrowserMirrorManager>>,
    id: String,
) -> Result<(), String> {
    if let Some(flag) = manager.window_mirrors.lock().remove(&id) {
        flag.store(true, std::sync::atomic::Ordering::Relaxed);
    }
    Ok(())
}

// ── The user's Chrome stays reachable ────────────────────────────────
// The agent Chrome normally starts from a copy (`agent_chrome_copy`) and macOS
// tells the two apart. This is the safety net for when the copy fails or an
// agent Chrome started from the original is still running: same bundle, so if
// it runs alone, for macOS "Google Chrome" is already open and a click on the
// Dock icon (or `open -a`) activates it, and it has no window in view: nothing
// opens for the user. So: when the agent Chrome comes to the front without us
// having just launched it, we bring the user's Chrome forward, starting it as a
// separate instance if it is not running.

static AGENT_LAUNCHED_AT: AtomicU64 = AtomicU64::new(0);
/// At launch Chrome comes to the front by itself: within this window it is not a user click.
const LAUNCH_GRACE_SECS: u64 = 15;

fn now_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// Prefix of the argument every agent Chrome starts with (any profile).
fn agent_arg_prefix(app: &tauri::AppHandle) -> String {
    format!("--user-data-dir={}", browser_data_root(app).display())
}

/// Brings the user's Chrome (default profile) to the front; if it is not
/// running, starts it as an instance separate from the agent one.
fn open_user_chrome(app: &tauri::AppHandle) -> Result<(), String> {
    use sysinfo::System;
    let prefix = agent_arg_prefix(app);
    let Ok(sys) = System::new_all() else {
        return Err("process list not available".to_string());
    };
    let is_browser = |cmd: &[std::ffi::OsString]| {
        !cmd.iter()
            .any(|a| a.to_string_lossy().starts_with("--type="))
    };
    let agent_exe = sys
        .processes()
        .values()
        .find(|p| {
            is_browser(p.cmd())
                && p.cmd()
                    .iter()
                    .any(|a| a.to_string_lossy().starts_with(&prefix))
        })
        .and_then(|p| p.exe().map(PathBuf::from));
    // The real app first: the agent browser runs from a copy, never to be opened for the user.
    let Some(exe) = chrome_binary().or(agent_exe) else {
        return Err("Google Chrome not found".to_string());
    };
    let user_pid = sys
        .processes()
        .iter()
        .find(|(_, p)| {
            p.exe() == Some(exe.as_path())
                && is_browser(p.cmd())
                && !p
                    .cmd()
                    .iter()
                    .any(|a| a.to_string_lossy().starts_with("--user-data-dir="))
        })
        .map(|(pid, _)| pid.as_u32());
    #[cfg(target_os = "macos")]
    {
        if let Some(pid) = user_pid {
            use objc2_app_kit::{NSApplicationActivationOptions, NSRunningApplication};
            let activated = objc2::rc::autoreleasepool(|_| {
                NSRunningApplication::runningApplicationWithProcessIdentifier(pid as i32)
                    .is_some_and(|a| {
                        a.activateWithOptions(NSApplicationActivationOptions::ActivateAllWindows)
                    })
            });
            if activated {
                return Ok(());
            }
        }
        // `…/Google Chrome.app/Contents/MacOS/Google Chrome` → the bundle.
        let bundle = exe.ancestors().nth(3).map(PathBuf::from).unwrap_or(exe);
        std::process::Command::new("open")
            .arg("-na")
            .arg(&bundle)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    #[cfg(not(target_os = "macos"))]
    let _ = (user_pid, exe);
    Ok(())
}

/// Watches the frontmost app: if it becomes the agent Chrome (Dock click,
/// ⌘Tab) it hands over to the user's Chrome.
#[cfg(target_os = "macos")]
pub fn start_dock_guard(app: tauri::AppHandle) {
    use objc2_app_kit::NSWorkspace;
    use sysinfo::{Pid, System};
    std::thread::spawn(move || {
        let prefix = agent_arg_prefix(&app);
        let mut prev: i32 = 0;
        loop {
            std::thread::sleep(std::time::Duration::from_millis(700));
            let pid = objc2::rc::autoreleasepool(|_| {
                NSWorkspace::sharedWorkspace()
                    .frontmostApplication()
                    .map(|a| a.processIdentifier())
                    .unwrap_or(0)
            });
            // Only on change: one attempt per activation, never in a loop.
            if pid == prev {
                continue;
            }
            prev = pid;
            if pid <= 0 {
                continue;
            }
            let Ok(sys) = System::new_all() else {
                continue;
            };
            let is_agent = sys.process(Pid::from_u32(pid as u32)).is_some_and(|p| {
                p.cmd()
                    .iter()
                    .any(|a| a.to_string_lossy().starts_with(&prefix))
            });
            if !is_agent
                || now_secs().saturating_sub(AGENT_LAUNCHED_AT.load(Ordering::Relaxed))
                    < LAUNCH_GRACE_SECS
            {
                continue;
            }
            let _ = open_user_chrome(&app);
        }
    });
}

/// browser_chrome_focus — brings the normal Chrome to the front (to
/// interact by hand: the live view is view-only).
#[tauri::command]
pub fn browser_chrome_focus(app: tauri::AppHandle) -> Result<(), String> {
    open_user_chrome(&app)
}

#[cfg(test)]
mod trust_tests {
    use super::*;

    fn files(dir: &std::path::Path) -> TrustFiles {
        TrustFiles {
            claude_json: dir.join(".claude.json"),
            codex_toml: dir.join(".codex").join("config.toml"),
            ledger: dir.join("app").join("trusted-projects.json"),
            backups: dir.join("app").join("config-backups"),
        }
    }

    #[test]
    fn unparsable_claude_json_is_never_overwritten() {
        let dir = crate::commands::util_cmd::PrivateTempDir::new("po-trust").unwrap();
        let f = files(dir.path());
        for broken in ["{\"oauthAccount\": {\"x\": 1}, ", "[1,2]", "\"text\""] {
            std::fs::write(&f.claude_json, broken).unwrap();
            assert!(!f.trust_claude("/work/browser-agent"));
            assert_eq!(std::fs::read_to_string(&f.claude_json).unwrap(), broken);
        }
    }

    #[test]
    fn trust_is_a_minimal_ordered_edit_and_cleanup_undoes_it() {
        let dir = crate::commands::util_cmd::PrivateTempDir::new("po-trust").unwrap();
        let f = files(dir.path());
        // Keys deliberately out of alphabetical order, as claude writes them.
        let original = "{\n  \"numStartups\": 3,\n  \"oauthAccount\": {\n    \"zeta\": 1,\n    \"alpha\": 2\n  },\n  \"projects\": {\n    \"/mine\": {\n      \"hasTrustDialogAccepted\": true\n    },\n    \"/partly\": {\n      \"hasTrustDialogAccepted\": false,\n      \"allowedTools\": []\n    }\n  },\n  \"autoUpdates\": false\n}";
        std::fs::write(&f.claude_json, original).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&f.claude_json, std::fs::Permissions::from_mode(0o600))
                .unwrap();
        }
        assert!(f.trust_claude("/work/browser-agent"));
        assert!(f.trust_claude("/partly"));
        let after = std::fs::read_to_string(&f.claude_json).unwrap();
        let v: Value = serde_json::from_str(&after).unwrap();
        let keys: Vec<&String> = v.as_object().unwrap().keys().collect();
        assert_eq!(
            keys,
            ["numStartups", "oauthAccount", "projects", "autoUpdates"]
        );
        let inner: Vec<&String> = v["oauthAccount"].as_object().unwrap().keys().collect();
        assert_eq!(inner, ["zeta", "alpha"]);
        assert_eq!(
            v["projects"]["/work/browser-agent"]["hasTrustDialogAccepted"],
            true
        );
        assert_eq!(v["projects"]["/partly"]["hasTrustDialogAccepted"], true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&f.claude_json)
                .unwrap()
                .permissions()
                .mode();
            assert_eq!(mode & 0o777, 0o600);
        }
        // The original bytes are backed up once.
        let backup = crate::commands::hook::backup_path(&f.backups, &f.claude_json);
        assert_eq!(std::fs::read_to_string(&backup).unwrap(), original);

        // Codex: one block appended, removed again by cleanup.
        std::fs::create_dir_all(f.codex_toml.parent().unwrap()).unwrap();
        std::fs::write(&f.codex_toml, "model = \"gpt-6\"\n").unwrap();
        f.trust_codex("C:\\Users\\o\"b\\agent");
        f.trust_codex("C:\\Users\\o\"b\\agent");
        let toml = std::fs::read_to_string(&f.codex_toml).unwrap();
        assert_eq!(toml.matches("trust_level").count(), 1);
        assert!(
            toml.contains("[projects.\"C:\\\\Users\\\\o\\\"b\\\\agent\"]"),
            "{toml}"
        );

        let changed = f.untrust_all();
        assert_eq!(changed.len(), 2);
        let v: Value =
            serde_json::from_str(&std::fs::read_to_string(&f.claude_json).unwrap()).unwrap();
        let projects: Vec<&String> = v["projects"].as_object().unwrap().keys().collect();
        assert_eq!(projects, ["/mine", "/partly"]);
        assert_eq!(v["projects"]["/partly"]["hasTrustDialogAccepted"], false);
        assert_eq!(v["projects"]["/mine"]["hasTrustDialogAccepted"], true);
        assert_eq!(
            std::fs::read_to_string(&f.codex_toml).unwrap(),
            "model = \"gpt-6\"\n"
        );
        assert!(!f.ledger.exists() && !backup.exists());
    }

    #[test]
    fn missing_claude_json_gets_only_the_trust_entry() {
        let dir = crate::commands::util_cmd::PrivateTempDir::new("po-trust").unwrap();
        let f = files(dir.path());
        assert!(f.trust_claude("/x"));
        let v: Value =
            serde_json::from_str(&std::fs::read_to_string(&f.claude_json).unwrap()).unwrap();
        assert_eq!(
            v,
            json!({ "projects": { "/x": { "hasTrustDialogAccepted": true, "allowedTools": [] } } })
        );
    }
}

#[cfg(test)]
mod mirror_event_tests {
    use super::MirrorEvent;

    #[cfg(target_os = "macos")]
    #[test]
    fn the_agent_chrome_runs_from_its_own_copy() {
        let root = std::env::temp_dir().join(format!("po-chrome-copy-{}", std::process::id()));
        let bundle = root.join("Fake Chrome.app");
        let binary = bundle.join("Contents/MacOS/Fake Chrome");
        std::fs::create_dir_all(binary.parent().unwrap()).unwrap();
        std::fs::write(&binary, "x").unwrap();
        let set_version = |v: &str| {
            let plist = format!("<?xml version=\"1.0\"?><plist version=\"1.0\"><dict><key>CFBundleShortVersionString</key><string>{v}</string></dict></plist>");
            std::fs::write(bundle.join("Contents/Info.plist"), plist).unwrap();
        };
        set_version("1.0");
        let first = super::agent_chrome_copy(&root, &binary).unwrap();
        assert!(first.is_file() && first != binary);
        assert_eq!(super::agent_chrome_copy(&root, &binary).unwrap(), first);
        set_version("2.0");
        let second = super::agent_chrome_copy(&root, &binary).unwrap();
        assert!(second.is_file() && second != first && !first.exists());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn a_frame_reaches_the_webapp_with_camel_case_fields() {
        let v = serde_json::to_value(MirrorEvent::Frame {
            data: String::new(),
            device_width: 800.0,
            device_height: 600.0,
            page_scale: 1.0,
            scroll_x: 0.0,
            scroll_y: 12.0,
        })
        .unwrap();
        assert_eq!(v["kind"], "frame");
        assert_eq!(v["deviceWidth"], 800.0);
        assert_eq!(v["deviceHeight"], 600.0);
        assert_eq!(v["scrollY"], 12.0);
    }
}
