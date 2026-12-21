//! The support triage loop: new tickets go to the support manager by themselves.
//!
//! Every minute, while auto triage is on (`tendril_core::support_cases::SupportSettings`), the board
//! is read and each ticket that arrived since triage was turned on, and that nobody has handed over,
//! is given to the chosen project's manager with the triage brief (`support::triage_prompt`). Its
//! conversation is the same ticket chat a manual hand-off opens, so the operator can step in there.
//!
//! The loop also alerts the operator (Telegram, when paired) to a ticket that came in critical or was
//! found to be, and passes a partner's follow-up message on to the ticket's conversation.

use crate::routes::support::{find_project, send_to_session, start_ticket_conversation};
use crate::state::AppState;
use chrono::{DateTime, Utc};
use futures_util::{stream, StreamExt};
use serde_json::Value;
use std::sync::Arc;
use std::time::Duration;
use tendril_core::support;
use tendril_core::support_cases::{self, Severity};

const EVERY: Duration = Duration::from_secs(60);
const FIRST_RUN_DELAY: Duration = Duration::from_secs(20);

pub fn spawn(state: Arc<AppState>) {
    tokio::spawn(async move {
        tokio::time::sleep(FIRST_RUN_DELAY).await;
        loop {
            if let Err(e) = pass(&state).await {
                tracing::debug!("support triage pass: {e}");
            }
            tokio::time::sleep(EVERY).await;
        }
    });
}

/// A short fingerprint of a message, to tell whether it was already passed on.
fn fingerprint(m: &Value) -> String {
    use std::hash::{Hash, Hasher};
    let mut h = std::collections::hash_map::DefaultHasher::new();
    m["authorName"].as_str().unwrap_or_default().hash(&mut h);
    m["content"].as_str().unwrap_or_default().hash(&mut h);
    format!("{:016x}", h.finish())
}

async fn pass(state: &Arc<AppState>) -> Result<(), String> {
    let home = &state.tendril_home;
    if !support::status(home).configured {
        return Ok(());
    }
    let settings = support_cases::load_settings(home);
    let tickets = support::list_tickets(home, false).await.map_err(|e| e.to_string())?;
    let tickets = tickets["tickets"].as_array().map(Vec::as_slice).unwrap_or_default();

    let project = settings
        .manager_project
        .as_deref()
        .filter(|_| settings.auto_triage)
        .and_then(|p| find_project(state, p));
    let since = settings.triage_since.unwrap_or_else(Utc::now);

    for t in tickets {
        let Some(id) = t["id"].as_str() else { continue };
        let case = support_cases::load_case(home, id);
        let created = t["createdAt"].as_str().and_then(|c| c.parse::<DateTime<Utc>>().ok());

        // 1. New tickets go to the support manager.
        if let Some(project) = &project {
            let new = case.triaged_at.is_none() && t["handoff"].is_null() && created.is_some_and(|c| c >= since);
            if new {
                triage(state, project, id).await;
                continue;
            }
        }

        // 2. Critical tickets reach the operator at once.
        let critical_in = t["priority"].as_str() == Some("CRITICAL");
        let critical_found = case.investigation.as_ref().is_some_and(|i| i.severity == Severity::Critical);
        if (critical_in || critical_found) && !case.alerted && case.triaged_at.is_some() {
            alert(state, &settings, t, &case).await;
        }

        // A dry run's drafts and notes never reach anyone.
        let dry = case.dry_run_session.is_some();

        // 4. A new ticket nobody has answered yet: one nudge once it has waited too long. A ticket we
        //    already replied on, or one that was sitting there before, is not nudged.
        let fresh = created.is_some_and(|c| Utc::now() - c < chrono::Duration::hours(NUDGE_ONLY_WITHIN_HOURS));
        if let Some(waiting) = t["waitingSince"].as_str().filter(|_| fresh && t["needsReply"].as_bool() == Some(true)) {
            let long = waiting.parse::<DateTime<Utc>>().is_ok_and(|w| Utc::now() - w >= chrono::Duration::hours(NUDGE_AFTER_HOURS));
            if long && case.nudged_for.is_none() {
                if !team_replied(home, id).await {
                    nudge(state, &settings, t).await;
                }
                // Checked once either way, so a ticket we answered is not fetched again every minute.
                let waiting = waiting.to_string();
                let _ = support_cases::update_case(home, id, |c| c.nudged_for = Some(waiting));
            }
        }

        // 4b. What the manager did on its own: a reply it sent, or a ticket it left to the operator.
        if let Some(to) = project.as_ref().filter(|_| !dry) {
            tell(state, to, id, &case).await;
        }

        // 5. The partner wrote back after being told it was fixed: the fix did not hold, and the ticket
        //    goes straight back to the manager as a regression.
        let partner_wrote = t["lastMessage"]["authorType"].as_str() == Some("PARTNER");
        let wrote_at = t["lastMessage"]["createdAt"].as_str().and_then(|c| c.parse::<DateTime<Utc>>().ok());
        if let (Some(resolved), Some(at), Some(project)) = (case.resolved_at(), wrote_at, &project) {
            if partner_wrote && at > resolved && !case.reopened {
                reopen(state, project, id, &t["lastMessage"]).await;
                continue;
            }
        }

        // 6. A partner's follow-up is passed on to the ticket's conversation.
        let open = t["handoff"]["doneAt"].is_null() && !t["handoff"].is_null();
        if case.triaged_at.is_some() && partner_wrote && open {
            let print = fingerprint(&t["lastMessage"]);
            if case.last_forwarded.as_deref() != Some(print.as_str()) {
                if let Some(session) = t["handoff"]["sessionId"].as_str() {
                    let text = t["lastMessage"]["content"].as_str().unwrap_or_default().trim();
                    let prompt = format!(
                        "The partner wrote again on this ticket:\n\n> {}\n\nInvestigate anything new before replying, and keep to the triage rules. If they attached anything, `tendril support attachments <ticket>` saves it and says where.",
                        text.replace('\n', "\n> ")
                    );
                    // Not on Telegram: only a ticket's first message goes there, not each reply.
                    if send_to_session(state, session, prompt).await.is_ok() {
                        let said = clip(text, 400);
                        let _ = support_cases::update_case(home, id, |c| {
                            c.last_forwarded = Some(print);
                            c.last_partner_message = Some(said);
                        });
                    }
                }
            }
        }
    }

    // 3. Every reply held for approval is offered on Telegram with its buttons, on whichever ticket it
    //    sits, including one no longer on the open board. A send that failed is tried again next pass.
    crate::telegram::offer_pending_drafts(state, None).await;
    // Historical examples can wait until live tickets and approvals have been handled.
    learn_voice(home, tickets).await;
    Ok(())
}

async fn triage(state: &Arc<AppState>, project: &str, id: &str) {
    let home = &state.tendril_home;
    let ticket = match support::get_ticket(home, id).await {
        Ok(t) => t,
        Err(e) => {
            tracing::warn!("support triage could not read ticket {id}: {e}");
            return;
        }
    };
    let subject = ticket["subject"].as_str().unwrap_or_default().to_string();
    let last = ticket["messages"].as_array().and_then(|m| m.last()).map(fingerprint);
    let said = ticket["messages"].as_array().and_then(|m| m.iter().rev().find(|m| m["authorType"].as_str() == Some("PARTNER"))).and_then(|m| m["content"].as_str()).map(|t| clip(t, 400));
    // Marked first, so a failure below is not retried every minute into a pile of conversations.
    let _ = support_cases::update_case(home, id, |c| {
        c.triaged_at = Some(Utc::now());
        c.subject = subject.clone();
        c.last_forwarded = last;
        c.last_partner_message = said;
    });
    let prompt = support::triage_prompt(home, &ticket, project);
    match start_ticket_conversation(state, project, id, &ticket, prompt, None).await {
        Ok(_) => tracing::info!("Support ticket {id} ({subject}) handed to {project}'s manager for triage"),
        Err(_) => tracing::warn!("Support ticket {id} could not be handed to {project}'s manager"),
    }
    if ticket["priority"].as_str() != Some("CRITICAL") {
        let first = ticket["messages"].as_array().and_then(|m| m.first()).and_then(|m| m["content"].as_str()).unwrap_or_default();
        let body = format!("{subject} ({})\n{}", partner(&ticket), clip(first, 400));
        crate::telegram::notify_support(state, project, "New support ticket", &body).await;
    }
    if ticket["priority"].as_str() == Some("CRITICAL") {
        let case = support_cases::load_case(home, id);
        alert(state, &support_cases::load_settings(home), &ticket, &case).await;
    }
}

/// Keeps the operator's voice (`support_cases::Voice`) current: what they write to partners in
/// Operations is what the manager's replies copy. Past tickets are read once; after that a ticket is
/// read again only when the team was the last to write on it and that message is new.
async fn learn_voice(home: &std::path::Path, open: &[Value]) {
    let me = support::status(home).user_name;
    let voice = support_cases::load_voice(home);
    let history;
    let tickets = if voice.backfilled {
        open
    } else {
        let Ok(all) = support::list_tickets(home, true).await else { return };
        history = all;
        let Some(rows) = history["tickets"].as_array() else { return };
        rows.as_slice()
    };
    let mut seen = Vec::new();
    let mut pending = Vec::new();
    for t in tickets {
        let Some(id) = t["id"].as_str() else { continue };
        let print = fingerprint(&t["lastMessage"]);
        if voice.seen.get(id) == Some(&print) {
            continue;
        }
        let team_wrote = t["lastMessage"]["authorType"].as_str().is_some_and(|a| a != "PARTNER");
        if team_wrote || !voice.backfilled {
            pending.push((id.to_owned(), print));
        } else {
            seen.push((id.to_owned(), print));
        }
    }
    // Keep board order for the sample history and bound concurrent requests.
    let mut reads = stream::iter(pending).map(|(id, print)| async move {
        let result = support::get_ticket(home, &id).await;
        (id, print, result)
    }).buffered(4);
    let mut samples = Vec::new();
    let mut complete = true;
    while let Some((id, print, result)) = reads.next().await {
        let Ok(full) = result else {
            complete = false;
            continue;
        };
        samples.extend(support_cases::operator_messages(home, &full, me.as_deref()));
        seen.push((id, print));
    }
    if seen.is_empty() && voice.backfilled {
        return;
    }
    let _ = support_cases::update_voice(home, |v| {
        v.backfilled |= complete;
        v.seen.extend(seen);
        support_cases::add_voice(v, samples);
    });
}

fn partner(ticket: &Value) -> &str {
    ticket["partner"]["name"].as_str().unwrap_or("unknown partner")
}

fn clip(text: &str, max: usize) -> String {
    let text = text.trim();
    if text.chars().count() <= max {
        return text.to_string();
    }
    format!("{}…", text.chars().take(max - 1).collect::<String>())
}

/// Tells the operator, once, about a ticket the manager left to them. Replies it sent stay in the app:
/// Telegram gets a ticket's first message, not each reply. A hand-over older than an hour is not news
/// (it predates these notices).
async fn tell(state: &Arc<AppState>, project: &str, id: &str, case: &support_cases::Case) {
    let home = &state.tendril_home;
    if let Some(at) = case.last_note_at.filter(|at| case.handed_over && Utc::now() - *at < chrono::Duration::hours(1)) {
        let key = format!("handover:{}", at.timestamp());
        if !case.told.contains(&key) {
            let body = format!("{}\nForge left a note on it and handed it to you.", case.subject);
            crate::telegram::notify_support(state, project, "Support ticket left to you", &body).await;
            let _ = support_cases::update_case(home, id, |c| c.told.push(key));
        }
    }
}

/// Hours a new ticket may wait on a first reply from us before the operator is nudged, once.
const NUDGE_AFTER_HOURS: i64 = 4;
/// A ticket older than this was already sitting there: it is not nudged.
const NUDGE_ONLY_WITHIN_HOURS: i64 = 24;

/// Whether anyone on the team has answered the partner on this ticket. Internal notes do not count.
/// When the ticket cannot be read, it counts as answered: no nudge rather than a wrong one.
async fn team_replied(home: &std::path::Path, id: &str) -> bool {
    let Ok(ticket) = support::get_ticket(home, id).await else { return true };
    ticket["messages"].as_array().is_some_and(|messages| {
        messages
            .iter()
            .any(|m| m["authorType"].as_str() != Some("PARTNER") && !m["isInternal"].as_bool().unwrap_or(false))
    })
}

async fn nudge(state: &Arc<AppState>, settings: &support_cases::SupportSettings, ticket: &Value) {
    let project = settings.manager_project.clone().unwrap_or_else(|| "Support".into());
    let hours = ticket["waitingSince"]
        .as_str()
        .and_then(|w| w.parse::<DateTime<Utc>>().ok())
        .map(|w| (Utc::now() - w).num_hours())
        .unwrap_or(NUDGE_AFTER_HOURS);
    let body = format!(
        "{} ({}) has waited {hours}h for a reply.",
        ticket["subject"].as_str().unwrap_or("A ticket"),
        ticket["partner"]["name"].as_str().unwrap_or("unknown partner"),
    );
    crate::telegram::notify_support(state, &project, "Support ticket waiting", &body).await;
}

/// Back to the manager, as a regression: the partner says it is still broken after "resolved".
async fn reopen(state: &Arc<AppState>, project: &str, id: &str, message: &Value) {
    let home = &state.tendril_home;
    let Ok(ticket) = support::get_ticket(home, id).await else { return };
    let text = message["content"].as_str().unwrap_or_default().trim();
    let note = format!(
        "REGRESSION: the partner wrote back after being told this was resolved:\n\n> {}\n\nTreat it as the fix not holding. Investigate again (record a fresh investigation), check whether the fix actually shipped and covers what they describe, and keep to the triage rules. No new \"resolved\" until you are certain.",
        text.replace('\n', "\n> ")
    );
    let print = fingerprint(message);
    let _ = support_cases::update_case(home, id, |c| {
        c.reopened = true;
        c.handed_over = false;
        c.last_forwarded = Some(print);
        c.last_partner_message = Some(clip(text, 400));
    });
    let first = format!("{note}\n\n{}", support::triage_prompt(home, &ticket, project));
    let body = format!("{} ({})\n{}", ticket["subject"].as_str().unwrap_or("A ticket"), partner(&ticket), clip(text, 400));
    crate::telegram::notify_support(state, project, "Reopened: partner says it is still broken", &body).await;
    match start_ticket_conversation(state, project, id, &ticket, first, Some(note)).await {
        Ok(_) => tracing::info!("Support ticket {id} reopened as a regression for {project}'s manager"),
        Err(_) => tracing::warn!("Support ticket {id} could not be reopened for {project}'s manager"),
    }
    let _ = support::set_status(home, id, "IN_PROGRESS").await;
}

async fn alert(state: &Arc<AppState>, settings: &support_cases::SupportSettings, ticket: &Value, case: &support_cases::Case) {
    let id = ticket["id"].as_str().unwrap_or_default();
    let project = settings.manager_project.clone().unwrap_or_else(|| "Support".into());
    let why = match &case.investigation {
        Some(i) if i.severity == Severity::Critical => format!("Found critical: {}", i.findings),
        _ => "Came in marked critical.".to_string(),
    };
    let body = format!(
        "{} ({})\n{}",
        ticket["subject"].as_str().unwrap_or("A ticket"),
        ticket["partner"]["name"].as_str().unwrap_or("unknown partner"),
        why
    );
    crate::telegram::notify_support(state, &project, "Critical support ticket", &body).await;
    let _ = support_cases::update_case(&state.tendril_home, id, |c| c.alerted = true);
}
