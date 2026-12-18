//! Search in the text of past conversations (local Claude Code
//! transcripts, in every account config dir). The text lives on this
//! machine only: nothing leaves it. Budgeted scan (most recent files
//! first, cap on bytes and on results) to stay under a second even with
//! years of history.

use serde::Serialize;
use serde_json::Value;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::sync::Arc;

const DEFAULT_LIMIT: usize = 20;
const MAX_LIMIT: usize = 50;
/// Hits per conversation: beyond this, the same chat would fill the list.
const PER_FILE: usize = 2;
/// Maximum bytes read in one search.
const BYTE_BUDGET: u64 = 600 * 1024 * 1024;
const SNIPPET_BEFORE: usize = 60;
const SNIPPET_AFTER: usize = 120;

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct HistoryHit {
    /// Id of the provider conversation (transcript name).
    pub conversation_id: String,
    pub provider: String,
    /// "user" | "assistant".
    pub role: String,
    pub snippet: String,
    /// Folder the agent was running in, when the transcript reports it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    /// ISO 8601 of the message.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub timestamp: Option<String>,
    /// PromptOps session open on this conversation, if any.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    /// Session name or agent title.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
}

/// Text written by the user or the model in a transcript line (never the
/// tool results: they are command output, not conversation).
fn message_text(line: &Value) -> Option<(String, String)> {
    let role = line.get("type").and_then(|v| v.as_str())?;
    if role != "user" && role != "assistant" {
        return None;
    }
    if line.get("isMeta").and_then(|v| v.as_bool()) == Some(true)
        || line.get("isSidechain").and_then(|v| v.as_bool()) == Some(true)
    {
        return None;
    }
    let text = match line.pointer("/message/content")? {
        Value::String(s) => s.clone(),
        Value::Array(blocks) => blocks
            .iter()
            .filter(|b| b.get("type").and_then(|v| v.as_str()) == Some("text"))
            .filter_map(|b| b.get("text").and_then(|v| v.as_str()))
            .collect::<Vec<_>>()
            .join("\n"),
        _ => return None,
    };
    (!text.trim().is_empty()).then(|| (role.to_string(), text))
}

/// Excerpt around the first occurrence, on one line, cut on character
/// boundaries.
fn snippet(text: &str, needle_lower: &str) -> Option<String> {
    let lower = text.to_lowercase();
    let at = lower.find(needle_lower)?;
    // to_lowercase can change the length in bytes: work on the lowercase
    // text, which is the one where the position is valid.
    let mut start = at.saturating_sub(SNIPPET_BEFORE);
    while !lower.is_char_boundary(start) {
        start -= 1;
    }
    let mut end = (at + needle_lower.len() + SNIPPET_AFTER).min(lower.len());
    while !lower.is_char_boundary(end) {
        end += 1;
    }
    let source = if lower.len() == text.len()
        && text.is_char_boundary(start)
        && text.is_char_boundary(end)
    {
        &text[start..end]
    } else {
        &lower[start..end]
    };
    let mut out: String = source.split_whitespace().collect::<Vec<_>>().join(" ");
    if start > 0 {
        out.insert(0, '…');
    }
    if end < lower.len() {
        out.push('…');
    }
    Some(out)
}

/// Hits of one transcript (at most PER_FILE, the most recent ones).
fn search_file(path: &Path, needle_lower: &str) -> Vec<HistoryHit> {
    let Ok(file) = std::fs::File::open(path) else {
        return Vec::new();
    };
    let conversation_id = path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_string();
    let mut hits: Vec<HistoryHit> = Vec::new();
    let mut cwd: Option<String> = None;
    for line in BufReader::new(file).lines() {
        let Ok(line) = line else { break };
        // Quick reject: most lines do not contain the word.
        if !line.to_lowercase().contains(needle_lower) {
            continue;
        }
        let Ok(value) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        if cwd.is_none() {
            cwd = value
                .get("cwd")
                .and_then(|v| v.as_str())
                .map(str::to_string);
        }
        let Some((role, text)) = message_text(&value) else {
            continue;
        };
        let Some(snippet) = snippet(&text, needle_lower) else {
            continue;
        };
        hits.push(HistoryHit {
            conversation_id: conversation_id.clone(),
            provider: "claude-code-cli".into(),
            role,
            snippet,
            cwd: value
                .get("cwd")
                .and_then(|v| v.as_str())
                .map(str::to_string)
                .or_else(|| cwd.clone()),
            timestamp: value
                .get("timestamp")
                .and_then(|v| v.as_str())
                .map(str::to_string),
            session_id: None,
            title: None,
        });
    }
    let skip = hits.len().saturating_sub(PER_FILE);
    hits.into_iter().skip(skip).rev().collect()
}

/// `.jsonl` transcripts under `<root>/projects/*/`, with modification date and size.
fn transcripts(roots: &[PathBuf]) -> Vec<(std::time::SystemTime, u64, PathBuf)> {
    let mut out = Vec::new();
    for root in roots {
        let Ok(projects) = std::fs::read_dir(root.join("projects")) else {
            continue;
        };
        for project in projects.flatten() {
            let Ok(files) = std::fs::read_dir(project.path()) else {
                continue;
            };
            for file in files.flatten() {
                let path = file.path();
                if path.extension().and_then(|e| e.to_str()) != Some("jsonl") {
                    continue;
                }
                let Ok(meta) = file.metadata() else { continue };
                out.push((
                    meta.modified().unwrap_or(std::time::UNIX_EPOCH),
                    meta.len(),
                    path,
                ));
            }
        }
    }
    out.sort_by_key(|e| std::cmp::Reverse(e.0));
    out
}

pub(crate) fn search_roots(roots: &[PathBuf], query: &str, limit: usize) -> Vec<HistoryHit> {
    let needle = query.trim().to_lowercase();
    if needle.chars().count() < 3 {
        return Vec::new();
    }
    let mut hits = Vec::new();
    let mut budget = BYTE_BUDGET;
    let mut seen = std::collections::HashSet::new();
    for (_, size, path) in transcripts(roots) {
        if hits.len() >= limit || budget < size {
            break;
        }
        budget -= size;
        // The same transcript can live in several config dirs (copied accounts).
        let name = path.file_name().map(|n| n.to_os_string());
        if !seen.insert(name) {
            continue;
        }
        hits.extend(search_file(&path, &needle));
    }
    hits.truncate(limit);
    hits
}

/// history:search — searches `query` in the text of local conversations.
#[tauri::command]
pub async fn history_search(
    sessions: tauri::State<'_, Arc<crate::commands::session::SessionManager>>,
    sub_agents: tauri::State<'_, Arc<crate::commands::subagent::SubAgentManager>>,
    query: String,
    limit: Option<usize>,
) -> Result<Vec<HistoryHit>, String> {
    let limit = limit.unwrap_or(DEFAULT_LIMIT).clamp(1, MAX_LIMIT);
    let roots: Vec<PathBuf> = crate::commands::provider_account::claude_config_roots()
        .into_iter()
        .map(|(_, dir)| dir)
        .collect();
    let mut hits =
        tauri::async_runtime::spawn_blocking(move || search_roots(&roots, &query, limit))
            .await
            .map_err(|e| e.to_string())?;
    for hit in &mut hits {
        if let Some((id, name)) = sessions.session_for_conversation(&hit.conversation_id) {
            hit.session_id = Some(id);
            hit.title = Some(name);
        } else if let Some((parent, title)) =
            sub_agents.agent_for_conversation(&hit.conversation_id)
        {
            hit.session_id = Some(parent);
            hit.title = Some(title);
        }
    }
    Ok(hits)
}

#[cfg(test)]
mod tests {
    use super::*;

    struct TempDir(PathBuf);
    impl TempDir {
        fn new() -> Self {
            let dir =
                std::env::temp_dir().join(format!("po-history-search-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }
        fn path(&self) -> &Path {
            &self.0
        }
    }
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn write(dir: &Path, project: &str, sid: &str, lines: &[&str]) {
        let folder = dir.join("projects").join(project);
        std::fs::create_dir_all(&folder).unwrap();
        std::fs::write(folder.join(format!("{sid}.jsonl")), lines.join("\n")).unwrap();
    }

    #[test]
    fn finds_user_and_assistant_text_but_not_tool_output() {
        let dir = TempDir::new();
        write(
            dir.path(),
            "-proj",
            "sid-1",
            &[
                r#"{"type":"user","cwd":"/proj","timestamp":"2026-12-01T10:00:00Z","message":{"content":"Fix the Reopen Lead bug"}}"#,
                r#"{"type":"assistant","cwd":"/proj","message":{"content":[{"type":"text","text":"Found the cause of the reopen: a shared auth.json."}]}}"#,
                r#"{"type":"user","message":{"content":[{"type":"tool_result","content":"reopen reopen reopen"}]}}"#,
                r#"{"type":"user","isMeta":true,"message":{"content":"reopen meta"}}"#,
            ],
        );
        let hits = search_roots(&[dir.path().to_path_buf()], "REOPEN", 10);
        assert_eq!(hits.len(), 2);
        assert_eq!(hits[0].role, "assistant");
        assert_eq!(hits[1].role, "user");
        assert_eq!(hits[1].cwd.as_deref(), Some("/proj"));
        assert_eq!(hits[1].conversation_id, "sid-1");
        assert!(hits[1].snippet.contains("Reopen Lead"));
    }

    #[test]
    fn short_queries_and_missing_roots_return_nothing() {
        let dir = TempDir::new();
        write(
            dir.path(),
            "-p",
            "s",
            &[r#"{"type":"user","message":{"content":"ab abc"}}"#],
        );
        assert!(search_roots(&[dir.path().to_path_buf()], "ab", 10).is_empty());
        assert!(search_roots(&[dir.path().join("nope")], "abc", 10).is_empty());
        assert_eq!(
            search_roots(&[dir.path().to_path_buf()], "abc", 10).len(),
            1
        );
    }

    #[test]
    fn caps_hits_per_conversation_and_overall() {
        let dir = TempDir::new();
        let line = r#"{"type":"user","message":{"content":"key word"}}"#;
        write(dir.path(), "-a", "one", &[line, line, line, line]);
        write(dir.path(), "-b", "two", &[line, line, line]);
        assert_eq!(
            search_roots(&[dir.path().to_path_buf()], "word", 10).len(),
            4
        );
        assert_eq!(
            search_roots(&[dir.path().to_path_buf()], "word", 3).len(),
            3
        );
    }

    #[test]
    fn snippet_is_cut_on_char_boundaries() {
        let text = format!(
            "{} but the searched word is here {}",
            "é".repeat(80),
            "ö".repeat(200)
        );
        let s = snippet(&text, "word").unwrap();
        assert!(s.starts_with('…') && s.ends_with('…'));
        assert!(s.contains("searched word"));
    }
}
