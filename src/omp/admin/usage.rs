//! Plan limits of every signed-in account, as `omp usage` reports them.
//!
//! It is a short command of its own. The phone used to run `/usage` in a
//! throwaway agent, which took up to 17 seconds and needed a free agent slot:
//! with every slot in use, just when limits matter, it was refused each time.

use super::{
    Result,
    runner::{self, Runner},
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::Path;

#[derive(Deserialize)]
struct Output {
    reports: Vec<Report>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Report {
    provider: String,
    #[serde(default)]
    limits: Vec<Limit>,
    #[serde(default)]
    notes: Vec<String>,
    // These two differ by provider, so only what is used is looked for.
    #[serde(default)]
    metadata: Value,
    #[serde(default)]
    reset_credits: Value,
}

#[derive(Deserialize)]
struct Limit {
    label: String,
    window: Option<LimitWindow>,
    amount: Amount,
    #[serde(default)]
    notes: Vec<String>,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LimitWindow {
    label: Option<String>,
    resets_at: Option<f64>,
    /// `expires` for credits that end rather than come back.
    reset_label: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Amount {
    used: Option<f64>,
    limit: Option<f64>,
    used_fraction: Option<f64>,
    unit: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Plan {
    provider: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    account: Option<String>,
    limits: Vec<PlanLimit>,
    notes: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    saved_resets: Option<SavedResets>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct PlanLimit {
    label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    window: Option<String>,
    percent: f64,
    /// Left out for a plain percentage, which `percent` already says.
    #[serde(skip_serializing_if = "Option::is_none")]
    amount: Option<PlanAmount>,
    #[serde(skip_serializing_if = "Option::is_none")]
    ends_at: Option<f64>,
    expires: bool,
    notes: Vec<String>,
}

#[derive(Debug, Serialize)]
struct PlanAmount {
    used: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    limit: Option<f64>,
    unit: String,
}

/// Resets of a limit the account may still spend, with `omp usage reset`.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct SavedResets {
    count: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    expires_at: Option<String>,
}

/// How much of each plan is used, for somebody who is about to spend some of it.
/// Limits that are untouched are left out.
pub(crate) fn told(plans: &[Plan], when: impl Fn(u64) -> String) -> Option<String> {
    let twice = |provider: &str| plans.iter().filter(|p| p.provider == provider).count() > 1;
    let told = plans.iter().filter_map(|plan| {
        let limits = plan.limits.iter().filter(|limit| limit.percent >= 1.0);
        let limits: Vec<String> = limits
            .map(|limit| {
                let window = limit.window.as_deref().unwrap_or(&limit.label);
                let back = limit
                    .ends_at
                    .filter(|_| limit.percent >= 50.0 && !limit.expires);
                let back =
                    back.map_or_else(String::new, |at| format!(" until {}", when(at as u64)));
                format!("{:.0}% of {window}{back}", limit.percent)
            })
            .collect();
        let whose = plan.account.as_deref().filter(|_| twice(&plan.provider));
        let whose = whose.map_or_else(String::new, |account| format!(" ({account})"));
        let name = name_of(&plan.provider);
        (!limits.is_empty()).then(|| format!("{name}{whose} {}", limits.join(", ")))
    });
    let told: Vec<String> = told.collect();
    (!told.is_empty()).then(|| told.join("; "))
}

/// The limit of a provider's plan that is nearly reached on every account of theirs.
pub(crate) fn nearly_used(
    plans: &[Plan],
    provider: &str,
    when: impl Fn(u64) -> String,
) -> Option<String> {
    let mut fullest = Vec::new();
    for plan in plans.iter().filter(|plan| plan.provider == provider) {
        let by_use = |a: &&PlanLimit, b: &&PlanLimit| a.percent.total_cmp(&b.percent);
        fullest.push(plan.limits.iter().max_by(by_use)?);
    }
    let least = fullest
        .into_iter()
        .min_by(|a, b| a.percent.total_cmp(&b.percent))?;
    let window = least.window.as_deref().unwrap_or(&least.label);
    let back = least.ends_at.map_or_else(String::new, |at| {
        format!(", and it starts again at {}", when(at as u64))
    });
    (least.percent >= NEARLY).then(|| {
        format!(
            "{} has {:.0}% left of {window}{back}.",
            name_of(provider),
            100.0 - least.percent
        )
    })
}

const NEARLY: f64 = 95.0;

fn name_of(provider: &str) -> &str {
    match provider {
        "openai-codex" => "ChatGPT",
        "anthropic" => "Claude",
        "github-copilot" => "GitHub Copilot",
        other => other,
    }
}

pub(crate) async fn plans(runner: &impl Runner, home: &Path) -> Result<Vec<Plan>> {
    let args = runner::args(["usage", "--json"]);
    let output: Output = runner::json(runner, home, args, "usage").await?;
    Ok(output
        .reports
        .into_iter()
        .map(Plan::from)
        .filter(|plan| {
            !plan.limits.is_empty() || !plan.notes.is_empty() || plan.saved_resets.is_some()
        })
        .collect())
}

impl From<Report> for Plan {
    fn from(report: Report) -> Self {
        Self {
            account: report.metadata["email"].as_str().map(str::to_owned),
            limits: report
                .limits
                .into_iter()
                .filter_map(PlanLimit::read)
                .collect(),
            notes: report.notes,
            saved_resets: SavedResets::read(&report.reset_credits),
            provider: report.provider,
        }
    }
}

impl PlanLimit {
    /// None for a limit nothing is known about, which a meter cannot draw.
    fn read(limit: Limit) -> Option<Self> {
        let Amount {
            used,
            limit: most,
            used_fraction,
            unit,
        } = limit.amount;
        let fraction = used_fraction.or_else(|| Some(used? / most.filter(|most| *most > 0.0)?))?;
        let window = limit.window.unwrap_or_default();
        Some(Self {
            label: limit.label,
            window: window.label,
            percent: (fraction * 100.0).clamp(0.0, 100.0),
            amount: used
                .zip(unit.filter(|unit| unit != "percent"))
                .map(|(used, unit)| PlanAmount {
                    used,
                    limit: most,
                    unit,
                }),
            ends_at: window.resets_at,
            expires: window.reset_label.as_deref() == Some("expires"),
            notes: limit.notes,
        })
    }
}

impl SavedResets {
    fn read(credits: &Value) -> Option<Self> {
        let count = credits["availableCount"].as_u64().filter(|n| *n > 0)?;
        // ISO times in UTC, so the first by name is the first in time.
        let expires_at = credits["credits"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|credit| credit["status"] == "available")
            .filter_map(|credit| credit["expiresAt"].as_str())
            .min()
            .map(str::to_owned);
        Some(Self { count, expires_at })
    }
}
