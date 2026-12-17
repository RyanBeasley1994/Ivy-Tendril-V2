//! Stable bug IDs let a Goals rewrite preserve unresolved symptoms across releases.
use crate::error::{Result, TendrilError};
use std::collections::BTreeMap;

fn records(body: &str, section: &str) -> BTreeMap<String, String> {
    let mut selected = false;
    let mut current = None;
    let mut rows = BTreeMap::new();
    for line in body.lines() {
        if let Some(name) = line.trim().strip_prefix("## ") {
            selected = name.eq_ignore_ascii_case(section);
            current = None;
        } else if selected && line.starts_with("- ") {
            current = line
                .strip_prefix("- [bug:")
                .and_then(|s| s.split_once(']'))
                .filter(|(id, _)| {
                    !id.is_empty() && id.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-')
                })
                .map(|(id, title)| {
                    rows.insert(id.to_owned(), title.trim().to_owned());
                    id
                });
        } else if let Some(id) = current {
            if !line.trim().is_empty() {
                let row = rows.get_mut(id).unwrap();
                row.push('\n');
                row.push_str(line.trim());
            }
        }
    }
    rows
}

pub fn open_bugs(body: &str) -> BTreeMap<String, String> {
    records(body, "Open")
}

fn documented(row: &str) -> bool {
    let field = |name: &str| {
        row.lines().any(|l| {
            l.strip_prefix(name).is_some_and(|v| {
                let value = v.trim().to_ascii_lowercase();
                value.len() >= 4
                    && !matches!(
                        value.as_str(),
                        "none" | "pending" | "todo" | "unknown" | "not verified"
                    )
            })
        })
    };
    field("Cancelled by operator:")
        || (field("Checked:") && field("Observed:") && field("Evidence:"))
}

// Check transitions only. Previously closed records can still be archived.
pub(super) fn validate(previous: &str, next: &str) -> Result<()> {
    let open = open_bugs(next);
    let done = records(next, "Done");
    for id in open_bugs(previous).keys() {
        if !open.contains_key(id) && !done.get(id).is_some_and(|row| documented(row)) {
            return Err(TendrilError::Validation(format!(
                "Keep [bug:{id}] under ## Open until verified. Under ## Done retain its ID and add separate Checked:, Observed: and Evidence: lines for the original symptom, or Cancelled by operator: with their explicit instruction."
            )));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn closure_requires_the_same_bug_and_observed_result() {
        let old = "## Open\n- [bug:fills] Missing trades\n  Now: waiting";
        let done =
            "## Done\n- [bug:fills] Released\n  Checked: account history\n  Evidence: run 123";
        assert!(validate(old, "").is_err());
        assert!(validate(old, done).is_err());
        let proof = format!("{done}\n  Observed: expected fills visible");
        assert!(validate(old, &proof).is_ok());
        assert!(validate(old, &proof.replace("bug:fills", "bug:other")).is_err());
        assert!(validate(
            old,
            "## Done\n- [bug:fills] Cancelled\n  Cancelled by operator: request withdrawn"
        )
        .is_ok());
        assert!(validate(old, old).is_ok());
        assert!(validate("## Open\n- legacy", "").is_ok());
    }
}
