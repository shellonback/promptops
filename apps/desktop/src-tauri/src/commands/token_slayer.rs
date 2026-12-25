//! token_slayer: what the built-in plugin Token Slayer reads from an agent.
//!
//! When a turn ends, the web app asks about a Claude Code or Codex agent: the
//! advice the CLI shows near the input ("Run /compact", "/clear to save…"),
//! how much context the last call used, and whether the input is empty. This
//! side only reads: the web app decides and writes.

use std::sync::Arc;

use serde::Serialize;
use serde_json::Value;

use crate::commands::session::{provider_home_for_config, SessionManager};
use crate::commands::session_model::conversation_tail;
use crate::commands::subagent::SubAgentManager;

/// Non-empty rows at the bottom of the screen: input, footer and tips live
/// there. Above is the conversation, which may quote the same commands.
const FOOTER_ROWS: usize = 6;

#[derive(Serialize, Default, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SlayerReading {
    /// Text around the input, without the line the person is typing.
    pub footer: String,
    /// Some(true) only when the input is on screen and empty.
    pub input_empty: Option<bool>,
    pub context_tokens: Option<i64>,
    /// None = window not known for sure.
    pub context_window: Option<i64>,
}

/// One agent (`sub_agent_id`), or the main agent of the session.
#[tauri::command]
pub async fn token_slayer_read(
    sessions: tauri::State<'_, Arc<SessionManager>>,
    subs: tauri::State<'_, Arc<SubAgentManager>>,
    session_id: String,
    sub_agent_id: Option<String>,
) -> Result<Option<SlayerReading>, String> {
    let (sessions, subs) = (sessions.inner().clone(), subs.inner().clone());
    tauri::async_runtime::spawn_blocking(move || {
        let (screen, meta) = match sub_agent_id.as_deref() {
            Some(id) => {
                if subs.ctl_is_raw_shell(id) {
                    return None;
                }
                (subs.ctl_screen(id), subs.model_lookup_by_agent(id))
            }
            None => (
                sessions.live_screen(&session_id),
                sessions.model_lookup(&session_id),
            ),
        };
        let (provider, cwd, conversation, account) = meta?;
        if provider != "claude-code-cli" && provider != "codex" {
            return None;
        }
        let (raw, cols, rows) = screen?;
        let mut reading = read_screen(&raw, cols, rows);
        let home = provider_home_for_config(&provider, account);
        let lines = conversation_tail(
            &provider,
            cwd.as_deref(),
            conversation.as_deref(),
            home.as_deref(),
        );
        (reading.context_tokens, reading.context_window) = if provider == "codex" {
            codex_context(&lines)
        } else {
            claude_context(&lines)
        };
        Some(reading)
    })
    .await
    .map_err(|e| e.to_string())
}

fn read_screen(raw: &[u8], cols: u16, rows: u16) -> SlayerReading {
    let (cols, rows) = (cols.max(20), rows.max(5));
    let nz = |n: u16| std::num::NonZeroU16::new(n).unwrap_or(std::num::NonZeroU16::MIN);
    let mut parser = vt100::Parser::new(nz(rows), nz(cols), 0);
    parser.process(raw);
    let screen = parser.screen();
    let text: Vec<String> = screen
        .rows(0, cols)
        .map(|l| l.trim_end().to_string())
        .collect();

    // Last row that starts with the input marker (❯ Claude, › Codex).
    let input_row = text.iter().rposition(|l| {
        matches!(
            l.trim_start_matches(['│', ' ']).chars().next(),
            Some('❯' | '›')
        )
    });
    let input_empty = input_row.map(|row| {
        let mut after_marker = false;
        (0..cols).all(|col| {
            let Some(cell) = screen.cell(row as u16, col) else { return true };
            let c = cell.contents();
            if !after_marker {
                after_marker = c == "❯" || c == "›";
                return true;
            }
            // The CLI's placeholder is dim; the cursor is inverse.
            c.trim().is_empty() || c == "│" || c == "\u{a0}" || cell.dim() || cell.inverse()
        })
        // Multi-line input: the row below is neither a border nor empty.
        && text.get(row + 1).is_none_or(|l| {
            let l = l.trim();
            l.is_empty() || l.starts_with(['─', '╰', '━'])
        })
    });

    let mut footer: Vec<&str> = text
        .iter()
        .enumerate()
        .rev()
        .filter(|(i, l)| Some(*i) != input_row && !l.trim().trim_matches(['─', '━']).is_empty())
        .map(|(_, l)| l.trim())
        .take(FOOTER_ROWS)
        .collect();
    footer.reverse();
    SlayerReading {
        footer: footer.join("\n"),
        input_empty,
        ..Default::default()
    }
}

/// Codex writes its window and last usage in the rollout.
fn codex_context(lines: &[String]) -> (Option<i64>, Option<i64>) {
    for line in lines.iter().rev() {
        if line.contains("\"type\":\"compacted\"") || line.contains("\"context_compacted\"") {
            return (None, None);
        }
        if !line.contains("\"token_count\"") {
            continue;
        }
        let Ok(v) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        let info = &v["payload"]["info"];
        if let Some(used) = info["last_token_usage"]["input_tokens"].as_i64() {
            return (
                Some(used),
                info["model_context_window"].as_i64().filter(|w| *w > 0),
            );
        }
    }
    (None, None)
}

/// Last call of the main conversation: input + cache. After a compaction the
/// old reading no longer holds.
fn claude_context(lines: &[String]) -> (Option<i64>, Option<i64>) {
    for line in lines.iter().rev() {
        if line.contains("\"compact_boundary\"") {
            return (None, None);
        }
        if !line.contains("\"usage\"") {
            continue;
        }
        let Ok(v) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        if v["type"] != "assistant" || v["isSidechain"] == true {
            continue;
        }
        let message = &v["message"];
        let n = |key: &str| message["usage"][key].as_i64().unwrap_or(0);
        let used =
            n("input_tokens") + n("cache_read_input_tokens") + n("cache_creation_input_tokens");
        if used <= 0 {
            continue; // synthetic messages
        }
        let window = claude_window(message["model"].as_str().unwrap_or(""), used);
        return (Some(used), window);
    }
    (None, None)
}

/// Window of a Claude model. 1M from family 5 on; earlier models depend on the
/// plan, so it stays unknown until the usage goes past 200k.
fn claude_window(model: &str, used: i64) -> Option<i64> {
    if used > 200_000 || model.contains("[1m]") {
        return Some(1_000_000);
    }
    if model.contains("haiku-4") {
        return Some(200_000);
    }
    let major = model
        .strip_prefix("claude-")?
        .split('-')
        .find_map(|part| part.parse::<u32>().ok())?;
    (5..100).contains(&major).then_some(1_000_000)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn screen(body: &str) -> SlayerReading {
        read_screen(body.replace('\n', "\r\n").as_bytes(), 80, 20)
    }

    #[test]
    fn claude_empty_input_and_tip() {
        let r = screen(
            "done\n────\n❯ \n────\n  Context low (91% context used) · Run /compact to compact",
        );
        assert_eq!(r.input_empty, Some(true));
        assert!(r.footer.contains("91% context used"));
    }

    #[test]
    fn dim_placeholder_is_empty_but_typed_text_is_not() {
        assert_eq!(
            screen("› \x1b[2mAsk Codex to do anything\x1b[0m\n\n  42% context left").input_empty,
            Some(true)
        );
        assert_eq!(screen("❯ fix the lo\n────").input_empty, Some(false));
        assert_eq!(screen("❯ \n  second line\n────").input_empty, Some(false));
    }

    #[test]
    fn typed_text_never_reaches_the_footer_and_no_input_is_unknown() {
        assert!(!screen("❯ please run /compact\n────")
            .footer
            .contains("/compact"));
        assert_eq!(screen("Do you want to proceed?").input_empty, None);
    }

    #[test]
    fn claude_usage_window_and_boundary() {
        let msg = r#"{"type":"assistant","message":{"model":"claude-opus-5-5","usage":{"input_tokens":2,"cache_read_input_tokens":700000,"cache_creation_input_tokens":98}}}"#;
        let side = r#"{"type":"assistant","isSidechain":true,"message":{"model":"claude-haiku-5-5","usage":{"input_tokens":9}}}"#;
        assert_eq!(
            claude_context(&[msg.into(), side.into()]),
            (Some(700_100), Some(1_000_000))
        );
        let boundary = r#"{"type":"system","subtype":"compact_boundary"}"#;
        assert_eq!(claude_context(&[msg.into(), boundary.into()]), (None, None));
        assert_eq!(claude_window("claude-sonnet-4-6", 150_000), None);
        assert_eq!(
            claude_window("claude-haiku-4-5-20251001", 150_000),
            Some(200_000)
        );
        assert_eq!(claude_window("claude-3-5-sonnet-20241022", 9), None);
    }

    #[test]
    fn codex_usage_from_rollout() {
        let line = r#"{"type":"event_msg","payload":{"type":"token_count","info":{"last_token_usage":{"input_tokens":200000},"model_context_window":258400}}}"#;
        assert_eq!(
            codex_context(&[line.into()]),
            (Some(200_000), Some(258_400))
        );
        let compacted = r#"{"type":"compacted","payload":{}}"#;
        assert_eq!(
            codex_context(&[line.into(), compacted.into()]),
            (None, None)
        );
    }
}
