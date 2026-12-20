//! `tendril secret`: saved secrets an agent can use but never reads.
//!
//! Names and scopes are visible; values are not. `run` starts a command with chosen secrets in its
//! environment or as one JSON object on its stdin, and scrubs the values from what the command prints,
//! so a value never reaches an agent's tool output. The store is `tendril_core::secrets`, a file under
//! `<TendrilHome>/secrets`, so these work with or without a running daemon.

use anyhow::{anyhow, bail, Result};
use clap::Subcommand;
use std::io::{Read, Write};
use std::path::Path;
use std::process::{Command, Stdio};
use tendril_core::chat::manager_brief::{base_manager_session_id, manager_session_id};
use tendril_core::secrets::{scrub, SecretStore};

#[derive(Subcommand)]
pub enum SecretCommands {
    #[command(about = "List saved secret names (never values)")]
    List {
        /// The project whose secrets these are (defaults to this chat's manager)
        #[arg(long)]
        project: Option<String>,
    },

    #[command(about = "Save a secret. The value is read from stdin, never from an argument")]
    Set {
        name: String,
        #[arg(long)]
        project: Option<String>,
    },

    #[command(about = "Remove a saved secret")]
    Remove {
        name: String,
        #[arg(long)]
        project: Option<String>,
    },

    #[command(
        about = "Run a command with secrets, and scrub their values from its output",
        long_about = "Run a command with secrets, and scrub their values from its output.\n\n\
--env=NAME gives the command $NAME; --env=NAME=VAR names the variable. --stdin-json=NAME (repeat it) writes one \
JSON object {\"<name>\": \"<value>\"} to the command's stdin and closes it, for a command that must not \
see secrets in its environment. Anything the command prints has every value replaced by ‹name›. --exec is the shell command to run, as one string."
    )]
    Run {
        #[arg(long)]
        project: Option<String>,
        #[arg(long = "env", value_name = "NAME[=VAR]")]
        env: Vec<String>,
        #[arg(long = "stdin-json", value_name = "NAME")]
        stdin_json: Vec<String>,
        /// The shell command to run, as one string
        #[arg(long = "exec", value_name = "COMMAND")]
        exec: String,
    },
}

fn scope(project: Option<String>) -> Result<String> {
    if let Some(project) = project.filter(|p| !p.trim().is_empty()) {
        return Ok(manager_session_id(project.trim()));
    }
    let session = std::env::var("TENDRIL_CHAT_SESSION_ID").ok().filter(|s| !s.trim().is_empty());
    session
        .map(|s| base_manager_session_id(s.trim()).to_string())
        .ok_or_else(|| anyhow!("Pass --project, or run this from a manager chat"))
}

pub fn handle_secret_command(cmd: SecretCommands, home: &Path) -> Result<()> {
    let store = SecretStore::open(home);
    match cmd {
        SecretCommands::List { project } => {
            let names = store.names(&scope(project)?)?;
            if names.is_empty() {
                println!("No secrets saved.");
            }
            names.iter().for_each(|n| println!("{n}"));
        }
        SecretCommands::Set { name, project } => {
            let mut value = String::new();
            std::io::stdin().read_to_string(&mut value)?;
            let value = value.trim_end_matches(['\n', '\r']);
            store.set(&scope(project)?, &name, value)?;
            println!("Saved {name}.");
        }
        SecretCommands::Remove { name, project } => {
            store.remove(&scope(project)?, &name)?;
            println!("Removed {name}.");
        }
        SecretCommands::Run { project, env, stdin_json, exec } => {
            let scope = scope(project)?;
            let mut values: Vec<(String, String)> = Vec::new();
            let mut vars: Vec<(String, String)> = Vec::new();
            for spec in &env {
                let (name, var) = spec.split_once('=').unwrap_or((spec.as_str(), spec.as_str()));
                let value = store.get(&scope, name).map_err(|e| anyhow!("{name}: {e}"))?;
                let var: String = var.chars().map(|c| if c.is_ascii_alphanumeric() { c.to_ascii_uppercase() } else { '_' }).collect();
                if var.is_empty() {
                    bail!("{name}: the variable name is empty");
                }
                values.push((name.to_string(), value.clone()));
                vars.push((var, value));
            }
            let mut json = serde_json::Map::new();
            for name in &stdin_json {
                let value = store.get(&scope, name).map_err(|e| anyhow!("{name}: {e}"))?;
                values.push((name.clone(), value.clone()));
                json.insert(name.clone(), serde_json::Value::String(value));
            }
            #[cfg(windows)]
            let mut child = {
                let mut c = Command::new("cmd");
                c.args(["/C", exec.as_str()]);
                c
            };
            #[cfg(not(windows))]
            let mut child = {
                let mut c = Command::new("sh");
                c.args(["-c", exec.as_str()]);
                c
            };
            child.envs(vars).stdout(Stdio::piped()).stderr(Stdio::piped());
            child.stdin(if json.is_empty() { Stdio::null() } else { Stdio::piped() });
            let mut child = child.spawn().map_err(|e| anyhow!("Could not start the command: {e}"))?;
            if let Some(mut stdin) = child.stdin.take() {
                stdin.write_all(serde_json::Value::Object(json).to_string().as_bytes())?;
            }
            let out = child.wait_with_output()?;
            print!("{}", scrub(&String::from_utf8_lossy(&out.stdout), &values));
            eprint!("{}", scrub(&String::from_utf8_lossy(&out.stderr), &values));
            std::process::exit(out.status.code().unwrap_or(1));
        }
    }
    Ok(())
}
