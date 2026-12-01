use std::{collections::HashMap, path::PathBuf, process::Stdio, time::Duration};

use anyhow::{Context, Result, anyhow, bail, ensure};
use chrono::{DateTime, Utc};
use hmac::{Hmac, Mac};
use jsonwebtoken::{Algorithm, EncodingKey, Header};
use reqwest::{Client, Method, Response, Url, header::HeaderMap};
use serde_json::{Value, json};
use sha1::Sha1;
use sha2::{Digest, Sha256};
use tokio::{io::AsyncWriteExt, process::Command, sync::Mutex, time::timeout};

use crate::contracts::{
    EventType, FileChange, GitHub, IssuePayload, NormalizedEvent, ProposalIssue, PublishedIssue,
    Repository, RepositoryIdentity, Results, TreeEntry, TreeKind, WorkflowRun,
};

const ORIGIN: &str = "https://api.github.com";
const API_VERSION: &str = "2026-03-10";
const MAX_RESPONSE: usize = 24 * 1024 * 1024;
const MAX_ISSUE_PAGES: usize = 20;

#[derive(Debug, thiserror::Error)]
#[error("GitHub request failed (HTTP {status})")]
pub struct GitHubError {
    pub status: u16,
    pub retry_after: Option<Duration>,
}

#[derive(Debug, thiserror::Error)]
#[error("GitHub Issue creation {outcome}")]
pub struct IssuePublishError {
    pub outcome: PublishOutcome,
    pub status: Option<u16>,
    pub retry_after: Option<Duration>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PublishOutcome {
    Rejected,
    Unknown,
}

impl std::fmt::Display for PublishOutcome {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::Rejected => "was rejected",
            Self::Unknown => "outcome is unknown",
        })
    }
}

impl IssuePublishError {
    fn rejected(error: anyhow::Error) -> Self {
        let detail = error.downcast_ref::<GitHubError>();
        Self {
            outcome: PublishOutcome::Rejected,
            status: detail.map(|error| error.status),
            retry_after: detail.and_then(|error| error.retry_after),
        }
    }

    fn unknown() -> Self {
        Self {
            outcome: PublishOutcome::Unknown,
            status: None,
            retry_after: None,
        }
    }
}

#[derive(Debug, Clone, Copy, Hash, PartialEq, Eq)]
enum Scope {
    Metadata,
    Contents,
    Actions,
    IssuesRead,
    IssuesWrite,
}

impl Scope {
    fn permission(self) -> (&'static str, &'static str) {
        match self {
            Self::Metadata => ("metadata", "read"),
            Self::Contents => ("contents", "read"),
            Self::Actions => ("actions", "read"),
            Self::IssuesRead => ("issues", "read"),
            Self::IssuesWrite => ("issues", "write"),
        }
    }
}

#[derive(Clone)]
struct AppToken {
    value: String,
    expires_at: DateTime<Utc>,
    canonical_name: String,
}

pub struct GitHubClient {
    app_id: String,
    key_file: PathBuf,
    bot_login: String,
    http: Client,
    tokens: Mutex<HashMap<(u64, u64, Scope), AppToken>>,
}

impl GitHubClient {
    pub fn new(app_id: String, key_file: PathBuf, bot_login: String) -> Result<Self> {
        ensure!(
            app_id.parse::<u64>().is_ok_and(|id| id > 0) && !key_file.as_os_str().is_empty(),
            "invalid GitHub App configuration"
        );
        ensure!(
            bot_login.is_empty()
                || valid_login(&bot_login) && bot_login.to_ascii_lowercase().ends_with("[bot]"),
            "invalid GitHub App bot login"
        );
        let http = Client::builder()
            .https_only(true)
            .redirect(reqwest::redirect::Policy::none())
            .user_agent("software-factory")
            .timeout(Duration::from_secs(35))
            .build()?;
        Ok(Self {
            app_id,
            key_file,
            bot_login,
            http,
            tokens: Mutex::new(HashMap::new()),
        })
    }

    async fn send(
        &self,
        method: Method,
        url: Url,
        token: &str,
        accept: &str,
        body: Option<&Value>,
    ) -> Result<Response> {
        ensure!(
            url.origin().ascii_serialization() == ORIGIN,
            "invalid GitHub API origin"
        );
        let mut request = self
            .http
            .request(method, url)
            .bearer_auth(token)
            .header("Accept", accept)
            .header("X-GitHub-Api-Version", API_VERSION);
        if let Some(body) = body {
            request = request.json(body);
        }
        request
            .send()
            .await
            .map_err(|_| anyhow!("GitHub request failed or timed out"))
    }

    async fn token(&self, repo: &Repository, scope: Scope) -> Result<AppToken> {
        ensure!(
            repo.repository_id > 0 && repo.installation_id > 0,
            "invalid GitHub repository or installation ID"
        );
        let key = (repo.installation_id, repo.repository_id, scope);
        let now = Utc::now();
        if let Some(cached) = self
            .tokens
            .lock()
            .await
            .get(&key)
            .filter(|entry| entry.expires_at > now + chrono::Duration::seconds(60))
            .cloned()
        {
            return Ok(cached);
        }

        let key_data = tokio::fs::read(&self.key_file)
            .await
            .map_err(|_| anyhow!("GitHub App private key could not be read"))?;
        let private_key = EncodingKey::from_rsa_pem(&key_data)
            .map_err(|_| anyhow!("invalid GitHub App private key"))?;
        let jwt = jsonwebtoken::encode(
            &Header::new(Algorithm::RS256),
            &json!({
                "iat": now.timestamp() - 60, "exp": now.timestamp() + 480, "iss": &self.app_id,
            }),
            &private_key,
        )
        .map_err(|_| anyhow!("GitHub App JWT could not be signed"))?;
        let (permission, level) = scope.permission();
        let endpoint = api_url(
            &[
                "app",
                "installations",
                &repo.installation_id.to_string(),
                "access_tokens",
            ],
            &[],
        )?;
        let body =
            json!({"repository_ids": [repo.repository_id], "permissions": {(permission): level}});
        let response = self
            .send(
                Method::POST,
                endpoint,
                &jwt,
                "application/vnd.github+json",
                Some(&body),
            )
            .await?;
        let wire = read_json(checked(response)?).await?;
        let returned = wire["permissions"]
            .as_object()
            .context("GitHub App response omitted permissions")?;
        let scope_valid = returned.iter().all(|(name, value)| {
            (name == permission && value.as_str() == Some(level))
                || (name == "metadata" && value.as_str() == Some("read"))
        }) && (permission == "metadata"
            || wire["permissions"][permission].as_str() == Some(level));
        let repositories = array(&wire["repositories"])?;
        let [only] = repositories else {
            bail!("GitHub App token was not scoped to one repository")
        };
        let canonical_name = text(&only["full_name"]);
        ensure!(
            scope_valid
                && number(&only["id"]) == Some(repo.repository_id)
                && split_repo(canonical_name).is_some(),
            "GitHub App returned an unexpected token scope"
        );
        let value = text(&wire["token"]);
        let expires_at =
            timestamp(&wire["expires_at"]).context("invalid GitHub App token expiry")?;
        ensure!(
            !value.is_empty()
                && value.bytes().all(|byte| byte.is_ascii_graphic())
                && expires_at > now
                && expires_at < now + chrono::Duration::minutes(65),
            "invalid GitHub App token response"
        );
        let token = AppToken {
            value: value.to_owned(),
            expires_at,
            canonical_name: canonical_name.to_owned(),
        };
        let mut tokens = self.tokens.lock().await;
        if tokens.len() >= 1024 {
            tokens.retain(|_, cached| cached.expires_at > now + chrono::Duration::seconds(60));
            if tokens.len() >= 1024
                && let Some(oldest) = tokens.keys().next().copied()
            {
                tokens.remove(&oldest);
            }
        }
        tokens.insert(key, token.clone());
        Ok(token)
    }

    async fn evict(&self, repo: &Repository, scope: Scope, value: &str) {
        let mut tokens = self.tokens.lock().await;
        let key = (repo.installation_id, repo.repository_id, scope);
        if tokens.get(&key).is_some_and(|token| token.value == value) {
            tokens.remove(&key);
        }
    }

    async fn get(
        &self,
        repo: &Repository,
        scope: Scope,
        tail: &[&str],
        query: &[(&str, &str)],
        accept: &str,
    ) -> Result<Response> {
        // Use GitHub's numeric route so rename or name reuse cannot redirect reads to a different repository.
        let id = repo.repository_id.to_string();
        let mut segments = vec!["repositories", &id];
        segments.extend_from_slice(tail);
        let endpoint = api_url(&segments, query)?;
        let token = self.token(repo, scope).await?;
        let mut response = self
            .send(Method::GET, endpoint.clone(), &token.value, accept, None)
            .await?;
        if response.status().as_u16() == 401 {
            self.evict(repo, scope, &token.value).await;
            let refreshed = self.token(repo, scope).await?;
            response = self
                .send(Method::GET, endpoint, &refreshed.value, accept, None)
                .await?;
        }
        checked(response)
    }

    async fn data(
        &self,
        repo: &Repository,
        scope: Scope,
        tail: &[&str],
        query: &[(&str, &str)],
    ) -> Result<Value> {
        read_json(
            self.get(repo, scope, tail, query, "application/vnd.github+json")
                .await?,
        )
        .await
    }

    fn own_issue(&self, row: &Value) -> bool {
        let user = &row["user"];
        let app = &row["performed_via_github_app"]["id"];
        !self.bot_login.is_empty()
            && user["type"].as_str() == Some("Bot")
            && text(&user["login"]).eq_ignore_ascii_case(&self.bot_login)
            && (app.is_null() || number(app) == self.app_id.parse().ok())
    }

    fn published_issue(&self, canonical_name: &str, row: &Value) -> Result<PublishedIssue> {
        let id = number(&row["id"]).context("GitHub Issue response omitted its ID")?;
        let number = number(&row["number"]).context("GitHub Issue response omitted its number")?;
        let url = text(&row["html_url"]);
        ensure!(
            self.own_issue(row)
                && url.eq_ignore_ascii_case(&format!(
                    "https://github.com/{canonical_name}/issues/{number}"
                )),
            "GitHub Issue response did not match the expected repository and bot"
        );
        Ok(PublishedIssue {
            id,
            number,
            url: url.to_owned(),
        })
    }

    async fn issue_page(
        &self,
        repo: &Repository,
        state: &str,
        labels: &str,
        page: usize,
    ) -> Result<(Vec<Value>, bool)> {
        let page = page.to_string();
        let mut query = vec![
            ("state", state),
            ("sort", "created"),
            ("direction", "desc"),
            ("per_page", "100"),
            ("page", &page),
        ];
        if !labels.is_empty() {
            query.push(("labels", labels));
        }
        let response = self
            .get(
                repo,
                Scope::IssuesRead,
                &["issues"],
                &query,
                "application/vnd.github+json",
            )
            .await?;
        let next = has_next(response.headers());
        let items = read_json(response).await?;
        Ok((
            items
                .as_array()
                .cloned()
                .context("invalid GitHub Issue list response")?,
            next,
        ))
    }
}

#[async_trait::async_trait]
impl GitHub for GitHubClient {
    async fn repository(&self, repo: &Repository) -> Result<RepositoryIdentity> {
        let token = self.token(repo, Scope::Metadata).await?;
        let data = self.data(repo, Scope::Metadata, &[], &[]).await?;
        let id = number(&data["id"]).context("GitHub repository response omitted its ID")?;
        let full_name = text(&data["full_name"]);
        ensure!(
            id == repo.repository_id && split_repo(full_name).is_some(),
            "GitHub repository identity did not match the configured ID"
        );
        if !token.canonical_name.eq_ignore_ascii_case(full_name) {
            self.evict(repo, Scope::Metadata, &token.value).await;
        }
        Ok(RepositoryIdentity {
            id,
            full_name: full_name.to_owned(),
            private: data["private"]
                .as_bool()
                .context("GitHub repository response omitted its visibility")?,
            issues_enabled: data["has_issues"]
                .as_bool()
                .context("GitHub repository response omitted its Issue setting")?,
        })
    }

    async fn head(&self, repo: &Repository, reference: &str) -> Result<String> {
        ensure!(valid_ref(reference), "unsupported GitHub ref");
        let mut path = vec!["git", "ref"];
        path.extend(reference["refs/".len()..].split('/'));
        let data = self.data(repo, Scope::Contents, &path, &[]).await?;
        ensure!(
            data["ref"].as_str() == Some(reference),
            "GitHub returned a different ref"
        );
        let mut target = &data["object"];
        let mut tags = Vec::new();
        for _ in 0..8 {
            let sha = sha(&target["sha"]).context("GitHub ref omitted its target SHA")?;
            match text(&target["type"]) {
                "commit" => return Ok(sha),
                "tag" => {
                    tags.push(
                        self.data(repo, Scope::Contents, &["git", "tags", &sha], &[])
                            .await?,
                    );
                    target = &tags.last().expect("tag was just pushed")["object"];
                }
                _ => break,
            }
        }
        bail!("GitHub ref did not resolve to a commit")
    }

    async fn changes(
        &self,
        repo: &Repository,
        base: &str,
        head: &str,
    ) -> Result<Results<FileChange>> {
        let base = parse_sha(base)?;
        let head = parse_sha(head)?;
        if base == head {
            return Ok(results(Vec::new(), true, None));
        }
        let comparison = format!("{base}...{head}");
        // The file list for all commits appears only on the first Compare page.
        let data = match self
            .data(
                repo,
                Scope::Contents,
                &["compare", &comparison],
                &[("per_page", "1")],
            )
            .await
        {
            Ok(data) => data,
            Err(error)
                if error.downcast_ref::<GitHubError>().is_some_and(|error| {
                    matches!(error.status, 404 | 409 | 422) && error.retry_after.is_none()
                }) =>
            {
                Value::Null
            }
            Err(error) => return Err(error),
        };
        let files = data["files"].as_array();
        let items = files
            .into_iter()
            .flatten()
            .filter_map(|value| {
                let path = value["filename"].as_str().filter(|path| !path.is_empty())?;
                let status = value["status"]
                    .as_str()
                    .filter(|status| !status.is_empty())?;
                Some(FileChange {
                    path: path.to_owned(),
                    previous_path: value["previous_filename"].as_str().map(str::to_owned),
                    status: status.to_owned(),
                })
            })
            .collect::<Vec<_>>();
        if files.is_some_and(|files| files.len() == items.len() && items.len() < 300)
            && data["merge_base_commit"]["sha"].as_str() == Some(base.as_str())
        {
            return Ok(results(items, true, None));
        }

        // Recover the exact before/after file set for divergent history and Compare's 300-file cap.
        let before = self.tree(repo, &base).await?;
        let after = self.tree(repo, &head).await?;
        if !before.complete || !after.complete {
            return Ok(results(
                items,
                false,
                Some("GitHub comparison could not be recovered from complete trees"),
            ));
        }
        let mut previous = before
            .items
            .into_iter()
            .filter(|entry| entry.kind != TreeKind::Tree)
            .map(|entry| (entry.path.clone(), entry))
            .collect::<std::collections::BTreeMap<_, _>>();
        let mut differences = Vec::new();
        for entry in after
            .items
            .into_iter()
            .filter(|entry| entry.kind != TreeKind::Tree)
        {
            let status = match previous.remove(&entry.path) {
                None => "added",
                Some(original)
                    if original.sha != entry.sha
                        || original.mode != entry.mode
                        || original.kind != entry.kind =>
                {
                    "modified"
                }
                _ => continue,
            };
            differences.push(FileChange {
                path: entry.path,
                previous_path: None,
                status: status.to_owned(),
            });
        }
        differences.extend(previous.into_keys().map(|path| FileChange {
            path,
            previous_path: None,
            status: "removed".into(),
        }));
        Ok(results(differences, true, None))
    }

    async fn tree(&self, repo: &Repository, commit: &str) -> Result<Results<TreeEntry>> {
        let commit = parse_sha(commit)?;
        let git_commit = self
            .data(repo, Scope::Contents, &["git", "commits", &commit], &[])
            .await?;
        ensure!(
            git_commit["sha"].as_str() == Some(commit.as_str()),
            "GitHub returned a different commit"
        );
        let root = sha(&git_commit["tree"]["sha"]).context("GitHub commit omitted its tree SHA")?;
        let recursive = self.read_tree(repo, &root, true).await?;
        if !recursive.1 {
            return Ok(results(recursive.0, true, None));
        }

        let mut items = Vec::new();
        let mut pending = std::collections::VecDeque::from([(root, String::new())]);
        let mut cache = HashMap::new();
        let mut complete = true;
        for _ in 0..512 {
            let Some((sha, prefix)) = pending.pop_front() else {
                break;
            };
            if let std::collections::hash_map::Entry::Vacant(entry) = cache.entry(sha.clone()) {
                entry.insert(self.read_tree(repo, &sha, false).await?);
            }
            let (entries, truncated) = &cache[&sha];
            complete &= !truncated;
            for entry in entries {
                let path = format!("{prefix}{}", entry.path);
                if entry.kind == TreeKind::Tree {
                    pending.push_back((entry.sha.clone(), format!("{path}/")));
                }
                items.push(TreeEntry {
                    path,
                    ..entry.clone()
                });
                if items.len() >= 250_000 {
                    return Ok(results(
                        items,
                        false,
                        Some("GitHub tree exceeds the inventory traversal limit"),
                    ));
                }
            }
        }
        complete &= pending.is_empty();
        Ok(results(
            items,
            complete,
            (!complete).then_some("GitHub tree exceeds the inventory traversal limit"),
        ))
    }

    async fn blob(&self, repo: &Repository, object_id: &str, max_bytes: usize) -> Result<Vec<u8>> {
        let object_id = parse_sha(object_id)?;
        let response = self
            .get(
                repo,
                Scope::Contents,
                &["git", "blobs", &object_id],
                &[],
                "application/vnd.github.raw+json",
            )
            .await?;
        let bytes = read_bytes(response, max_bytes).await?;
        let mut hasher = Sha1::new();
        hasher.update(format!("blob {}\0", bytes.len()));
        hasher.update(&bytes);
        ensure!(
            hex::encode(hasher.finalize()) == object_id,
            "GitHub blob did not match its object ID"
        );
        Ok(bytes)
    }

    async fn issues(&self, repo: &Repository, labels: &[String]) -> Result<Results<ProposalIssue>> {
        if labels.is_empty() {
            return Ok(results(Vec::new(), true, None));
        }
        ensure!(
            labels
                .iter()
                .all(|label| !label.is_empty() && !label.contains(',')),
            "invalid GitHub proposal Issue label"
        );
        let canonical = self.repository(repo).await?.full_name;
        let labels = labels.join(",");
        let mut items = std::collections::BTreeMap::new();
        let mut complete = true;
        for page in 1..=MAX_ISSUE_PAGES {
            let (rows, next) = self.issue_page(repo, "open", &labels, page).await?;
            for row in rows {
                if row.get("pull_request").is_some() || row["user"]["type"].as_str() != Some("User")
                {
                    continue;
                }
                let (Some(number), Some(updated_at)) =
                    (number(&row["number"]), timestamp(&row["updated_at"]))
                else {
                    complete = false;
                    continue;
                };
                let author = text(&row["user"]["login"]);
                if !valid_login(author) || author.to_ascii_lowercase().ends_with("[bot]") {
                    continue;
                }
                items.insert(
                    number,
                    ProposalIssue {
                        number,
                        title: text(&row["title"]).to_owned(),
                        body: text(&row["body"]).to_owned(),
                        author: author.to_owned(),
                        updated_at,
                        url: format!("https://github.com/{canonical}/issues/{number}"),
                    },
                );
            }
            if !next {
                break;
            }
            if page == MAX_ISSUE_PAGES {
                complete = false;
            }
        }
        Ok(results(
            items.into_values().collect(),
            complete,
            (!complete).then_some("GitHub proposal Issue collection was incomplete"),
        ))
    }

    async fn workflow_runs(
        &self,
        repo: &Repository,
        since: DateTime<Utc>,
        until: DateTime<Utc>,
    ) -> Result<Results<WorkflowRun>> {
        ensure!(since <= until, "invalid workflow evidence window");
        let canonical = self.repository(repo).await?.full_name;
        let range = format!(
            "{}..{}",
            since.to_rfc3339_opts(chrono::SecondsFormat::Secs, true),
            until.to_rfc3339_opts(chrono::SecondsFormat::Secs, true)
        );
        let mut items = std::collections::BTreeMap::new();
        let mut complete = true;
        for page in 1..=10 {
            let response = self
                .get(
                    repo,
                    Scope::Actions,
                    &["actions", "runs"],
                    &[
                        ("created", &range),
                        ("per_page", "100"),
                        ("page", &page.to_string()),
                    ],
                    "application/vnd.github+json",
                )
                .await?;
            let next = has_next(response.headers());
            let data = read_json(response).await?;
            for row in array(&data["workflow_runs"])? {
                let (
                    Some(id),
                    Some(workflow_id),
                    Some(attempt),
                    Some(created_at),
                    Some(updated_at),
                ) = (
                    number(&row["id"]),
                    number(&row["workflow_id"]),
                    number(&row["run_attempt"]).and_then(|value| u32::try_from(value).ok()),
                    timestamp(&row["created_at"]),
                    timestamp(&row["updated_at"]),
                )
                else {
                    complete = false;
                    continue;
                };
                if created_at < since || created_at > until {
                    continue;
                }
                items.insert(
                    id,
                    WorkflowRun {
                        id,
                        workflow_id,
                        name: text(&row["name"]).to_owned(),
                        attempt,
                        status: text(&row["status"]).to_owned(),
                        conclusion: row["conclusion"].as_str().map(str::to_owned),
                        created_at,
                        started_at: timestamp(&row["run_started_at"]),
                        updated_at,
                        url: format!("https://github.com/{canonical}/actions/runs/{id}"),
                    },
                );
            }
            if !next || page == 10 {
                complete &= !next
                    && data["total_count"]
                        .as_u64()
                        .is_some_and(|count| count < 1000 && count <= items.len() as u64);
                break;
            }
        }
        Ok(results(
            items.into_values().collect(),
            complete,
            (!complete)
                .then_some("GitHub workflow evidence reached a search limit or was incomplete"),
        ))
    }

    async fn publish(&self, repo: &Repository, payload: &IssuePayload) -> Result<PublishedIssue> {
        let prepare = async {
            ensure!(
                repo.publication_enabled && !self.bot_login.is_empty(),
                "GitHub Issue publication is disabled"
            );
            ensure!(
                !payload.title.trim().is_empty()
                    && payload.title.len() <= 256
                    && !payload.body.trim().is_empty()
                    && payload.body.len() <= 60_000,
                "invalid GitHub Issue payload"
            );
            let identity = self.repository(repo).await?;
            let expected = repo
                .url
                .strip_prefix("https://github.com/")
                .filter(|name| split_repo(name).is_some())
                .context("invalid GitHub Issue target URL")?;
            ensure!(
                identity.issues_enabled && identity.full_name.eq_ignore_ascii_case(expected),
                "GitHub Issue target changed or Issues are disabled"
            );
            let token = self.token(repo, Scope::IssuesWrite).await?;
            Ok((identity, token))
        };
        let (identity, token) = prepare.await.map_err(IssuePublishError::rejected)?;
        let endpoint = format!("repos/{}/issues", identity.full_name);
        let payload = json!({ "title": payload.title, "body": payload.body });
        let (success, stdout) = run_gh(&endpoint, &payload, &token.value)
            .await
            .map_err(|_| IssuePublishError::unknown())?;
        let (status, headers, body) =
            parse_gh_response(&stdout).ok_or_else(IssuePublishError::unknown)?;
        if matches!(status, 400 | 401 | 403 | 404 | 410 | 422 | 429) {
            if status == 401 {
                self.evict(repo, Scope::IssuesWrite, &token.value).await;
            }
            return Err(IssuePublishError {
                outcome: PublishOutcome::Rejected,
                status: Some(status),
                retry_after: retry_delay(status, &headers),
            }
            .into());
        }
        if !success || status != 201 {
            return Err(IssuePublishError {
                status: Some(status),
                ..IssuePublishError::unknown()
            }
            .into());
        }
        let row = serde_json::from_slice(body).map_err(|_| IssuePublishError::unknown())?;
        self.published_issue(&identity.full_name, &row)
            .map_err(|_| IssuePublishError::unknown().into())
    }

    async fn reconcile(&self, repo: &Repository, marker: &str) -> Result<Option<PublishedIssue>> {
        ensure!(
            !marker.is_empty() && !marker.contains(['\r', '\n']) && !self.bot_login.is_empty(),
            "invalid Issue reconciliation marker or bot"
        );
        let canonical = self.repository(repo).await?.full_name;
        let mut matched: Option<PublishedIssue> = None;
        for page in 1..=MAX_ISSUE_PAGES {
            let (rows, next) = self.issue_page(repo, "all", "", page).await?;
            for row in rows {
                if row.get("pull_request").is_some()
                    || !self.own_issue(&row)
                    || !text(&row["body"]).lines().any(|line| line.trim() == marker)
                {
                    continue;
                }
                let issue = self.published_issue(&canonical, &row)?;
                if let Some(previous) = &matched {
                    ensure!(
                        previous.id == issue.id,
                        "multiple GitHub Issues matched the publication marker"
                    );
                }
                matched = Some(issue);
            }
            if !next {
                return Ok(matched);
            }
        }
        matched
            .map(Some)
            .context("GitHub Issue reconciliation window was incomplete")
    }
}

impl GitHubClient {
    async fn read_tree(
        &self,
        repo: &Repository,
        sha: &str,
        recursive: bool,
    ) -> Result<(Vec<TreeEntry>, bool)> {
        let query: &[(&str, &str)] = if recursive {
            &[("recursive", "1")]
        } else {
            &[]
        };
        let data = self
            .data(repo, Scope::Contents, &["git", "trees", sha], query)
            .await?;
        ensure!(
            data["sha"].as_str() == Some(sha),
            "GitHub returned a different tree"
        );
        let truncated = data["truncated"]
            .as_bool()
            .context("GitHub tree omitted its truncation status")?;
        let entries = array(&data["tree"])?
            .iter()
            .map(tree_entry)
            .collect::<Result<Vec<_>>>()?;
        Ok((entries, truncated))
    }
}

fn tree_entry(value: &Value) -> Result<TreeEntry> {
    let path = text(&value["path"]);
    let mode = text(&value["mode"]);
    let kind = match text(&value["type"]) {
        "blob" => TreeKind::Blob,
        "tree" => TreeKind::Tree,
        "commit" => TreeKind::Commit,
        _ => bail!("GitHub returned an unknown tree entry type"),
    };
    ensure!(
        !path.is_empty() && !mode.is_empty(),
        "GitHub returned an invalid tree entry"
    );
    Ok(TreeEntry {
        path: path.to_owned(),
        mode: mode.to_owned(),
        kind,
        sha: sha(&value["sha"]).context("GitHub tree entry omitted its SHA")?,
        size: value["size"]
            .as_u64()
            .and_then(|value| usize::try_from(value).ok()),
    })
}

fn results<T>(items: Vec<T>, complete: bool, warning: Option<&str>) -> Results<T> {
    Results {
        items,
        complete,
        warning: warning.map(str::to_owned),
    }
}

fn api_url(segments: &[&str], query: &[(&str, &str)]) -> Result<Url> {
    ensure!(
        segments
            .iter()
            .all(|part| !part.is_empty() && !matches!(*part, "." | "..")),
        "invalid GitHub API path"
    );
    let mut url = Url::parse(ORIGIN)?;
    url.path_segments_mut()
        .map_err(|_| anyhow!("invalid GitHub API base"))?
        .pop_if_empty()
        .extend(segments);
    if !query.is_empty() {
        url.query_pairs_mut().extend_pairs(query.iter().copied());
    }
    Ok(url)
}

fn has_next(headers: &HeaderMap) -> bool {
    headers
        .get_all("link")
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|line| line.split(','))
        .any(|entry| {
            entry
                .split(';')
                .skip(1)
                .any(|parameter| parameter.trim() == "rel=\"next\"")
        })
}

fn retry_delay(status: u16, headers: &HeaderMap) -> Option<Duration> {
    let get = |name| headers.get(name).and_then(|value| value.to_str().ok());
    if let Some(after) = get("retry-after").and_then(|value| value.parse::<u64>().ok()) {
        return Some(Duration::from_secs(after));
    }
    if get("x-ratelimit-remaining") == Some("0")
        && let Some(reset) = get("x-ratelimit-reset").and_then(|value| value.parse::<i64>().ok())
    {
        return Some(Duration::from_secs(
            reset.saturating_sub(Utc::now().timestamp()).max(0) as u64,
        ));
    }
    (status == 429).then(|| Duration::from_secs(60))
}

fn checked(response: Response) -> Result<Response> {
    if response.status().is_success() {
        return Ok(response);
    }
    let status = response.status().as_u16();
    Err(GitHubError {
        status,
        retry_after: retry_delay(status, response.headers()),
    }
    .into())
}

async fn read_bytes(mut response: Response, limit: usize) -> Result<Vec<u8>> {
    ensure!(
        response
            .content_length()
            .is_none_or(|size| size <= limit as u64),
        "GitHub response exceeded its byte limit"
    );
    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| anyhow!("GitHub response could not be read"))?
    {
        ensure!(
            chunk.len() <= limit.saturating_sub(bytes.len()),
            "GitHub response exceeded its byte limit"
        );
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

async fn read_json(response: Response) -> Result<Value> {
    serde_json::from_slice(&read_bytes(response, MAX_RESPONSE).await?)
        .map_err(|_| anyhow!("invalid GitHub JSON response"))
}

fn array(value: &Value) -> Result<&[Value]> {
    value
        .as_array()
        .map(Vec::as_slice)
        .context("invalid GitHub list response")
}

fn text(value: &Value) -> &str {
    value.as_str().unwrap_or_default()
}
fn number(value: &Value) -> Option<u64> {
    value.as_u64().filter(|&number| number > 0)
}
fn timestamp(value: &Value) -> Option<DateTime<Utc>> {
    text(value).parse().ok()
}

fn valid_login(login: &str) -> bool {
    let folded = login.to_ascii_lowercase();
    let account = folded.strip_suffix("[bot]").unwrap_or(&folded);
    !account.is_empty()
        && account.len() <= 39
        && account.as_bytes()[0].is_ascii_alphanumeric()
        && account
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
}

fn split_repo(name: &str) -> Option<(&str, &str)> {
    let (owner, repo) = name.split_once('/')?;
    [owner, repo]
        .iter()
        .all(|part| {
            !part.is_empty()
                && part.len() <= 100
                && !matches!(*part, "." | "..")
                && part
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-' | b'.'))
        })
        .then_some((owner, repo))
}

fn sha(value: &Value) -> Option<String> {
    parse_sha(text(value)).ok()
}

fn parse_sha(value: &str) -> Result<String> {
    ensure!(
        value.len() == 40
            && value.bytes().all(|byte| byte.is_ascii_hexdigit())
            && value.bytes().any(|byte| byte != b'0'),
        "invalid GitHub object ID"
    );
    Ok(value.to_ascii_lowercase())
}

fn valid_ref(reference: &str) -> bool {
    let Some(tail) = reference
        .strip_prefix("refs/heads/")
        .or_else(|| reference.strip_prefix("refs/tags/"))
    else {
        return false;
    };
    !tail.is_empty()
        && reference.len() <= 1024
        && !reference.ends_with('.')
        && !reference.contains("..")
        && !reference.contains("@{")
        && !reference
            .bytes()
            .any(|byte| byte <= b' ' || byte == 127 || b"~^:?*[\\".contains(&byte))
        && tail
            .split('/')
            .all(|part| !part.is_empty() && !part.starts_with('.') && !part.ends_with(".lock"))
}

pub fn verify_webhook(body: &[u8], signature: Option<&str>, secrets: &[String]) -> bool {
    let Some(signature) = signature.and_then(|value| value.strip_prefix("sha256=")) else {
        return false;
    };
    if signature.len() != 64
        || !signature
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    {
        return false;
    }
    let mut supplied = [0; 32];
    if hex::decode_to_slice(signature, &mut supplied).is_err() {
        return false;
    }
    let mut matched = false;
    for secret in secrets.iter().filter(|secret| !secret.is_empty()) {
        let mut mac =
            Hmac::<Sha256>::new_from_slice(secret.as_bytes()).expect("HMAC accepts any key size");
        mac.update(body);
        matched |= mac.verify_slice(&supplied).is_ok();
    }
    matched
}

pub fn normalize_webhook(kind: &str, payload: Value) -> Option<NormalizedEvent> {
    let kind = match kind {
        "push" => EventType::Push,
        "pull_request" => EventType::PullRequest,
        "issues" => EventType::Issues,
        "issue_comment" => EventType::IssueComment,
        _ => return None,
    };
    let repository_id = number(&payload["repository"]["id"])?;
    let installation_id = number(&payload["installation"]["id"])?;
    let actor = text(&payload["sender"]["login"]);
    if !valid_login(actor) {
        return None;
    }
    let mut event = NormalizedEvent {
        kind,
        repository_id,
        installation_id,
        actor: actor.to_owned(),
        actor_type: text(&payload["sender"]["type"]).to_owned(),
        action: None,
        r#ref: None,
        base_ref: None,
        base_sha: None,
        head_sha: None,
        issue_number: None,
        issue_labels: Vec::new(),
        comment_command: None,
    };
    if actor.to_ascii_lowercase().ends_with("[bot]") {
        event.actor_type = "Bot".into();
    }
    if kind == EventType::Push {
        let reference = text(&payload["ref"]);
        if !valid_ref(reference) {
            return None;
        }
        event.r#ref = Some(reference.to_owned());
        event.base_sha = sha(&payload["before"]);
        event.head_sha = sha(&payload["after"]);
        if event.head_sha.is_none() && payload["deleted"].as_bool() != Some(true) {
            return None;
        }
        return Some(event);
    }

    let action = text(&payload["action"]);
    if action.is_empty()
        || action.len() > 60
        || !action
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte == b'_')
    {
        return None;
    }
    event.action = Some(action.to_owned());

    if kind == EventType::PullRequest {
        let pull = &payload["pull_request"];
        let head = &pull["head"];
        let base = &pull["base"];
        if number(&base["repo"]["id"]) != Some(repository_id) {
            return None;
        }
        let reference = format!("refs/heads/{}", text(&head["ref"]));
        let base_ref = format!("refs/heads/{}", text(&base["ref"]));
        if !valid_ref(&reference) || !valid_ref(&base_ref) {
            return None;
        }
        event.r#ref = Some(reference);
        event.base_ref = Some(base_ref);
        event.base_sha = Some(sha(&base["sha"])?);
        event.head_sha = Some(sha(&head["sha"])?);
        return Some(event);
    }

    let issue = &payload["issue"];
    if issue.get("pull_request").is_some() {
        return None;
    }
    event.issue_number = Some(number(&issue["number"])?);
    event.issue_labels = issue["labels"]
        .as_array()?
        .iter()
        .filter_map(|item| item["name"].as_str())
        .filter(|label| !label.is_empty())
        .collect::<std::collections::BTreeSet<_>>()
        .into_iter()
        .map(str::to_owned)
        .collect();
    if kind == EventType::IssueComment {
        event.comment_command = text(&payload["comment"]["body"])
            .lines()
            .next()
            .map(str::trim)
            .filter(|line| !line.is_empty() && line.len() <= 200)
            .map(str::to_owned);
    }
    Some(event)
}

fn parse_gh_response(output: &[u8]) -> Option<(u16, HeaderMap, &[u8])> {
    let mut lines = output.split_inclusive(|&byte| byte == b'\n');
    let first_line = lines.next()?;
    let mut first = std::str::from_utf8(first_line).ok()?.split_whitespace();
    if !first.next()?.starts_with("HTTP/") {
        return None;
    }
    let status = first.next()?.parse::<u16>().ok()?;
    let mut offset = first_line.len();
    let mut headers = HeaderMap::new();
    for line in lines {
        offset += line.len();
        if matches!(line, b"\n" | b"\r\n") {
            return Some((status, headers, &output[offset..]));
        }
        let line = std::str::from_utf8(line).ok()?.trim();
        let (name, value) = line.split_once(':')?;
        if let (Ok(name), Ok(value)) = (
            reqwest::header::HeaderName::from_bytes(name.as_bytes()),
            value.trim().parse::<reqwest::header::HeaderValue>(),
        ) {
            headers.append(name, value);
        }
    }
    None
}

async fn run_gh(endpoint: &str, issue: &Value, token: &str) -> Result<(bool, Vec<u8>)> {
    let directory =
        tempfile::tempdir().map_err(|_| anyhow!("could not prepare GitHub CLI workspace"))?;
    let mut command = Command::new("gh");
    command.args([
        "api",
        "--hostname",
        "github.com",
        "--method",
        "POST",
        "--include",
        "--input",
        "-",
        "--header",
        &format!("X-GitHub-Api-Version: {API_VERSION}"),
        endpoint,
    ]);
    command
        .current_dir(directory.path())
        .env_clear()
        .kill_on_drop(true);
    for key in ["PATH", "SYSTEMROOT", "TEMP", "TMP", "TMPDIR"] {
        if let Some(value) = std::env::var_os(key) {
            command.env(key, value);
        }
    }
    command
        .env("GH_TOKEN", token)
        .env("GH_CONFIG_DIR", directory.path())
        .env("GH_PROMPT_DISABLED", "1")
        .env("GH_NO_UPDATE_NOTIFIER", "1")
        .env("GH_TELEMETRY", "0")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    let input = serde_json::to_vec(issue)?;
    let execution = async {
        let mut child = command
            .spawn()
            .map_err(|_| anyhow!("GitHub CLI could not be started"))?;
        let mut stdin = child
            .stdin
            .take()
            .context("GitHub CLI did not open stdin")?;
        stdin
            .write_all(&input)
            .await
            .map_err(|_| anyhow!("GitHub CLI input could not be sent"))?;
        drop(stdin);
        let output = child
            .wait_with_output()
            .await
            .map_err(|_| anyhow!("GitHub CLI outcome unavailable"))?;
        Ok((output.status.success(), output.stdout))
    };
    timeout(Duration::from_secs(45), execution)
        .await
        .map_err(|_| anyhow!("GitHub CLI timed out"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hmac_checks_raw_bytes_and_accepts_a_rotated_key() {
        let secrets = vec![
            "new-key".to_owned(),
            "It's a Secret to Everybody".to_owned(),
        ];
        let signature = "sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17";
        assert!(verify_webhook(b"Hello, World!", Some(signature), &secrets));
        assert!(!verify_webhook(
            b"Hello, World!\n",
            Some(signature),
            &secrets
        ));
        assert!(!verify_webhook(
            b"Hello, World!",
            Some(signature),
            &secrets[..1]
        ));
        assert!(!verify_webhook(
            b"Hello, World!",
            Some("sha256=00"),
            &secrets
        ));
    }

    #[test]
    fn issue_comments_record_sender_and_first_line_without_accepting_pull_request_comments() {
        let mut payload = json!({ "repository": { "id": 21, "clone_url": "https://elsewhere.invalid/" }, "installation": { "id": 34 },
            "action": "created", "sender": { "login": "review-user", "type": "User" },
            "issue": { "number": 7, "labels": [{ "name": "review-requested" }, { "name": "review-requested" }] },
            "comment": { "body": "  /review  \r\nexplanatory content", "user": { "login": "ignored" } },
        });
        let event = normalize_webhook("issue_comment", payload.clone()).unwrap();
        assert_eq!(event.actor, "review-user");
        assert_eq!(event.comment_command.as_deref(), Some("/review"));
        assert_eq!(event.issue_labels, ["review-requested"]);
        assert_eq!(event.repository_id, 21);
        assert_eq!(event.installation_id, 34);
        payload["sender"]["login"] = json!("reporter[bot]");
        assert_eq!(
            normalize_webhook("issue_comment", payload.clone())
                .unwrap()
                .actor_type,
            "Bot"
        );
        payload["issue"]["pull_request"] = json!({});
        assert!(normalize_webhook("issue_comment", payload).is_none());
    }

    #[test]
    fn push_refs_and_pr_base_identity_are_validated() {
        let mut push = json!({ "repository": { "id": 21 }, "installation": { "id": 34 }, "sender": { "login": "review-user", "type": "User" },
            "ref": "refs/heads/change/path", "before": "0".repeat(40), "after": "a".repeat(40),
        });
        let event = normalize_webhook("push", push.clone()).unwrap();
        assert!(event.base_sha.is_none());
        assert_eq!(event.head_sha, Some("a".repeat(40)));
        push["ref"] = json!("refs/heads/../../issue");
        assert!(normalize_webhook("push", push).is_none());
        let pr = json!({ "repository": { "id": 21 }, "installation": { "id": 34 }, "sender": { "login": "review-user", "type": "User" },
            "action": "opened", "pull_request": { "base": { "repo": { "id": 99 }, "ref": "main", "sha": "b".repeat(40) }, "head": { "ref": "other", "sha": "a".repeat(40) } },
        });
        assert!(normalize_webhook("pull_request", pr).is_none());
    }

    #[test]
    fn gh_outcome_parses_status_without_exposing_body() {
        let (status, headers, body) = parse_gh_response(
            b"HTTP/2.0 429 Too Many Requests\r\nRetry-After: 120\r\n\r\n{\"body\":\"untrusted\"}",
        )
        .unwrap();
        assert_eq!(status, 429);
        assert_eq!(
            retry_delay(status, &headers),
            Some(Duration::from_secs(120))
        );
        assert_eq!(body, b"{\"body\":\"untrusted\"}");
        assert!(parse_gh_response(b"gh: local process failure\n").is_none());
        assert!(parse_gh_response(b"HTTP/2.0 201 Created\nIncomplete: header\n").is_none());
    }

    #[test]
    fn issue_response_must_match_the_bot_app_and_destination() {
        let client = GitHubClient::new(
            "125".into(),
            PathBuf::from("app-key.pem"),
            "repo-review[bot]".into(),
        )
        .unwrap();
        let mut issue = json!({ "id": 789, "number": 12,
            "html_url": "https://github.com/example/sample/issues/12",
            "user": { "login": "repo-review[bot]", "type": "Bot" },
            "performed_via_github_app": { "id": 125 },
        });
        assert_eq!(
            client
                .published_issue("example/sample", &issue)
                .unwrap()
                .number,
            12
        );
        assert!(client.published_issue("example/elsewhere", &issue).is_err());
        issue["performed_via_github_app"]["id"] = json!(456);
        assert!(!client.own_issue(&issue));
        issue["user"]["type"] = json!("User");
        assert!(!client.own_issue(&issue));
    }

    #[test]
    fn url_encoding_keeps_refs_queries_and_origin_separate() {
        let url = api_url(
            &["repositories", "21", "git", "ref", "heads", "topic#one"],
            &[("label", "a&b")],
        )
        .unwrap();
        assert_eq!(
            url.as_str(),
            "https://api.github.com/repositories/21/git/ref/heads/topic%23one?label=a%26b"
        );
        assert!(api_url(&["repositories", "..", "issue"], &[]).is_err());
    }
}
