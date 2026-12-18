# Software Factory

Software Factory reviews selected GitHub repositories using per-repository rules. GitHub webhooks and scheduled reviews feed a durable queue in PostgreSQL. A K3s worker collects evidence for a fixed Git commit and sends bounded batches to a Codex host over mTLS. Review results can go through maintainer approval and be published as GitHub Issues using the GitHub CLI.

[中文架构规范](docs/architecture.zh-CN.md) · [K3s setup](deploy/k3s/README.md) · [Host bridge setup](deploy/host/README.md) · [Repository configuration example](deploy/config.example.yaml)

## Direct automation runtime

Software Factory can schedule repository reviews directly with Codex and
operate authorized repair tasks with its bundled executor. This mode uses
GitHub CLI access, a durable review queue, and commit-pinned worktrees. See
the [automation deployment guide](deploy/automation/README.md).

For pull requests, the [remote review worker](deploy/automation/README.md#remote-pull-request-review)
uses GitHub CLI for diffs and source without checking out branches. It can publish
signed, commit-bound decisions for CI.

## What a review covers

| Check | Evidence |
| --- | --- |
| Code | A commit diff or the complete tracked tree for the selected commit, subject to the profile's coverage and size limits |
| Optimization proposals | Approved proposal file patterns and selected issue labels, with source references |
| CI/CD configuration | Workflow triggers, permissions, dependencies, and other available configuration at the reviewed commit |
| Recent workflows | Workflow executions in the configured time window and their observed outcomes |
| Cleanup | Potentially stale code or documentation, with evidence and a suggested verification step |
| Static security | Defensive findings and remediation, with sensitive details kept out of public Issues |

The report lists the revision reviewed, evidence references, coverage and gaps, findings, and suggested verification. Repository code and GitHub text enter the review as untrusted evidence. The native host bridge launches `codex exec --worktree --cd <root>` against an independent trusted Git seed by default. An operator can map repository IDs to trusted host checkouts with `REVIEW_CODEX_PROJECTS_FILE`. Each mapped checkout must be at the exact review commit. The bridge also supports a dedicated Codex daemon using guarded App Server RPC and host-provisioned worktrees. Both modes pass bounded redacted evidence as data, with command execution, hooks, and connectors disabled. The worker validates model-supplied evidence references before using them in a report. [Host execution modes](deploy/host/README.md#worktree-lifecycle)

## Deploy

1. Build the Rust platform and bridge with `cargo build --locked --release --bins`. Run `cargo test --locked` to verify the platform. The cluster image needs the `gh` CLI for publishing and a reachable PostgreSQL database.
2. Create a GitHub App and install it only on repositories Software Factory should review. Configure its webhook URL as your HTTPS origin plus `/webhooks/github` and provide the signing secret to the API. Enable repository permissions for the evidence and events you use, including read access to contents and pull requests and, when enabled, Actions and Issues read access. Issue publication needs Issues write access. [GitHub App installation tokens](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-an-installation-access-token-for-a-github-app) · [GitHub webhook events](https://docs.github.com/en/webhooks/webhook-events-and-payloads)
3. Copy `deploy/config.example.yaml` and replace the example repository URL, immutable GitHub repository ID, and App installation ID. Choose an event type, branch and path filters, or a schedule with a time zone. Assign each rule a review profile and set the named approval users and quorum. Use `defaultModel` on the profile to select its default model, and `models` to override it by check name. If both are omitted, the daemon uses its configured default. Use model IDs available to the daemon's authenticated workspace.
4. For Codex-assisted reviews, deploy the host bridge and configure the worker's CA, client certificate, and private key. Enter the worker's leaf certificate fingerprint and authorized GitHub repository IDs in the host authorization file. Prepare the dedicated host account, trusted Git template, and worktree root. [Host bridge setup](deploy/host/README.md)
5. Follow the K3s setup to install the API and worker Deployments with your image, PostgreSQL connection, credentials, and network settings. Keep the database and bridge out of the public webhook ingress. [K3s setup](deploy/k3s/README.md)
6. Start with `modelAccess: false` and `publicationEnabled: false`. Verify a review on a test repository and inspect its commit, proposal evidence, coverage, and findings. Enable model access per repository as needed. Enable publication only after confirming the Issue audience and any existing automation triggered by Issue events.

The `software-factory` binary supports `SOFTWARE_FACTORY_ROLE=all` for a local deployment and separate `api` and `worker` roles in K3s. Workers run the scheduler and publisher along with review jobs.

| Environment variables | Purpose |
| --- | --- |
| `SOFTWARE_FACTORY_DATABASE_URL` | PostgreSQL connection string |
| `SOFTWARE_FACTORY_GITHUB_APP_ID`, `SOFTWARE_FACTORY_GITHUB_APP_KEY_FILE`, `SOFTWARE_FACTORY_GITHUB_BOT_LOGIN` | Numeric GitHub App ID, path to its private key, and the App's `[bot]` login |
| `SOFTWARE_FACTORY_CONFIG`, `SOFTWARE_FACTORY_WEBHOOK_SECRETS_FILE`, `SOFTWARE_FACTORY_AUTH_FILE` | API configuration and credential files. Webhook secrets are a JSON string array |
| `SOFTWARE_FACTORY_BRIDGE_URL`, `SOFTWARE_FACTORY_BRIDGE_CA_FILE`, `SOFTWARE_FACTORY_BRIDGE_CERT_FILE`, `SOFTWARE_FACTORY_BRIDGE_KEY_FILE` | Optional worker bridge HTTPS origin and mTLS files. Supply all four when enabling model access |
| `SOFTWARE_FACTORY_BRIDGE_ACCOUNTS_FILE` | Optional mounted JSON registry for named bridge accounts |
| `SOFTWARE_FACTORY_LISTEN`, `SOFTWARE_FACTORY_WORKERS` | Socket address and worker concurrency. Defaults are `127.0.0.1:8080` and `2` |

### Multiple Codex accounts

Run one bridge per Codex identity with a dedicated host service account, `CODEX_HOME`, Git template, worktree paths, SQLite checkpoint, and TLS credentials. Provide each bridge as a named HTTPS endpoint in the worker account registry. Set `codexAccount` on a review profile to override the repository's account selection. The registry's `default` applies when both are omitted. Models still resolve per check through `defaultModel` and `models`. [Account registry example](deploy/codex-accounts.example.json) · [Host account isolation](deploy/host/README.md#multiple-codex-accounts)

## Operate and approve reviews

Use an authorized named bearer token from the operator authentication file for `/v1/runs` routes. The identity in that file determines which operations and repositories the caller can access. Approval also requires the identity in the repository's named approval list. Place the API behind HTTPS and keep the operator routes limited to trusted networks.

| Method and path | Purpose |
| --- | --- |
| `POST /webhooks/github` | Validate a GitHub webhook signature and accept an event for durable processing |
| `GET /healthz` | Check service liveness |
| `GET /readyz` | Check service readiness |
| `GET /v1/runs` | List accessible review runs |
| `GET /v1/runs/{id}` | Inspect the commit, report, coverage, approval information, and publication status |
| `POST /v1/runs/{id}/decision` | Submit `approve`, `reject`, or `request_changes` against the displayed report digest |
| `POST /v1/runs/{id}/rerun` | Request a rerun of a selected review |
| `POST /v1/runs/{id}/reconcile` | Request reconciliation of an uncertain Issue publication |

```bash
curl -fsS \
  -H "Authorization: Bearer $SOFTWARE_FACTORY_OPERATOR_TOKEN" \
  -H 'Content-Type: application/json' \
  --data '{"digest":"REPLACE_WITH_REPORT_DIGEST","decision":"approve","reason":"Reviewed evidence and publication text"}' \
  "$SOFTWARE_FACTORY_API/v1/runs/$RUN_ID/decision"
```

The schedule initiates a review. An authorized maintainer makes the approval decision. The approval digest binds the review package and proposed publication to a specific revision. If the approval quorum is reached and publication is enabled for the registered repository, the publisher uses a repository-scoped GitHub App installation token to send the Issue. The repository's existing PR and CI/CD workflows remain responsible for source, workflow, and deployment changes.

### Dispatch authorized repair tasks

The Linux `issue-dispatch` binary drives a compatible IssueRelay executor over
its private listener socket. It selects labeled issues and configured resume
commands, acknowledges each snapshot, and leaves issues open at verified
delivery. The executor retains ownership of trusted authors, Codex sessions,
worktrees, checks, pull requests, and delivery reconciliation. The dispatcher
uses the executor's existing issue and comment feed. Its only credential is
access to the local socket. See the [migration and operation guide](docs/issue-dispatch.md).

## Runtime updates and recovery

- **Repository configuration.** Publish an incremented, valid `revision` through the mounted configuration source. The service preserves the latest valid revision on malformed input. New jobs use the active configuration, and accepted jobs retain their pinned input, including model selection. To roll back rules, publish the earlier content under a new revision. Revoking repository access or Issue publication takes effect on subsequent authorization checks.
- **K3s workloads.** Run additional replicas for workload rollout continuity and keep PostgreSQL durable. Use Deployment readiness, a bounded worker drain, and lease recovery. Rolling updates leave the webhook, review, and publication paths independent from the repositories' own CI/CD workflows. [Kubernetes Deployments](https://kubernetes.io/docs/concepts/workloads/controllers/deployment/)
- **Host Codex runtime.** Keep a tested bridge and CLI version together, along with the daemon version when using daemon mode. With multiple hosts, validate a new pool, send new work to it, and keep the old host and SQLite checkpoints for in-flight reconciliation. With a single host, the platform can keep accepting and queueing jobs while analysis waits for the bridge to return.
- **Credentials and certificate rotation.** Reissue certificates with overlap and update the per-client repository allowlist. Bridge server certificates are reloaded for new connections and the worker reloads credentials when calling the bridge. Replace mounted configuration files atomically and phase out the previous certificates after the new connection succeeds.
- **Issue publication.** The publish step records a stable report marker. When the outcome of a create is unknown, use reconciliation to locate and adopt the existing Issue. Review jobs and Issue publication retries are independent. [GitHub REST API best practices](https://docs.github.com/en/rest/using-the-rest-api/best-practices-for-using-the-rest-api)

## Development

```bash
cargo fmt --check
cargo test --locked
cargo test --locked --lib bridge::tests::authenticates_mtls_client_and_applies_hot_repository_allowlist -- --ignored
```

The last command uses OpenSSL to generate an ephemeral test CA and certificates. Bridge unit tests simulate the local Codex protocol and cover batch identity, lost-response recovery, and rejection of unauthorized instruction sources.

Software Factory is available under the [MIT License](LICENSE).
