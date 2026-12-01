use crate::{
    accounts::load_bridge,
    config::{matches_path, parse_config, scheduled_tick, valid_sha, valid_user},
    contracts::{
        Bridge, BridgeBatch, Check, EventType, Finding, GitHub, IssuePayload, Publication,
        Repository, ReviewReport, ReviewRequest, Scope,
    },
    github::{GitHubError, IssuePublishError, PublishOutcome, normalize_webhook, verify_webhook},
    review::review,
    store::{Conflict, Decision, Dispatch, EligibleVoters, Job, MAX_ATTEMPTS, Store, issue_marker},
};
use anyhow::{Context, Result, ensure};
use axum::{
    Json, Router,
    body::Bytes,
    extract::{DefaultBodyLimit, Path, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use chrono::{DateTime, Utc};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet, HashSet},
    path::{Path as FsPath, PathBuf},
    sync::Arc,
    time::Duration,
};
use subtle::ConstantTimeEq;
use tokio::time::{MissedTickBehavior, interval, sleep, timeout};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

#[derive(Clone)]
pub struct Factory {
    pub store: Store,
    github: Arc<dyn GitHub>,
    bridge: Option<Arc<dyn Bridge>>,
    pub bridge_accounts_file: Option<PathBuf>,
    pub webhook_secrets: PathBuf,
    pub auth_file: PathBuf,
}

struct AuthorizedBridge<'a> {
    store: &'a Store,
    inner: &'a dyn Bridge,
    repo_key: &'a str,
}

#[async_trait::async_trait]
impl Bridge for AuthorizedBridge<'_> {
    async fn review(&self, batch: &BridgeBatch) -> Result<Vec<Finding>> {
        let allowed = self.store.config(None).await?.is_some_and(|config| {
            config.repositories.iter().any(|repo| {
                repo.key() == self.repo_key
                    && repo.model_access
                    && repo.repository_id == batch.repository_id
            })
        });
        ensure!(allowed, "repository model access was revoked");
        self.inner.review(batch).await
    }
}

impl Factory {
    pub fn new(store: Store, github: Arc<dyn GitHub>, bridge: Option<Arc<dyn Bridge>>) -> Self {
        Self {
            store,
            github,
            bridge,
            bridge_accounts_file: None,
            webhook_secrets: PathBuf::new(),
            auth_file: PathBuf::new(),
        }
    }

    pub fn router(self, api: bool) -> Router {
        let router = Router::new()
            .route("/healthz", get(|| async { StatusCode::OK }))
            .route("/readyz", get(readiness));
        let router = if api {
            router
                .route(
                    "/webhooks/github",
                    post(webhook).layer(DefaultBodyLimit::max(26_000_000)),
                )
                .route("/v1/runs", get(list_runs))
                .route("/v1/runs/{id}", get(get_run))
                .route(
                    "/v1/runs/{id}/decision",
                    post(decide).layer(DefaultBodyLimit::max(8192)),
                )
                .route("/v1/runs/{id}/rerun", post(rerun))
                .route("/v1/runs/{id}/reconcile", post(reconcile))
        } else {
            router
        };
        router.with_state(self)
    }

    pub async fn load_config(&self, file: &FsPath) -> Result<bool> {
        let raw = read_bounded(file, 2_000_000).await?;
        let config = parse_config(std::str::from_utf8(&raw)?)?;
        if self
            .store
            .config(None)
            .await?
            .is_some_and(|active| active.revision >= config.revision)
        {
            return Ok(false);
        }
        for repository in &config.repositories {
            let identity = self.github.repository(repository).await?;
            ensure!(
                identity.id == repository.repository_id
                    && identity
                        .full_name
                        .eq_ignore_ascii_case(&format!("{}/{}", repository.owner, repository.name)),
                "repository URL does not match its GitHub App registration"
            );
            ensure!(
                !repository.publication_enabled || identity.issues_enabled,
                "enable repository Issues before permitting publication"
            );
        }
        let changed = self.store.activate(&config).await?;
        if changed {
            tracing::info!(revision = config.revision, "configuration activated");
        }
        Ok(changed)
    }

    pub async fn reload_loop(self, file: PathBuf, stop: CancellationToken) {
        let mut last_warning = None;
        loop {
            let outcome = tokio::select! { _ = stop.cancelled() => break, outcome = self.load_config(&file) => outcome };
            match outcome {
                Ok(_) => last_warning = None,
                Err(_)
                    if last_warning.is_none_or(|t: tokio::time::Instant| {
                        t.elapsed() > Duration::from_secs(60)
                    }) =>
                {
                    tracing::warn!(
                        "configuration candidate rejected or unavailable; keeping active revision"
                    );
                    last_warning = Some(tokio::time::Instant::now());
                }
                Err(_) => {}
            }
            if wait_for(&stop, Duration::from_secs(5)).await {
                break;
            }
        }
    }

    pub async fn schedule_once(&self, now: DateTime<Utc>) -> Result<()> {
        let windows = self.store.config_windows(now).await?;
        let Some(active) = windows.first() else {
            return Ok(());
        };
        let mut selected = HashSet::new();
        for window in &windows {
            for repo in &window.body.repositories {
                let key = repo.key();
                if !active
                    .body
                    .repositories
                    .iter()
                    .any(|allowed| allowed.key() == key)
                {
                    continue;
                }
                for schedule in &repo.schedules {
                    if let Some(tick) =
                        scheduled_tick(schedule, now, window.activated_at, window.until)?
                        && selected.insert((key.clone(), schedule.id.clone()))
                    {
                        self.store
                            .enqueue_schedule(&key, schedule, window.body.revision, tick)
                            .await?;
                    }
                }
            }
        }
        Ok(())
    }

    pub async fn schedule_loop(self, stop: CancellationToken) {
        while !stop.is_cancelled() {
            if self.schedule_once(Utc::now()).await.is_err() {
                tracing::warn!("schedule scan failed");
            }
            if wait_for(&stop, Duration::from_secs(10)).await {
                break;
            }
        }
    }

    async fn active_repo(&self, job: &Job) -> Result<Option<Repository>> {
        Ok(self.store.config(None).await?.and_then(|config| {
            config
                .repositories
                .into_iter()
                .find(|repo| repo.key() == job.repo_key)
        }))
    }

    async fn review_bridge(
        &self,
        allow_model: bool,
        account: Option<&str>,
    ) -> Result<Option<Arc<dyn Bridge>>> {
        if !allow_model {
            return Ok(None);
        }
        if let Some(file) = &self.bridge_accounts_file {
            return Ok(Some(Arc::new(load_bridge(file, account).await?)));
        }
        ensure!(
            account.is_none(),
            "named Codex account requires a bridge accounts file"
        );
        Ok(self.bridge.clone())
    }

    async fn execute_review(&self, job: &Job) -> Result<()> {
        let Some(active) = self.active_repo(job).await? else {
            return self
                .store
                .finish_job(job, "skipped", "repository authorization removed", 0)
                .await;
        };
        let pinned = self
            .store
            .config(Some(job.config_revision))
            .await?
            .context("job configuration missing")?;
        let mut repo = pinned
            .repositories
            .into_iter()
            .find(|repo| repo.key() == job.repo_key)
            .context("job repository missing")?;
        let profile = pinned
            .profiles
            .get(&job.profile_id)
            .context("job profile missing")?;
        repo.model_access &= active.model_access;
        let identity = self.github.repository(&active).await?;
        ensure!(
            identity.id == active.repository_id,
            "unexpected repository identity"
        );
        let event = job.event.as_deref();
        let sha = match job
            .target_sha
            .as_ref()
            .or_else(|| event.and_then(|event| event.head_sha.as_ref()))
        {
            Some(sha) => sha.clone(),
            None => self.github.head(&repo, &repo.r#ref).await?,
        };
        ensure!(valid_sha(&sha), "invalid snapshot commit");
        let (commit, reference_time) = self.store.pin(job, &sha).await?;
        let base = event.and_then(|event| event.base_sha.clone());
        let filters = repo
            .events
            .iter()
            .find(|rule| rule.id == job.rule_id)
            .map(|rule| rule.include_paths.as_slice())
            .unwrap_or_default();
        let compare = match &base {
            Some(base) if profile.scope == Scope::Diff || !filters.is_empty() => {
                ensure!(valid_sha(base), "invalid comparison commit");
                Some(self.github.changes(&repo, base, &commit).await?)
            }
            _ => None,
        };
        if !filters.is_empty() {
            if let Some(compare) = &compare {
                let matches = compare.items.iter().any(|change| {
                    matches_path(filters, &change.path)
                        || change
                            .previous_path
                            .as_ref()
                            .is_some_and(|path| matches_path(filters, path))
                });
                if !matches {
                    ensure!(
                        compare.complete,
                        "cannot resolve path filters from a partial comparison"
                    );
                    return self
                        .store
                        .finish_job(job, "skipped", "no matching changed paths", 0)
                        .await;
                }
            } else if event.is_some_and(|event| event.kind == EventType::Push) {
                let tree = self.github.tree(&repo, &commit).await?;
                let matches = tree
                    .items
                    .iter()
                    .any(|entry| matches_path(filters, &entry.path));
                if !matches {
                    ensure!(
                        tree.complete,
                        "cannot resolve path filters from a partial initial tree"
                    );
                    return self
                        .store
                        .finish_job(job, "skipped", "no matching paths in new branch", 0)
                        .await;
                }
            } else {
                anyhow::bail!("cannot resolve event path filters without comparison base");
            }
        }
        let mut profile = profile.clone();
        // A new branch contains an initial tree and has no base commit.
        if profile.scope == Scope::Diff
            && base.is_none()
            && event.is_some_and(|event| event.kind == EventType::Push)
        {
            profile.scope = Scope::FullTree;
        }
        let request = ReviewRequest {
            run_id: job.id.to_string(),
            repo,
            profile,
            commit: commit.clone(),
            base,
            changes: compare,
            reference_time,
            issue_number: event.and_then(|event| event.issue_number),
            allow_partial_bridge: job.attempt >= MAX_ATTEMPTS,
        };
        let account = request
            .profile
            .codex_account
            .as_deref()
            .or(request.repo.codex_account.as_deref());
        let selected = match self.review_bridge(request.repo.model_access, account).await {
            Ok(bridge) => bridge,
            Err(_) if request.allow_partial_bridge => None,
            Err(error) => return Err(error),
        };
        let bridge = selected.as_deref().map(|inner| AuthorizedBridge {
            store: &self.store,
            inner,
            repo_key: &job.repo_key,
        });
        let report = review(
            &request,
            self.github.as_ref(),
            bridge.as_ref().map(|client| client as &dyn Bridge),
        )
        .await?;
        let manual = request.profile.publication == Publication::AfterHumanApproval;
        let has_publishable_findings = report
            .findings
            .iter()
            .any(|finding| !finding.sensitive && finding.check != Check::SecurityStatic);
        let payload = if active.publication_enabled
            && request.repo.publication_enabled
            && identity.issues_enabled
            && (manual
                || (request.profile.publication == Publication::OnFindings
                    && has_publishable_findings))
        {
            Some(issue_payload(
                job,
                &commit,
                &report,
                &identity.full_name,
                manual,
            ))
        } else {
            None
        };
        let digest = hex::encode(Sha256::digest(serde_json::to_vec(&json!({
            "run":job.id, "repository":job.repo_key, "configRevision":job.config_revision, "commit":commit,
            "referenceTime":reference_time, "visibility":if identity.private { "repository-members" } else { "public" },
            "report":&report, "issuePayload":&payload
        }))?));
        let status = if manual {
            "awaiting_approval"
        } else if payload.is_some() {
            "pending_publication"
        } else {
            "complete"
        };
        self.store
            .record_report(job, &report, &digest, payload.as_ref(), status)
            .await
    }

    pub async fn process_one_review(&self) -> Result<bool> {
        let Some(job) = self.store.claim_job().await? else {
            return Ok(false);
        };
        let work = timeout(Duration::from_secs(1800), self.execute_review(&job));
        tokio::pin!(work);
        let mut heartbeat = interval(Duration::from_secs(20));
        heartbeat.set_missed_tick_behavior(MissedTickBehavior::Delay);
        heartbeat.tick().await;
        loop {
            tokio::select! {
                _ = heartbeat.tick() => if !self.store.heartbeat(&job).await? { return Ok(true); },
                finished = &mut work => {
                    let outcome = finished.unwrap_or_else(|_| Err(anyhow::anyhow!("review deadline exceeded")));
                    if let Err(error) = outcome {
                        let retry_after = error.downcast_ref::<GitHubError>().and_then(|e| e.retry_after).map(|d| d.as_secs()).unwrap_or(0);
                        let delay = retry_after.max(5 * 2u64.pow(job.attempt.saturating_sub(1) as u32)).min(3600) as i32;
                        let status = if job.attempt >= MAX_ATTEMPTS { "failed" } else { "queued" };
                        let note = if error.downcast_ref::<GitHubError>().is_some() { "GitHub evidence request failed" } else { "review execution failed" };
                        self.store.finish_job(&job, status, note, delay).await?;
                        tracing::warn!(job_id = %job.id, attempt = job.attempt, status, "review attempt did not complete");
                    }
                    return Ok(true);
                }
            }
        }
    }

    pub async fn worker_loop(self, stop: CancellationToken) {
        while !stop.is_cancelled() {
            match self.process_one_review().await {
                Ok(true) => continue,
                Ok(false) => {}
                Err(_) => tracing::warn!("review worker could not advance the queue"),
            }
            if wait_for(&stop, Duration::from_secs(2)).await {
                break;
            }
        }
    }

    async fn publish_dispatch(&self, dispatch: &Dispatch) -> Result<()> {
        let job = self
            .store
            .job(dispatch.job_id)
            .await?
            .context("publication job missing")?;
        let Some(repo) = self.active_repo(&job).await? else {
            return self
                .store
                .finish_issue(
                    dispatch,
                    "blocked",
                    Some("repository authorization removed"),
                    None,
                    0,
                )
                .await;
        };
        if dispatch.status == "reconciling" {
            let issue = self.github.reconcile(&repo, &dispatch.marker).await?;
            return if let Some(issue) = issue {
                self.store
                    .finish_issue(dispatch, "published", None, Some(issue), 0)
                    .await
            } else if dispatch.attempts >= MAX_ATTEMPTS {
                self.store
                    .finish_issue(
                        dispatch,
                        "blocked",
                        Some("issue creation outcome needs operator reconciliation"),
                        None,
                        0,
                    )
                    .await
            } else {
                self.store
                    .finish_issue(
                        dispatch,
                        "reconcile",
                        Some("awaiting proof of issue creation"),
                        None,
                        30,
                    )
                    .await
            };
        }
        let identity = self.github.repository(&repo).await?;
        if !repo.publication_enabled
            || !identity.issues_enabled
            || identity.id != repo.repository_id
        {
            return self
                .store
                .finish_issue(
                    dispatch,
                    "stale",
                    Some("publication no longer authorized"),
                    None,
                    0,
                )
                .await;
        }
        let base = self
            .store
            .config(Some(job.config_revision))
            .await?
            .context("missing review configuration")?;
        let profile = base
            .profiles
            .get(&job.profile_id)
            .context("missing review profile")?;
        let original_repo = base
            .repositories
            .iter()
            .find(|original| original.key() == job.repo_key)
            .context("missing original repository")?;
        let payload = job
            .issue_payload
            .as_deref()
            .context("missing approved issue payload")?;
        if profile.publication == Publication::AfterHumanApproval {
            let (votes, _) = self.store.details(job.id).await?;
            let approved = votes
                .iter()
                .filter(|vote| {
                    vote.decision == "approve"
                        && repo.approval.users.contains(&vote.actor)
                        && original_repo.approval.users.contains(&vote.actor)
                })
                .count();
            if approved < repo.approval.quorum.max(original_repo.approval.quorum) {
                return self
                    .store
                    .finish_issue(dispatch, "stale", Some("approval policy changed"), None, 0)
                    .await;
            }
        }
        if job.scheduled_at.is_some()
            || job
                .event
                .as_ref()
                .is_some_and(|event| event.issue_number.is_some())
        {
            let head = self.github.head(&repo, &repo.r#ref).await?;
            if job.target_sha.as_deref() != Some(&head) {
                return self
                    .store
                    .finish_issue(
                        dispatch,
                        "stale",
                        Some("target branch advanced; rerun to publish a current review"),
                        None,
                        0,
                    )
                    .await;
            }
        }
        // The immutable payload may include repository details visible at approval time.
        // Recompute its binding with fresh visibility before writing to GitHub.
        let report = job.report.as_deref().context("missing pinned report")?;
        let expected = hex::encode(Sha256::digest(serde_json::to_vec(&json!({
            "run":job.id, "repository":job.repo_key, "configRevision":job.config_revision, "commit":job.target_sha,
            "referenceTime":job.evidence_at, "visibility":if identity.private { "repository-members" } else { "public" },
            "report":report, "issuePayload":payload
        }))?));
        if Some(&expected) != job.digest.as_ref() {
            return self
                .store
                .finish_issue(
                    dispatch,
                    "stale",
                    Some("report content or repository visibility changed"),
                    None,
                    0,
                )
                .await;
        }
        match self.github.publish(&repo, payload).await {
            Ok(issue) => {
                self.store
                    .finish_issue(dispatch, "published", None, Some(issue), 0)
                    .await
            }
            Err(error) => {
                let rejected = error
                    .downcast_ref::<IssuePublishError>()
                    .filter(|e| matches!(e.outcome, PublishOutcome::Rejected));
                let retry = rejected
                    .and_then(|e| e.retry_after)
                    .map(|d| d.as_secs().clamp(1, 3600) as i32);
                if let Some(delay) = retry.filter(|_| dispatch.attempts < MAX_ATTEMPTS) {
                    self.store
                        .finish_issue(
                            dispatch,
                            "queued",
                            Some("GitHub temporarily rejected write"),
                            None,
                            delay,
                        )
                        .await
                } else if rejected.is_some() {
                    self.store
                        .finish_issue(dispatch, "stale", Some("GitHub rejected write"), None, 0)
                        .await
                } else {
                    self.store
                        .finish_issue(
                            dispatch,
                            "reconcile",
                            Some("issue creation response uncertain"),
                            None,
                            30,
                        )
                        .await
                }
            }
        }
    }

    pub async fn process_one_publication(&self) -> Result<bool> {
        let Some(dispatch) = self.store.claim_issue().await? else {
            return Ok(false);
        };
        // Bound the external call to less than the dispatch lease. A dropped write still requires reconciliation.
        match timeout(Duration::from_secs(75), self.publish_dispatch(&dispatch)).await {
            Ok(Ok(())) => {}
            Ok(Err(error)) => {
                let preflight = error.downcast_ref::<GitHubError>();
                let delay = preflight
                    .and_then(|e| e.retry_after)
                    .map_or(30, |d| d.as_secs().clamp(1, 3600) as i32);
                let known_no_write = dispatch.status == "dispatching" && preflight.is_some();
                let next = match (
                    dispatch.attempts >= MAX_ATTEMPTS,
                    known_no_write,
                    dispatch.status.as_str(),
                ) {
                    (true, true, _) => "stale",
                    (_, true, _) => "queued",
                    (true, false, "reconciling") => "blocked",
                    _ => "reconcile",
                };
                self.store
                    .finish_issue(
                        &dispatch,
                        next,
                        Some("publication could not advance"),
                        None,
                        delay,
                    )
                    .await?;
            }
            Err(_) => {
                let status =
                    if dispatch.status == "reconciling" && dispatch.attempts >= MAX_ATTEMPTS {
                        "blocked"
                    } else {
                        "reconcile"
                    };
                self.store
                    .finish_issue(
                        &dispatch,
                        status,
                        Some("publication deadline exceeded"),
                        None,
                        30,
                    )
                    .await?
            }
        }
        Ok(true)
    }

    pub async fn publish_loop(self, stop: CancellationToken) {
        while !stop.is_cancelled() {
            match self.process_one_publication().await {
                Ok(true) => continue,
                Ok(false) => {}
                Err(_) => tracing::warn!("publisher could not advance the queue"),
            }
            if wait_for(&stop, Duration::from_secs(2)).await {
                break;
            }
        }
    }
}

async fn wait_for(stop: &CancellationToken, delay: Duration) -> bool {
    tokio::select! { _ = stop.cancelled() => true, _ = sleep(delay) => false }
}

fn safe_text(value: &str, limit: usize) -> String {
    let pattern = regex::Regex::new(r"(?i)https?://\S+|gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{16,}|sk-[A-Za-z0-9_-]{16,}").expect("static regex");
    let value = pattern.replace_all(value, "[redacted]");
    let mut output = String::new();
    for ch in value
        .chars()
        .filter(|ch| {
            !ch.is_control() && !matches!(*ch, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
        })
        .take(limit)
    {
        match ch {
            '@' => output.push('＠'),
            '&' => output.push_str("&amp;"),
            '<' => output.push_str("&lt;"),
            '>' => output.push_str("&gt;"),
            '`' | '[' | ']' | '(' | ')' | '!' | '#' | '*' | '_' | '~' | '|' | '\\' => {
                output.push('\\');
                output.push(ch);
            }
            _ => output.push(ch),
        }
    }
    output
}

fn issue_payload(
    job: &Job,
    commit: &str,
    report: &ReviewReport,
    repo: &str,
    manual: bool,
) -> IssuePayload {
    let title = format!("Engineering review {} ({})", &commit[..8], job.rule_id);
    let reviewed = report
        .coverage
        .iter()
        .filter(|file| file.status == crate::contracts::CoverageStatus::Reviewed)
        .count();
    let mut body = format!(
        "{}\n\nRepository `{repo}` · commit `{commit}` · configuration revision `{}`\n\nCoverage: {reviewed} of {} listed paths reviewed. Evidence status: **{}**.\n",
        issue_marker(job.id),
        job.config_revision,
        report.coverage.len(),
        if report.partial {
            "partial"
        } else {
            "complete"
        }
    );
    let visible = report
        .findings
        .iter()
        .filter(|finding| !finding.sensitive && finding.check != Check::SecurityStatic);
    if manual {
        for finding in visible.take(15) {
            body.push_str(&format!(
                "\n- **{}** · {}. {}",
                safe_text(&finding.title, 120),
                safe_text(&finding.summary, 180),
                safe_text(&finding.recommendation, 180)
            ));
            if let Some(path) = &finding.path {
                body.push_str(&format!(
                    " ({}, line {})",
                    safe_text(path, 170),
                    finding.line.unwrap_or(1)
                ));
            }
            body.push('\n');
        }
    } else {
        let mut counts = BTreeMap::new();
        for finding in visible {
            *counts.entry(finding.check.as_str()).or_insert(0) += 1;
        }
        for (check, count) in counts {
            body.push_str(&format!("\n- {check}: {count} finding(s)\n"));
        }
    }
    body.push_str(&format!("\nFull evidence and recommendations are available to repository maintainers in Software Factory run `{}`.\n", job.id));
    IssuePayload { title, body }
}

async fn read_bounded(path: &FsPath, max: u64) -> Result<Vec<u8>> {
    use tokio::io::AsyncReadExt;
    let mut bytes = Vec::new();
    tokio::fs::File::open(path)
        .await?
        .take(max + 1)
        .read_to_end(&mut bytes)
        .await?;
    ensure!(bytes.len() as u64 <= max, "file exceeds size limit");
    Ok(bytes)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Auth {
    users: BTreeMap<String, String>,
    #[serde(default)]
    admins: BTreeSet<String>,
}

struct Actor {
    name: String,
    admin: bool,
}

type ApiResult<T> = Result<T, ApiError>;
struct ApiError(StatusCode, &'static str);

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        (self.0, Json(json!({ "error": self.1 }))).into_response()
    }
}

impl From<anyhow::Error> for ApiError {
    fn from(error: anyhow::Error) -> Self {
        if let Some(conflict) = error.downcast_ref::<Conflict>() {
            Self(StatusCode::CONFLICT, conflict.0)
        } else {
            Self(
                StatusCode::SERVICE_UNAVAILABLE,
                "operation temporarily unavailable",
            )
        }
    }
}

fn header<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    headers.get(name)?.to_str().ok()
}

async fn authenticate(factory: &Factory, headers: &HeaderMap) -> ApiResult<Actor> {
    let denied = || ApiError(StatusCode::UNAUTHORIZED, "authentication required");
    let token = header(headers, "authorization")
        .and_then(|value| value.strip_prefix("Bearer "))
        .filter(|s| valid_token(s))
        .ok_or_else(denied)?;
    let auth: Auth = serde_json::from_slice(&read_bounded(&factory.auth_file, 200_000).await?)
        .map_err(|_| {
            ApiError(
                StatusCode::SERVICE_UNAVAILABLE,
                "authentication configuration unavailable",
            )
        })?;
    let mut credentials = HashSet::new();
    let mut actor = None;
    let candidate = Sha256::digest(token.as_bytes());
    for (name, secret) in &auth.users {
        if !valid_user(name)
            || *name != name.to_ascii_lowercase()
            || !valid_token(secret)
            || !credentials.insert(secret)
        {
            return Err(ApiError(
                StatusCode::SERVICE_UNAVAILABLE,
                "authentication configuration unavailable",
            ));
        }
        if bool::from(candidate.ct_eq(&Sha256::digest(secret.as_bytes()))) {
            actor = Some(name.clone());
        }
    }
    let name = actor.ok_or_else(denied)?;
    Ok(Actor {
        admin: auth.admins.contains(&name),
        name,
    })
}

fn valid_token(value: &str) -> bool {
    (32..=512).contains(&value.len()) && value.bytes().all(|c| c.is_ascii_graphic())
}

fn can_read(actor: &Actor, repo: &Repository) -> bool {
    actor.admin || repo.approval.users.contains(&actor.name)
}

async fn readiness(State(factory): State<Factory>) -> StatusCode {
    if factory.store.ready().await {
        StatusCode::OK
    } else {
        StatusCode::SERVICE_UNAVAILABLE
    }
}

async fn webhook(
    State(factory): State<Factory>,
    headers: HeaderMap,
    raw: Bytes,
) -> ApiResult<impl IntoResponse> {
    let secrets: Vec<String> = serde_json::from_slice(
        &read_bounded(&factory.webhook_secrets, 16_384).await?,
    )
    .map_err(|_| {
        ApiError(
            StatusCode::SERVICE_UNAVAILABLE,
            "webhook credentials unavailable",
        )
    })?;
    if secrets.is_empty()
        || secrets
            .iter()
            .any(|secret| !(24..=512).contains(&secret.len()))
    {
        return Err(ApiError(
            StatusCode::SERVICE_UNAVAILABLE,
            "webhook credentials unavailable",
        ));
    }
    if !verify_webhook(&raw, header(&headers, "x-hub-signature-256"), &secrets) {
        return Err(ApiError(
            StatusCode::UNAUTHORIZED,
            "invalid webhook signature",
        ));
    }
    let delivery = header(&headers, "x-github-delivery")
        .and_then(|v| Uuid::parse_str(v).ok())
        .ok_or(ApiError(StatusCode::BAD_REQUEST, "invalid delivery ID"))?;
    let kind = header(&headers, "x-github-event")
        .ok_or(ApiError(StatusCode::BAD_REQUEST, "missing event type"))?;
    let payload = serde_json::from_slice(&raw)
        .map_err(|_| ApiError(StatusCode::BAD_REQUEST, "invalid event payload"))?;
    let result = match normalize_webhook(kind, payload) {
        Some(event) => {
            serde_json::to_value(factory.store.ingest(&delivery.to_string(), &event).await?)
                .map_err(anyhow::Error::from)?
        }
        None => json!({ "queued": 0, "duplicate": false }),
    };
    Ok((StatusCode::ACCEPTED, Json(result)))
}

async fn list_runs(State(factory): State<Factory>, headers: HeaderMap) -> ApiResult<Json<Value>> {
    let actor = authenticate(&factory, &headers).await?;
    let config = factory.store.config(None).await?.ok_or(ApiError(
        StatusCode::SERVICE_UNAVAILABLE,
        "configuration unavailable",
    ))?;
    let keys: Vec<_> = config
        .repositories
        .iter()
        .filter(|repo| can_read(&actor, repo))
        .map(Repository::key)
        .collect();
    Ok(Json(json!(factory.store.jobs(&keys).await?)))
}

async fn authorized_run(
    factory: &Factory,
    headers: &HeaderMap,
    id: Uuid,
) -> ApiResult<(Actor, Job, Repository)> {
    let actor = authenticate(factory, headers).await?;
    let missing = || ApiError(StatusCode::NOT_FOUND, "review not found");
    let job = factory.store.job(id).await?.ok_or_else(missing)?;
    let repo = factory
        .active_repo(&job)
        .await?
        .filter(|repo| can_read(&actor, repo))
        .ok_or_else(missing)?;
    Ok((actor, job, repo))
}

async fn get_run(
    State(factory): State<Factory>,
    Path(id): Path<Uuid>,
    headers: HeaderMap,
) -> ApiResult<Json<Value>> {
    let (_, job, _) = authorized_run(&factory, &headers, id).await?;
    let (approvals, publication) = factory.store.details(id).await?;
    Ok(Json(
        json!({ "run":job, "approvals":approvals, "publication":publication }),
    ))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct VoteRequest {
    digest: String,
    decision: Decision,
    reason: String,
}

async fn decide(
    State(factory): State<Factory>,
    Path(id): Path<Uuid>,
    headers: HeaderMap,
    Json(vote): Json<VoteRequest>,
) -> ApiResult<Json<Value>> {
    let (actor, job, current) = authorized_run(&factory, &headers, id).await?;
    let original = factory
        .store
        .config(Some(job.config_revision))
        .await?
        .and_then(|config| {
            config
                .repositories
                .into_iter()
                .find(|repo| repo.key() == job.repo_key)
        })
        .ok_or(ApiError(
            StatusCode::CONFLICT,
            "review configuration unavailable",
        ))?;
    let voters: Vec<_> = original
        .approval
        .users
        .iter()
        .filter(|user| current.approval.users.contains(user))
        .cloned()
        .collect();
    if !voters.contains(&actor.name) {
        return Err(ApiError(
            StatusCode::FORBIDDEN,
            "actor cannot approve this review",
        ));
    }
    if vote.reason.trim().is_empty()
        || vote.reason.len() > 2000
        || vote.digest.len() != 64
        || !vote.digest.bytes().all(|c| c.is_ascii_hexdigit())
    {
        return Err(ApiError(
            StatusCode::BAD_REQUEST,
            "expected a digest and decision reason",
        ));
    }
    let status = factory
        .store
        .decide(
            id,
            &vote.digest,
            &actor.name,
            vote.decision,
            vote.reason.trim(),
            EligibleVoters {
                users: &voters,
                quorum: current.approval.quorum.max(original.approval.quorum),
            },
        )
        .await?;
    Ok(Json(json!({ "status":status })))
}

async fn rerun(
    State(factory): State<Factory>,
    Path(id): Path<Uuid>,
    headers: HeaderMap,
) -> ApiResult<Json<Value>> {
    let (actor, job, _) = authorized_run(&factory, &headers, id).await?;
    let active = factory.store.config(None).await?.ok_or(ApiError(
        StatusCode::SERVICE_UNAVAILABLE,
        "configuration unavailable",
    ))?;
    let repo = active
        .repositories
        .iter()
        .find(|repo| repo.key() == job.repo_key && can_read(&actor, repo))
        .ok_or(ApiError(StatusCode::NOT_FOUND, "review not found"))?;
    let profile = if job.scheduled_at.is_some() {
        repo.schedules
            .iter()
            .find(|rule| rule.id == job.rule_id)
            .map(|rule| &rule.profile)
    } else {
        repo.events
            .iter()
            .find(|rule| rule.id == job.rule_id)
            .map(|rule| &rule.profile)
    }
    .ok_or(ApiError(StatusCode::CONFLICT, "rule no longer active"))?;
    let run = factory.store.rerun(&job, active.revision, profile).await?;
    Ok(Json(json!({ "id":run })))
}

async fn reconcile(
    State(factory): State<Factory>,
    Path(id): Path<Uuid>,
    headers: HeaderMap,
) -> ApiResult<Json<Value>> {
    let (actor, _, _) = authorized_run(&factory, &headers, id).await?;
    if !actor.admin {
        return Err(ApiError(StatusCode::FORBIDDEN, "administrator required"));
    }
    if !factory.store.retry_reconciliation(id).await? {
        return Err(ApiError(StatusCode::CONFLICT, "issue is not blocked"));
    }
    Ok(Json(json!({ "status":"pending_publication" })))
}
