//! Pacing: keeping an agent from running through its quota.
//!
//! The cooldowns in [`super::cooldown`] react: an agent hits its limit, fails a job, and sits out. By then
//! a mission has lost a run and the week may be gone. This is the other half. Every minute each agent's
//! usage windows are read ([`super::usage`]) and compared with how much of the window has passed.
//!
//! * A short window (the five hour one) is held at a cap, a little under full, so the jobs already running
//!   can finish. It resets within hours, so burning it down to the cap is fine.
//! * A long window (the weekly one) is paced: used share may lead the share of the week gone by a margin,
//!   and no more. Burn a day's worth in an hour and the agent is held until the week catches up, which
//!   is what stops a heavy morning from leaving nothing for Thursday.
//!
//! A hold is a cooldown, so everything that already asks the cooldowns who may start (missions, chat
//! turns, the manager scheduler) moves the work to the next agent in the fallback chain. With no
//! fallback the work still starts on the held agent: pacing slows things down, it never leaves a project
//! with nothing running.

use super::usage::{agent_usage, format_window, AgentUsageSnapshot, AgentUsageWindow};
use chrono::{DateTime, Duration, Utc};
use serde::{Deserialize, Serialize};

/// How often the pacer reads usage, and so how long a hold lives unless renewed (twice this).
pub const INTERVAL_SECS: u64 = 60;

/// Windows longer than this are paced; shorter ones are capped.
const LONG_WINDOW_MINUTES: u32 = 360;

/// The agents the pacer looks at. Those that publish no usage are skipped by `agent_usage`.
const AGENTS: &[&str] = &["claude", "codex", "antigravity"];

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct PaceSettings {
    /// Off, nothing is held back: only real limits move work, as before.
    pub enabled: bool,
    /// Percent of a short (hours long) window at which the agent is held until it resets.
    pub short_window_cap: f64,
    /// Percent of a long (weekly) window at which the agent is held until it resets.
    pub long_window_cap: f64,
    /// How many points the used share of a long window may lead the share of its time gone.
    pub long_window_slack: f64,
    /// Below this used percent a long window is never paced, so a quiet start of the week is not
    /// held over a few points.
    pub long_window_floor: f64,
}

impl Default for PaceSettings {
    fn default() -> Self {
        Self {
            enabled: true,
            short_window_cap: 92.0,
            long_window_cap: 96.0,
            long_window_slack: 15.0,
            long_window_floor: 30.0,
        }
    }
}

impl PaceSettings {
    pub fn is_default(&self) -> bool {
        *self == Self::default()
    }
}

/// How much of `window` has passed at `now`, in percent, when it says when it resets.
pub fn elapsed_percent(window: &AgentUsageWindow, now: DateTime<Utc>) -> Option<f64> {
    let resets = DateTime::parse_from_rfc3339(window.resets_at.as_deref()?).ok()?.with_timezone(&Utc);
    let total = f64::from(window.window_minutes) * 60.0;
    if total <= 0.0 {
        return None;
    }
    let left = (resets - now).num_seconds() as f64;
    Some(((total - left) / total * 100.0).clamp(0.0, 100.0))
}

/// Why `snapshot` says to hold the agent, or `None` when it is on pace.
pub fn verdict(snapshot: &AgentUsageSnapshot, now: DateTime<Utc>, cfg: &PaceSettings) -> Option<String> {
    snapshot.windows.iter().find_map(|w| {
        let name = format_window(w.window_minutes);
        let used = w.used_percent;
        let long = w.window_minutes > LONG_WINDOW_MINUTES;
        let cap = if long { cfg.long_window_cap } else { cfg.short_window_cap };
        if used >= cap {
            return Some(format!("{name} window is {used:.0}% used"));
        }
        if long && used >= cfg.long_window_floor {
            let gone = elapsed_percent(w, now)?;
            if used > gone + cfg.long_window_slack {
                return Some(format!("{used:.0}% of the {name} window used with {gone:.0}% of it gone"));
            }
        }
        None
    })
}

/// One reading of every agent: sets or lifts its hold.
pub async fn tick(cfg: &PaceSettings, now: DateTime<Utc>) {
    if !cfg.enabled {
        for agent in AGENTS {
            super::cooldown::set_paced(agent, None);
        }
        return;
    }
    for agent in AGENTS {
        let Some(snapshot) = agent_usage(agent).await else {
            super::cooldown::set_paced(agent, None);
            continue;
        };
        let mut reason = verdict(&snapshot, now, cfg);
        // A second Claude login covers the first: held only when both are over.
        if *agent == "claude" && reason.is_some() {
            if let Some(second) = agent_usage("claude-fallback").await {
                if verdict(&second, now, cfg).is_none() {
                    reason = None;
                }
            }
        }
        let hold = reason.map(|why| {
            tracing::info!("pacing {agent}: {why}");
            (now + Duration::seconds(2 * INTERVAL_SECS as i64), why)
        });
        super::cooldown::set_paced(agent, hold);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn window(minutes: u32, used: f64, resets_in: Duration, now: DateTime<Utc>) -> AgentUsageWindow {
        AgentUsageWindow {
            window_minutes: minutes,
            used_percent: used,
            remaining_percent: 100.0 - used,
            total_tokens: None,
            cost_usd: None,
            resets_at: Some((now + resets_in).to_rfc3339()),
        }
    }

    fn snap(windows: Vec<AgentUsageWindow>) -> AgentUsageSnapshot {
        AgentUsageSnapshot { agent_id: "claude".into(), windows, captured_at: Utc::now().to_rfc3339(), note: None }
    }

    #[test]
    fn a_short_window_runs_to_its_cap_and_no_further() {
        let now = Utc::now();
        let cfg = PaceSettings::default();
        let at = |used| snap(vec![window(300, used, Duration::hours(2), now)]);
        assert!(verdict(&at(60.0), now, &cfg).is_none());
        assert!(verdict(&at(91.0), now, &cfg).is_none());
        assert!(verdict(&at(92.0), now, &cfg).unwrap().contains("5h"));
    }

    #[test]
    fn a_week_may_lead_an_even_burn_by_the_slack_and_no_more() {
        let now = Utc::now();
        let cfg = PaceSettings::default();
        // Half the week gone (3.5 days left): up to 65% used is on pace, 70% is not.
        let at = |used| snap(vec![window(10080, used, Duration::hours(84), now)]);
        assert!(verdict(&at(50.0), now, &cfg).is_none());
        assert!(verdict(&at(64.0), now, &cfg).is_none());
        let held = verdict(&at(70.0), now, &cfg).unwrap();
        assert!(held.contains("7d") && held.contains("50% of it gone"), "{held}");
    }

    #[test]
    fn a_quiet_start_of_the_week_is_never_paced_but_the_cap_still_applies() {
        let now = Utc::now();
        let cfg = PaceSettings::default();
        // Ten minutes into the week, 20% used: ahead of the line, but under the floor.
        let early = |used| snap(vec![window(10080, used, Duration::minutes(10070), now)]);
        assert!(verdict(&early(20.0), now, &cfg).is_none());
        // Past the floor and far ahead of the line: held.
        assert!(verdict(&early(40.0), now, &cfg).is_some());
        // Near the end of the week the cap is what binds, however well paced.
        let late = snap(vec![window(10080, 97.0, Duration::hours(1), now)]);
        assert!(verdict(&late, now, &cfg).is_some());
    }

    #[test]
    fn a_window_that_never_says_when_it_resets_is_only_capped() {
        let now = Utc::now();
        let cfg = PaceSettings::default();
        let mut w = window(10080, 80.0, Duration::hours(1), now);
        w.resets_at = None;
        assert!(verdict(&snap(vec![w.clone()]), now, &cfg).is_none());
        w.used_percent = 99.0;
        assert!(verdict(&snap(vec![w]), now, &cfg).is_some());
    }

    #[test]
    fn the_defaults_are_the_default_and_a_changed_one_is_not() {
        assert!(PaceSettings::default().is_default());
        assert!(!PaceSettings { enabled: false, ..Default::default() }.is_default());
    }
}
