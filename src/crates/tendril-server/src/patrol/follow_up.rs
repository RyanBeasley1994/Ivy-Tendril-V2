//! Track individual symptoms even when unrelated activity keeps a project busy.
use super::*;
use chrono::{DateTime, Utc};

#[derive(Default)]
pub(crate) struct FollowUp {
    symptoms: HashMap<String, (String, Instant)>,
    sent: HashMap<String, Instant>,
}

impl FollowUp {
    pub(crate) fn check(
        &mut self,
        goals: &str,
        running: &[&JobItem],
        failed: &[&JobItem],
        now: DateTime<Utc>,
        clock: Instant,
    ) -> Option<String> {
        let bugs = tendril_core::project_memory::open_bugs(goals);
        self.symptoms.retain(|id, _| bugs.contains_key(id));
        let mut alerts = Vec::new();
        for (id, row) in bugs {
            let progress = row
                .lines()
                .find_map(|line| line.strip_prefix("Now: "))
                .unwrap_or("");
            let stamp = self
                .symptoms
                .entry(id.clone())
                .or_insert_with(|| (progress.into(), clock));
            if stamp.0 != progress {
                *stamp = (progress.into(), clock);
            }
            if progress.split_whitespace().next() == Some("paused") {
                continue;
            }
            if clock.duration_since(stamp.1) >= Duration::from_secs(15 * 60) {
                alerts.push((format!("bug:{id}"), format!("Bug {id}: unchanged for at least 15 min. Verify the original symptom and its owner. Respect holds.")));
            }
        }
        for job in running.iter().filter(|j| j.status == JobStatus::Running) {
            if job
                .last_output_at
                .or(job.started_at)
                .is_some_and(|at| now - at >= chrono::Duration::minutes(15))
            {
                alerts.push((format!("job:{}", job.id), format!("Job {} silent for at least 15 min. Check actual progress before intervention.", job.id)));
            }
        }
        let mut attempts = std::collections::BTreeMap::new();
        for job in failed.iter().filter(|j| !j.plan_file.trim().is_empty()) {
            attempts
                .entry(&job.plan_file)
                .or_insert_with(std::collections::BTreeSet::new)
                .insert(&job.id);
        }
        for (plan, ids) in attempts {
            if ids.len() >= 2 {
                let refs = ids
                    .into_iter()
                    .map(String::as_str)
                    .collect::<Vec<_>>()
                    .join(", ");
                alerts.push((format!("plan:{plan}"), format!("Repeated plan failures ({refs}). Check for recovery first. If unresolved, escalate in Forge and change approach instead of repeating the failure.")));
            }
        }
        self.sent
            .retain(|key, _| alerts.iter().any(|(id, _)| id == key));
        let mut lines = Vec::new();
        for (key, text) in alerts {
            if self
                .sent
                .get(&key)
                .is_some_and(|at| clock.duration_since(*at) < Duration::from_secs(3600))
            {
                continue;
            }
            self.sent.insert(key, clock);
            lines.push(text);
        }
        if lines.is_empty() {
            return None;
        }
        Some(format!("Follow-up check. No new authority. Verify each item against current evidence. Do not duplicate work, retry completed jobs, override holds or interrupt healthy workers. For unresolved work take the next safe authorised step. If human input is essential ask one clear question.\n{}", lines.join("\n")))
    }
}
