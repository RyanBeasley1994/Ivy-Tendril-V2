pub mod agents;
pub mod analytics;
pub mod auth;
pub mod chat;
pub mod config;
pub mod config_text;
pub mod db;
pub mod error;
pub mod fs_lock;
pub mod git;
pub mod health;
pub mod http;
pub mod inbox;
pub mod jobs;
pub mod managed_updates;
pub mod mcp;
pub mod missions;
pub mod models;
pub mod newsletter;
pub mod onboarding;
pub mod plans;
pub mod project_links;
pub mod support;
pub mod support_attachments;
pub mod support_cases;
pub mod support_data;
pub mod support_kube;
pub mod project_memory;
pub mod promptware;
pub mod peer;
pub mod secrets;
pub mod pull_request;
pub mod questions;
pub mod security;
pub mod service;
pub mod share;
pub mod skills;
pub mod stack;
pub mod telemetry;
pub mod tunnel;
pub mod user_path;
pub mod vault;
pub mod version_check;
pub mod watcher;
pub mod wireframes;

pub use agents::model_specs;
pub use agents::truncation;
pub use config::*;
pub use error::*;
pub use models::*;

pub fn version() -> &'static str {
    env!("CARGO_PKG_VERSION")
}
