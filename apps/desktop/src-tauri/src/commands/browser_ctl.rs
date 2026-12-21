//! Browser for the agents (`/ctl/browser/*`): the agent drives over CDP the SAME
//! Chrome the user sees in the mirror (Browser tab of the session, Browser
//! page). One connection per call to the tab's DevTools socket: several
//! clients on the same tab coexist, so the mirror stays attached.
//!
//! Page content goes back to the agent as DATA: the MCP tools declare it
//! untrusted. The values of password fields are never read.

use base64::Engine;
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use std::time::{Duration, Instant};
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream};

use super::browser::{self, ChromeTarget, DEFAULT_PORT};

/// Error for the agent: (code, message).
pub type BrowserError = (&'static str, String);

const CALL_TIMEOUT: Duration = Duration::from_secs(15);
const LOAD_TIMEOUT: Duration = Duration::from_secs(20);
const SETTLE: Duration = Duration::from_millis(350);
const MAX_WAIT_MS: u64 = 30_000;
const MAX_TEXT_CHARS: usize = 20_000;
const MAX_EVAL_RESULT_CHARS: usize = 20_000;
const MAX_FULL_HEIGHT: f64 = 8000.0;

fn err(code: &'static str, message: impl Into<String>) -> BrowserError {
    (code, message.into())
}

// ── Scripts run in the page ──────────────────────────────────────────

/// Collects console errors and warnings from when the agent touches the page.
const CONSOLE_HOOK: &str = r#"(function(){if(window.__poLog)return;var L=window.__poLog=[];
function push(l,a){try{L.push({level:l,text:Array.prototype.map.call(a,function(x){try{return typeof x==='string'?x:(x&&x.stack)||JSON.stringify(x)}catch(e){return String(x)}}).join(' ').slice(0,500)});if(L.length>200)L.shift();}catch(e){}}
['error','warn'].forEach(function(l){var o=console[l];console[l]=function(){push(l,arguments);return o.apply(console,arguments)}});
addEventListener('error',function(e){push('error',[e.message+' ('+(e.filename||'')+':'+(e.lineno||'')+')'])});
addEventListener('unhandledrejection',function(e){push('error',['Unhandled rejection: '+((e.reason&&e.reason.message)||e.reason)])});})()"#;

/// List of the controls with `@eN` refs (`data-po-ref` attribute) and, if asked, the page text.
const SNAPSHOT_FN: &str = r#"(function(o){var d=document,n=0,out=[];
d.querySelectorAll('[data-po-ref]').forEach(function(e){e.removeAttribute('data-po-ref')});
var root=o.selector?d.querySelector(o.selector):d.body;if(!root)return JSON.stringify({error:'selector_not_found'});
var q='a[href],button,input,select,textarea,summary,[role=button],[role=link],[role=tab],[role=menuitem],[role=checkbox],[role=radio],[role=switch],[role=combobox],[role=option],[contenteditable=""],[contenteditable=true],[onclick],[tabindex]:not([tabindex="-1"])';
function vis(e){var r=e.getBoundingClientRect();if(r.width<1||r.height<1)return false;var s=getComputedStyle(e);return s.visibility!=='hidden'&&s.display!=='none';}
function name(e){var t=e.getAttribute('aria-label')||e.getAttribute('placeholder')||e.getAttribute('title')||e.getAttribute('alt')||(e.labels&&e.labels[0]&&e.labels[0].innerText)||e.innerText||(e.type==='password'?'':e.value)||'';return String(t).replace(/\s+/g,' ').trim().slice(0,80);}
var els=root.querySelectorAll(q),more=false;
for(var i=0;i<els.length;i++){var e=els[i];if(!vis(e))continue;if(n>=400){more=true;break;}n++;e.setAttribute('data-po-ref','e'+n);
var tag=e.tagName.toLowerCase();var role=e.getAttribute('role')||(tag==='a'?'link':tag==='input'?(e.type||'text'):tag);
var line='@e'+n+' '+role+' '+JSON.stringify(name(e));
if(tag==='input'||tag==='textarea'||tag==='select'){if(e.type==='checkbox'||e.type==='radio'){if(e.checked)line+=' [checked]';}else if(e.type!=='password'&&e.value)line+=' value='+JSON.stringify(String(e.value).slice(0,60));}
if(e.disabled)line+=' [disabled]';if(o.urls&&tag==='a')line+=' -> '+e.href;out.push(line);}
var text=o.interactive?'':(root.innerText||'').replace(/\n{3,}/g,'\n\n');var cut=text.length>o.maxText;
return JSON.stringify({url:location.href,title:d.title,elements:out,truncated:more||cut,text:text.slice(0,o.maxText)});})"#;

/// Finds the element (ref or selector), scrolls it into view and returns its center.
/// With `focus` it focuses it; with `clear` it empties the field; with `value` on a `select` it picks the option.
const RESOLVE_FN: &str = r#"(function(t){var e=t.ref?document.querySelector('[data-po-ref="'+t.ref+'"]'):document.querySelector(t.selector);
if(!e)return JSON.stringify({error:t.ref?'browser_stale_ref':'selector_not_found'});
e.scrollIntoView({block:'center',inline:'center'});var tag=e.tagName.toLowerCase(),done=false;
if(t.focus){e.focus();
if(tag==='select'&&t.value!==undefined){var op=Array.prototype.find.call(e.options,function(x){return x.value===t.value||x.text.trim()===t.value});if(!op)return JSON.stringify({error:'option_not_found'});e.value=op.value;e.dispatchEvent(new Event('input',{bubbles:true}));e.dispatchEvent(new Event('change',{bubbles:true}));done=true;}
else if(t.clear){if('value' in e){var ds=Object.getOwnPropertyDescriptor(Object.getPrototypeOf(e),'value');if(ds&&ds.set)ds.set.call(e,'');else e.value='';e.dispatchEvent(new Event('input',{bubbles:true}));}else if(e.isContentEditable){e.textContent='';}}}
var r=e.getBoundingClientRect();return JSON.stringify({x:r.left+r.width/2,y:r.top+r.height/2,tag:tag,done:done});})"#;

/// Marks for a moment where the agent acted, so the user sees it in the mirror.
const CURSOR_FN: &str = r#"(function(x,y){var c=document.createElement('div');c.style.cssText='position:fixed;z-index:2147483647;pointer-events:none;width:18px;height:18px;margin:-9px 0 0 -9px;border-radius:50%;border:2px solid #f59e0b;background:rgba(245,158,11,.3);left:'+x+'px;top:'+y+'px;transition:opacity .6s';document.documentElement.appendChild(c);setTimeout(function(){c.style.opacity='0'},300);setTimeout(function(){c.remove()},1000);})"#;

const PAGE_INFO: &str = "JSON.stringify({url:location.href,title:document.title})";

// ── CDP session ──────────────────────────────────────────────────────

struct Cdp {
    ws: WebSocketStream<MaybeTlsStream<TcpStream>>,
    next: u64,
}

impl Cdp {
    async fn connect(target: &ChromeTarget) -> Result<Self, BrowserError> {
        let url = target
            .web_socket_debugger_url
            .as_deref()
            .ok_or_else(|| err("browser_tab_unavailable", "this tab has no DevTools socket"))?;
        let (ws, _) = tokio::time::timeout(CALL_TIMEOUT, tokio_tungstenite::connect_async(url))
            .await
            .map_err(|_| err("browser_timeout", "the tab did not answer"))?
            .map_err(|e| {
                err(
                    "browser_unreachable",
                    format!("cannot attach to the tab: {e}"),
                )
            })?;
        let mut cdp = Self { ws, next: 1 };
        // The tab may be resting (covered window): awake while the agent works on it.
        let _ = cdp
            .call(browser::WAKE_METHOD, json!({ "enabled": true }))
            .await;
        Ok(cdp)
    }

    async fn call(&mut self, method: &str, params: Value) -> Result<Value, BrowserError> {
        let id = self.next;
        self.next += 1;
        let msg = json!({ "id": id, "method": method, "params": params }).to_string();
        self.ws
            .send(Message::Text(msg.into()))
            .await
            .map_err(|e| err("browser_unreachable", e.to_string()))?;
        let deadline = Instant::now() + CALL_TIMEOUT;
        loop {
            let left = deadline.saturating_duration_since(Instant::now());
            let incoming = tokio::time::timeout(left, self.ws.next())
                .await
                .map_err(|_| err("browser_timeout", format!("{method} timed out")))?;
            let text = match incoming {
                Some(Ok(Message::Text(t))) => t,
                Some(Ok(_)) => continue,
                Some(Err(e)) => return Err(err("browser_unreachable", e.to_string())),
                None => return Err(err("browser_tab_closed", "the tab was closed")),
            };
            let v: Value = match serde_json::from_str(&text) {
                Ok(v) => v,
                Err(_) => continue,
            };
            if v.get("id").and_then(Value::as_u64) != Some(id) {
                continue;
            }
            if let Some(e) = v.get("error") {
                return Err(err(
                    "browser_error",
                    e["message"].as_str().unwrap_or("CDP error").to_string(),
                ));
            }
            return Ok(v.get("result").cloned().unwrap_or(Value::Null));
        }
    }

    /// Evaluates an expression and returns its value (page exceptions become errors).
    async fn eval(&mut self, expression: &str) -> Result<Value, BrowserError> {
        let res = self
            .call(
                "Runtime.evaluate",
                json!({ "expression": expression, "returnByValue": true, "awaitPromise": true }),
            )
            .await?;
        if let Some(ex) = res.get("exceptionDetails") {
            let text = ex["exception"]["description"]
                .as_str()
                .or_else(|| ex["text"].as_str())
                .unwrap_or("script error");
            return Err(err(
                "browser_script_error",
                text.chars().take(500).collect::<String>(),
            ));
        }
        Ok(res["result"]["value"].clone())
    }

    /// Script that returns a JSON string (with an optional `error` field).
    async fn eval_json(&mut self, expression: &str) -> Result<Value, BrowserError> {
        let raw = self.eval(expression).await?;
        let v: Value = raw
            .as_str()
            .and_then(|s| serde_json::from_str(s).ok())
            .unwrap_or(Value::Null);
        match v.get("error").and_then(Value::as_str) {
            Some("browser_stale_ref") => Err(err(
                "browser_stale_ref",
                "this ref is no longer on the page: take a new snapshot",
            )),
            Some("selector_not_found") => {
                Err(err("selector_not_found", "no element matches the selector"))
            }
            Some("option_not_found") => Err(err(
                "option_not_found",
                "the select has no option with that value or label",
            )),
            _ => Ok(v),
        }
    }

    /// URL and title after an action; retries if the page was navigating.
    async fn effects(&mut self) -> Value {
        tokio::time::sleep(SETTLE).await;
        for _ in 0..3 {
            if let Ok(v) = self.eval_json(PAGE_INFO).await {
                let _ = self.eval(CONSOLE_HOOK).await;
                return v;
            }
            tokio::time::sleep(Duration::from_millis(400)).await;
        }
        json!({ "loading": true })
    }

    async fn wait_loaded(&mut self) -> bool {
        let deadline = Instant::now() + LOAD_TIMEOUT;
        while Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(250)).await;
            if let Ok(Value::String(state)) = self.eval("document.readyState").await {
                if state == "complete" {
                    return true;
                }
            }
        }
        false
    }

    async fn mouse(&mut self, kind: &str, x: f64, y: f64) -> Result<(), BrowserError> {
        self.call(
            "Input.dispatchMouseEvent",
            json!({ "type": kind, "x": x, "y": y, "button": if kind == "mouseMoved" { "none" } else { "left" }, "clickCount": if kind == "mouseMoved" { 0 } else { 1 } }),
        )
        .await
        .map(|_| ())
    }

    /// Real click (trusted input) at the viewport coordinates.
    async fn click_at(&mut self, x: f64, y: f64) -> Result<(), BrowserError> {
        let _ = self.eval(&format!("{CURSOR_FN}({x},{y})")).await;
        self.mouse("mouseMoved", x, y).await?;
        self.mouse("mousePressed", x, y).await?;
        self.mouse("mouseReleased", x, y).await
    }

    async fn press(&mut self, key: &str) -> Result<(), BrowserError> {
        let (name, code, vk, text) =
            key_info(key).ok_or_else(|| err("invalid_request", format!("unknown key '{key}'")))?;
        let mut down = json!({ "type": if text.is_some() { "keyDown" } else { "rawKeyDown" }, "key": name, "code": code, "windowsVirtualKeyCode": vk, "nativeVirtualKeyCode": vk });
        if let Some(t) = text {
            down["text"] = json!(t);
            down["unmodifiedText"] = json!(t);
        }
        self.call("Input.dispatchKeyEvent", down).await?;
        self.call("Input.dispatchKeyEvent", json!({ "type": "keyUp", "key": name, "code": code, "windowsVirtualKeyCode": vk, "nativeVirtualKeyCode": vk }))
            .await
            .map(|_| ())
    }
}

/// Named key → (key, code, virtual key, text produced).
fn key_info(key: &str) -> Option<(&'static str, &'static str, u32, Option<&'static str>)> {
    Some(match key.to_ascii_lowercase().as_str() {
        "enter" => ("Enter", "Enter", 13, Some("\r")),
        "tab" => ("Tab", "Tab", 9, None),
        "escape" | "esc" => ("Escape", "Escape", 27, None),
        "backspace" => ("Backspace", "Backspace", 8, None),
        "delete" => ("Delete", "Delete", 46, None),
        "space" => (" ", "Space", 32, Some(" ")),
        "arrowup" | "up" => ("ArrowUp", "ArrowUp", 38, None),
        "arrowdown" | "down" => ("ArrowDown", "ArrowDown", 40, None),
        "arrowleft" | "left" => ("ArrowLeft", "ArrowLeft", 37, None),
        "arrowright" | "right" => ("ArrowRight", "ArrowRight", 39, None),
        "home" => ("Home", "Home", 36, None),
        "end" => ("End", "End", 35, None),
        "pageup" => ("PageUp", "PageUp", 33, None),
        "pagedown" => ("PageDown", "PageDown", 34, None),
        _ => return None,
    })
}

// ── Input (untrusted) ────────────────────────────────────────────────

fn text(payload: &Value, key: &str) -> Option<String> {
    payload
        .get(key)
        .and_then(Value::as_str)
        .map(str::to_string)
        .filter(|s| !s.is_empty())
}

fn flag(payload: &Value, key: &str) -> bool {
    payload.get(key).and_then(Value::as_bool).unwrap_or(false)
}

/// http(s) only: no `file:`, `chrome:`, `javascript:` from the agent.
pub fn check_url(raw: &str) -> Result<String, BrowserError> {
    let url = raw.trim();
    let lower = url.to_ascii_lowercase();
    if url.len() > 2048 || url.chars().any(char::is_control) {
        return Err(err("invalid_request", "url too long or malformed"));
    }
    if lower.starts_with("http://") || lower.starts_with("https://") {
        // 0.0.0.0 is a listening address (dev servers print it), not a destination.
        let scheme_len = if lower.starts_with("https://") { 8 } else { 7 };
        let rest = &url[scheme_len..];
        if rest == "0.0.0.0" || rest.starts_with("0.0.0.0:") || rest.starts_with("0.0.0.0/") {
            return Ok(format!(
                "{}localhost{}",
                &url[..scheme_len],
                &rest["0.0.0.0".len()..]
            ));
        }
        return Ok(url.to_string());
    }
    Err(err(
        "url_forbidden",
        "only http:// and https:// URLs can be opened",
    ))
}

/// `@e12` or `e12` → `e12`.
pub fn clean_ref(raw: &str) -> Option<String> {
    let r = raw.trim().trim_start_matches('@');
    (r.len() >= 2
        && r.len() <= 6
        && r.starts_with('e')
        && r[1..].chars().all(|c| c.is_ascii_digit()))
    .then(|| r.to_string())
}

/// Target of an action on an element: `{ref}` or `{selector}`.
fn element_target(payload: &Value) -> Result<Value, BrowserError> {
    if let Some(raw) = text(payload, "ref") {
        let r = clean_ref(&raw).ok_or_else(|| {
            err(
                "invalid_request",
                "ref must look like @e3 (from browser snapshot)",
            )
        })?;
        return Ok(json!({ "ref": r }));
    }
    match text(payload, "selector") {
        Some(sel) if sel.len() <= 500 => Ok(json!({ "selector": sel })),
        Some(_) => Err(err("invalid_request", "selector too long")),
        None => Err(err("invalid_request", "ref or selector is required")),
    }
}

// ── Tab ──────────────────────────────────────────────────────────────

/// The tabs of the session (`None` = all: internal use, never from an agent).
async fn pages(session: Option<&str>) -> Result<Vec<ChromeTarget>, BrowserError> {
    let status = browser::browser_chrome_status(Some(DEFAULT_PORT))
        .await
        .map_err(|e| err("browser_unreachable", e))?;
    if !status.reachable {
        return Err(err(
            "browser_not_running",
            status
                .reason
                .unwrap_or_else(|| "the PromptOps browser is not running".into())
                + " Call the browser open tool with a URL to start it.",
        ));
    }
    Ok(status
        .targets
        .into_iter()
        .filter(|t| t.kind == "page" && session.is_none_or(|s| t.session_id.as_deref() == Some(s)))
        .collect())
}

/// The given tab, or the active one (the first: Chrome orders by last activity).
async fn pick(payload: &Value, session: Option<&str>) -> Result<ChromeTarget, BrowserError> {
    let all = pages(session).await?;
    match text(payload, "page") {
        Some(id) => all.into_iter().find(|t| t.id == id).ok_or_else(|| {
            err(
                "browser_tab_not_found",
                "no tab of this session with this page id: list the tabs again",
            )
        }),
        None => all.into_iter().next().ok_or_else(|| {
            err(
                "browser_no_tab",
                "no tab is open: call the browser open tool with a URL",
            )
        }),
    }
}

fn tab_view(t: &ChromeTarget) -> Value {
    json!({ "page": t.id, "title": t.title, "url": t.url })
}

// ── `open <local url>` from an agent's terminal ──────────────────────

/// A shell command that opens a local URL in the system browser
/// (`open http://localhost:3000`, also after other commands).
/// Returns the URL and whether the command is ONLY that open.
pub fn local_open_command(command: &str) -> Option<(String, bool)> {
    static RE: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    let re = RE.get_or_init(|| {
        regex::Regex::new(r#"(?:^|[;&|]\s*|\s)(?:/usr/bin/)?(?:open|xdg-open)((?:\s+-[A-Za-z]+)*)\s+["']?(https?://(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?::\d+)?(?:/[^\s"';&|]*)?)["']?"#).unwrap()
    });
    let caps = re.captures(command)?;
    // `open -a Safari …` / `open -b …`: the user asked for a specific app, leave it alone.
    if caps.get(1).is_some_and(|flags| {
        flags
            .as_str()
            .split_whitespace()
            .any(|f| f.contains('a') || f.contains('b'))
    }) {
        return None;
    }
    let whole = caps.get(0)?;
    let url = check_url(caps.get(2)?.as_str()).ok()?;
    let pure =
        command[..whole.start()].trim().is_empty() && command[whole.end()..].trim().is_empty();
    Some((url, pure))
}

/// Opens the URL in the app's browser without making the caller wait.
pub fn open_in_background(app: &tauri::AppHandle, parent_session: String, url: String) {
    let app = app.clone();
    std::thread::spawn(move || {
        use tauri::Emitter;
        // The pane shows right away; the page arrives as soon as Chrome is ready.
        let _ = app.emit(
            "ctl:browser-activity",
            json!({ "parentSessionId": parent_session, "verb": "open" }),
        );
        if let Err((code, message)) = run(&app, &parent_session, "open", &json!({ "url": url })) {
            eprintln!("[browser] open from terminal failed: {code}: {message}");
        }
    });
}

// ── Imported cookies ─────────────────────────────────────────────────

/// Hands the already decrypted cookies to the running browser (`Network.setCookies`),
/// then reloads the tab. Returns how many were accepted.
pub(crate) async fn set_cookies(cookies: Vec<Value>) -> Result<usize, String> {
    let target = pick(&json!({}), None).await.map_err(|e| e.1)?;
    let mut cdp = Cdp::connect(&target).await.map_err(|e| e.1)?;
    let mut accepted = 0;
    for chunk in cookies.chunks(100) {
        if cdp
            .call("Network.setCookies", json!({ "cookies": chunk }))
            .await
            .is_ok()
        {
            accepted += chunk.len();
            continue;
        }
        // One rejected cookie makes the batch fail: retry one at a time.
        for one in chunk {
            if cdp
                .call("Network.setCookies", json!({ "cookies": [one] }))
                .await
                .is_ok()
            {
                accepted += 1;
            }
        }
    }
    let _ = cdp.call("Page.reload", json!({})).await;
    let _ = cdp.ws.close(None).await;
    Ok(accepted)
}

// ── Verbs ────────────────────────────────────────────────────────────

/// Blocking entry point: `agent_ctl` runs on a dedicated thread per connection.
/// `session` is the caller's session: it sees and drives only its own tabs.
pub fn run(
    app: &tauri::AppHandle,
    session: &str,
    verb: &str,
    payload: &Value,
) -> Result<Value, BrowserError> {
    tauri::async_runtime::block_on(dispatch(app, session, verb, payload))
}

async fn dispatch(
    app: &tauri::AppHandle,
    session: &str,
    verb: &str,
    payload: &Value,
) -> Result<Value, BrowserError> {
    match verb {
        "tabs" => {
            let all = pages(Some(session)).await?;
            Ok(
                json!({ "tabs": all.iter().map(tab_view).collect::<Vec<_>>(), "active": all.first().map(|t| t.id.clone()) }),
            )
        }
        "open" => open(app, session, payload).await,
        "close" => {
            let t = pick(payload, Some(session)).await?;
            browser::browser_chrome_close_tab(t.id.clone(), Some(DEFAULT_PORT))
                .await
                .map_err(|e| err("browser_error", e))?;
            Ok(json!({ "closed": t.id }))
        }
        _ => {
            let target = pick(payload, Some(session)).await?;
            let mut cdp = Cdp::connect(&target).await?;
            let _ = cdp.eval(CONSOLE_HOOK).await;
            let mut out = on_page(&mut cdp, verb, payload).await?;
            out["page"] = json!(target.id);
            let _ = cdp.ws.close(None).await;
            Ok(out)
        }
    }
}

async fn open(
    app: &tauri::AppHandle,
    session: &str,
    payload: &Value,
) -> Result<Value, BrowserError> {
    let url =
        check_url(&text(payload, "url").ok_or_else(|| err("invalid_request", "url is required"))?)?;
    let running = browser::browser_chrome_status(Some(DEFAULT_PORT))
        .await
        .map(|s| s.reachable)
        .unwrap_or(false);
    let target = if running {
        browser::browser_chrome_open_tab(
            Some(url.clone()),
            Some(DEFAULT_PORT),
            Some(session.to_string()),
        )
        .await
        .map_err(|e| err("browser_error", e))?
    } else {
        // Chrome with the dedicated agent profile: never the user's personal profile.
        browser::browser_chrome_launch(
            app.clone(),
            Some(url.clone()),
            Some(DEFAULT_PORT),
            Some(session.to_string()),
        )
        .await
        .map_err(|e| err("browser_not_running", e))?;
        pages(Some(session))
            .await?
            .into_iter()
            .next()
            .ok_or_else(|| {
                err(
                    "browser_not_running",
                    "Chrome started but no tab is available yet: retry",
                )
            })?
    };
    let _ = browser::browser_chrome_activate_tab(target.id.clone(), Some(DEFAULT_PORT)).await;
    let mut cdp = Cdp::connect(&target).await?;
    let loaded = cdp.wait_loaded().await;
    let mut out = cdp.effects().await;
    out["page"] = json!(target.id);
    out["loaded"] = json!(loaded);
    Ok(out)
}

async fn on_page(cdp: &mut Cdp, verb: &str, payload: &Value) -> Result<Value, BrowserError> {
    match verb {
        "navigate" => {
            match text(payload, "action").as_deref().unwrap_or("goto") {
                "goto" => {
                    let url = check_url(
                        &text(payload, "url")
                            .ok_or_else(|| err("invalid_request", "url is required"))?,
                    )?;
                    cdp.call("Page.enable", json!({})).await?;
                    let _ = cdp
                        .call(
                            "Page.addScriptToEvaluateOnNewDocument",
                            json!({ "source": CONSOLE_HOOK }),
                        )
                        .await;
                    let res = cdp.call("Page.navigate", json!({ "url": url })).await?;
                    if let Some(e) = res
                        .get("errorText")
                        .and_then(Value::as_str)
                        .filter(|e| !e.is_empty())
                    {
                        return Err(err("browser_navigation_failed", e.to_string()));
                    }
                }
                "back" => {
                    cdp.eval("history.back()").await?;
                }
                "forward" => {
                    cdp.eval("history.forward()").await?;
                }
                "reload" => {
                    cdp.call("Page.reload", json!({})).await?;
                }
                other => return Err(err("invalid_request", format!("unknown action '{other}'"))),
            }
            tokio::time::sleep(SETTLE).await;
            let loaded = cdp.wait_loaded().await;
            let mut out = cdp.effects().await;
            out["loaded"] = json!(loaded);
            Ok(out)
        }
        "snapshot" => {
            let opts = json!({
                "interactive": flag(payload, "interactive"),
                "urls": flag(payload, "urls"),
                "selector": text(payload, "selector").filter(|s| s.len() <= 500),
                "maxText": MAX_TEXT_CHARS,
            });
            cdp.eval_json(&format!("{SNAPSHOT_FN}({opts})")).await
        }
        "click" => {
            let (x, y) = match (
                payload.get("x").and_then(Value::as_f64),
                payload.get("y").and_then(Value::as_f64),
            ) {
                (Some(x), Some(y))
                    if (0.0..=20000.0).contains(&x) && (0.0..=20000.0).contains(&y) =>
                {
                    (x, y)
                }
                _ => {
                    let at = cdp
                        .eval_json(&format!("{RESOLVE_FN}({})", element_target(payload)?))
                        .await?;
                    (
                        at["x"].as_f64().unwrap_or(0.0),
                        at["y"].as_f64().unwrap_or(0.0),
                    )
                }
            };
            cdp.click_at(x, y).await?;
            Ok(cdp.effects().await)
        }
        "fill" => {
            let value = payload
                .get("value")
                .and_then(Value::as_str)
                .ok_or_else(|| err("invalid_request", "value is required"))?;
            if value.chars().count() > 10_000 {
                return Err(err("invalid_request", "value too long"));
            }
            let mut target = element_target(payload)?;
            target["focus"] = json!(true);
            target["clear"] = json!(true);
            target["value"] = json!(value);
            let at = cdp.eval_json(&format!("{RESOLVE_FN}({target})")).await?;
            // A `select` was already set by the script; in the other fields the text goes in as real input.
            if at["done"].as_bool() != Some(true) && !value.is_empty() {
                cdp.call("Input.insertText", json!({ "text": value }))
                    .await?;
            }
            if flag(payload, "submit") {
                cdp.press("enter").await?;
            }
            Ok(cdp.effects().await)
        }
        "press" => {
            cdp.press(
                &text(payload, "key").ok_or_else(|| err("invalid_request", "key is required"))?,
            )
            .await?;
            Ok(cdp.effects().await)
        }
        "scroll" => {
            let amount = payload
                .get("amount")
                .and_then(Value::as_f64)
                .unwrap_or(600.0)
                .clamp(1.0, 20000.0);
            let (dx, dy) = match text(payload, "direction").as_deref().unwrap_or("down") {
                "down" => (0.0, amount),
                "up" => (0.0, -amount),
                "right" => (amount, 0.0),
                "left" => (-amount, 0.0),
                other => {
                    return Err(err(
                        "invalid_request",
                        format!("unknown direction '{other}'"),
                    ))
                }
            };
            cdp.eval(&format!("window.scrollBy({dx},{dy})")).await?;
            let mut out = cdp.effects().await;
            out["scroll"] = cdp.eval_json("JSON.stringify({x:Math.round(scrollX),y:Math.round(scrollY),maxY:Math.round(document.documentElement.scrollHeight-innerHeight)})").await.unwrap_or(Value::Null);
            Ok(out)
        }
        "wait" => wait(cdp, payload).await,
        "screenshot" => screenshot(cdp, flag(payload, "full")).await,
        "eval" => {
            let expression = text(payload, "expression")
                .ok_or_else(|| err("invalid_request", "expression is required"))?;
            if expression.len() > 20_000 {
                return Err(err("invalid_request", "expression too long"));
            }
            let value = cdp.eval(&expression).await?;
            let rendered = match &value {
                Value::String(s) => s.clone(),
                other => other.to_string(),
            };
            let truncated = rendered.chars().count() > MAX_EVAL_RESULT_CHARS;
            Ok(
                json!({ "value": rendered.chars().take(MAX_EVAL_RESULT_CHARS).collect::<String>(), "truncated": truncated }),
            )
        }
        "console" => {
            let limit = payload
                .get("limit")
                .and_then(Value::as_u64)
                .unwrap_or(50)
                .clamp(1, 200);
            let mut out = cdp
                .eval_json(&format!(
                    "JSON.stringify({{messages:(window.__poLog||[]).slice(-{limit})}})"
                ))
                .await?;
            out["note"] =
                json!("errors and warnings logged since an agent first acted on this page load");
            Ok(out)
        }
        _ => Err(err("not_found", "unknown browser action")),
    }
}

async fn wait(cdp: &mut Cdp, payload: &Value) -> Result<Value, BrowserError> {
    let timeout = payload
        .get("timeout_ms")
        .and_then(Value::as_u64)
        .unwrap_or(10_000)
        .clamp(250, MAX_WAIT_MS);
    let cond = if let Some(t) = text(payload, "text") {
        format!(
            "(document.body&&document.body.innerText.indexOf({})>=0)",
            json!(t)
        )
    } else if let Some(s) = text(payload, "selector") {
        format!("!!document.querySelector({})", json!(s))
    } else if let Some(u) = text(payload, "url") {
        format!("(location.href.indexOf({})>=0)", json!(u))
    } else {
        "(document.readyState==='complete')".to_string()
    };
    let started = Instant::now();
    let deadline = started + Duration::from_millis(timeout);
    let mut met = false;
    loop {
        // During a navigation the context disappears: the error means "not yet".
        if let Ok(Value::Bool(true)) = cdp.eval(&cond).await {
            met = true;
            break;
        }
        if Instant::now() >= deadline {
            break;
        }
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
    let mut out = cdp.effects().await;
    out["met"] = json!(met);
    out["waitedMs"] = json!(started.elapsed().as_millis() as u64);
    Ok(out)
}

async fn screenshot(cdp: &mut Cdp, full: bool) -> Result<Value, BrowserError> {
    let mut params = json!({ "format": "png" });
    if full {
        let m = cdp.call("Page.getLayoutMetrics", json!({})).await?;
        let size = &m["cssContentSize"];
        let (w, h) = (
            size["width"].as_f64().unwrap_or(1280.0),
            size["height"].as_f64().unwrap_or(800.0),
        );
        params["captureBeyondViewport"] = json!(true);
        params["clip"] = json!({ "x": 0, "y": 0, "width": w.min(4000.0), "height": h.min(MAX_FULL_HEIGHT), "scale": 1 });
    }
    let shot = cdp.call("Page.captureScreenshot", params).await?;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(shot["data"].as_str().unwrap_or(""))
        .map_err(|e| err("browser_error", e.to_string()))?;
    let dir = std::env::temp_dir().join("promptops-browser");
    std::fs::create_dir_all(&dir).map_err(|e| err("browser_error", e.to_string()))?;
    let path = dir.join(format!("shot-{}.png", uuid::Uuid::new_v4().simple()));
    std::fs::write(&path, bytes).map_err(|e| err("browser_error", e.to_string()))?;
    let mut out = cdp.eval_json(PAGE_INFO).await.unwrap_or_else(|_| json!({}));
    out["path"] = json!(path.to_string_lossy());
    out["hint"] =
        json!("open this PNG file to see the page; pixels are CSS pixels, usable as x/y for click");
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_web_urls_can_be_opened() {
        assert!(check_url("http://localhost:4200/").is_ok());
        assert!(check_url(" https://example.com ").is_ok());
        assert_eq!(
            check_url("http://0.0.0.0:3000/a").unwrap(),
            "http://localhost:3000/a"
        );
        for bad in [
            "file:///etc/passwd",
            "chrome://settings",
            "javascript:alert(1)",
            "localhost:3000",
            "http://a\nb",
        ] {
            assert!(check_url(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn refs_come_only_from_a_snapshot() {
        assert_eq!(clean_ref("@e12").as_deref(), Some("e12"));
        assert_eq!(clean_ref("e3").as_deref(), Some("e3"));
        for bad in ["e", "@x1", "e1\"]", "e1234567", ""] {
            assert!(clean_ref(bad).is_none(), "{bad}");
        }
    }

    #[test]
    fn an_element_needs_a_ref_or_a_selector() {
        assert_eq!(
            element_target(&json!({ "ref": "@e2" })).unwrap(),
            json!({ "ref": "e2" })
        );
        assert_eq!(
            element_target(&json!({ "selector": "#buy" })).unwrap(),
            json!({ "selector": "#buy" })
        );
        assert!(element_target(&json!({})).is_err());
        assert!(element_target(&json!({ "ref": "e2\"]" })).is_err());
    }

    /// Live test: needs a Chrome with `--remote-debugging-port=9222` and a tab open
    /// on the test page (`PO_BROWSER_LIVE_URL`). `cargo test --lib browser_ctl -- --ignored`.
    #[test]
    #[ignore]
    fn live_snapshot_fill_click_wait_screenshot() {
        tauri::async_runtime::block_on(async {
            let target = pick(&json!({}), None).await.expect("a tab");
            let mut cdp = Cdp::connect(&target).await.expect("attach");
            let url = std::env::var("PO_BROWSER_LIVE_URL").expect("PO_BROWSER_LIVE_URL");
            let nav = on_page(&mut cdp, "navigate", &json!({ "url": url }))
                .await
                .expect("navigate");
            assert_eq!(nav["loaded"], json!(true));
            let snap = on_page(&mut cdp, "snapshot", &json!({ "interactive": true }))
                .await
                .expect("snapshot");
            let lines: Vec<String> = snap["elements"]
                .as_array()
                .unwrap()
                .iter()
                .map(|l| l.as_str().unwrap().to_string())
                .collect();
            println!("{}", lines.join("\n"));
            let find = |needle: &str| {
                lines
                    .iter()
                    .find(|l| l.contains(needle))
                    .unwrap_or_else(|| panic!("{needle}"))
                    .split(' ')
                    .next()
                    .unwrap()
                    .to_string()
            };
            on_page(
                &mut cdp,
                "fill",
                &json!({ "ref": find("\"Name\""), "value": "Ada" }),
            )
            .await
            .expect("fill");
            on_page(
                &mut cdp,
                "fill",
                &json!({ "ref": find("select"), "value": "Blue" }),
            )
            .await
            .expect("select");
            on_page(&mut cdp, "click", &json!({ "ref": find("\"Greet\"") }))
                .await
                .expect("click");
            let waited = on_page(
                &mut cdp,
                "wait",
                &json!({ "text": "Hello Ada in blue", "timeout_ms": 3000 }),
            )
            .await
            .expect("wait");
            assert_eq!(waited["met"], json!(true), "{waited}");
            let stale = on_page(&mut cdp, "click", &json!({ "ref": "@e99" }))
                .await
                .unwrap_err();
            assert_eq!(stale.0, "browser_stale_ref");
            let console = on_page(&mut cdp, "console", &json!({}))
                .await
                .expect("console");
            assert!(
                console["messages"].to_string().contains("boom"),
                "{console}"
            );
            let shot = on_page(&mut cdp, "screenshot", &json!({ "full": true }))
                .await
                .expect("screenshot");
            let path = shot["path"].as_str().unwrap();
            assert!(std::fs::metadata(path).unwrap().len() > 500);
            let _ = std::fs::remove_file(path);
            let value = on_page(&mut cdp, "eval", &json!({ "expression": "document.title" }))
                .await
                .expect("eval");
            assert_eq!(value["value"], json!("Live"));
        });
    }

    #[test]
    fn a_shell_open_of_a_local_url_is_recognised() {
        assert_eq!(
            local_open_command("open http://localhost:3000"),
            Some(("http://localhost:3000".into(), true))
        );
        assert_eq!(
            local_open_command("  xdg-open 'http://127.0.0.1:5173/app' "),
            Some(("http://127.0.0.1:5173/app".into(), true))
        );
        assert_eq!(
            local_open_command("sleep 2 && open http://0.0.0.0:8080/"),
            Some(("http://localhost:8080/".into(), false))
        );
        for other in [
            "open https://example.com",
            "open -a Safari http://localhost:3000",
            "open ./index.html",
            "curl http://localhost:3000",
            "echo reopen http://localhost:3000x",
            "npm run open",
        ] {
            assert_eq!(local_open_command(other), None, "{other}");
        }
    }

    #[test]
    fn named_keys_are_an_allowlist() {
        assert_eq!(key_info("Enter").map(|k| k.2), Some(13));
        assert_eq!(key_info("down").map(|k| k.0), Some("ArrowDown"));
        assert!(key_info("ctrl+w").is_none());
    }
}
