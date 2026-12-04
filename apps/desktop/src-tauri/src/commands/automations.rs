//! Scheduled automations (`automations.json`): a prompt that starts on its own
//! at a set time, as a sub-agent of a chosen session.
//!
//! ONLY the clock and the registry live here: the tick finds the due automations,
//! moves the next due time right away (so it never starts twice) and emits
//! `automation:due` to the main window. The renderer does the spawn through
//! the usual flow (guard, policy, account), then reports the outcome with
//! `automations_record_run`. No extra authority: an automation does not
//! skip confirmations and does not pick a mode.
//!
//! Missed run (app closed or late beyond `GRACE_MS`): it is NOT caught up,
//! it goes into the history as `missed` and we move on to the next one.
//!
//! Kill switch: `PROMPTOPS_AUTOMATIONS=0` stops the tick.

use std::path::PathBuf;
use std::sync::OnceLock;

use chrono::{Datelike, Duration, Local, NaiveDateTime, NaiveTime, TimeZone};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::json;
use tauri::{AppHandle, Emitter};

const FILE_VERSION: u32 = 1;
const MAX_AUTOMATIONS: usize = 50;
const MAX_RUNS: usize = 200;
const MAX_PROMPT: usize = 20_000;
const MAX_SUMMARY: usize = 1_500;
const MIN_INTERVAL_MIN: u32 = 5;
/// Beyond this delay the run is missed: no burst on restart.
const GRACE_MS: i64 = 10 * 60 * 1000;
pub const TICK_SECS: u64 = 20;

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Schedule {
    /// `daily` | `weekdays` | `weekly` | `interval`
    pub kind: String,
    /// Local `HH:MM` (unused by `interval`).
    #[serde(default)]
    pub time: String,
    /// 0 = Monday … 6 = Sunday (`weekly` only).
    #[serde(default)]
    pub weekday: u8,
    /// `interval` only.
    #[serde(default)]
    pub minutes: u32,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Automation {
    #[serde(default)]
    pub id: String,
    pub name: String,
    pub prompt: String,
    /// Session that hosts the sub-agent.
    pub session_id: String,
    #[serde(default)]
    pub session_name: String,
    /// Absent = the session's provider.
    #[serde(default)]
    pub provider: Option<String>,
    pub schedule: Schedule,
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub created_at: i64,
    #[serde(default)]
    pub next_run_at: Option<i64>,
    #[serde(default)]
    pub last_run_at: Option<i64>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Run {
    #[serde(default)]
    pub id: String,
    pub automation_id: String,
    #[serde(default)]
    pub automation_name: String,
    #[serde(default)]
    pub scheduled_for: i64,
    #[serde(default)]
    pub at: i64,
    /// `started` | `skipped` | `error` | `missed`
    pub status: String,
    #[serde(default)]
    pub detail: String,
    #[serde(default)]
    pub agent_id: Option<String>,
    #[serde(default)]
    pub manual: bool,
    /// Recap of the agent's last message at the end of the run (`automations_finish_run`).
    #[serde(default)]
    pub summary: String,
    #[serde(default)]
    pub finished_at: Option<i64>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Store {
    #[serde(default)]
    pub version: u32,
    #[serde(default)]
    pub automations: Vec<Automation>,
    #[serde(default)]
    pub runs: Vec<Run>,
}

fn enabled() -> bool {
    std::env::var("PROMPTOPS_AUTOMATIONS")
        .map(|v| v != "0")
        .unwrap_or(true)
}

fn file_path() -> PathBuf {
    crate::commands::hook::hook_data_dir().join("automations.json")
}

fn state() -> &'static Mutex<Store> {
    static STATE: OnceLock<Mutex<Store>> = OnceLock::new();
    STATE.get_or_init(|| {
        let store = std::fs::read_to_string(file_path())
            .ok()
            .and_then(|s| serde_json::from_str::<Store>(&s).ok())
            .unwrap_or_default();
        Mutex::new(store)
    })
}

/// Atomic write (tmp + rename): a crash midway does not leave a truncated file.
fn persist(store: &Store) -> Result<(), String> {
    let path = file_path();
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let mut out = store.clone();
    out.version = FILE_VERSION;
    let body = serde_json::to_string_pretty(&out).map_err(|e| e.to_string())?;
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, body).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, &path).map_err(|e| e.to_string())
}

fn now_ms() -> i64 {
    Local::now().timestamp_millis()
}

fn parse_time(raw: &str) -> Option<NaiveTime> {
    NaiveTime::parse_from_str(raw.trim(), "%H:%M").ok()
}

/// Next due time STRICTLY after `from`, in naive local time.
fn next_naive(schedule: &Schedule, from: NaiveDateTime) -> Option<NaiveDateTime> {
    if schedule.kind == "interval" {
        let minutes = schedule.minutes.max(MIN_INTERVAL_MIN) as i64;
        return Some(from + Duration::minutes(minutes));
    }
    let time = parse_time(&schedule.time)?;
    (0..8).find_map(|offset| {
        let date = from.date() + Duration::days(offset);
        let weekday = date.weekday().num_days_from_monday() as u8;
        let matches = match schedule.kind.as_str() {
            "daily" => true,
            "weekdays" => weekday < 5,
            "weekly" => weekday == schedule.weekday,
            _ => false,
        };
        let candidate = date.and_time(time);
        (matches && candidate > from).then_some(candidate)
    })
}

/// Like `next_naive`, in epoch milliseconds. A time that falls in the
/// daylight-saving gap is skipped to the next valid day.
fn next_after(schedule: &Schedule, from_ms: i64) -> Option<i64> {
    let mut from = Local.timestamp_millis_opt(from_ms).single()?.naive_local();
    for _ in 0..4 {
        let candidate = next_naive(schedule, from)?;
        if let Some(local) = Local.from_local_datetime(&candidate).earliest() {
            return Some(local.timestamp_millis());
        }
        from = candidate;
    }
    None
}

fn clean(raw: &str, max: usize) -> String {
    raw.trim().chars().take(max).collect()
}

fn validate(input: &Automation) -> Result<(), String> {
    if input.name.trim().is_empty() {
        return Err("name is required".into());
    }
    if input.prompt.trim().is_empty() {
        return Err("prompt is required".into());
    }
    if input.session_id.trim().is_empty() {
        return Err("session is required".into());
    }
    match input.schedule.kind.as_str() {
        "interval" => {
            if input.schedule.minutes < MIN_INTERVAL_MIN {
                return Err(format!(
                    "interval must be at least {MIN_INTERVAL_MIN} minutes"
                ));
            }
        }
        "daily" | "weekdays" | "weekly" => {
            if parse_time(&input.schedule.time).is_none() {
                return Err("time must be HH:MM".into());
            }
            if input.schedule.kind == "weekly" && input.schedule.weekday > 6 {
                return Err("weekday must be 0-6".into());
            }
        }
        _ => return Err("unknown schedule".into()),
    }
    Ok(())
}

fn push_run(store: &mut Store, mut run: Run) {
    if run.id.is_empty() {
        run.id = uuid::Uuid::new_v4().to_string();
    }
    if run.at == 0 {
        run.at = now_ms();
    }
    store.runs.insert(0, run);
    store.runs.truncate(MAX_RUNS);
}

/// What to do with a due automation. Pure: covered by the tests.
#[derive(Debug, PartialEq)]
enum Due {
    Fire,
    Missed,
}

fn classify(next_run_at: i64, now: i64) -> Option<Due> {
    if next_run_at > now {
        None
    } else if now - next_run_at > GRACE_MS {
        Some(Due::Missed)
    } else {
        Some(Due::Fire)
    }
}

/// One tick of the clock: called by lib.rs every `TICK_SECS`.
pub fn tick(app: &AppHandle) {
    if !enabled() {
        return;
    }
    let now = now_ms();
    let mut fire: Vec<(Automation, i64)> = Vec::new();
    let mut changed = false;
    {
        let mut store = state().lock();
        let mut missed: Vec<Run> = Vec::new();
        for automation in store.automations.iter_mut().filter(|a| a.enabled) {
            let Some(next) = automation.next_run_at else {
                automation.next_run_at = next_after(&automation.schedule, now);
                changed = true;
                continue;
            };
            let Some(due) = classify(next, now) else {
                continue;
            };
            // Move the due time first, then launch: never two starts.
            automation.next_run_at = next_after(&automation.schedule, now);
            changed = true;
            match due {
                Due::Fire => fire.push((automation.clone(), next)),
                Due::Missed => missed.push(Run {
                    automation_id: automation.id.clone(),
                    automation_name: automation.name.clone(),
                    scheduled_for: next,
                    status: "missed".into(),
                    detail: "The app was closed or asleep at the scheduled time".into(),
                    ..Run::default()
                }),
            }
        }
        for run in missed {
            push_run(&mut store, run);
        }
        if changed {
            if let Err(e) = persist(&store) {
                eprintln!("[automations] persist failed: {e}");
            }
        }
    }
    for (automation, scheduled_for) in fire {
        let payload =
            json!({ "automation": automation, "scheduledFor": scheduled_for, "manual": false });
        if let Err(e) = app.emit_to("main", "automation:due", payload) {
            eprintln!("[automations] emit due failed: {e}");
        }
    }
    if changed {
        let _ = app.emit_to("main", "automation:changed", json!({}));
    }
}

#[tauri::command]
pub fn automations_list() -> Store {
    state().lock().clone()
}

#[tauri::command]
pub fn automations_save(automation: Automation) -> Result<Store, String> {
    validate(&automation)?;
    let now = now_ms();
    let mut store = state().lock();
    let mut next = Automation {
        name: clean(&automation.name, 80),
        prompt: clean(&automation.prompt, MAX_PROMPT),
        session_name: clean(&automation.session_name, 120),
        provider: automation.provider.filter(|p| !p.trim().is_empty()),
        ..automation
    };
    next.next_run_at = if next.enabled {
        next_after(&next.schedule, now)
    } else {
        None
    };
    match store
        .automations
        .iter_mut()
        .find(|a| !next.id.is_empty() && a.id == next.id)
    {
        Some(existing) => {
            next.created_at = existing.created_at;
            next.last_run_at = existing.last_run_at;
            *existing = next;
        }
        None => {
            if store.automations.len() >= MAX_AUTOMATIONS {
                return Err(format!("limit of {MAX_AUTOMATIONS} automations reached"));
            }
            next.id = uuid::Uuid::new_v4().to_string();
            next.created_at = now;
            next.last_run_at = None;
            store.automations.push(next);
        }
    }
    persist(&store)?;
    Ok(store.clone())
}

#[tauri::command]
pub fn automations_delete(id: String) -> Result<Store, String> {
    let mut store = state().lock();
    store.automations.retain(|a| a.id != id);
    persist(&store)?;
    Ok(store.clone())
}

/// "Run now": the same path as a due run, without touching the schedule.
#[tauri::command]
pub fn automations_run_now(app: AppHandle, id: String) -> Result<(), String> {
    let automation = state()
        .lock()
        .automations
        .iter()
        .find(|a| a.id == id)
        .cloned()
        .ok_or_else(|| "automation not found".to_string())?;
    app.emit_to(
        "main",
        "automation:due",
        json!({ "automation": automation, "scheduledFor": now_ms(), "manual": true }),
    )
    .map_err(|e| e.to_string())
}

/// Outcome of a start, reported by the renderer.
#[tauri::command]
pub fn automations_record_run(run: Run) -> Result<Store, String> {
    if !matches!(run.status.as_str(), "started" | "skipped" | "error") {
        return Err("unknown run status".into());
    }
    let mut store = state().lock();
    let now = now_ms();
    let name = store
        .automations
        .iter_mut()
        .find(|a| a.id == run.automation_id)
        .map(|a| {
            if run.status == "started" {
                a.last_run_at = Some(now);
            }
            a.name.clone()
        });
    push_run(
        &mut store,
        Run {
            id: String::new(),
            at: now,
            automation_name: name.unwrap_or_else(|| clean(&run.automation_name, 80)),
            detail: clean(&run.detail, 300),
            ..run
        },
    );
    persist(&store)?;
    Ok(store.clone())
}

/// The agent launched by an automation finished its run: the run moves to
/// `done` with the recap (the agent's last message). No open run for
/// that agent = no change (later turns do not rewrite the recap).
#[tauri::command]
pub fn automations_finish_run(agent_id: String, summary: String) -> Result<Store, String> {
    let mut store = state().lock();
    let now = now_ms();
    let Some(run) = store.runs.iter_mut().find(|r| {
        r.status == "started"
            && r.finished_at.is_none()
            && r.agent_id.as_deref() == Some(agent_id.as_str())
    }) else {
        return Ok(store.clone());
    };
    run.status = "done".into();
    run.finished_at = Some(now);
    run.summary = clean(&summary, MAX_SUMMARY);
    persist(&store)?;
    Ok(store.clone())
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::NaiveDate;

    fn at(y: i32, m: u32, d: u32, h: u32, min: u32) -> NaiveDateTime {
        NaiveDate::from_ymd_opt(y, m, d)
            .unwrap()
            .and_hms_opt(h, min, 0)
            .unwrap()
    }

    fn sched(kind: &str, time: &str) -> Schedule {
        Schedule {
            kind: kind.into(),
            time: time.into(),
            ..Schedule::default()
        }
    }

    #[test]
    fn daily_later_today_or_tomorrow() {
        // 2026-12-01 is a Tuesday.
        assert_eq!(
            next_naive(&sched("daily", "18:00"), at(2026, 12, 1, 9, 0)),
            Some(at(2026, 12, 1, 18, 0))
        );
        assert_eq!(
            next_naive(&sched("daily", "09:00"), at(2026, 12, 1, 9, 0)),
            Some(at(2026, 12, 2, 9, 0))
        );
    }

    #[test]
    fn weekdays_skip_the_weekend() {
        // Friday 12/4 after the time → Monday 12/7
        assert_eq!(
            next_naive(&sched("weekdays", "09:00"), at(2026, 12, 4, 10, 0)),
            Some(at(2026, 12, 7, 9, 0))
        );
    }

    #[test]
    fn weekly_lands_on_the_chosen_day() {
        let monday = Schedule {
            weekday: 0,
            ..sched("weekly", "09:00")
        };
        assert_eq!(
            next_naive(&monday, at(2026, 12, 1, 9, 0)),
            Some(at(2026, 12, 7, 9, 0))
        );
        // that same Monday, before the time → today; after → in a week
        assert_eq!(
            next_naive(&monday, at(2026, 12, 7, 8, 0)),
            Some(at(2026, 12, 7, 9, 0))
        );
        assert_eq!(
            next_naive(&monday, at(2026, 12, 7, 9, 0)),
            Some(at(2026, 12, 14, 9, 0))
        );
    }

    #[test]
    fn interval_has_a_floor() {
        let every = Schedule {
            kind: "interval".into(),
            minutes: 1,
            ..Schedule::default()
        };
        assert_eq!(
            next_naive(&every, at(2026, 12, 1, 9, 0)),
            Some(at(2026, 12, 1, 9, 5))
        );
    }

    #[test]
    fn bad_schedule_never_fires() {
        assert_eq!(
            next_naive(&sched("daily", "25:00"), at(2026, 12, 1, 9, 0)),
            None
        );
        assert_eq!(
            next_naive(&sched("hourly", "09:00"), at(2026, 12, 1, 9, 0)),
            None
        );
    }

    #[test]
    fn late_beyond_grace_is_missed_not_fired() {
        assert_eq!(classify(1_000, 500), None);
        assert_eq!(classify(1_000, 1_000), Some(Due::Fire));
        assert_eq!(classify(1_000, 1_000 + GRACE_MS), Some(Due::Fire));
        assert_eq!(classify(1_000, 1_001 + GRACE_MS), Some(Due::Missed));
    }

    #[test]
    fn validate_rejects_incomplete_input() {
        let base = Automation {
            name: "Nightly".into(),
            prompt: "do it".into(),
            session_id: "s1".into(),
            schedule: sched("daily", "02:00"),
            ..Automation::default()
        };
        assert!(validate(&base).is_ok());
        assert!(validate(&Automation {
            prompt: " ".into(),
            ..base.clone()
        })
        .is_err());
        assert!(validate(&Automation {
            session_id: String::new(),
            ..base.clone()
        })
        .is_err());
        assert!(validate(&Automation {
            schedule: sched("daily", "2am"),
            ..base.clone()
        })
        .is_err());
        let fast = Schedule {
            kind: "interval".into(),
            minutes: 1,
            ..Schedule::default()
        };
        assert!(validate(&Automation {
            schedule: fast,
            ..base
        })
        .is_err());
    }
}
