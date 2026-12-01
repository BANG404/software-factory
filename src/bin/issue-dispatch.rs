use anyhow::{Context, Result, bail, ensure};
use reqwest::{Client, Response, StatusCode, redirect::Policy};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use sha2::{Digest, Sha256};
use std::{collections::HashSet, env, path::PathBuf, time::Duration};
use tokio::signal::unix::{SignalKind, signal};
use uuid::Uuid;

const EXECUTOR: &str = "http://issue-executor";
const MAX_RESPONSE_BYTES: usize = 8 * 1024 * 1024;
const MAX_JS_INTEGER: u64 = (1 << 53) - 1;
const MIN_INTERVAL: u64 = 60;
const MAX_INTERVAL: u64 = i32::MAX as u64 / 1000;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Health {
    interval_seconds: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Snapshot {
    id: Uuid,
    label: String,
    comment_wake_rules: Option<Vec<WakeRule>>,
    issues: Vec<Issue>,
    comments: Vec<Comment>,
}

#[derive(Deserialize)]
struct Issue {
    id: u64,
    number: String,
    state: String,
    #[serde(default)]
    labels: Vec<Label>,
}

#[derive(Deserialize)]
struct Label {
    name: String,
}

#[derive(Deserialize)]
struct Comment {
    id: u64,
    body: String,
}

#[derive(Deserialize)]
struct WakeRule {
    mention: Option<String>,
    command: Option<String>,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct CompletionPolicy {
    version: String,
    on_verified_delivery: &'static str,
}

impl CompletionPolicy {
    fn leave_open() -> Self {
        let name = "leave-open";
        let digest = hex::encode(Sha256::digest(name.as_bytes()));
        Self {
            version: format!("v1-{}", &digest[..16]),
            on_verified_delivery: name,
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct Selection {
    id: Uuid,
    issues: Vec<u64>,
    comments: Vec<u64>,
    issue_completion_policy: CompletionPolicy,
}

#[derive(Deserialize)]
struct Acknowledgment {
    id: Uuid,
}

fn valid_id(id: u64) -> bool {
    (1..=MAX_JS_INTEGER).contains(&id)
}

fn command_space(ch: char) -> bool {
    matches!(
        ch,
        '\u{0009}'..='\u{000d}' | ' ' | '\u{00a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}' |
        '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}'
    )
}

fn word_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'_'
}

fn mentions(body: &str, login: &str) -> bool {
    let body = body.to_ascii_lowercase();
    let needle = format!("@{}", login.to_ascii_lowercase());
    body.match_indices(&needle).any(|(start, _)| {
        let bytes = body.as_bytes();
        let before = start.checked_sub(1).map(|index| bytes[index]);
        let after = bytes.get(start + needle.len()).copied();
        before.is_none_or(|byte| !word_byte(byte) && byte != b'@')
            && after.is_none_or(|byte| !word_byte(byte) && !matches!(byte, b'-' | b'.'))
    })
}

fn wakes(comment: &Comment, rules: Option<&[WakeRule]>) -> bool {
    let token = comment
        .body
        .split(command_space)
        .find(|word| !word.is_empty());
    match rules {
        None => token == Some("/issue-relay"),
        Some(rules) => rules.iter().any(|rule| {
            rule.command
                .as_deref()
                .is_none_or(|command| token == Some(command))
                && rule
                    .mention
                    .as_deref()
                    .is_none_or(|login| mentions(&comment.body, login))
        }),
    }
}

fn unique_ids(ids: impl Iterator<Item = u64>) -> Vec<u64> {
    let mut seen = HashSet::new();
    ids.filter(|id| valid_id(*id) && seen.insert(*id)).collect()
}

fn select(snapshot: Snapshot) -> Selection {
    let issues = snapshot.issues.iter().filter(|issue| {
        !issue.number.is_empty()
            && issue
                .number
                .bytes()
                .all(|byte| byte.is_ascii_uppercase() || byte.is_ascii_digit())
            && matches!(issue.state.as_str(), "open" | "progressing")
            && issue
                .labels
                .iter()
                .any(|label| label.name == snapshot.label)
    });
    let comments = snapshot
        .comments
        .iter()
        .filter(|comment| wakes(comment, snapshot.comment_wake_rules.as_deref()));
    Selection {
        id: snapshot.id,
        issues: unique_ids(issues.map(|issue| issue.id)),
        comments: unique_ids(comments.map(|comment| comment.id)),
        issue_completion_policy: CompletionPolicy::leave_open(),
    }
}

async fn decode<T: DeserializeOwned>(mut response: Response, route: &str) -> Result<T> {
    ensure!(
        response.status() == StatusCode::OK,
        "issue executor {route} returned {}",
        response.status()
    );
    ensure!(
        response
            .content_length()
            .is_none_or(|size| size <= MAX_RESPONSE_BYTES as u64),
        "issue executor {route} response exceeded the limit"
    );
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await? {
        ensure!(
            bytes.len() + chunk.len() <= MAX_RESPONSE_BYTES,
            "issue executor {route} response exceeded the limit"
        );
        bytes.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&bytes)
        .with_context(|| format!("invalid issue executor {route} response"))
}

struct Dispatcher {
    client: Client,
    pending: Option<Selection>,
    delay: Duration,
}

impl Dispatcher {
    fn new(socket: PathBuf) -> Result<Self> {
        ensure!(
            socket.is_absolute(),
            "the issue executor socket path must be absolute"
        );
        let client = Client::builder()
            .unix_socket(socket)
            .no_proxy()
            .redirect(Policy::none())
            .connect_timeout(Duration::from_secs(5))
            .timeout(Duration::from_secs(300))
            .build()?;
        Ok(Self {
            client,
            pending: None,
            delay: Duration::from_secs(MIN_INTERVAL),
        })
    }

    async fn health(&self) -> Result<Duration> {
        let response = self.client.get(format!("{EXECUTOR}/health")).send().await?;
        let health: Health = decode(response, "/health").await?;
        ensure!(
            (MIN_INTERVAL..=MAX_INTERVAL).contains(&health.interval_seconds),
            "invalid issue executor scan cadence"
        );
        Ok(Duration::from_secs(health.interval_seconds))
    }

    async fn dispatch(&mut self) -> Result<Option<Selection>> {
        self.delay = self.health().await?;
        if self.pending.is_none() {
            let response = self
                .client
                .get(format!("{EXECUTOR}/snapshot"))
                .send()
                .await?;
            self.pending = Some(select(decode(response, "/snapshot").await?));
        }
        let selection = self
            .pending
            .as_ref()
            .expect("a snapshot selection is pending");
        let response = self
            .client
            .post(format!("{EXECUTOR}/commit"))
            .json(selection)
            .send()
            .await?;
        // Retry the same acknowledgment after a lost response. A conflict invalidates
        // the old snapshot, so the next cycle reads a fresh one from the executor.
        if response.status() == StatusCode::CONFLICT {
            self.pending = None;
            return Ok(None);
        }
        let acknowledgment: Acknowledgment = decode(response, "/commit").await?;
        ensure!(
            acknowledgment.id == selection.id,
            "issue executor acknowledged a different snapshot"
        );
        Ok(self.pending.take())
    }
}

fn record(selection: &Selection) {
    tracing::info!(
        snapshot = %selection.id,
        issues = selection.issues.len(),
        comments = selection.comments.len(),
        completion_policy = %selection.issue_completion_policy.version,
        "issue dispatch accepted"
    );
}

#[tokio::main]
async fn main() -> Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "info".into()),
        )
        .with_target(false)
        .init();
    let socket = env::var_os("SOFTWARE_FACTORY_ISSUE_EXECUTOR_SOCKET")
        .context("missing SOFTWARE_FACTORY_ISSUE_EXECUTOR_SOCKET")?;
    let mut dispatcher = Dispatcher::new(PathBuf::from(socket))?;
    let options: Vec<_> = env::args().skip(1).collect();
    match options.as_slice() {
        [] => {}
        [option] if option == "--check" => {
            dispatcher.health().await?;
            return Ok(());
        }
        [option] if option == "--once" => {
            let selection = dispatcher
                .dispatch()
                .await?
                .context("issue executor snapshot changed")?;
            record(&selection);
            return Ok(());
        }
        _ => bail!("usage: issue-dispatch [--check | --once]"),
    }

    let mut terminate = signal(SignalKind::terminate())?;
    let mut interrupt = signal(SignalKind::interrupt())?;
    let run = async {
        let mut failures = 0usize;
        loop {
            match dispatcher.dispatch().await {
                Ok(Some(selection)) => {
                    record(&selection);
                    failures = 0;
                }
                Ok(None) => tracing::debug!("issue executor snapshot changed"),
                Err(error) => {
                    failures = (failures + 1).min(4);
                    tracing::warn!(%error, "issue dispatch did not complete");
                }
            }
            let backoff = match failures {
                0 => 0,
                count => (MIN_INTERVAL << (count - 1)).min(300),
            };
            tokio::time::sleep(dispatcher.delay.max(Duration::from_secs(backoff))).await;
        }
    };
    tokio::select! { _ = run => {}, _ = terminate.recv() => {}, _ = interrupt.recv() => {} }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{
        Json, Router,
        extract::State,
        response::IntoResponse,
        routing::{get, post},
    };
    use serde_json::{Value, json};
    use std::sync::{Arc, Mutex};

    #[test]
    fn selects_only_labeled_open_issues_and_configured_resume_commands() {
        let snapshot = serde_json::from_value(json!({
            "id": Uuid::new_v4(),
            "label": "issue-relay",
            "commentWakeRules": [{"command": "/resume", "mention": "maintainer"}],
            "issues": [
                {"id": 1, "number": "1", "state": "open", "labels": [{"name": "issue-relay"}]},
                {"id": 1, "number": "1", "state": "open", "labels": [{"name": "issue-relay"}]},
                {"id": 2, "number": "2", "state": "progressing", "labels": [{"name": "issue-relay"}]},
                {"id": 3, "number": "3", "state": "closed", "labels": [{"name": "issue-relay"}]},
                {"id": 4, "number": "4", "state": "open", "labels": [{"name": "review"}]},
                {"id": 5, "number": "5", "state": "open"}
            ],
            "comments": [
                {"id": 11, "body": "\u{feff}/resume @MAINTAINER!"},
                {"id": 11, "body": "/resume @maintainer"},
                {"id": 12, "body": "/resume @maintainer-bot"},
                {"id": 13, "body": "/resume user@maintainer"},
                {"id": 14, "body": "Text /resume @maintainer"},
                {"id": 15, "body": "/issue-relay @maintainer"}
            ]
        })).unwrap();
        let selection = select(snapshot);
        assert_eq!(selection.issues, [1, 2]);
        assert_eq!(selection.comments, [11]);
        assert_eq!(
            selection.issue_completion_policy.on_verified_delivery,
            "leave-open"
        );
    }

    #[tokio::test]
    async fn reconciles_the_same_selection_and_refreshes_after_conflict() {
        #[derive(Default)]
        struct Seen {
            snapshots: Vec<Uuid>,
            commits: Vec<Value>,
        }
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("executor.sock");
        let listener = tokio::net::UnixListener::bind(&path).unwrap();
        let state = Arc::new(Mutex::new(Seen::default()));
        let router = Router::new()
            .route(
                "/health",
                get(|| async { Json(json!({"intervalSeconds": 60})) }),
            )
            .route(
                "/snapshot",
                get(|State(state): State<Arc<Mutex<Seen>>>| async move {
                    let id = Uuid::new_v4();
                    state.lock().unwrap().snapshots.push(id);
                    Json(json!({"id": id, "label": "issue-relay", "issues": [],
                    "comments": [{"id": 42, "body": "/issue-relay continue"}]}))
                }),
            )
            .route(
                "/commit",
                post(
                    |State(state): State<Arc<Mutex<Seen>>>, Json(body): Json<Value>| async move {
                        let id = body["id"].clone();
                        let mut seen = state.lock().unwrap();
                        seen.commits.push(body);
                        match seen.commits.len() {
                            1 => StatusCode::BAD_GATEWAY.into_response(),
                            2 => StatusCode::CONFLICT.into_response(),
                            _ => Json(json!({"id": id})).into_response(),
                        }
                    },
                ),
            )
            .with_state(state.clone());
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let mut dispatcher = Dispatcher::new(path).unwrap();
        assert!(dispatcher.dispatch().await.is_err());
        assert!(dispatcher.dispatch().await.unwrap().is_none());
        let selection = dispatcher.dispatch().await.unwrap().unwrap();
        assert_eq!(selection.comments, [42]);
        let seen = state.lock().unwrap();
        assert_eq!(seen.snapshots.len(), 2);
        assert_eq!(seen.commits[0], seen.commits[1]);
        assert_eq!(seen.snapshots[1], selection.id);
        server.abort();
    }
}
