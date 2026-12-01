use crate::{
    config::{fill_names, matches_event},
    contracts::{
        Config, IssuePayload, NormalizedEvent, PublishedIssue, ReviewReport, ScheduleRule,
    },
};
use anyhow::{Context, Result, ensure};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use sqlx::{FromRow, PgPool, Postgres, Transaction, postgres::PgPoolOptions, types::Json};
use uuid::Uuid;

pub const MAX_ATTEMPTS: i32 = 4;

#[derive(Debug, Clone, FromRow, Serialize)]
pub struct Job {
    pub id: Uuid,
    pub repo_key: String,
    pub rule_id: String,
    pub profile_id: String,
    pub config_revision: i64,
    pub event: Option<Json<NormalizedEvent>>,
    pub scheduled_at: Option<DateTime<Utc>>,
    pub created_at: DateTime<Utc>,
    pub status: String,
    pub attempt: i32,
    pub generation: i32,
    pub target_sha: Option<String>,
    pub evidence_at: Option<DateTime<Utc>>,
    pub job_note: Option<String>,
    pub report: Option<Json<ReviewReport>>,
    pub digest: Option<String>,
    pub issue_payload: Option<Json<IssuePayload>>,
}

#[derive(Debug, FromRow, Serialize)]
pub struct JobSummary {
    pub id: Uuid,
    pub repo_key: String,
    pub rule_id: String,
    pub status: String,
    pub target_sha: Option<String>,
    pub scheduled_at: Option<DateTime<Utc>>,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, FromRow)]
pub struct ConfigWindow {
    pub body: Json<Config>,
    pub activated_at: DateTime<Utc>,
    pub until: Option<DateTime<Utc>>,
}

#[derive(Debug, FromRow)]
pub struct Dispatch {
    pub job_id: Uuid,
    pub marker: String,
    pub generation: i32,
    pub attempts: i32,
    pub status: String,
}

#[derive(Debug, FromRow, Serialize)]
pub struct PublicationState {
    pub status: String,
    pub issue: Option<Json<PublishedIssue>>,
    pub note: Option<String>,
}

#[derive(Debug, FromRow, Serialize)]
pub struct Vote {
    pub actor: String,
    pub decision: String,
    pub reason: String,
    pub created_at: DateTime<Utc>,
}

pub struct EligibleVoters<'a> {
    pub users: &'a [String],
    pub quorum: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Decision {
    Approve,
    Reject,
    RequestChanges,
}

impl Decision {
    fn as_str(self) -> &'static str {
        match self {
            Self::Approve => "approve",
            Self::Reject => "reject",
            Self::RequestChanges => "request_changes",
        }
    }
}

#[derive(Debug, Serialize)]
pub struct Ingest {
    pub queued: usize,
    pub duplicate: bool,
}

#[derive(Debug, thiserror::Error)]
#[error("{0}")]
pub struct Conflict(pub &'static str);

pub fn issue_marker(id: Uuid) -> String {
    format!("<!-- software-factory:{id} -->")
}

#[derive(Clone)]
pub struct Store(pub PgPool);

impl Store {
    pub async fn connect(url: &str) -> Result<Self> {
        let pool = PgPoolOptions::new()
            .max_connections(12)
            .acquire_timeout(std::time::Duration::from_secs(5))
            .connect(url)
            .await
            .context("cannot connect to queue database")?;
        Ok(Self(pool))
    }

    pub async fn initialize(&self) -> Result<()> {
        let mut tx = self.0.begin().await?;
        sqlx::query("SELECT pg_advisory_xact_lock(17252491)")
            .execute(&mut *tx)
            .await?;
        sqlx::raw_sql(include_str!("schema.sql"))
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(())
    }

    pub async fn ready(&self) -> bool {
        sqlx::query_scalar::<_, bool>("SELECT EXISTS (SELECT FROM review_configurations)")
            .fetch_one(&self.0)
            .await
            .unwrap_or(false)
    }

    pub async fn activate(&self, config: &Config) -> Result<bool> {
        let mut tx = self.0.begin().await?;
        sqlx::query("SELECT pg_advisory_xact_lock(17252492)")
            .execute(&mut *tx)
            .await?;
        let result = sqlx::query("INSERT INTO review_configurations (revision, body)
            SELECT $1, $2 WHERE $1 > coalesce((SELECT max(revision) FROM review_configurations), 0)")
            .bind(config.revision).bind(Json(config)).execute(&mut *tx).await?;
        tx.commit().await?;
        Ok(result.rows_affected() > 0)
    }

    pub async fn config(&self, revision: Option<i64>) -> Result<Option<Config>> {
        let row: Option<Json<Config>> = sqlx::query_scalar(
            "SELECT body FROM review_configurations
            WHERE ($1::bigint IS NULL OR revision = $1) ORDER BY revision DESC LIMIT 1",
        )
        .bind(revision)
        .fetch_optional(&self.0)
        .await?;
        row.map(|Json(mut config)| {
            fill_names(&mut config)?;
            Ok(config)
        })
        .transpose()
    }

    pub async fn config_windows(&self, now: DateTime<Utc>) -> Result<Vec<ConfigWindow>> {
        let mut windows = sqlx::query_as::<_, ConfigWindow>("WITH windows AS (
            SELECT body, activated_at, lead(activated_at) OVER (ORDER BY revision) AS until FROM review_configurations
        ) SELECT * FROM windows WHERE until IS NULL OR until >= $1::timestamptz - interval '1 day' ORDER BY activated_at DESC")
            .bind(now).fetch_all(&self.0).await?;
        for window in &mut windows {
            fill_names(&mut window.body.0)?;
        }
        Ok(windows)
    }

    pub async fn ingest(&self, delivery: &str, event: &NormalizedEvent) -> Result<Ingest> {
        let mut tx = self.0.begin().await?;
        let active: Option<Json<Config>> = sqlx::query_scalar(
            "SELECT body FROM review_configurations ORDER BY revision DESC LIMIT 1",
        )
        .fetch_optional(&mut *tx)
        .await?;
        let Some(Json(config)) = active else {
            anyhow::bail!("no active configuration");
        };
        let Some(repo) = config.repositories.iter().find(|repo| {
            repo.repository_id == event.repository_id
                && repo.installation_id == event.installation_id
        }) else {
            return Ok(Ingest {
                queued: 0,
                duplicate: false,
            });
        };
        let inserted = sqlx::query("INSERT INTO review_inbox (delivery_id, config_revision) VALUES ($1, $2) ON CONFLICT DO NOTHING")
            .bind(delivery).bind(config.revision).execute(&mut *tx).await?;
        if inserted.rows_affected() == 0 {
            return Ok(Ingest {
                queued: 0,
                duplicate: true,
            });
        }
        let mut queued = 0;
        for rule in repo.events.iter().filter(|rule| matches_event(rule, event)) {
            sqlx::query("INSERT INTO review_jobs (id, repo_key, job_key, rule_id, profile_id, config_revision, event)
                VALUES ($1, $2, $3, $4, $5, $6, $7)")
                .bind(Uuid::new_v4()).bind(repo.key()).bind(format!("event:{delivery}:{}", rule.id)).bind(&rule.id)
                .bind(&rule.profile).bind(config.revision).bind(Json(event)).execute(&mut *tx).await?;
            queued += 1;
        }
        tx.commit().await?;
        Ok(Ingest {
            queued,
            duplicate: false,
        })
    }

    pub async fn enqueue_schedule(
        &self,
        key: &str,
        rule: &ScheduleRule,
        revision: i64,
        tick: DateTime<Utc>,
    ) -> Result<()> {
        sqlx::query("INSERT INTO review_jobs (id, repo_key, job_key, rule_id, profile_id, config_revision, scheduled_at)
            VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT DO NOTHING")
            .bind(Uuid::new_v4()).bind(key).bind(format!("schedule:{}:{}", rule.id, tick.timestamp())).bind(&rule.id)
            .bind(&rule.profile).bind(revision).bind(tick).execute(&self.0).await?;
        Ok(())
    }

    pub async fn claim_job(&self) -> Result<Option<Job>> {
        sqlx::query("UPDATE review_jobs SET status = CASE WHEN attempt >= $1 THEN 'failed' ELSE 'queued' END,
            lease_until = NULL, job_note = 'worker lease expired' WHERE status = 'running' AND lease_until <= now()")
            .bind(MAX_ATTEMPTS).execute(&self.0).await?;
        let result = sqlx::query_as::<_, Job>("WITH candidate AS (
            SELECT j.id FROM review_jobs j WHERE j.status = 'queued' AND j.due_at <= now()
              AND NOT EXISTS (SELECT 1 FROM review_jobs r WHERE r.repo_key = j.repo_key AND r.status = 'running')
            ORDER BY j.due_at, j.created_at LIMIT 1 FOR UPDATE SKIP LOCKED
        ) UPDATE review_jobs j SET status = 'running', attempt = attempt + 1, generation = generation + 1,
          lease_until = now() + interval '90 seconds' FROM candidate WHERE j.id = candidate.id RETURNING j.*")
            .fetch_optional(&self.0).await;
        match result {
            Err(sqlx::Error::Database(error)) if error.is_unique_violation() => Ok(None),
            other => Ok(other?),
        }
    }

    pub async fn heartbeat(&self, job: &Job) -> Result<bool> {
        let updated = sqlx::query(
            "UPDATE review_jobs SET lease_until = now() + interval '90 seconds'
            WHERE id = $1 AND generation = $2 AND status = 'running' AND lease_until > now()",
        )
        .bind(job.id)
        .bind(job.generation)
        .execute(&self.0)
        .await?;
        Ok(updated.rows_affected() > 0)
    }

    pub async fn pin(&self, job: &Job, sha: &str) -> Result<(String, DateTime<Utc>)> {
        sqlx::query_as("UPDATE review_jobs SET target_sha = coalesce(target_sha, $1), evidence_at = coalesce(evidence_at, now())
            WHERE id = $2 AND generation = $3 AND status = 'running' AND lease_until > now() RETURNING target_sha, evidence_at")
            .bind(sha).bind(job.id).bind(job.generation).fetch_optional(&self.0).await?
            .ok_or_else(|| Conflict("review lease lost").into())
    }

    pub async fn finish_job(
        &self,
        job: &Job,
        status: &str,
        note: &str,
        delay_seconds: i32,
    ) -> Result<()> {
        sqlx::query("UPDATE review_jobs SET status = $1, job_note = $2, lease_until = NULL, due_at = now() + $3 * interval '1 second'
            WHERE id = $4 AND generation = $5 AND status = 'running' AND lease_until > now()")
            .bind(status).bind(note).bind(delay_seconds).bind(job.id).bind(job.generation).execute(&self.0).await?;
        Ok(())
    }

    async fn enqueue_issue(tx: &mut Transaction<'_, Postgres>, id: Uuid) -> Result<()> {
        sqlx::query(
            "INSERT INTO review_outbox (job_id, marker) VALUES ($1, $2) ON CONFLICT DO NOTHING",
        )
        .bind(id)
        .bind(issue_marker(id))
        .execute(&mut **tx)
        .await?;
        Ok(())
    }

    pub async fn record_report(
        &self,
        job: &Job,
        report: &ReviewReport,
        digest: &str,
        payload: Option<&IssuePayload>,
        status: &str,
    ) -> Result<()> {
        let mut tx = self.0.begin().await?;
        let result = sqlx::query(
            "UPDATE review_jobs SET report = $1, digest = $2, issue_payload = $3,
            status = $4, lease_until = NULL, job_note = NULL
            WHERE id = $5 AND generation = $6 AND status = 'running' AND lease_until > now()",
        )
        .bind(Json(report))
        .bind(digest)
        .bind(payload.map(Json))
        .bind(status)
        .bind(job.id)
        .bind(job.generation)
        .execute(&mut *tx)
        .await?;
        ensure!(result.rows_affected() == 1, Conflict("review lease lost"));
        if status == "pending_publication" {
            Self::enqueue_issue(&mut tx, job.id).await?;
        }
        tx.commit().await?;
        Ok(())
    }

    pub async fn decide(
        &self,
        id: Uuid,
        digest: &str,
        actor: &str,
        decision: Decision,
        reason: &str,
        voters: EligibleVoters<'_>,
    ) -> Result<String> {
        let mut tx = self.0.begin().await?;
        let job = sqlx::query_as::<_, Job>("SELECT * FROM review_jobs WHERE id = $1 FOR UPDATE")
            .bind(id)
            .fetch_optional(&mut *tx)
            .await?
            .ok_or(Conflict("review does not exist"))?;
        ensure!(
            job.digest.as_deref() == Some(digest),
            Conflict("review digest does not match")
        );
        let previous: Option<(String, String)> = sqlx::query_as("SELECT decision, reason FROM review_decisions WHERE job_id = $1 AND digest = $2 AND actor = $3")
            .bind(id).bind(digest).bind(actor).fetch_optional(&mut *tx).await?;
        if previous
            .as_ref()
            .is_some_and(|(vote, note)| vote == decision.as_str() && note == reason)
        {
            return Ok(job.status);
        }
        ensure!(
            previous.is_none() && job.status == "awaiting_approval",
            Conflict("review decision cannot be changed")
        );
        sqlx::query("INSERT INTO review_decisions (job_id, digest, actor, decision, reason) VALUES ($1, $2, $3, $4, $5)")
            .bind(id).bind(digest).bind(actor).bind(decision.as_str()).bind(reason).execute(&mut *tx).await?;
        let advanced = match decision {
            Decision::Reject => "rejected",
            Decision::RequestChanges => "changes_requested",
            Decision::Approve => {
                let count: i64 = sqlx::query_scalar(
                    "SELECT count(*) FROM review_decisions
                    WHERE job_id = $1 AND digest = $2 AND decision = 'approve' AND actor = ANY($3)",
                )
                .bind(id)
                .bind(digest)
                .bind(voters.users)
                .fetch_one(&mut *tx)
                .await?;
                if count < voters.quorum as i64 {
                    "awaiting_approval"
                } else if job.issue_payload.is_some() {
                    "pending_publication"
                } else {
                    "complete"
                }
            }
        };
        sqlx::query("UPDATE review_jobs SET status = $1 WHERE id = $2")
            .bind(advanced)
            .bind(id)
            .execute(&mut *tx)
            .await?;
        if advanced == "pending_publication" {
            Self::enqueue_issue(&mut tx, id).await?;
        }
        tx.commit().await?;
        Ok(advanced.to_owned())
    }

    pub async fn job(&self, id: Uuid) -> Result<Option<Job>> {
        Ok(sqlx::query_as("SELECT * FROM review_jobs WHERE id = $1")
            .bind(id)
            .fetch_optional(&self.0)
            .await?)
    }

    pub async fn jobs(&self, repo_keys: &[String]) -> Result<Vec<JobSummary>> {
        Ok(sqlx::query_as(
            "SELECT id, repo_key, rule_id, status, target_sha, scheduled_at, created_at
            FROM review_jobs WHERE repo_key = ANY($1) ORDER BY created_at DESC LIMIT 100",
        )
        .bind(repo_keys)
        .fetch_all(&self.0)
        .await?)
    }

    pub async fn details(&self, id: Uuid) -> Result<(Vec<Vote>, Option<PublicationState>)> {
        let votes = sqlx::query_as("SELECT actor, decision, reason, created_at FROM review_decisions WHERE job_id = $1 ORDER BY created_at")
            .bind(id).fetch_all(&self.0);
        let publication =
            sqlx::query_as("SELECT status, issue, note FROM review_outbox WHERE job_id = $1")
                .bind(id)
                .fetch_optional(&self.0);
        Ok(tokio::try_join!(votes, publication)?)
    }

    pub async fn rerun(&self, job: &Job, revision: i64, profile: &str) -> Result<Uuid> {
        ensure!(
            ["failed", "stale", "changes_requested", "rejected"].contains(&job.status.as_str()),
            Conflict("this review cannot be rerun")
        );
        let id = sqlx::query_scalar("INSERT INTO review_jobs (id, repo_key, job_key, rule_id, profile_id, config_revision, event, scheduled_at)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT (repo_key, job_key) DO UPDATE SET job_key = excluded.job_key RETURNING id")
            .bind(Uuid::new_v4()).bind(&job.repo_key).bind(format!("rerun:{}", job.id)).bind(&job.rule_id).bind(profile).bind(revision)
            .bind(&job.event).bind(job.scheduled_at).fetch_one(&self.0).await?;
        Ok(id)
    }

    pub async fn claim_issue(&self) -> Result<Option<Dispatch>> {
        sqlx::query(
            "WITH expired AS (
                UPDATE review_outbox SET status = CASE WHEN status = 'reconciling' AND attempts >= $1 THEN 'blocked' ELSE 'reconcile' END,
                    lease_until = NULL, due_at = now(), note = 'publication lease expired'
                WHERE status IN ('dispatching', 'reconciling') AND lease_until <= now() RETURNING job_id, status
            ) UPDATE review_jobs j SET status = 'reconciliation_required', job_note = 'publication lease expired'
            FROM expired WHERE expired.status = 'blocked' AND expired.job_id = j.id",
        ).bind(MAX_ATTEMPTS)
        .execute(&self.0)
        .await?;
        Ok(sqlx::query_as("WITH candidate AS (
            SELECT job_id, status FROM review_outbox WHERE status IN ('queued', 'reconcile') AND due_at <= now()
            ORDER BY due_at LIMIT 1 FOR UPDATE SKIP LOCKED
        ) UPDATE review_outbox p SET status = CASE WHEN candidate.status = 'queued' THEN 'dispatching' ELSE 'reconciling' END,
          generation = generation + 1, attempts = attempts + 1, lease_until = now() + interval '90 seconds'
          FROM candidate WHERE p.job_id = candidate.job_id RETURNING p.job_id, p.marker, p.status, p.generation, p.attempts")
            .fetch_optional(&self.0).await?)
    }

    pub async fn finish_issue(
        &self,
        dispatch: &Dispatch,
        status: &str,
        note: Option<&str>,
        issue: Option<PublishedIssue>,
        delay: i32,
    ) -> Result<()> {
        let mut tx = self.0.begin().await?;
        let updated = sqlx::query(
            "UPDATE review_outbox SET status = $1, issue = $2, note = $3,
            due_at = now() + $4 * interval '1 second', lease_until = NULL
            WHERE job_id = $5 AND generation = $6 AND status = $7 AND lease_until > now()",
        )
        .bind(status)
        .bind(issue.map(Json))
        .bind(note)
        .bind(delay)
        .bind(dispatch.job_id)
        .bind(dispatch.generation)
        .bind(&dispatch.status)
        .execute(&mut *tx)
        .await?;
        if updated.rows_affected() > 0 && !["queued", "reconcile"].contains(&status) {
            let job_status = if status == "blocked" {
                "reconciliation_required"
            } else {
                status
            };
            sqlx::query("UPDATE review_jobs SET status = $1, job_note = $2 WHERE id = $3")
                .bind(job_status)
                .bind(note)
                .bind(dispatch.job_id)
                .execute(&mut *tx)
                .await?;
        }
        tx.commit().await?;
        Ok(())
    }

    pub async fn retry_reconciliation(&self, id: Uuid) -> Result<bool> {
        let mut tx = self.0.begin().await?;
        let result = sqlx::query(
            "UPDATE review_outbox SET status = 'reconcile', due_at = now(), attempts = 0
            WHERE job_id = $1 AND status = 'blocked'",
        )
        .bind(id)
        .execute(&mut *tx)
        .await?;
        if result.rows_affected() == 0 {
            return Ok(false);
        }
        sqlx::query("UPDATE review_jobs SET status = 'pending_publication' WHERE id = $1")
            .bind(id)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(true)
    }
}
