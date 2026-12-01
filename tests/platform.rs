use anyhow::{Result, anyhow};
use async_trait::async_trait;
use axum::{
    Router,
    body::{Body, to_bytes},
    http::{Request, StatusCode},
};
use chrono::{DateTime, TimeDelta, Utc};
use hmac::{Hmac, Mac};
use serde_json::{Value, json};
use sha2::Sha256;
use software_factory::{
    config::parse_config,
    contracts::{
        FileChange, GitHub, IssuePayload, ProposalIssue, PublishedIssue, Repository,
        RepositoryIdentity, Results, TreeEntry, TreeKind, WorkflowRun,
    },
    service::Factory,
    store::Store,
};
use sqlx::postgres::PgPoolOptions;
use std::{
    sync::{Arc, Mutex},
    time::Duration,
};
use tower::ServiceExt;
use uuid::Uuid;

const SHA: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const BLOB: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const CONFIG: &str = r#"
schemaVersion: 1
revision: 1
profiles:
  audit:
    scope: full-tree
    checks: [security-static]
    publication: after-human-approval
repositories:
  - url: https://github.com/example-owner/sample
    repositoryId: 42
    installationId: 9
    ref: refs/heads/main
    publicationEnabled: true
    approval:
      users: [maintainer]
    events:
      - id: issue-review
        type: issue_comment
        actions: [created]
        issueActors: [maintainer]
        issueLabels: [audit]
        commentCommand: /review
        profile: audit
    schedules:
      - id: schedule-audit
        cron: '* * * * *'
        timeZone: Asia/Shanghai
        profile: audit
"#;

#[derive(Default)]
struct FixtureGitHub {
    writes: Mutex<Vec<IssuePayload>>,
}

fn complete<T>(items: Vec<T>) -> Results<T> {
    Results {
        items,
        complete: true,
        warning: None,
    }
}

#[async_trait]
impl GitHub for FixtureGitHub {
    async fn repository(&self, repo: &Repository) -> Result<RepositoryIdentity> {
        Ok(RepositoryIdentity {
            id: repo.repository_id,
            full_name: format!("{}/{}", repo.owner, repo.name),
            private: false,
            issues_enabled: true,
        })
    }
    async fn head(&self, _: &Repository, _: &str) -> Result<String> {
        Ok(SHA.to_owned())
    }
    async fn changes(&self, _: &Repository, _: &str, _: &str) -> Result<Results<FileChange>> {
        Ok(complete(vec![]))
    }
    async fn tree(&self, _: &Repository, _: &str) -> Result<Results<TreeEntry>> {
        Ok(complete(vec![TreeEntry {
            path: "README.md".into(),
            sha: BLOB.into(),
            kind: TreeKind::Blob,
            mode: "100644".into(),
            size: Some(12),
        }]))
    }
    async fn blob(&self, _: &Repository, _: &str, _: usize) -> Result<Vec<u8>> {
        Ok(b"# Sample repo\n".to_vec())
    }
    async fn issues(&self, _: &Repository, _: &[String]) -> Result<Results<ProposalIssue>> {
        Ok(complete(vec![]))
    }
    async fn workflow_runs(
        &self,
        _: &Repository,
        _: DateTime<Utc>,
        _: DateTime<Utc>,
    ) -> Result<Results<WorkflowRun>> {
        Ok(complete(vec![]))
    }
    async fn publish(&self, _: &Repository, payload: &IssuePayload) -> Result<PublishedIssue> {
        self.writes.lock().unwrap().push(payload.clone());
        Err(anyhow!("test simulates a lost response after creation"))
    }
    async fn reconcile(&self, _: &Repository, marker: &str) -> Result<Option<PublishedIssue>> {
        let found = self
            .writes
            .lock()
            .unwrap()
            .iter()
            .any(|item| item.body.lines().any(|line| line == marker));
        Ok(found.then(|| PublishedIssue {
            id: 70,
            number: 7,
            url: "https://github.com/example-owner/sample/issues/7".into(),
        }))
    }
}

fn issue_webhook(actor: &str) -> Value {
    json!({"action":"created", "installation":{"id":9}, "repository":{"id":42},
        "sender":{"login":actor,"type":"User"},"issue":{"number":2,"labels":[{"name":"audit"}]},
        "comment":{"id":44,"body":"/review"}})
}

async fn dispatch(router: &Router, request: Request<Body>) -> (StatusCode, Value) {
    let response = router.clone().oneshot(request).await.unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 1_000_000).await.unwrap();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

fn webhook_request(secret: &str, delivery: Uuid, payload: Value) -> Request<Body> {
    let raw = serde_json::to_vec(&payload).unwrap();
    let mut signature = Hmac::<Sha256>::new_from_slice(secret.as_bytes()).unwrap();
    signature.update(&raw);
    Request::post("/webhooks/github")
        .header("x-github-event", "issue_comment")
        .header("x-github-delivery", delivery.to_string())
        .header(
            "x-hub-signature-256",
            format!("sha256={}", hex::encode(signature.finalize().into_bytes())),
        )
        .body(Body::from(raw))
        .unwrap()
}

fn operator_request(method: &str, token: &str, path: &str, payload: Value) -> Request<Body> {
    Request::builder()
        .method(method)
        .uri(path)
        .header("authorization", format!("Bearer {token}"))
        .header("content-type", "application/json")
        .body(Body::from(payload.to_string()))
        .unwrap()
}

#[test]
fn deployment_configuration_validates() {
    let config = parse_config(include_str!("../deploy/config.example.yaml")).unwrap();
    assert!(config.repositories.len() >= 2);
    assert!(parse_config(&CONFIG.replace("scope: full-tree", "scope: diff")).is_err());
    assert!(parse_config(&CONFIG.replace("https://github.com/", "https://localhost/")).is_err());
}

#[tokio::test]
#[ignore = "requires SOFTWARE_FACTORY_TEST_DATABASE_URL pointing at a PostgreSQL test database"]
async fn webhook_hot_reload_approval_scheduling_and_reconciliation() -> Result<()> {
    let url = std::env::var("SOFTWARE_FACTORY_TEST_DATABASE_URL")?;
    let database = PgPoolOptions::new()
        .max_connections(1)
        .connect(&url)
        .await?;
    let schema = format!("sf_test_{}", Uuid::new_v4().simple());
    sqlx::query(&format!("CREATE SCHEMA {schema}"))
        .execute(&database)
        .await?;
    let search_path = format!("SET search_path = {schema}");
    let pool = PgPoolOptions::new()
        .max_connections(5)
        .acquire_timeout(Duration::from_secs(5))
        .after_connect(move |conn, _| {
            let command = search_path.clone();
            Box::pin(async move {
                sqlx::query(&command).execute(conn).await?;
                Ok(())
            })
        })
        .connect(&url)
        .await?;
    let result = exercise(&Store(pool.clone())).await;
    pool.close().await;
    sqlx::query(&format!("DROP SCHEMA {schema} CASCADE"))
        .execute(&database)
        .await?;
    result
}

async fn exercise(store: &Store) -> Result<()> {
    store.initialize().await?;
    let host = tempfile::tempdir()?;
    let config_file = host.path().join("config.yaml");
    let webhook_file = host.path().join("webhook.json");
    let auth_file = host.path().join("auth.json");
    let secret = Uuid::new_v4().simple().to_string();
    let operator = Uuid::new_v4().simple().to_string();
    let outsider = Uuid::new_v4().simple().to_string();
    std::fs::write(&config_file, CONFIG)?;
    std::fs::write(&webhook_file, json!([secret]).to_string())?;
    std::fs::write(
        &auth_file,
        json!({"users":{"maintainer": operator, "outsider": outsider}}).to_string(),
    )?;
    let github = Arc::new(FixtureGitHub::default());
    let mut factory = Factory::new(store.clone(), github.clone(), None);
    factory.webhook_secrets = webhook_file;
    factory.auth_file = auth_file;
    assert!(factory.load_config(&config_file).await?);
    let router = factory.clone().router(true);
    let (status, _) = dispatch(
        &router,
        webhook_request("bad key", Uuid::new_v4(), issue_webhook("maintainer")),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let (_, payload) = dispatch(
        &router,
        webhook_request(&secret, Uuid::new_v4(), issue_webhook("outsider")),
    )
    .await;
    assert_eq!(payload["queued"], 0);
    let delivery = Uuid::new_v4();
    let signed = || webhook_request(&secret, delivery, issue_webhook("maintainer"));
    assert_eq!(dispatch(&router, signed()).await.1["queued"], 1);
    assert_eq!(dispatch(&router, signed()).await.1["duplicate"], true);

    std::fs::write(&config_file, CONFIG.replace("revision: 1", "revision: 2"))?;
    assert!(factory.load_config(&config_file).await?);
    std::fs::write(&config_file, "revision: invalid")?;
    assert!(factory.load_config(&config_file).await.is_err());
    assert_eq!(store.config(None).await?.unwrap().revision, 2);
    assert!(factory.process_one_review().await?);
    let runs = dispatch(
        &router,
        operator_request("GET", &operator, "/v1/runs", Value::Null),
    )
    .await
    .1;
    let rows = runs.as_array().unwrap();
    assert_eq!(rows.len(), 1);
    let id = rows[0]["id"].as_str().unwrap();
    let path = format!("/v1/runs/{id}");
    assert_eq!(
        dispatch(
            &router,
            operator_request("GET", &outsider, &path, Value::Null)
        )
        .await
        .0,
        StatusCode::NOT_FOUND
    );
    let details = dispatch(
        &router,
        operator_request("GET", &operator, &path, Value::Null),
    )
    .await
    .1;
    assert_eq!(details["run"]["status"], "awaiting_approval");
    assert_eq!(details["run"]["config_revision"], 1);
    let digest = details["run"]["digest"].as_str().unwrap();
    assert!(!factory.process_one_publication().await?);
    let vote = |digest: &str| {
        operator_request(
            "POST",
            &operator,
            &format!("{path}/decision"),
            json!({"digest":digest,"decision":"approve","reason":"reviewed fixture"}),
        )
    };
    assert_eq!(
        dispatch(&router, vote(&"0".repeat(64))).await.0,
        StatusCode::CONFLICT
    );
    assert_eq!(
        dispatch(&router, vote(digest)).await.1["status"],
        "pending_publication"
    );
    assert_eq!(
        dispatch(&router, vote(digest)).await.1["status"],
        "pending_publication"
    );
    assert!(factory.process_one_publication().await?);
    sqlx::query("UPDATE review_outbox SET due_at = now() WHERE job_id = $1")
        .bind(Uuid::parse_str(id)?)
        .execute(&store.0)
        .await?;
    assert!(factory.process_one_publication().await?);
    assert_eq!(github.writes.lock().unwrap().len(), 1);
    assert_eq!(
        store.job(Uuid::parse_str(id)?).await?.unwrap().status,
        "published"
    );

    let tick = Utc::now() + TimeDelta::minutes(2);
    factory.schedule_once(tick).await?;
    factory.schedule_once(tick).await?;
    let runs = store.jobs(&["github.com:42:9".into()]).await?;
    assert_eq!(
        runs.iter()
            .filter(|job| job.rule_id == "schedule-audit")
            .count(),
        1
    );
    Ok(())
}
