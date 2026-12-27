//! `/api/projects` — the project registry the app and CLI both drive.
//!
//! One module per sub-resource, mirroring the route tree this crate's router builds: `crud` for the
//! project record, then `repos`, `verifications`, `review_actions` and `hooks` for the
//! collections hanging off it. `payloads` holds the request bodies, which are shared across
//! several of those, and `cloning` the remote-URL-to-local-clone pass that create and update and
//! add-repo all need.
//!
//! Every handler is re-exported here so the router keeps naming them `projects::<handler>`.

mod cloning;
mod crud;
mod engine;
mod evidence;
mod hooks;
mod links;
mod manager;
mod memory;
mod payloads;
mod repo_assets;
mod repos;
mod review_actions;
mod verifications;

pub use crud::{
    create_project, delete_project, get_project, get_project_issues, get_project_issues_metadata,
    list_projects, purge_project, update_project,
};
pub use engine::{get_global_engine, get_project_engine, set_global_engine, set_project_engine};
pub use evidence::project_evidence;
pub use hooks::{add_project_hook, remove_project_hook};
pub use links::{delete_project_link, list_project_links, set_project_link};
pub use manager::{
    deployment_health,
    clean_manager_task, get_or_create_project_manager, list_manager_tabs, list_manager_tasks, open_manager_tab, update_manager_tab, managers_status, manager_activity, my_pull_requests,
    project_docker, project_owners, schedule_manager_wake, add_manager_schedule, list_manager_schedules, remove_manager_schedule, start_manager_task, stop_manager_task, watch_pull_request,
};
pub(crate) use manager::{open_manager_session, refresh_briefing};
pub use memory::{
    delete_project_memory, get_project_memory, list_project_memory, put_project_memory,
};
pub use repo_assets::{import_project_repo_assets, scan_project_repo_assets};
pub use repos::{add_project_repo, project_repo_status, remove_project_repo, sync_project_repos};
pub use review_actions::{
    add_project_review_action, execute_review_action, remove_project_review_action,
    review_action_conditions, review_action_input, review_action_resize,
};
pub use verifications::{
    add_project_verification, move_project_verification_route, remove_project_verification,
};
