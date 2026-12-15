//! Project-wide coordination derived from existing mission and worker records.
use super::model::{MissionFile, MissionState};
use crate::config::TendrilSettings;
use serde::Serialize;
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectLoad {
    pub active: usize,
    pub workers: usize,
    pub waiting: Vec<String>,
    pub shared_with: BTreeSet<String>,
    pub cost: f64,
}

pub fn summarize(
    settings: &TendrilSettings,
    missions: &[MissionFile],
    tasks: &serde_json::Value,
) -> BTreeMap<String, ProjectLoad> {
    let mut loads = BTreeMap::new();
    let names: BTreeMap<_, _> = settings.projects.iter().map(|p| (p.name.to_ascii_lowercase(), p.name.clone())).collect();
    let name = |s: &str| names.get(&s.to_ascii_lowercase()).cloned().unwrap_or_else(|| s.to_owned());
    for p in &settings.projects {
        loads.insert(p.name.clone(), ProjectLoad::default());
    }
    for f in missions {
        let m = &f.mission;
        if m.state.is_terminal() { continue; }
        let load = loads.entry(name(&m.project)).or_default();
        load.cost += m.cost;
        let need = match m.state {
            MissionState::Paused => Some("paused"),
            MissionState::AwaitingApproval => Some("approval"),
            MissionState::Review => Some("review"),
            _ if m.rate_limit.is_some() => Some("rate limit"),
            _ => None,
        };
        if let Some(reason) = need {
            load.waiting.push(format!("{} {} ({reason})", f.id, m.title));
        } else {
            load.active += 1;
        }
    }
    for task in tasks["tasks"].as_array().into_iter().flatten() {
        if let Some(project) = task["project"].as_str().filter(|_| task["finishedAt"].is_null()) {
            loads.entry(name(project)).or_default().workers += 1;
        }
    }
    let mut roots: BTreeMap<PathBuf, BTreeSet<String>> = BTreeMap::new();
    for p in &settings.projects {
        for repo in &p.repos {
            if repo.path.trim().is_empty() { continue; }
            let path = Path::new(&repo.path);
            let root = path.canonicalize().unwrap_or_else(|_| path.to_owned());
            roots.entry(root).or_default().insert(p.name.clone());
        }
    }
    for projects in roots.values().filter(|ps| ps.len() > 1) {
        let active: Vec<_> = projects.iter().filter(|p| {
            let l = &loads[*p];
            l.active + l.workers > 0
        }).collect();
        for project in projects {
            let load = loads.get_mut(project).unwrap();
            load.shared_with.extend(active.iter().copied().filter(|other| *other != project).cloned());
        }
    }
    loads
}

#[test]
fn shared_checkout_warning_is_scoped_to_active_peers() {
    let settings: TendrilSettings = serde_yaml::from_str("projects:
  - name: Web
    repos: [{path: /common}]
  - name: API
    repos: [{path: /common}]
  - name: Docs
    repos: [{path: /docs}]").unwrap();
    let loads = summarize(&settings, &[], &serde_json::json!({"tasks":[
        {"project":"api"}, {"project":"Web","finishedAt":"done"}
    ]}));
    assert!(loads["Web"].shared_with.contains("API"));
    assert!(loads["API"].shared_with.is_empty());
    assert!(loads["Docs"].shared_with.is_empty());
    assert_eq!(loads["API"].workers, 1);
}

/// A cumulative project ceiling, checked between jobs. Running jobs finish normally.
pub fn budget_stop(home: &Path, missions: &Path, project: &str) -> Option<String> {
    #[derive(serde::Deserialize)]
    struct Limits { limits: BTreeMap<String, f64> }
    let bytes = match std::fs::read(home.join("chief.json")) {
        Ok(data) => data,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return None,
        Err(_) => return Some("Cannot read project spending limits".into()),
    };
    let Ok(board) = serde_json::from_slice::<Limits>(&bytes) else { return Some("Invalid project spending limits".into()) };
    let cap = board.limits.get(project)?;
    let spent:f64 = super::store::list_missions(missions).into_iter()
        .filter(|f| f.mission.project.eq_ignore_ascii_case(project)).map(|f| f.mission.cost).sum();
    (spent >= *cap).then(||format!("Project mission budget reached: ${spent:.2} of ${cap:.2}"))
}

#[test]
fn budget_is_per_project_and_counts_completed_missions() {
    let root=tempfile::tempdir().unwrap();
    let home=root.path();
    let dir=super::store::missions_dir(home);
    let mut mission=super::model::MissionYaml::new("Test","Goal","Shop");
    mission.cost=2.5;
    mission.state=MissionState::Completed;
    super::store::create_mission(&dir,&mission).unwrap();
    assert_eq!(budget_stop(home,&dir,"Shop"),None);
    std::fs::write(home.join("chief.json"),r#"{"limits":{"Shop":2.5,"Other":1}}"#).unwrap();
    assert!(budget_stop(home,&dir,"Shop").is_some());
    assert_eq!(budget_stop(home,&dir,"Other"),None);
}
