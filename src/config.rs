use crate::contracts::{
    Config, EventRule, EventType, NormalizedEvent, Publication, ScheduleRule, Scope,
};
use anyhow::{Context, Result, bail, ensure};
use chrono::{DateTime, TimeDelta, Utc};
use chrono_tz::Tz;
use croner::Cron;
use globset::GlobBuilder;
use std::{collections::HashSet, str::FromStr};

fn valid_id(id: &str) -> bool {
    id.len() <= 80
        && id.starts_with(|c: char| c.is_ascii_lowercase())
        && id
            .bytes()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-')
}

pub fn valid_account(account: &str) -> bool {
    account.len() <= 48 && valid_id(account)
}

pub fn valid_user(user: &str) -> bool {
    !user.is_empty()
        && user.len() <= 39
        && !user.starts_with('-')
        && !user.ends_with('-')
        && user.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-')
}

pub fn valid_sha(sha: &str) -> bool {
    sha.len() == 40 && sha.bytes().all(|c| c.is_ascii_hexdigit()) && sha.bytes().any(|c| c != b'0')
}

pub fn valid_model(model: &str) -> bool {
    !model.is_empty()
        && model.len() <= 80
        && model.starts_with(|c: char| c.is_ascii_alphanumeric())
        && model
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'_' | b'-' | b':'))
}

fn valid_ref(reference: &str) -> bool {
    reference.len() <= 255
        && reference.starts_with("refs/heads/")
        && !reference.contains("..")
        && !reference.ends_with('.')
        && reference.split('/').all(|segment| {
            !segment.is_empty()
                && !segment.starts_with('.')
                && !segment.ends_with(".lock")
                && segment
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'_' | b'-'))
        })
}

pub fn fill_names(config: &mut Config) -> Result<()> {
    for repo in &mut config.repositories {
        let url = repo
            .url
            .strip_prefix("https://github.com/")
            .context("repository URL must use https://github.com")?;
        let (owner, name) = url
            .trim_end_matches('/')
            .split_once('/')
            .context("repository URL must contain owner/name")?;
        let name = name.strip_suffix(".git").unwrap_or(name);
        ensure!(
            valid_user(owner)
                && !name.is_empty()
                && name.len() <= 100
                && !name.ends_with(".git")
                && !matches!(name, "." | "..")
                && name
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'_' | b'-')),
            "invalid repository address"
        );
        repo.owner = owner.to_owned();
        repo.name = name.to_owned();
        repo.url = format!("https://github.com/{owner}/{name}");
    }
    Ok(())
}

fn valid_glob(pattern: &str) -> bool {
    !pattern.is_empty()
        && pattern.len() <= 200
        && !pattern.starts_with('/')
        && !pattern.contains('\\')
        && !pattern.split('/').any(|element| element == "..")
        && GlobBuilder::new(pattern)
            .literal_separator(true)
            .build()
            .is_ok()
}

pub fn matches_path(globs: &[String], path: &str) -> bool {
    globs.iter().any(|pattern| {
        GlobBuilder::new(pattern)
            .literal_separator(true)
            .build()
            .is_ok_and(|compiled| compiled.compile_matcher().is_match(path))
    })
}

fn valid_list(items: &[String]) -> bool {
    items.len() <= 100
        && items
            .iter()
            .all(|v| !v.is_empty() && v.len() <= 200 && !v.chars().any(char::is_control))
}

fn parse_schedule(rule: &ScheduleRule) -> Result<(Cron, Tz)> {
    ensure!(
        rule.cron.split_whitespace().count() == 5,
        "rule {} requires a five-field cron expression",
        rule.id
    );
    let cron = Cron::from_str(&rule.cron).context("invalid cron expression")?;
    let tz =
        Tz::from_str(&rule.time_zone).map_err(|_| anyhow::anyhow!("invalid schedule time zone"))?;
    Ok((cron, tz))
}

pub fn scheduled_tick(
    rule: &ScheduleRule,
    now: DateTime<Utc>,
    from: DateTime<Utc>,
    until: Option<DateTime<Utc>>,
) -> Result<Option<DateTime<Utc>>> {
    let (cron, tz) = parse_schedule(rule)?;
    let from = from.max(
        now - TimeDelta::minutes(i64::from(rule.catch_up_minutes)) + TimeDelta::nanoseconds(1),
    );
    let end = until
        .unwrap_or(now + TimeDelta::nanoseconds(1))
        .min(now + TimeDelta::nanoseconds(1));
    if from >= end {
        return Ok(None);
    }
    let latest_second = (end - TimeDelta::nanoseconds(1)).timestamp();
    let latest_minute = DateTime::from_timestamp(latest_second.div_euclid(60) * 60, 0)
        .context("schedule window is out of range")?;
    Ok(cron
        .find_previous_occurrence(&latest_minute.with_timezone(&tz), true)
        .ok()
        .map(|tick| tick.with_timezone(&Utc))
        .filter(|tick| *tick >= from))
}

pub fn parse_config(source: &str) -> Result<Config> {
    ensure!(source.len() <= 2_000_000, "configuration is too large");
    let mut config: Config =
        serde_yaml::from_str(source).context("invalid configuration document")?;
    ensure!(
        config.schema_version == 1 && config.revision > 0,
        "expected schemaVersion 1 and a positive revision"
    );
    ensure!(
        config.repositories.len() <= 1000 && config.profiles.len() <= 100,
        "too many repositories or profiles"
    );
    fill_names(&mut config)?;
    for (id, profile) in &config.profiles {
        ensure!(
            valid_id(id)
                && !profile.checks.is_empty()
                && profile.checks.iter().collect::<HashSet<_>>().len() == profile.checks.len(),
            "invalid profile {id}"
        );
        ensure!(
            profile.default_model.as_deref().is_none_or(valid_model)
                && profile
                    .models
                    .iter()
                    .all(|(check, model)| profile.checks.contains(check) && valid_model(model)),
            "invalid model routing in profile {id}"
        );
        ensure!(
            profile.codex_account.as_deref().is_none_or(valid_account),
            "invalid Codex account in profile {id}"
        );
        ensure!(
            (1..=90).contains(&profile.workflow_lookback_days)
                && (1..=20_000).contains(&profile.max_files)
                && (1024..=512_000).contains(&profile.max_blob_bytes)
                && (1024..=80_000).contains(&profile.max_batch_bytes),
            "invalid review limits for {id}"
        );
    }
    let mut repository_ids = HashSet::new();
    for repo in &mut config.repositories {
        ensure!(
            repo.repository_id > 0
                && repo.installation_id > 0
                && repository_ids.insert(repo.repository_id),
            "repository and installation IDs must be valid, with a unique repository ID"
        );
        ensure!(
            valid_ref(&repo.r#ref),
            "repository ref must be a branch under refs/heads/"
        );
        ensure!(
            repo.codex_account.as_deref().is_none_or(valid_account),
            "invalid repository Codex account"
        );
        ensure!(
            (1..=100).contains(&repo.approval.quorum)
                && repo.approval.users.len() <= 100
                && repo.approval.users.iter().all(|v| valid_user(v)),
            "invalid approver list"
        );
        for user in &mut repo.approval.users {
            user.make_ascii_lowercase();
        }
        ensure!(
            repo.proposal_sources.files.len() <= 100
                && repo.proposal_sources.files.iter().all(|v| valid_glob(v))
                && valid_list(&repo.proposal_sources.issue_labels),
            "invalid proposal sources"
        );
        ensure!(
            repo.events.len() <= 100 && repo.schedules.len() <= 100,
            "too many rules for one repository"
        );
        let mut ids = HashSet::new();
        for (id, profile) in repo
            .events
            .iter()
            .map(|r| (&r.id, &r.profile))
            .chain(repo.schedules.iter().map(|r| (&r.id, &r.profile)))
        {
            ensure!(
                valid_id(id) && ids.insert(id),
                "invalid or duplicate rule id"
            );
            let profile = config
                .profiles
                .get(profile)
                .with_context(|| format!("unknown profile on rule {id}"))?;
            if profile.publication == Publication::AfterHumanApproval {
                ensure!(
                    repo.approval.users.iter().collect::<HashSet<_>>().len()
                        >= repo.approval.quorum,
                    "not enough distinct approvers for {id}"
                );
            }
        }
        for rule in &mut repo.events {
            let from_issue = matches!(rule.kind, EventType::Issues | EventType::IssueComment);
            ensure!(
                valid_list(&rule.actions)
                    && valid_list(&rule.issue_labels)
                    && rule.refs.len() <= 100
                    && rule.base_refs.len() <= 100
                    && rule
                        .refs
                        .iter()
                        .chain(&rule.base_refs)
                        .all(|v| valid_ref(v))
                    && rule.include_paths.len() <= 100
                    && rule.include_paths.iter().all(|v| valid_glob(v))
                    && rule.issue_actors.len() <= 100
                    && rule.issue_actors.iter().all(|v| valid_user(v)),
                "invalid filters on {}",
                rule.id
            );
            for actor in &mut rule.issue_actors {
                actor.make_ascii_lowercase();
            }
            if from_issue
                && (rule.issue_actors.is_empty()
                    || rule.actions.is_empty()
                    || config.profiles[&rule.profile].scope != Scope::FullTree
                    || !rule.include_paths.is_empty()
                    || !rule.refs.is_empty()
                    || !rule.base_refs.is_empty())
            {
                bail!(
                    "issue rule {} requires actions, trusted users, and a full-tree profile",
                    rule.id
                );
            }
            if rule.kind == EventType::Issues {
                ensure!(
                    !rule.issue_labels.is_empty(),
                    "issues rule requires a label"
                );
            }
            ensure!(
                (rule.kind == EventType::IssueComment) == rule.comment_command.is_some(),
                "comment command is reserved for issue_comment rules"
            );
            if let Some(command) = &rule.comment_command {
                ensure!(
                    command.len() <= 100
                        && command.starts_with('/')
                        && command.len() > 1
                        && command[1..].split(' ').all(valid_id),
                    "invalid issue comment command"
                );
            }
        }
        for rule in &repo.schedules {
            let profile = &config.profiles[&rule.profile];
            ensure!(
                profile.scope == Scope::FullTree
                    && profile.publication == Publication::AfterHumanApproval,
                "scheduled rule {} requires full-tree and after-human-approval",
                rule.id
            );
            ensure!(
                (1..=1440).contains(&rule.catch_up_minutes)
                    && rule.cron.len() <= 128
                    && rule.time_zone.len() <= 70,
                "invalid scheduling bounds"
            );
            let (cron, tz) = parse_schedule(rule)?;
            cron.find_next_occurrence(&Utc::now().with_timezone(&tz), true)
                .context("schedule does not occur")?;
        }
    }
    Ok(config)
}

pub fn matches_event(rule: &EventRule, event: &NormalizedEvent) -> bool {
    rule.kind == event.kind
        && event.actor_type == "User"
        && valid_user(&event.actor)
        && (rule.actions.is_empty()
            || event
                .action
                .as_ref()
                .is_some_and(|action| rule.actions.contains(action)))
        && (rule.refs.is_empty() || event.r#ref.as_ref().is_some_and(|r| rule.refs.contains(r)))
        && (rule.base_refs.is_empty()
            || event
                .base_ref
                .as_ref()
                .is_some_and(|r| rule.base_refs.contains(r)))
        && rule
            .issue_labels
            .iter()
            .all(|label| event.issue_labels.contains(label))
        && (rule.issue_actors.is_empty()
            || rule
                .issue_actors
                .contains(&event.actor.to_ascii_lowercase()))
        && rule
            .comment_command
            .as_ref()
            .is_none_or(|command| event.comment_command.as_ref() == Some(command))
        && (event.kind != EventType::Push || event.head_sha.is_some())
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;

    #[test]
    fn schedules_use_standard_weekday_numbers_and_configuration_boundaries() -> Result<()> {
        let monday = Utc.with_ymd_and_hms(2026, 12, 7, 1, 0, 0).unwrap();
        let now = monday + TimeDelta::minutes(5);
        let mut rule = ScheduleRule {
            id: "weekly".into(),
            cron: "0 9 * * 1".into(),
            time_zone: "Asia/Shanghai".into(),
            catch_up_minutes: 180,
            profile: "audit".into(),
        };
        assert_eq!(scheduled_tick(&rule, now, monday, None)?, Some(monday));
        assert_eq!(
            scheduled_tick(&rule, now, monday - TimeDelta::minutes(1), Some(monday))?,
            None
        );
        rule.cron = "0 9 1 * 1".into();
        assert_eq!(scheduled_tick(&rule, now, monday, None)?, Some(monday));

        let sunday = monday - TimeDelta::days(1);
        for weekday in [0, 7] {
            rule.cron = format!("0 9 * * {weekday}");
            assert_eq!(scheduled_tick(&rule, sunday, sunday, None)?, Some(sunday));
        }
        Ok(())
    }
}
