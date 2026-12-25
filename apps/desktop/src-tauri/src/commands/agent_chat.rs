//! agent_chat — native chat view for an agent, an alternative to the terminal.
//!
//! The provider TUI exits the PTY (the shell stays) and in its place runs a
//! persistent headless process that speaks a structured protocol over
//! stdio, resumed on the SAME provider session id: back in the terminal
//! the TUI restarts with `--resume` and finds the conversation again.
//!
//! Each provider has its own `ChatAdapter`; the rest (process, event
//! log, sub-agent states, stop) is shared.
//!  - Claude Code: `-p --input-format stream-json --output-format stream-json
//!    --include-partial-messages --permission-prompt-tool stdio` (flags and
//!    message shapes verified on claude 2.1.333): token-by-token
//!    deltas, permissions as `control_request can_use_tool`, stop as
//!    `control_request interrupt`.
//!
//! The chat starts in auto mode (as the terminal does: the provider decides
//! what to run on its own); the switch in the composer turns it off, and the
//! last choice also applies to new chats.
//!
//! Permissions are NEVER decided here: every request reaches the UI and
//! waits for the user's answer.

use std::collections::{HashMap, HashSet};
use std::io::{BufRead, BufReader, Write};
use std::process::{Child, ChildStdin, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;

use parking_lot::Mutex;
use serde::Serialize;
use serde_json::{json, Value};
use tauri::{Emitter, Manager};

use crate::commands::subagent::{SubAgentManager, SubAgentStatus};

const MAX_LOG_EVENTS: usize = 4_000;
const CLIP_CHARS: usize = 4_000;
const HISTORY_TAIL_BYTES: u64 = 2 * 1024 * 1024;
const STDERR_CAP_BYTES: usize = 8 * 1024;
const INTERRUPT_GRACE_MS: u64 = 4_000;

// ── Normalized events ────────────────────────────────────────────────────

/// What the UI sees: no vendor format crosses this boundary.
#[derive(Clone, Serialize, Debug, PartialEq)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ChatEvent {
    #[serde(rename_all = "camelCase")]
    SessionInit {
        provider_session_id: String,
        model: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    User {
        id: String,
        text: String,
    },
    TurnStart,
    #[serde(rename_all = "camelCase")]
    TextDelta {
        message_id: String,
        delta: String,
    },
    #[serde(rename_all = "camelCase")]
    Thinking {
        message_id: String,
    },
    #[serde(rename_all = "camelCase")]
    ToolStart {
        tool_id: String,
        name: String,
    },
    #[serde(rename_all = "camelCase")]
    ToolInput {
        tool_id: String,
        input: Value,
    },
    #[serde(rename_all = "camelCase")]
    ToolEnd {
        tool_id: String,
        is_error: bool,
        output: String,
    },
    #[serde(rename_all = "camelCase")]
    PermissionRequest {
        request_id: String,
        tool_id: Option<String>,
        tool_name: String,
        title: String,
        input: Value,
        /// The provider offers a "don't ask again" rule for this request.
        can_always: bool,
    },
    /// decision: allow | allow_always | deny | canceled
    #[serde(rename_all = "camelCase")]
    PermissionResolved {
        request_id: String,
        decision: String,
    },
    /// status: done | error | interrupted
    /// Auto mode on or off, as the provider declares it.
    AutoMode {
        on: bool,
    },
    #[serde(rename_all = "camelCase")]
    TurnEnd {
        status: String,
        duration_ms: u64,
        error: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    Exited {
        code: Option<i32>,
        stderr: String,
    },
}

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Decision {
    Allow,
    AllowAlways,
    Deny,
}

impl Decision {
    fn parse(s: &str) -> Result<Self, String> {
        match s {
            "allow" => Ok(Self::Allow),
            "allow_always" => Ok(Self::AllowAlways),
            "deny" => Ok(Self::Deny),
            other => Err(format!("Unknown decision: {other}")),
        }
    }
    fn as_str(self) -> &'static str {
        match self {
            Self::Allow => "allow",
            Self::AllowAlways => "allow_always",
            Self::Deny => "deny",
        }
    }
}

// ── Per-provider adapter ─────────────────────────────────────────────────

#[derive(Default)]
pub struct Parsed {
    pub events: Vec<ChatEvent>,
    /// Lines to write to stdin right away (protocol replies).
    pub replies: Vec<String>,
}

#[derive(Clone)]
pub struct ChatSpawn {
    pub cwd: String,
    pub session_id: String,
    /// The conversation does not exist yet (agent born in chat): the id is
    /// set, not resumed.
    pub new_session: bool,
    pub model: Option<String>,
    pub effort: Option<String>,
}

/// A provider = how the process is launched and how its protocol is
/// translated. The returned lines go to stdin as they are.
pub trait ChatAdapter: Send {
    fn command(&self, spawn: &ChatSpawn) -> (String, Vec<String>);
    fn user_message(&mut self, text: &str) -> Vec<String>;
    fn permission(&mut self, request_id: &str, decision: Decision) -> Vec<String>;
    fn interrupt(&mut self) -> Vec<String>;
    /// Turns auto mode on or off; empty = the provider does not have it.
    fn auto_mode(&mut self, _on: bool) -> Vec<String> {
        Vec::new()
    }
    fn parse(&mut self, line: &str) -> Parsed;
}

pub fn adapter_for(provider: &str) -> Option<Box<dyn ChatAdapter>> {
    match provider {
        "claude-code-cli" => Some(Box::new(ClaudeAdapter::default())),
        _ => None,
    }
}

pub fn supports_chat(provider: &str) -> bool {
    adapter_for(provider).is_some()
}

fn clip(s: &str) -> String {
    if s.chars().count() <= CLIP_CHARS {
        return s.to_string();
    }
    let mut out: String = s.chars().take(CLIP_CHARS).collect();
    out.push('…');
    out
}

/// Long strings (the content of a Write) are of no use to the card.
fn clip_value(v: &Value) -> Value {
    match v {
        Value::String(s) => Value::String(clip(s)),
        Value::Array(a) => Value::Array(a.iter().take(50).map(clip_value).collect()),
        Value::Object(o) => {
            Value::Object(o.iter().map(|(k, v)| (k.clone(), clip_value(v))).collect())
        }
        other => other.clone(),
    }
}

/// `content` of a tool_result: a string or text blocks.
fn tool_result_text(content: Option<&Value>) -> String {
    match content {
        Some(Value::String(s)) => clip(s),
        Some(Value::Array(blocks)) => clip(
            &blocks
                .iter()
                .filter_map(|b| b.get("text").and_then(|t| t.as_str()))
                .collect::<Vec<_>>()
                .join("\n"),
        ),
        _ => String::new(),
    }
}

// ── Claude Code (stream-json) ────────────────────────────────────────────

struct PendingPermission {
    input: Value,
    suggestions: Value,
}

#[derive(Default)]
pub struct ClaudeAdapter {
    pending: HashMap<String, PendingPermission>,
    /// Messages that arrived as deltas: their full text must not be repeated.
    streamed: HashSet<String>,
    tools_started: HashSet<String>,
    thinking: HashSet<String>,
    interrupt_seq: u64,
    mode_seq: u64,
}

const MODE_REQUEST_PREFIX: &str = "promptops-mode-";

impl ChatAdapter for ClaudeAdapter {
    fn command(&self, spawn: &ChatSpawn) -> (String, Vec<String>) {
        let s = |v: &str| v.to_string();
        // `--resume` before `-p` (see turn_runner). No
        // `--permission-mode`: the user's own applies, as in the terminal.
        let mut argv = vec![
            s(if spawn.new_session {
                "--session-id"
            } else {
                "--resume"
            }),
            spawn.session_id.clone(),
            s("-p"),
            s("--input-format"),
            s("stream-json"),
            s("--output-format"),
            s("stream-json"),
            s("--include-partial-messages"),
            s("--verbose"),
            s("--permission-prompt-tool"),
            s("stdio"),
        ];
        if let Some(model) = &spawn.model {
            argv.extend([s("--model"), model.clone()]);
        }
        if let Some(effort) = &spawn.effort {
            argv.extend([s("--effort"), effort.clone()]);
        }
        (s("claude"), argv)
    }

    fn user_message(&mut self, text: &str) -> Vec<String> {
        vec![json!({
            "type": "user",
            "message": { "role": "user", "content": [{ "type": "text", "text": text }] }
        })
        .to_string()]
    }

    fn permission(&mut self, request_id: &str, decision: Decision) -> Vec<String> {
        let Some(pending) = self.pending.remove(request_id) else {
            return Vec::new();
        };
        let response = match decision {
            Decision::Allow => json!({ "behavior": "allow", "updatedInput": pending.input }),
            Decision::AllowAlways => json!({
                "behavior": "allow",
                "updatedInput": pending.input,
                "updatedPermissions": pending.suggestions,
            }),
            Decision::Deny => {
                json!({ "behavior": "deny", "message": "The user denied this action." })
            }
        };
        vec![json!({
            "type": "control_response",
            "response": { "subtype": "success", "request_id": request_id, "response": response }
        })
        .to_string()]
    }

    fn interrupt(&mut self) -> Vec<String> {
        self.interrupt_seq += 1;
        vec![json!({
            "type": "control_request",
            "request_id": format!("promptops-int-{}", self.interrupt_seq),
            "request": { "subtype": "interrupt" }
        })
        .to_string()]
    }

    // Once the process is up, not with `--permission-mode`: a CLI that does not
    // know "auto" answers with an error instead of refusing to start.
    fn auto_mode(&mut self, on: bool) -> Vec<String> {
        self.mode_seq += 1;
        vec![json!({
            "type": "control_request",
            "request_id": format!("{MODE_REQUEST_PREFIX}{}", self.mode_seq),
            "request": { "subtype": "set_permission_mode", "mode": if on { "auto" } else { "default" } }
        })
        .to_string()]
    }

    fn parse(&mut self, line: &str) -> Parsed {
        let mut out = Parsed::default();
        let Ok(p) = serde_json::from_str::<Value>(line.trim()) else {
            return out;
        };
        let str_at =
            |v: &Value, ptr: &str| v.pointer(ptr).and_then(|x| x.as_str()).map(str::to_string);
        // Text and tools of nested agents (Task) stay inside the Task card.
        let nested = p.get("parent_tool_use_id").is_some_and(|v| !v.is_null());

        match p.get("type").and_then(|v| v.as_str()).unwrap_or("") {
            "system" => {
                if p.get("subtype").and_then(|v| v.as_str()) == Some("init") {
                    if let Some(sid) = str_at(&p, "/session_id").filter(|s| !s.is_empty()) {
                        out.events.push(ChatEvent::SessionInit {
                            provider_session_id: sid,
                            model: str_at(&p, "/model"),
                        });
                    }
                }
                if let Some(mode) = str_at(&p, "/permissionMode") {
                    out.events.push(ChatEvent::AutoMode { on: mode == "auto" });
                }
            }
            "control_response" => {
                let refused =
                    p.pointer("/response/subtype").and_then(|v| v.as_str()) == Some("error");
                if refused
                    && str_at(&p, "/response/request_id")
                        .is_some_and(|id| id.starts_with(MODE_REQUEST_PREFIX))
                {
                    out.events.push(ChatEvent::AutoMode { on: false });
                }
            }
            "stream_event" if !nested => {
                let msg = str_at(&p, "/api_message_id").unwrap_or_default();
                let index = p
                    .pointer("/event/index")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(0);
                let message_id = format!("{msg}:{index}");
                match p
                    .pointer("/event/type")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                {
                    "content_block_start" => {
                        if p.pointer("/event/content_block/type")
                            .and_then(|v| v.as_str())
                            == Some("tool_use")
                        {
                            if let Some(id) = str_at(&p, "/event/content_block/id") {
                                self.tools_started.insert(id.clone());
                                out.events.push(ChatEvent::ToolStart {
                                    tool_id: id,
                                    name: str_at(&p, "/event/content_block/name")
                                        .unwrap_or_default(),
                                });
                            }
                        }
                    }
                    "content_block_delta" => {
                        match p
                            .pointer("/event/delta/type")
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                        {
                            "text_delta" => {
                                let delta = str_at(&p, "/event/delta/text").unwrap_or_default();
                                if !delta.is_empty() {
                                    self.streamed.insert(msg);
                                    out.events.push(ChatEvent::TextDelta { message_id, delta });
                                }
                            }
                            "thinking_delta" if self.thinking.insert(message_id.clone()) => {
                                out.events.push(ChatEvent::Thinking { message_id });
                            }
                            _ => {}
                        }
                    }
                    _ => {}
                }
            }
            "assistant" if !nested => {
                let msg = str_at(&p, "/message/id").unwrap_or_default();
                let blocks = p
                    .pointer("/message/content")
                    .and_then(|v| v.as_array())
                    .cloned()
                    .unwrap_or_default();
                for (index, block) in blocks.iter().enumerate() {
                    match block.get("type").and_then(|v| v.as_str()) {
                        // Only if no deltas arrived (CLI without partials).
                        Some("text") if !self.streamed.contains(&msg) => {
                            let text = block.get("text").and_then(|v| v.as_str()).unwrap_or("");
                            if !text.is_empty() {
                                out.events.push(ChatEvent::TextDelta {
                                    message_id: format!("{msg}:{index}"),
                                    delta: text.to_string(),
                                });
                            }
                        }
                        Some("tool_use") => {
                            let Some(id) = block.get("id").and_then(|v| v.as_str()) else {
                                continue;
                            };
                            if self.tools_started.insert(id.to_string()) {
                                out.events.push(ChatEvent::ToolStart {
                                    tool_id: id.to_string(),
                                    name: block
                                        .get("name")
                                        .and_then(|v| v.as_str())
                                        .unwrap_or("")
                                        .to_string(),
                                });
                            }
                            out.events.push(ChatEvent::ToolInput {
                                tool_id: id.to_string(),
                                input: clip_value(block.get("input").unwrap_or(&Value::Null)),
                            });
                        }
                        _ => {}
                    }
                }
            }
            "user" if !nested => {
                let blocks = p
                    .pointer("/message/content")
                    .and_then(|v| v.as_array())
                    .cloned()
                    .unwrap_or_default();
                for block in blocks {
                    let Some(id) = block.get("tool_use_id").and_then(|v| v.as_str()) else {
                        continue;
                    };
                    out.events.push(ChatEvent::ToolEnd {
                        tool_id: id.to_string(),
                        is_error: block.get("is_error").and_then(|v| v.as_bool()) == Some(true),
                        output: tool_result_text(block.get("content")),
                    });
                }
            }
            "result" => {
                let is_error = p.get("is_error").and_then(|v| v.as_bool()) == Some(true);
                out.events.push(ChatEvent::TurnEnd {
                    status: if is_error { "error" } else { "done" }.into(),
                    duration_ms: 0,
                    error: is_error
                        .then(|| str_at(&p, "/result").or_else(|| str_at(&p, "/subtype")))
                        .flatten(),
                });
                self.streamed.clear();
                self.thinking.clear();
            }
            "control_request" => {
                let Some(request_id) = str_at(&p, "/request_id") else {
                    return out;
                };
                if p.pointer("/request/subtype").and_then(|v| v.as_str()) == Some("can_use_tool") {
                    let input = p.pointer("/request/input").cloned().unwrap_or(Value::Null);
                    let suggestions = p
                        .pointer("/request/permission_suggestions")
                        .cloned()
                        .unwrap_or(Value::Null);
                    let can_always = suggestions.as_array().is_some_and(|a| !a.is_empty());
                    let tool_name = str_at(&p, "/request/tool_name").unwrap_or_default();
                    out.events.push(ChatEvent::PermissionRequest {
                        request_id: request_id.clone(),
                        tool_id: str_at(&p, "/request/tool_use_id"),
                        title: str_at(&p, "/request/description")
                            .or_else(|| str_at(&p, "/request/display_name"))
                            .unwrap_or_else(|| tool_name.clone()),
                        tool_name,
                        input: clip_value(&input),
                        can_always,
                    });
                    self.pending
                        .insert(request_id, PendingPermission { input, suggestions });
                } else {
                    // A request we don't handle: never leave the CLI waiting.
                    out.replies.push(
                        json!({
                            "type": "control_response",
                            "response": { "subtype": "error", "request_id": request_id, "error": "Unsupported by this host" }
                        })
                        .to_string(),
                    );
                }
            }
            "control_cancel_request" => {
                if let Some(request_id) = str_at(&p, "/request_id") {
                    if self.pending.remove(&request_id).is_some() {
                        out.events.push(ChatEvent::PermissionResolved {
                            request_id,
                            decision: "canceled".into(),
                        });
                    }
                }
            }
            _ => {}
        }
        out
    }
}

// ── History (provider transcript) ────────────────────────────────────────

/// Claude config directory for the agent's account.
fn claude_config_dir(account: Option<Option<String>>) -> Option<std::path::PathBuf> {
    crate::commands::provider_account::resolve_account_env("claude-code-cli", account)
        .filter(|(var, dir, _)| var.is_some() && !dir.is_empty())
        .map(|(_, dir, _)| std::path::PathBuf::from(dir))
        .or_else(|| std::env::var_os("HOME").map(|h| std::path::Path::new(&h).join(".claude")))
        .or_else(|| {
            std::env::var_os("USERPROFILE").map(|h| std::path::Path::new(&h).join(".claude"))
        })
}

fn find_claude_transcript(
    config_dir: &std::path::Path,
    session_id: &str,
) -> Option<std::path::PathBuf> {
    let name = format!("{session_id}.jsonl");
    std::fs::read_dir(config_dir.join("projects"))
        .ok()?
        .flatten()
        .map(|d| d.path().join(&name))
        .find(|p| p.is_file())
}

/// Claude transcript lines → chat events (a conversation started in the
/// terminal, shown when switching to chat).
pub fn claude_history_events(lines: &[String]) -> Vec<ChatEvent> {
    let mut out = Vec::new();
    for line in lines {
        let Ok(p) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        if p.get("isSidechain").and_then(|v| v.as_bool()) == Some(true)
            || p.get("isMeta").and_then(|v| v.as_bool()) == Some(true)
        {
            continue;
        }
        let uuid = p
            .get("uuid")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let content = p.pointer("/message/content");
        match p.get("type").and_then(|v| v.as_str()).unwrap_or("") {
            "user" => {
                let mut text = String::new();
                match content {
                    Some(Value::String(s)) => text = s.clone(),
                    Some(Value::Array(blocks)) => {
                        for block in blocks {
                            if let Some(id) = block.get("tool_use_id").and_then(|v| v.as_str()) {
                                out.push(ChatEvent::ToolEnd {
                                    tool_id: id.to_string(),
                                    is_error: block.get("is_error").and_then(|v| v.as_bool())
                                        == Some(true),
                                    output: tool_result_text(block.get("content")),
                                });
                            } else if let Some(t) = block.get("text").and_then(|v| v.as_str()) {
                                text.push_str(t);
                            }
                        }
                    }
                    _ => {}
                }
                let text = text.trim();
                // System wrappers (commands, reminders, interruptions).
                if !text.is_empty()
                    && !text.starts_with('<')
                    && !text.starts_with("[Request interrupted")
                {
                    out.push(ChatEvent::User {
                        id: uuid,
                        text: clip(text),
                    });
                }
            }
            "assistant" => {
                let Some(Value::Array(blocks)) = content else {
                    continue;
                };
                for (index, block) in blocks.iter().enumerate() {
                    match block.get("type").and_then(|v| v.as_str()) {
                        Some("text") => {
                            let text = block.get("text").and_then(|v| v.as_str()).unwrap_or("");
                            if !text.is_empty() {
                                out.push(ChatEvent::TextDelta {
                                    message_id: format!("{uuid}:{index}"),
                                    delta: text.to_string(),
                                });
                            }
                        }
                        Some("tool_use") => {
                            let Some(id) = block.get("id").and_then(|v| v.as_str()) else {
                                continue;
                            };
                            out.push(ChatEvent::ToolStart {
                                tool_id: id.to_string(),
                                name: block
                                    .get("name")
                                    .and_then(|v| v.as_str())
                                    .unwrap_or("")
                                    .to_string(),
                            });
                            out.push(ChatEvent::ToolInput {
                                tool_id: id.to_string(),
                                input: clip_value(block.get("input").unwrap_or(&Value::Null)),
                            });
                        }
                        _ => {}
                    }
                }
            }
            _ => {}
        }
    }
    out
}

/// Has the provider written nothing for this conversation yet? True
/// only if the transcript directory is known and the file is missing: when in
/// doubt the conversation is resumed, as always.
pub(crate) fn transcript_missing(
    provider: &str,
    session_id: &str,
    account: Option<Option<String>>,
) -> bool {
    provider == "claude-code-cli"
        && claude_config_dir(account)
            .filter(|dir| dir.join("projects").is_dir())
            .is_some_and(|dir| find_claude_transcript(&dir, session_id).is_none())
}

fn load_history(
    provider: &str,
    session_id: &str,
    account: Option<Option<String>>,
) -> Vec<ChatEvent> {
    if provider != "claude-code-cli" {
        return Vec::new();
    }
    let Some(path) =
        claude_config_dir(account).and_then(|dir| find_claude_transcript(&dir, session_id))
    else {
        return Vec::new();
    };
    let lines = crate::commands::codex_rollout::read_tail_lines(&path, HISTORY_TAIL_BYTES)
        .unwrap_or_default();
    claude_history_events(&lines)
}

// ── Event log ────────────────────────────────────────────────────────────

/// Replayable history: a UI that (re)mounts feeds it through the same
/// reducer as the live events. Consecutive deltas of the same message are
/// merged, so the log does not grow by one item per token.
#[derive(Default)]
struct EventLog {
    events: Vec<ChatEvent>,
    seq: u64,
}

impl EventLog {
    fn push(&mut self, event: ChatEvent) -> u64 {
        self.seq += 1;
        if let (
            Some(ChatEvent::TextDelta {
                message_id: last_id,
                delta: last,
            }),
            ChatEvent::TextDelta { message_id, delta },
        ) = (self.events.last_mut(), &event)
        {
            if last_id == message_id {
                last.push_str(delta);
                return self.seq;
            }
        }
        self.events.push(event);
        if self.events.len() > MAX_LOG_EVENTS {
            let cut = self.events.len() - MAX_LOG_EVENTS;
            self.events.drain(..cut);
        }
        self.seq
    }
}

// ── Manager ──────────────────────────────────────────────────────────────

struct Proc {
    child: Child,
    stdin: ChildStdin,
}

struct Chat {
    sub_agent_id: String,
    provider: String,
    spawn: ChatSpawn,
    account: Option<Option<String>>,
    adapter: Mutex<Box<dyn ChatAdapter>>,
    proc: Mutex<Option<Proc>>,
    /// Changes with every process: an old one's reader never touches the new one.
    generation: AtomicU64,
    log: Mutex<EventLog>,
    turn_active: AtomicBool,
    interrupted: AtomicBool,
    turn_started: Mutex<Option<std::time::Instant>>,
    pending_permissions: Mutex<HashSet<String>>,
    auto_mode: AtomicBool,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct EventEnvelope {
    sub_agent_id: String,
    seq: u64,
    event: ChatEvent,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatSnapshot {
    pub sub_agent_id: String,
    pub provider: String,
    pub provider_session_id: String,
    pub events: Vec<ChatEvent>,
    pub last_seq: u64,
    pub turn_active: bool,
    /// Milliseconds since the current turn started.
    pub turn_elapsed_ms: u64,
    pub auto_mode: bool,
}

#[derive(Default)]
pub struct AgentChatManager {
    chats: Mutex<HashMap<String, Arc<Chat>>>,
    /// Agents in the middle of a chat ⇄ terminal switch.
    switching: Mutex<HashSet<String>>,
}

static GLOBAL: std::sync::OnceLock<Arc<AgentChatManager>> = std::sync::OnceLock::new();

pub fn global() -> &'static Arc<AgentChatManager> {
    GLOBAL.get_or_init(|| Arc::new(AgentChatManager::default()))
}

/// Is the agent in chat view (its PTY is an idle shell)?
pub fn is_chat(sub_agent_id: &str) -> bool {
    GLOBAL
        .get()
        .is_some_and(|m| m.chats.lock().contains_key(sub_agent_id))
}

/// The agent is gone (destroy, PTY closed): drop the chat process too.
pub fn forget(sub_agent_id: &str) {
    if let Some(manager) = GLOBAL.get() {
        if let Some(chat) = manager.chats.lock().remove(sub_agent_id) {
            chat.kill();
        }
    }
}

impl Chat {
    fn snapshot(&self) -> ChatSnapshot {
        let log = self.log.lock();
        ChatSnapshot {
            sub_agent_id: self.sub_agent_id.clone(),
            provider: self.provider.clone(),
            provider_session_id: self.spawn.session_id.clone(),
            events: log.events.clone(),
            last_seq: log.seq,
            turn_active: self.turn_active.load(Ordering::SeqCst),
            turn_elapsed_ms: self
                .turn_started
                .lock()
                .map(|t| t.elapsed().as_millis() as u64)
                .unwrap_or(0),
            auto_mode: self.auto_mode.load(Ordering::SeqCst),
        }
    }

    fn kill(&self) {
        self.generation.fetch_add(1, Ordering::SeqCst);
        if let Some(mut proc) = self.proc.lock().take() {
            let _ = proc.child.kill();
            let _ = proc.child.wait();
        }
    }

    fn write_lines(&self, lines: &[String]) -> Result<(), String> {
        if lines.is_empty() {
            return Ok(());
        }
        let mut guard = self.proc.lock();
        let proc = guard.as_mut().ok_or("Chat process is not running")?;
        for line in lines {
            proc.stdin
                .write_all(line.as_bytes())
                .and_then(|_| proc.stdin.write_all(b"\n"))
                .map_err(|e| format!("Chat process is not accepting input: {e}"))?;
        }
        proc.stdin.flush().map_err(|e| e.to_string())
    }

    /// Logs, updates the sub-agent status and emits to the UI.
    fn publish(&self, app: &tauri::AppHandle, mut event: ChatEvent) {
        let mut status = None;
        match &mut event {
            ChatEvent::TurnStart => {
                self.turn_active.store(true, Ordering::SeqCst);
                self.interrupted.store(false, Ordering::SeqCst);
                *self.turn_started.lock() = Some(std::time::Instant::now());
                status = Some(SubAgentStatus::InProgress);
            }
            ChatEvent::PermissionRequest { request_id, .. } => {
                self.pending_permissions.lock().insert(request_id.clone());
                status = Some(SubAgentStatus::WaitingInput);
            }
            ChatEvent::PermissionResolved { request_id, .. } => {
                let mut pending = self.pending_permissions.lock();
                pending.remove(request_id);
                if pending.is_empty() && self.turn_active.load(Ordering::SeqCst) {
                    status = Some(SubAgentStatus::InProgress);
                }
            }
            ChatEvent::TurnEnd {
                status: turn_status,
                duration_ms,
                ..
            } => {
                if !self.turn_active.swap(false, Ordering::SeqCst) {
                    return; // turn already closed (forced stop + late result)
                }
                if self.interrupted.swap(false, Ordering::SeqCst) {
                    *turn_status = "interrupted".into();
                }
                *duration_ms = self
                    .turn_started
                    .lock()
                    .take()
                    .map(|t| t.elapsed().as_millis() as u64)
                    .unwrap_or(0);
                status = Some(SubAgentStatus::Idle);
            }
            // The provider repeats it on every turn.
            ChatEvent::AutoMode { on } if self.auto_mode.swap(*on, Ordering::SeqCst) == *on => {
                return;
            }
            _ => {}
        }
        // Turn over: requests still open are no longer waiting for anyone.
        let orphans: Vec<String> =
            if matches!(event, ChatEvent::TurnEnd { .. } | ChatEvent::Exited { .. }) {
                self.pending_permissions.lock().drain().collect()
            } else {
                Vec::new()
            };
        for request_id in orphans {
            self.emit(
                app,
                ChatEvent::PermissionResolved {
                    request_id,
                    decision: "canceled".into(),
                },
            );
        }
        self.emit(app, event);
        if let Some(status) = status {
            app.state::<Arc<SubAgentManager>>()
                .chat_set_status(app, &self.sub_agent_id, status);
        }
    }

    fn emit(&self, app: &tauri::AppHandle, event: ChatEvent) {
        let seq = self.log.lock().push(event.clone());
        let _ = app.emit(
            "agent-chat:event",
            EventEnvelope {
                sub_agent_id: self.sub_agent_id.clone(),
                seq,
                event,
            },
        );
    }
}

/// Auto Approve on for the agent or for its session (same flags as the
/// terminal's PreToolUse hook).
fn auto_approve_on(app: &tauri::AppHandle, sub_agent_id: &str) -> bool {
    let Some(ia) = app.try_state::<Arc<crate::commands::interaction::InteractionManager>>() else {
        return false;
    };
    if ia.auto_approve_enabled(sub_agent_id) {
        return true;
    }
    app.try_state::<Arc<SubAgentManager>>()
        .and_then(|m| m.parent_of(sub_agent_id))
        .is_some_and(|parent| ia.auto_approve_enabled(&parent))
}

impl AgentChatManager {
    fn get(&self, sub_agent_id: &str) -> Result<Arc<Chat>, String> {
        self.chats
            .lock()
            .get(sub_agent_id)
            .cloned()
            .ok_or_else(|| format!("Agent is not in chat view: {sub_agent_id}"))
    }

    /// Starts the headless process if there is none (first message, or dead
    /// process: it restarts on the same session id).
    fn ensure_process(
        self: &Arc<Self>,
        app: &tauri::AppHandle,
        chat: &Arc<Chat>,
    ) -> Result<(), String> {
        let mut guard = chat.proc.lock();
        if let Some(proc) = guard.as_mut() {
            if matches!(proc.child.try_wait(), Ok(None)) {
                return Ok(());
            }
            *guard = None;
        }
        let mut spawn = chat.spawn.clone();
        spawn.new_session =
            transcript_missing(&chat.provider, &spawn.session_id, chat.account.clone());
        let (binary, argv) = chat.adapter.lock().command(&spawn);
        let env: HashMap<String, String> = crate::commands::provider_account::resolve_account_env(
            &chat.provider,
            chat.account.clone(),
        )
        .map(|(var, dir, id)| {
            crate::commands::provider_account::account_env_vars(var, &dir, &id)
                .into_iter()
                .collect()
        })
        .unwrap_or_default();
        let alias = crate::commands::provider_account::resolve_account_command(
            &chat.provider,
            chat.account.clone(),
        );
        let mut cmd = match alias.as_deref() {
            Some(alias) => {
                crate::commands::provider_account::validate_command_alias(alias)?;
                crate::commands::turn_runner::alias_turn_command(alias, &argv)
            }
            None => {
                let mut cmd = crate::commands::util_cmd::cmd(&binary);
                cmd.args(&argv);
                cmd
            }
        };
        cmd.current_dir(&chat.spawn.cwd)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        crate::commands::turn_runner::apply_turn_env(&mut cmd, &env);
        let mut child = cmd
            .spawn()
            .map_err(|e| format!("Cannot start {binary}: {e}"))?;
        let stdin = child.stdin.take().ok_or("Chat process has no stdin")?;
        let stdout = child.stdout.take().ok_or("Chat process has no stdout")?;
        let stderr = child.stderr.take();
        let generation = chat.generation.fetch_add(1, Ordering::SeqCst) + 1;
        *guard = Some(Proc { child, stdin });
        drop(guard);
        // Only to turn it on: when off, the user's own mode stays.
        if chat.auto_mode.load(Ordering::SeqCst) {
            let lines = chat.adapter.lock().auto_mode(true);
            chat.write_lines(&lines)?;
        }

        let stderr_buf = Arc::new(Mutex::new(String::new()));
        if let Some(stderr) = stderr {
            let buf = stderr_buf.clone();
            std::thread::spawn(move || {
                for line in BufReader::new(stderr).lines().map_while(Result::ok) {
                    let mut b = buf.lock();
                    b.push_str(&line);
                    b.push('\n');
                    if b.len() > STDERR_CAP_BYTES {
                        let mut cut = b.len() - STDERR_CAP_BYTES;
                        while !b.is_char_boundary(cut) {
                            cut += 1;
                        }
                        *b = b[cut..].to_string();
                    }
                }
            });
        }

        let chat = chat.clone();
        let app = app.clone();
        std::thread::spawn(move || {
            for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                if chat.generation.load(Ordering::SeqCst) != generation {
                    return;
                }
                let parsed = chat.adapter.lock().parse(&line);
                if !parsed.replies.is_empty() {
                    let _ = chat.write_lines(&parsed.replies);
                }
                for event in parsed.events {
                    let auto = match &event {
                        ChatEvent::PermissionRequest { request_id, .. }
                            if auto_approve_on(&app, &chat.sub_agent_id) =>
                        {
                            Some(request_id.clone())
                        }
                        _ => None,
                    };
                    chat.publish(&app, event);
                    // Auto Approve on (agent or session): same rule as the
                    // terminal, where the PreToolUse hook answers "allow".
                    if let Some(request_id) = auto {
                        let lines = chat.adapter.lock().permission(&request_id, Decision::Allow);
                        if !lines.is_empty() && chat.write_lines(&lines).is_ok() {
                            chat.publish(
                                &app,
                                ChatEvent::PermissionResolved {
                                    request_id,
                                    decision: "auto".into(),
                                },
                            );
                        }
                    }
                }
            }
            if chat.generation.load(Ordering::SeqCst) != generation {
                return; // closed or replaced on purpose
            }
            let code = chat
                .proc
                .lock()
                .take()
                .and_then(|mut p| p.child.wait().ok())
                .and_then(|s| s.code());
            let stderr = stderr_buf.lock().trim().to_string();
            if chat.turn_active.load(Ordering::SeqCst) {
                chat.publish(
                    &app,
                    ChatEvent::TurnEnd {
                        status: "error".into(),
                        duration_ms: 0,
                        error: Some(if stderr.is_empty() {
                            "The agent process stopped".into()
                        } else {
                            clip(&stderr)
                        }),
                    },
                );
            }
            chat.publish(
                &app,
                ChatEvent::Exited {
                    code,
                    stderr: clip(&stderr),
                },
            );
        });
        Ok(())
    }
}

// ── Commands ─────────────────────────────────────────────────────────────

/// The user's choice for new chats: on until they turn it off.
fn auto_mode_file() -> std::path::PathBuf {
    crate::commands::hook::hook_data_dir().join("agent-chat-auto-mode")
}

fn auto_mode_default() -> bool {
    std::fs::read_to_string(auto_mode_file())
        .map(|s| s.trim() != "0")
        .unwrap_or(true)
}

/// agent-chat:auto-mode — the switch in the composer. It applies right away,
/// even mid-turn; a permission request already open waits for the user.
#[tauri::command]
pub fn agent_chat_auto_mode(
    app: tauri::AppHandle,
    sub_agent_id: String,
    on: bool,
) -> Result<(), String> {
    let chat = global().get(&sub_agent_id)?;
    let running = chat.proc.lock().is_some();
    if running {
        let lines = chat.adapter.lock().auto_mode(on);
        chat.write_lines(&lines)?;
    }
    chat.publish(&app, ChatEvent::AutoMode { on });
    let file = auto_mode_file();
    if let Some(dir) = file.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    std::fs::write(file, if on { "1" } else { "0" }).map_err(|e| e.to_string())
}

// ── Chosen view, remembered across launches ──────────────────────────────

const MAX_REMEMBERED_VIEWS: usize = 300;
static VIEWS_LOCK: Mutex<()> = Mutex::new(());

fn views_file() -> std::path::PathBuf {
    crate::commands::hook::hook_data_dir().join("agent-chat-views.json")
}

fn read_views(path: &std::path::Path) -> Vec<String> {
    std::fs::read(path)
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default()
}

/// Updates the list of conversations shown as a chat (most recent last).
fn remember_view_in(path: &std::path::Path, session_id: &str, chat: bool) {
    let _guard = VIEWS_LOCK.lock();
    let mut ids = read_views(path);
    if !chat && !ids.iter().any(|id| id == session_id) {
        return;
    }
    ids.retain(|id| id != session_id);
    if chat {
        ids.push(session_id.to_string());
    }
    let extra = ids.len().saturating_sub(MAX_REMEMBERED_VIEWS);
    ids.drain(..extra);
    if let Some(dir) = path.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    if let Ok(json) = serde_json::to_vec(&ids) {
        let _ = crate::commands::atomic_file::write(path, &json, true);
    }
}

/// Was the conversation shown as a chat last time? Then it resumes as a chat
/// (app restart, standby, session resume).
pub fn was_in_chat(session_id: &str) -> bool {
    read_views(&views_file()).iter().any(|id| id == session_id)
}

/// Marks the switch in progress; Drop clears it on errors too.
struct Switching<'a>(&'a AgentChatManager, String);

impl<'a> Switching<'a> {
    fn begin(manager: &'a AgentChatManager, id: &str) -> Result<Self, String> {
        if !manager.switching.lock().insert(id.to_string()) {
            return Err("A view switch is already in progress".into());
        }
        Ok(Self(manager, id.to_string()))
    }
}

impl Drop for Switching<'_> {
    fn drop(&mut self) {
        self.0.switching.lock().remove(&self.1);
    }
}

/// agent-chat:open — moves the agent to chat view: the TUI exits the PTY and the
/// conversation continues here, on the same session id. Idempotent.
#[tauri::command]
pub async fn agent_chat_open(
    app: tauri::AppHandle,
    agents: tauri::State<'_, Arc<SubAgentManager>>,
    sub_agent_id: String,
) -> Result<ChatSnapshot, String> {
    let manager = global().clone();
    if let Ok(chat) = manager.get(&sub_agent_id) {
        return Ok(chat.snapshot());
    }
    let _switching = Switching::begin(&manager, &sub_agent_id)?;
    let target = agents.chat_target(&sub_agent_id)?;
    let adapter = adapter_for(&target.provider)
        .ok_or_else(|| format!("Chat view is not available for {}", target.provider))?;

    let agents_arc = Arc::clone(agents.inner());
    let id = sub_agent_id.clone();
    tauri::async_runtime::spawn_blocking(move || agents_arc.chat_exit_tui(&id))
        .await
        .map_err(|e| e.to_string())??;

    let history = {
        let (provider, sid, account) = (
            target.provider.clone(),
            target.session_id.clone(),
            target.account.clone(),
        );
        tauri::async_runtime::spawn_blocking(move || load_history(&provider, &sid, account))
            .await
            .unwrap_or_default()
    };
    let chat = attach(
        &app,
        &manager,
        agents.inner(),
        &sub_agent_id,
        target,
        adapter,
        history,
    );
    Ok(chat.snapshot())
}

/// Registers an agent's chat and tells the UI the pane is in chat view.
fn attach(
    app: &tauri::AppHandle,
    manager: &AgentChatManager,
    agents: &Arc<SubAgentManager>,
    sub_agent_id: &str,
    target: crate::commands::subagent::ChatTarget,
    adapter: Box<dyn ChatAdapter>,
    history: Vec<ChatEvent>,
) -> Arc<Chat> {
    let mut log = EventLog::default();
    for event in history {
        log.push(event);
    }
    let chat = Arc::new(Chat {
        sub_agent_id: sub_agent_id.to_string(),
        provider: target.provider,
        spawn: ChatSpawn {
            cwd: target.cwd,
            session_id: target.session_id,
            new_session: false,
            model: target.model,
            effort: target.effort,
        },
        account: target.account,
        adapter: Mutex::new(adapter),
        proc: Mutex::new(None),
        generation: AtomicU64::new(0),
        log: Mutex::new(log),
        turn_active: AtomicBool::new(false),
        interrupted: AtomicBool::new(false),
        turn_started: Mutex::new(None),
        pending_permissions: Mutex::new(HashSet::new()),
        auto_mode: AtomicBool::new(auto_mode_default()),
    });
    remember_view_in(&views_file(), &chat.spawn.session_id, true);
    manager
        .chats
        .lock()
        .insert(sub_agent_id.to_string(), chat.clone());
    agents.chat_set_status(app, sub_agent_id, SubAgentStatus::Idle);
    let _ = app.emit(
        "agent-chat:mode",
        json!({ "subAgentId": sub_agent_id, "chat": true }),
    );
    chat
}

/// An agent born in chat view: no TUI to exit and no history
/// to read, the spawn prompt is the first message.
pub(crate) fn open_fresh(
    app: &tauri::AppHandle,
    agents: &Arc<SubAgentManager>,
    sub_agent_id: &str,
    prompt: &str,
    credit: bool,
) -> Result<(), String> {
    let manager = global().clone();
    {
        let _switching = Switching::begin(&manager, sub_agent_id)?;
        agents.chat_set_status(app, sub_agent_id, SubAgentStatus::Idle);
        let target = agents.chat_target(sub_agent_id)?;
        let adapter = adapter_for(&target.provider)
            .ok_or_else(|| format!("Chat view is not available for {}", target.provider))?;
        // The tailer answers in the terminal: here there is only the shell.
        if let Some(tailer) = crate::commands::session_tailer::global_tailer() {
            tailer.stop_tailing(sub_agent_id);
        }
        attach(
            app,
            &manager,
            agents,
            sub_agent_id,
            target,
            adapter,
            Vec::new(),
        );
    }
    send_text(app, sub_agent_id, prompt, credit)
}

/// A resumed agent that was shown as a chat: its PTY only holds the shell, so
/// the history is read back and the chat reopens without going through the TUI.
pub(crate) fn open_resumed(
    app: &tauri::AppHandle,
    agents: &Arc<SubAgentManager>,
    sub_agent_id: &str,
) -> Result<(), String> {
    let manager = global().clone();
    let _switching = Switching::begin(&manager, sub_agent_id)?;
    agents.chat_set_status(app, sub_agent_id, SubAgentStatus::Idle);
    let target = agents.chat_target(sub_agent_id)?;
    let adapter = adapter_for(&target.provider)
        .ok_or_else(|| format!("Chat view is not available for {}", target.provider))?;
    if let Some(tailer) = crate::commands::session_tailer::global_tailer() {
        tailer.stop_tailing(sub_agent_id);
    }
    let history = load_history(&target.provider, &target.session_id, target.account.clone());
    attach(
        app,
        &manager,
        agents,
        sub_agent_id,
        target,
        adapter,
        history,
    );
    Ok(())
}

/// A user message opens a turn.
fn send_text(
    app: &tauri::AppHandle,
    sub_agent_id: &str,
    text: &str,
    credit: bool,
) -> Result<(), String> {
    let text = text.trim().to_string();
    if text.is_empty() {
        return Err("Empty message".into());
    }
    let manager = global().clone();
    let chat = manager.get(sub_agent_id)?;
    if chat.turn_active.load(Ordering::SeqCst) {
        return Err("A turn is already running".into());
    }
    manager.ensure_process(app, &chat)?;
    chat.publish(
        app,
        ChatEvent::User {
            id: uuid::Uuid::new_v4().to_string(),
            text: text.clone(),
        },
    );
    chat.publish(app, ChatEvent::TurnStart);
    let lines = chat.adapter.lock().user_message(&text);
    if let Err(err) = chat.write_lines(&lines) {
        chat.publish(
            app,
            ChatEvent::TurnEnd {
                status: "error".into(),
                duration_ms: 0,
                error: Some(err.clone()),
            },
        );
        return Err(err);
    }
    if credit {
        app.state::<Arc<SubAgentManager>>()
            .chat_credit_prompt(sub_agent_id, &text);
    }
    Ok(())
}

/// agent-chat:close — back to the terminal: the chat process stops and the
/// TUI restarts in the PTY, resuming the same conversation.
#[tauri::command]
pub async fn agent_chat_close(
    app: tauri::AppHandle,
    agents: tauri::State<'_, Arc<SubAgentManager>>,
    sub_agent_id: String,
) -> Result<(), String> {
    let manager = global().clone();
    let _switching = Switching::begin(&manager, &sub_agent_id)?;
    let chat = manager.get(&sub_agent_id)?;
    if chat.turn_active.load(Ordering::SeqCst) {
        return Err("The agent is busy: stop the turn first".into());
    }
    chat.kill();
    remember_view_in(&views_file(), &chat.spawn.session_id, false);
    manager.chats.lock().remove(&sub_agent_id);
    let _ = app.emit(
        "agent-chat:mode",
        json!({ "subAgentId": sub_agent_id, "chat": false }),
    );

    let agents_arc = Arc::clone(agents.inner());
    let id = sub_agent_id.clone();
    let app2 = app.clone();
    tauri::async_runtime::spawn_blocking(move || agents_arc.chat_relaunch_tui(&app2, &id))
        .await
        .map_err(|e| e.to_string())?
}

/// agent-chat:snapshot — chat state for a UI that (re)mounts.
#[tauri::command]
pub fn agent_chat_snapshot(sub_agent_id: String) -> Option<ChatSnapshot> {
    global().get(&sub_agent_id).ok().map(|chat| chat.snapshot())
}

/// agent-chat:active — the agents currently in chat view.
#[tauri::command]
pub fn agent_chat_active() -> Vec<String> {
    global().chats.lock().keys().cloned().collect()
}

/// agent-chat:send — a user message opens a turn.
#[tauri::command]
pub async fn agent_chat_send(
    app: tauri::AppHandle,
    sub_agent_id: String,
    text: String,
) -> Result<(), String> {
    send_text(&app, &sub_agent_id, &text, true)
}

/// agent-chat:permission — the user's answer to a permission request.
#[tauri::command]
pub fn agent_chat_permission(
    app: tauri::AppHandle,
    sub_agent_id: String,
    request_id: String,
    decision: String,
) -> Result<(), String> {
    let decision = Decision::parse(&decision)?;
    let chat = global().get(&sub_agent_id)?;
    let lines = chat.adapter.lock().permission(&request_id, decision);
    if lines.is_empty() {
        return Err("This request is no longer pending".into());
    }
    chat.write_lines(&lines)?;
    chat.publish(
        &app,
        ChatEvent::PermissionResolved {
            request_id,
            decision: decision.as_str().into(),
        },
    );
    Ok(())
}

/// agent-chat:interrupt — stops the turn. It asks the provider first; if the
/// turn does not close within a few seconds the process is killed (the
/// conversation stays: the next message restarts it with resume).
#[tauri::command]
pub fn agent_chat_interrupt(app: tauri::AppHandle, sub_agent_id: String) -> Result<(), String> {
    let chat = global().get(&sub_agent_id)?;
    if !chat.turn_active.load(Ordering::SeqCst) {
        return Ok(());
    }
    chat.interrupted.store(true, Ordering::SeqCst);
    let lines = chat.adapter.lock().interrupt();
    let asked = chat.write_lines(&lines).is_ok() && !lines.is_empty();
    let generation = chat.generation.load(Ordering::SeqCst);
    std::thread::spawn(move || {
        if asked {
            let deadline =
                std::time::Instant::now() + std::time::Duration::from_millis(INTERRUPT_GRACE_MS);
            while std::time::Instant::now() < deadline {
                if !chat.turn_active.load(Ordering::SeqCst) {
                    return;
                }
                std::thread::sleep(std::time::Duration::from_millis(50));
            }
        }
        if !chat.turn_active.load(Ordering::SeqCst)
            || chat.generation.load(Ordering::SeqCst) != generation
        {
            return;
        }
        chat.kill();
        chat.interrupted.store(true, Ordering::SeqCst);
        chat.publish(
            &app,
            ChatEvent::TurnEnd {
                status: "interrupted".into(),
                duration_ms: 0,
                error: None,
            },
        );
    });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn kinds(events: &[ChatEvent]) -> Vec<String> {
        events
            .iter()
            .map(|e| {
                serde_json::to_value(e).unwrap()["kind"]
                    .as_str()
                    .unwrap()
                    .to_string()
            })
            .collect()
    }

    #[test]
    fn the_chosen_view_is_remembered_per_conversation() {
        let path = std::env::temp_dir().join(format!("po-views-{}.json", uuid::Uuid::new_v4()));
        remember_view_in(&path, "a", true);
        remember_view_in(&path, "b", true);
        remember_view_in(&path, "a", true);
        assert_eq!(read_views(&path), vec!["b", "a"]);
        remember_view_in(&path, "b", false);
        assert_eq!(read_views(&path), vec!["a"]);
        for i in 0..MAX_REMEMBERED_VIEWS {
            remember_view_in(&path, &format!("s{i}"), true);
        }
        let ids = read_views(&path);
        assert_eq!(ids.len(), MAX_REMEMBERED_VIEWS);
        assert!(!ids.contains(&"a".to_string()), "the oldest one goes first");
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn claude_command_resumes_before_print_and_never_sets_a_permission_mode() {
        let (bin, argv) = ClaudeAdapter::default().command(&ChatSpawn {
            cwd: "/w".into(),
            session_id: "sid-1".into(),
            new_session: false,
            model: Some("opus".into()),
            effort: None,
        });
        assert_eq!(bin, "claude");
        assert_eq!(&argv[..3], ["--resume", "sid-1", "-p"]);
        // Agent born in chat: the id is set, there is nothing to resume.
        let (_, fresh) = ClaudeAdapter::default().command(&ChatSpawn {
            cwd: "/w".into(),
            session_id: "sid-2".into(),
            new_session: true,
            model: None,
            effort: None,
        });
        assert_eq!(&fresh[..3], ["--session-id", "sid-2", "-p"]);
        assert!(argv
            .windows(2)
            .any(|w| w == ["--permission-prompt-tool", "stdio"]));
        assert!(argv.contains(&"--include-partial-messages".to_string()));
        assert!(!argv
            .iter()
            .any(|a| a.contains("permission-mode") || a.contains("dangerously")));
    }

    #[test]
    fn claude_auto_mode_is_a_control_request_and_follows_the_cli() {
        let mut a = ClaudeAdapter::default();
        let on: Value = serde_json::from_str(&a.auto_mode(true)[0]).unwrap();
        assert_eq!(
            on["request"],
            json!({ "subtype": "set_permission_mode", "mode": "auto" })
        );
        let off: Value = serde_json::from_str(&a.auto_mode(false)[0]).unwrap();
        assert_eq!(off["request"]["mode"], "default");
        assert_ne!(on["request_id"], off["request_id"]);

        let status = a
            .parse(r#"{"type":"system","subtype":"status","permissionMode":"auto"}"#)
            .events;
        assert_eq!(status, [ChatEvent::AutoMode { on: true }]);
        // A CLI that does not know "auto": the chat stays open, the switch turns off.
        let refused = format!(
            r#"{{"type":"control_response","response":{{"subtype":"error","request_id":{},"error":"x"}}}}"#,
            on["request_id"]
        );
        assert_eq!(
            a.parse(&refused).events,
            [ChatEvent::AutoMode { on: false }]
        );
    }

    #[test]
    fn claude_stream_becomes_deltas_tools_and_turn_end() {
        let mut a = ClaudeAdapter::default();
        let mut events = Vec::new();
        for line in [
            r#"{"type":"system","subtype":"init","session_id":"s1","model":"m"}"#,
            r#"{"type":"stream_event","api_message_id":"msg1","parent_tool_use_id":null,"event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"He"}}}"#,
            r#"{"type":"stream_event","api_message_id":"msg1","parent_tool_use_id":null,"event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"llo"}}}"#,
            r#"{"type":"assistant","parent_tool_use_id":null,"message":{"id":"msg1","content":[{"type":"text","text":"Hello"}]}}"#,
            r#"{"type":"stream_event","api_message_id":"msg2","parent_tool_use_id":null,"event":{"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"t1","name":"Write"}}}"#,
            r#"{"type":"assistant","parent_tool_use_id":null,"message":{"id":"msg2","content":[{"type":"tool_use","id":"t1","name":"Write","input":{"file_path":"a.txt"}}]}}"#,
            r#"{"type":"user","parent_tool_use_id":null,"message":{"content":[{"type":"tool_result","tool_use_id":"t1","content":"ok"}]}}"#,
            r#"{"type":"result","subtype":"success","is_error":false}"#,
        ] {
            events.extend(a.parse(line).events);
        }
        assert_eq!(
            kinds(&events),
            [
                "session_init",
                "text_delta",
                "text_delta",
                "tool_start",
                "tool_input",
                "tool_end",
                "turn_end"
            ]
        );
        assert_eq!(
            events[1],
            ChatEvent::TextDelta {
                message_id: "msg1:0".into(),
                delta: "He".into()
            }
        );
    }

    #[test]
    fn claude_full_text_is_used_only_without_partials() {
        let mut a = ClaudeAdapter::default();
        let line = r#"{"type":"assistant","parent_tool_use_id":null,"message":{"id":"m","content":[{"type":"text","text":"everything"}]}}"#;
        assert_eq!(
            a.parse(line).events,
            [ChatEvent::TextDelta {
                message_id: "m:0".into(),
                delta: "everything".into()
            }]
        );
    }

    #[test]
    fn claude_nested_agent_output_stays_out_of_the_chat() {
        let mut a = ClaudeAdapter::default();
        let line = r#"{"type":"assistant","parent_tool_use_id":"task1","message":{"id":"m","content":[{"type":"text","text":"internal"}]}}"#;
        assert!(a.parse(line).events.is_empty());
    }

    #[test]
    fn claude_permission_waits_for_the_user_and_echoes_the_original_input() {
        let mut a = ClaudeAdapter::default();
        let parsed = a.parse(
            r#"{"type":"control_request","request_id":"r1","request":{"subtype":"can_use_tool","tool_name":"Write","description":"hello.txt","input":{"file_path":"hello.txt","content":"hello"},"permission_suggestions":[{"type":"setMode","mode":"acceptEdits","destination":"session"}],"tool_use_id":"t1"}}"#,
        );
        // No automatic reply: the user decides.
        assert!(parsed.replies.is_empty());
        assert!(
            matches!(&parsed.events[0], ChatEvent::PermissionRequest { can_always: true, title, .. } if title == "hello.txt")
        );

        let allow: Value = serde_json::from_str(&a.permission("r1", Decision::Allow)[0]).unwrap();
        assert_eq!(allow["response"]["request_id"], "r1");
        assert_eq!(allow["response"]["response"]["behavior"], "allow");
        assert_eq!(
            allow["response"]["response"]["updatedInput"]["content"],
            "hello"
        );
        assert!(allow["response"]["response"]
            .get("updatedPermissions")
            .is_none());
        // Already answered: no double send.
        assert!(a.permission("r1", Decision::Deny).is_empty());
    }

    #[test]
    fn claude_deny_and_unknown_control_requests() {
        let mut a = ClaudeAdapter::default();
        a.parse(r#"{"type":"control_request","request_id":"r2","request":{"subtype":"can_use_tool","tool_name":"Bash","input":{"command":"rm -rf x"}}}"#);
        let deny: Value = serde_json::from_str(&a.permission("r2", Decision::Deny)[0]).unwrap();
        assert_eq!(deny["response"]["response"]["behavior"], "deny");

        let parsed = a.parse(
            r#"{"type":"control_request","request_id":"r3","request":{"subtype":"mcp_message"}}"#,
        );
        let reply: Value = serde_json::from_str(&parsed.replies[0]).unwrap();
        assert_eq!(reply["response"]["subtype"], "error");
    }

    #[test]
    fn log_merges_deltas_of_the_same_message() {
        let mut log = EventLog::default();
        for delta in ["a", "b", "c"] {
            log.push(ChatEvent::TextDelta {
                message_id: "m:0".into(),
                delta: delta.into(),
            });
        }
        log.push(ChatEvent::TextDelta {
            message_id: "m:1".into(),
            delta: "d".into(),
        });
        assert_eq!(log.seq, 4);
        assert_eq!(log.events.len(), 2);
        assert_eq!(
            log.events[0],
            ChatEvent::TextDelta {
                message_id: "m:0".into(),
                delta: "abc".into()
            }
        );
    }

    #[test]
    fn history_keeps_conversation_and_drops_system_wrappers() {
        let lines: Vec<String> = [
            r#"{"type":"user","uuid":"u1","message":{"content":"hello"}}"#,
            r#"{"type":"user","uuid":"u2","message":{"content":"<command-name>/clear</command-name>"}}"#,
            r#"{"type":"user","uuid":"u3","isMeta":true,"message":{"content":"meta"}}"#,
            r#"{"type":"assistant","uuid":"a1","message":{"content":[{"type":"text","text":"here I am"},{"type":"tool_use","id":"t1","name":"Read","input":{"file_path":"x"}}]}}"#,
            r#"{"type":"user","uuid":"u4","message":{"content":[{"type":"tool_result","tool_use_id":"t1","content":[{"type":"text","text":"data"}]}]}}"#,
            r#"{"type":"assistant","uuid":"a2","isSidechain":true,"message":{"content":[{"type":"text","text":"internal"}]}}"#,
        ]
        .iter()
        .map(|s| s.to_string())
        .collect();
        let events = claude_history_events(&lines);
        assert_eq!(
            kinds(&events),
            ["user", "text_delta", "tool_start", "tool_input", "tool_end"]
        );
        assert_eq!(
            events[4],
            ChatEvent::ToolEnd {
                tool_id: "t1".into(),
                is_error: false,
                output: "data".into()
            }
        );
    }

    /// Live test against the installed CLI (uses up a turn): creates a
    /// conversation, resumes it the way the chat does, checks delta
    /// streaming, a permission request answered by the user, and stop.
    /// `cargo test --lib agent_chat::tests::live_claude_chat -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn live_claude_chat() {
        use std::process::Command;
        let dir =
            std::env::temp_dir().join(format!("promptops-chat-live-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let sid = uuid::Uuid::new_v4().to_string();
        // The conversation starts elsewhere (in the terminal, in the app): here, a headless turn.
        let mut seed = Command::new("claude");
        seed.args(["-p", "--session-id", &sid, "Reply only: ready"])
            .current_dir(&dir);
        crate::commands::turn_runner::apply_turn_env(&mut seed, &HashMap::new());
        assert!(seed.output().unwrap().status.success(), "seed turn failed");

        let mut adapter = ClaudeAdapter::default();
        let (bin, argv) = adapter.command(&ChatSpawn {
            cwd: dir.to_string_lossy().into(),
            session_id: sid.clone(),
            new_session: false,
            model: None,
            effort: None,
        });
        let mut cmd = Command::new(bin);
        cmd.args(argv)
            .current_dir(&dir)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        crate::commands::turn_runner::apply_turn_env(&mut cmd, &HashMap::new());
        let mut child = cmd.spawn().unwrap();
        let mut stdin = child.stdin.take().unwrap();
        let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
        let send = |stdin: &mut ChildStdin, batch: Vec<String>| {
            for l in batch {
                stdin.write_all(l.as_bytes()).unwrap();
                stdin.write_all(b"\n").unwrap();
            }
            stdin.flush().unwrap();
        };

        // Turn 1: a tool with a permission, decided "by the user".
        send(&mut stdin, adapter.user_message("Create the file hello.txt containing hello using the Write tool, then write three sentences about Turin."));
        let (mut deltas, mut asked, mut tool_done, mut resumed) = (0, false, false, false);
        loop {
            let line = lines
                .next()
                .expect("stream closed before turn end")
                .unwrap();
            let parsed = adapter.parse(&line);
            assert!(
                parsed.replies.is_empty(),
                "nothing may be answered automatically: {:?}",
                parsed.replies
            );
            let mut done = false;
            for event in parsed.events {
                match event {
                    ChatEvent::SessionInit {
                        provider_session_id,
                        ..
                    } => resumed = provider_session_id == sid,
                    ChatEvent::TextDelta { .. } => deltas += 1,
                    ChatEvent::PermissionRequest {
                        request_id,
                        tool_name,
                        ..
                    } => {
                        assert_eq!(tool_name, "Write");
                        asked = true;
                        send(&mut stdin, adapter.permission(&request_id, Decision::Allow));
                    }
                    ChatEvent::ToolEnd { is_error, .. } => tool_done = !is_error,
                    ChatEvent::TurnEnd { status, .. } => {
                        assert_eq!(status, "done");
                        done = true;
                    }
                    _ => {}
                }
            }
            if done {
                break;
            }
        }
        assert!(resumed, "the chat must continue the same provider session");
        assert!(asked, "the write must go through a permission request");
        assert!(tool_done && dir.join("hello.txt").is_file());
        assert!(deltas > 3, "text must arrive in deltas, got {deltas}");

        // Turn 2 on the same process: stop mid-answer.
        send(
            &mut stdin,
            adapter.user_message("Write a 1500-word essay on the history of Turin."),
        );
        let (mut seen, mut stopped_at) = (0, None);
        let start = std::time::Instant::now();
        loop {
            let line = lines
                .next()
                .expect("stream closed before turn end")
                .unwrap();
            let mut done = false;
            for event in adapter.parse(&line).events {
                match event {
                    ChatEvent::TextDelta { .. } => {
                        seen += 1;
                        if seen == 10 {
                            send(&mut stdin, adapter.interrupt());
                            stopped_at = Some(std::time::Instant::now());
                        }
                    }
                    ChatEvent::TurnEnd { .. } => done = true,
                    _ => {}
                }
            }
            if done {
                break;
            }
        }
        let stop_latency = stopped_at
            .expect("the essay never started streaming")
            .elapsed();
        eprintln!("live: {deltas} deltas in turn 1; stop closed the turn in {stop_latency:?} (turn ran {:?}, {seen} deltas)", start.elapsed());
        assert!(
            stop_latency < std::time::Duration::from_secs(3),
            "stop must end the turn quickly"
        );
        drop(stdin);
        let _ = child.wait();
        let _ = std::fs::remove_dir_all(&dir);
    }
}
