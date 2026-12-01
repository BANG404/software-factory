use anyhow::Result;
use async_trait::async_trait;
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Check {
    Code,
    Proposals,
    CiConfig,
    RecentWorkflows,
    Cleanup,
    SecurityStatic,
}

impl Check {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Code => "code",
            Self::Proposals => "proposals",
            Self::CiConfig => "ci-config",
            Self::RecentWorkflows => "recent-workflows",
            Self::Cleanup => "cleanup",
            Self::SecurityStatic => "security-static",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Publication {
    #[default]
    Off,
    OnFindings,
    AfterHumanApproval,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EventType {
    Push,
    PullRequest,
    Issues,
    IssueComment,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Severity {
    Info,
    Low,
    Medium,
    High,
    Critical,
}

fn thirty() -> u32 {
    30
}
fn max_files() -> usize {
    2000
}
fn max_blob_bytes() -> usize {
    64_000
}
fn max_batch_bytes() -> usize {
    24_000
}
fn fifteen() -> u32 {
    15
}
fn one() -> usize {
    1
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Profile {
    pub scope: Scope,
    pub checks: Vec<Check>,
    #[serde(default)]
    pub codex_account: Option<String>,
    #[serde(default)]
    pub default_model: Option<String>,
    #[serde(default)]
    pub models: BTreeMap<Check, String>,
    #[serde(default = "thirty")]
    pub workflow_lookback_days: u32,
    #[serde(default)]
    pub publication: Publication,
    #[serde(default = "max_files")]
    pub max_files: usize,
    #[serde(default = "max_blob_bytes")]
    pub max_blob_bytes: usize,
    #[serde(default = "max_batch_bytes")]
    pub max_batch_bytes: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Scope {
    Diff,
    FullTree,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EventRule {
    pub id: String,
    #[serde(rename = "type")]
    pub kind: EventType,
    #[serde(default)]
    pub actions: Vec<String>,
    #[serde(default)]
    pub refs: Vec<String>,
    #[serde(default)]
    pub base_refs: Vec<String>,
    #[serde(default)]
    pub include_paths: Vec<String>,
    #[serde(default)]
    pub issue_labels: Vec<String>,
    #[serde(default)]
    pub issue_actors: Vec<String>,
    #[serde(default)]
    pub comment_command: Option<String>,
    pub profile: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ScheduleRule {
    pub id: String,
    pub cron: String,
    pub time_zone: String,
    #[serde(default = "fifteen")]
    pub catch_up_minutes: u32,
    pub profile: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProposalSources {
    #[serde(default)]
    pub files: Vec<String>,
    #[serde(default)]
    pub issue_labels: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Approval {
    #[serde(default)]
    pub users: Vec<String>,
    #[serde(default = "one")]
    pub quorum: usize,
}

impl Default for Approval {
    fn default() -> Self {
        Self {
            users: vec![],
            quorum: 1,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Repository {
    pub url: String,
    #[serde(skip)]
    pub owner: String,
    #[serde(skip)]
    pub name: String,
    pub repository_id: u64,
    pub installation_id: u64,
    pub r#ref: String,
    #[serde(default)]
    pub model_access: bool,
    #[serde(default)]
    pub codex_account: Option<String>,
    #[serde(default)]
    pub publication_enabled: bool,
    #[serde(default)]
    pub proposal_sources: ProposalSources,
    #[serde(default)]
    pub approval: Approval,
    #[serde(default)]
    pub events: Vec<EventRule>,
    #[serde(default)]
    pub schedules: Vec<ScheduleRule>,
}

impl Repository {
    pub fn key(&self) -> String {
        format!("github.com:{}:{}", self.repository_id, self.installation_id)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Config {
    pub schema_version: u16,
    pub revision: i64,
    pub profiles: BTreeMap<String, Profile>,
    pub repositories: Vec<Repository>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NormalizedEvent {
    #[serde(rename = "type")]
    pub kind: EventType,
    pub action: Option<String>,
    pub repository_id: u64,
    pub installation_id: u64,
    pub actor: String,
    pub actor_type: String,
    pub r#ref: Option<String>,
    pub base_ref: Option<String>,
    pub base_sha: Option<String>,
    pub head_sha: Option<String>,
    pub issue_number: Option<u64>,
    #[serde(default)]
    pub issue_labels: Vec<String>,
    pub comment_command: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RepositoryIdentity {
    pub id: u64,
    pub full_name: String,
    pub private: bool,
    pub issues_enabled: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TreeKind {
    Blob,
    Tree,
    Commit,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TreeEntry {
    pub path: String,
    pub sha: String,
    #[serde(rename = "type")]
    pub kind: TreeKind,
    pub mode: String,
    pub size: Option<usize>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileChange {
    pub path: String,
    pub previous_path: Option<String>,
    pub status: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProposalIssue {
    pub number: u64,
    pub title: String,
    pub body: String,
    pub author: String,
    pub updated_at: DateTime<Utc>,
    pub url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowRun {
    pub id: u64,
    pub workflow_id: u64,
    pub name: String,
    pub attempt: u32,
    pub status: String,
    pub conclusion: Option<String>,
    pub created_at: DateTime<Utc>,
    pub started_at: Option<DateTime<Utc>>,
    pub updated_at: DateTime<Utc>,
    pub url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Results<T> {
    pub items: Vec<T>,
    pub complete: bool,
    pub warning: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct IssuePayload {
    pub title: String,
    pub body: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PublishedIssue {
    pub id: u64,
    pub number: u64,
    pub url: String,
}

#[async_trait]
pub trait GitHub: Send + Sync {
    async fn repository(&self, repo: &Repository) -> Result<RepositoryIdentity>;
    async fn head(&self, repo: &Repository, reference: &str) -> Result<String>;
    async fn changes(
        &self,
        repo: &Repository,
        base: &str,
        head: &str,
    ) -> Result<Results<FileChange>>;
    async fn tree(&self, repo: &Repository, commit: &str) -> Result<Results<TreeEntry>>;
    async fn blob(&self, repo: &Repository, sha: &str, max_bytes: usize) -> Result<Vec<u8>>;
    async fn issues(&self, repo: &Repository, labels: &[String]) -> Result<Results<ProposalIssue>>;
    async fn workflow_runs(
        &self,
        repo: &Repository,
        since: DateTime<Utc>,
        until: DateTime<Utc>,
    ) -> Result<Results<WorkflowRun>>;
    async fn publish(&self, repo: &Repository, payload: &IssuePayload) -> Result<PublishedIssue>;
    async fn reconcile(&self, repo: &Repository, marker: &str) -> Result<Option<PublishedIssue>>;
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Finding {
    pub check: Check,
    pub severity: Severity,
    pub title: String,
    pub summary: String,
    pub recommendation: String,
    pub verification: Option<String>,
    pub path: Option<String>,
    pub line: Option<usize>,
    pub evidence_commit: Option<String>,
    pub proposal_issue_number: Option<u64>,
    pub workflow_run_id: Option<u64>,
    #[serde(default)]
    pub sensitive: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BridgeBatch {
    pub id: String,
    pub run_id: String,
    pub repository_id: u64,
    pub commit: String,
    pub checks: Vec<Check>,
    pub input: String,
    #[serde(default)]
    pub model: Option<String>,
    pub deadline: Option<DateTime<Utc>>,
}

#[async_trait]
pub trait Bridge: Send + Sync {
    async fn review(&self, batch: &BridgeBatch) -> Result<Vec<Finding>>;
}

#[derive(Debug, Clone)]
pub struct ReviewRequest {
    pub run_id: String,
    pub repo: Repository,
    pub profile: Profile,
    pub commit: String,
    pub base: Option<String>,
    pub changes: Option<Results<FileChange>>,
    pub reference_time: DateTime<Utc>,
    pub issue_number: Option<u64>,
    pub allow_partial_bridge: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CoverageStatus {
    Reviewed,
    Excluded,
    Unavailable,
    Partial,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Coverage {
    pub path: String,
    pub status: CoverageStatus,
    pub reason: Option<String>,
    pub lines: Option<usize>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Evidence {
    pub proposals: Vec<Value>,
    pub workflows: Vec<Value>,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReviewReport {
    pub findings: Vec<Finding>,
    pub coverage: Vec<Coverage>,
    pub evidence: Evidence,
    pub partial: bool,
}
