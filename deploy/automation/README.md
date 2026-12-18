# Software Factory automation runtime

The automation runtime runs two task entry points from one Software Factory
release. Kubernetes CronJobs enqueue repository reviews directly. The
integrated executor selects authorized issues and resume comments, starts the
Codex worktree tasks, and validates and delivers their pull requests.

Both entry points use GitHub CLI credentials. Each daily review takes the
current base branch head from GitHub and runs Codex in a writable, temporary
worktree pinned to that commit. The default schedule uses Asia/Shanghai.

| Time | Review |
| --- | --- |
| 02:00 | Product and application code |
| 02:40 | Skills, documentation, and development workflow |
| 05:00 | Tests and CI |

Each review starts a named, persistent project chat on the shared Codex App
Server and records its thread ID and evidence in the local receipt. IssueRelay
and scheduled reviews use the same host allocator. The host runs the native
Git worktree allocation under the Codex worktree directory, pins the new
checkout to the verified source commit, and opens a persistent chat through
the shared App Server. The real task is the first turn. The same
revision is eligible each day because evidence can change between runs. Codex
uses both open and closed issues to identify existing proposals. The agent runs
the preflight command for each finding and executes the returned `gh issue create`
command directly. It reads the Issue back with `gh issue view` before moving
on. Preflight checks the publishing identity, pinned source locations, branch
tip, labels, content and duplicates. It saves the proposed body and a pending
record before returning a shell-quoted command. The agent can file zero or
more Issues. A dry run returns no create command.

The agent marks the review complete locally and ends silently. The consumer
uses the turn completion event and the local marker, ignoring chat text.
It checks pending records against GitHub before recording the results in
the shared publication ledger. Keep the per-review session directory and
the ledger together when moving state.

## Build and configure

Build the executor with Node 24 using `npm ci --ignore-scripts` and
`npm run build` in `runtime/executor`. Package both runtime directories in a
release directory. Exclude tests and build-only dependencies from the deployed
runtime as appropriate. Keep the worker entrypoint and dependencies available
at the recorded paths until all attempts that use them have completed.

For repairs, run `node runtime/executor/dist/agent-automation.js run` with the
existing executor configuration format. Use its `check`, `status`, `drain`,
and `resume` commands to operate the controller. Mount the existing state
and use the existing Kubernetes Job namespace and service account during
migration. Start the controller without the external listener setting so it
can read GitHub directly. Set the worker entrypoint in the configuration to
the immutable Software Factory release path.

Set `resourceAdmission` on a shared executor host. The controller requires
Linux `MemAvailable` at least equal to the host reserve plus a memory allowance for each
reserved job and the next job. It also checks the available logical CPUs and the
one-minute load. A worker waiting for TerminalHook keeps its resource
reservation. An already active Codex thread takes one reservation even if no
worker owns it. The existing concurrency limit still applies.

Use `reserveMemoryMiB` for other host services and `memoryPerJobMiB` and
`cpuPerJob` for the build and verification load per Issue. Use
`maxLoadPerCpu` to stop admitting work under high load. These settings reload
without restarting active workers. A failed metrics read or insufficient
capacity leaves the attempt queued. The controller rechecks on scheduling
events and at the configured interval, without an extra GitHub scan. Inspect
`status.resourceAdmission` for the current capacity decision.

The host review service requires Python 3.11+, Node 24, Git, GitHub CLI and the shared Codex App Server.
Set `SOFTWARE_FACTORY_REPOSITORY`, `SOFTWARE_FACTORY_BASE_BRANCH`,
`SOFTWARE_FACTORY_REVIEW_STATE`, and `SOFTWARE_FACTORY_REVIEW_QUEUE`
in the systemd environment file. Keep state and queue paths outside Git.
Set `SOFTWARE_FACTORY_GITHUB_LOGIN` to pin the expected GitHub account and
`SOFTWARE_FACTORY_GH` or `SOFTWARE_FACTORY_NODE` if either binary is outside
the service PATH. Set `SOFTWARE_FACTORY_ISSUE_EXECUTOR_CONFIG` to the IssueRelay
configuration file so both services use the same `sharedDaemonSocket`.
Configure `nativeWorktree.codexBin` and `nativeWorktree.codexHome` as the host
paths to the Codex CLI and the directory shared by the daemon and CLI. For
Kubernetes dispatch, the controller supplies the verified native worktree
binding before the worker starts and mounts only that Issue's worktree.
Set `SOFTWARE_FACTORY_CODEX_PROJECT_DIR` to the local checkout of the configured
repository so review chats are displayed under that project.
The default time zone is `Asia/Shanghai`. If changed, update
the CronJobs and `SOFTWARE_FACTORY_REVIEW_TIME_ZONE`.

Set `SOFTWARE_FACTORY_CODEX_PROFILE` to a Codex profile name to select the
model, reasoning effort, and service tier for all three reviews. Codex loads
the corresponding `<name>.config.toml` from its configuration directory.
To run GPT-6.2 Sol at Ultra reasoning and Standard speed, set these profile
values:

```toml
model = "gpt-6.2-sol"
model_reasoning_effort = "ultra"
service_tier = "default"
```

Include `review_issue.py` with the consumer. The shared Codex session must
be able to run the configured GitHub CLI with the same authenticated user.
Only the issue journal for this session is added to the writable roots.
Create `software-factory-review`, `enhancement` and the four labels below in
the target repository before enabling publication. Each new Issue receives
the two shared labels and one Eisenhower quadrant. Fix authorization is
granted separately through the executor label.

| Important | Urgent | GitHub label | Suggested color |
| --- | --- | --- | --- |
| yes | yes | `Q1-重要且紧急` | `B60205` |
| yes | no | `Q2-重要不紧急` | `0052CC` |
| no | yes | `Q3-紧急不重要` | `FBCA04` |
| no | no | `Q4-不重要不紧急` | `CFD3D7` |

Assess consequences with `--important` and the cost of delay with `--urgent`.
Give a short reason for each in `--impact` and `--timing`. Preflight derives the
label, records it in the journal and includes both reasons in the Issue body.
Publication recovery checks that the selected quadrant is present and unique.
Older journal entries retain their original publication requirements.
Changing priority does not change the title, topic or duplicate checks.

Each finding requires a single `--category` from the list in the review prompt.
Choose it by the primary change under review, independently of the scheduled
check. Preflight adds the category in brackets to the plain title. The topic
and marker stay independent of the category. Duplicate checks ignore known
review prefixes, including the legacy prefix. Publication recovery still
requires the exact prepared title.

Adapt the CronJob examples to mount the release and the same host queue
directory used by the review service. Each CronJob only needs Python and
write access to that queue. The `.path` unit starts the review service when
a completed enqueue becomes visible. Requests are unique per review and local
schedule date. The host retains separate completed and failed receipts and a
shared publication ledger.

Review turns wait for completion events without a runtime limit. The consumer
locks only other consumers. Enqueueing stays available throughout the review.
Failures retry after 1, 5 and 15 minutes, preserving the schedule date across
restarts and midnight. The pending request stores each failure and the next
attempt time. After the fourth failure inspect the failed receipt and journal.
A disconnected turn is reconciled by its saved session and turn IDs. A retry reuses
the same review session, checkout and journal. If the branch advances, stop
creating Issues for the old revision. Uncertain writes must match a single
open GitHub Issue with the prepared marker, title, body, labels and configured
author before another turn can start. Investigate unresolved writes before
manually requeueing a failed request.

## Cut over an existing installation

1. Test the bundle and run `python3 -B runtime/review/review.py --dry-run`
   with the real repository credentials and a temporary state directory.
   Pass `--check skills-docs` or `--check tests` to exercise those reviews.
2. Deploy the packaged controller at zero replicas. Drain the old controller,
   keep its state, and stop its polling and executor before starting the new
   controller. Read back its queue and sessions before resuming dispatch.
3. Install the CronJobs and host queue consumer. Preserve the review
   publication ledger when changing its location. Disable the old report
   trigger and audit schedule after verifying direct execution.
4. Retain the previous release and state for rollback. Stop the active
   controller before restarting a previous controller against that state.

The existing GitHub App review service remains available as a separate
deployment mode for installations that use its approval and publishing flow.

## Remote pull request review

Use the shared IssueRelay App Server, review profile and GitHub CLI account.
This independent entry point requires Python 3.11+, cryptography with
Ed25519 support, the executor's Node dependencies and an App Server with
isolated dynamic tools. It has no Git dependency. The agent runs in an empty,
ephemeral session with only a revision-bound file and directory reader.
The host paginates GitHub's PR files endpoint, checks file and hunk totals
and supplies patches in batches. If GitHub omits or truncates a text patch
during a full review, the worker reads the affected UTF-8 file at the pinned
merge base and head through the Contents API. It verifies paths, sizes,
Git blob IDs and both line totals before reviewing the reconstructed diff.
The recovery limit is 1 MiB and 100,000 lines per revision. Binary input,
unsupported files, mismatched totals and oversized patches still fail closed.
The protected target supplies the policy. No checkout or Git client is needed.
A changed PR, incomplete input or invalid assessment prevents publication.
For a misplaced citation, the reviewer can recheck the source once in
the same isolated thread. Only the line number can change. The worker
validates the file, side and exact changed lines again before caching.
If the reviewer reports insufficient evidence for a large multi-file batch
(over 100,000 bytes) without any findings or resolutions, the worker can
split it by file. Both parts must pass review and reach final synthesis.
The split is recorded by input digest. Partial findings and individual
incremental reconciliations never qualify for this recovery.

Set the existing review environment and a private `pr-review.env` with
`SOFTWARE_FACTORY_PR_BRANCHES` (comma-separated, defaults to the base branch),
`SOFTWARE_FACTORY_PR_POLICY` (optional criteria file) and `SOFTWARE_FACTORY_PR_KEY`
(absolute path to a separate Ed25519 PEM private key). Generate it once
with `umask 077; openssl genpkey -algorithm ED25519 -out review.pem`.
Pin the public key and publisher ID in the protected consumer. The signature
covers the exact first-line JSON, a newline and the visible comment text,
encoded as UTF-8 with LF endings. Bind the repository, pull number, branch
and full head. Require the exact base for channel promotions.

Run `python3 -B runtime/review/pr_review.py --pr NUMBER` for a private preview.
Add `--publish` for a signed comment. Omit the number to discover all ready
same-repository PRs. Dependabot-authored PRs are reserved for administrators.
Automatic discovery, retries and explicit reviews exclude them. Keep existing
comments as history. The worker never merges PRs. Use the service and timer templates when no PR webhook
is available. Point the host's `pr-review` symlink at the installed release.
The timer waits a minute after exit. During busy scans the scheduler discovers
new PRs every minute. Each eligible PR starts its own worker immediately.
There is no concurrency ceiling or host resource check. Batches within a PR
run in order. A per-PR lock protects batch caches and publication
across manual and scheduled reviews.

For consumers using the Alpha receipt probe, set `SOFTWARE_FACTORY_PR_CI=ci.yml`
and grant the publisher Actions read and rerun access. After confirming a signed
comment, the worker durably queues a CI notification. It rechecks the PR, head,
publisher and latest PR run before requesting a rerun. Only a successful
**Check Software Factory receipt** job with the **Defer Alpha verification
until review publication** step and no **Verified source** job qualifies.
Both blocked and clean decisions trigger independent verification. Other checks
and failures stay untouched. When the probe is still active the next scan
reconciles delivery without another model call. An uncertain POST retains
`ci-trigger.json` with the run ID and attempt. Check the latest attempt before
manual recovery. A newer attempt clears the reservation.

Completed batches and receipts live under
`SOFTWARE_FACTORY_REVIEW_STATE/pull-requests`. Multi-batch reviews require a
final pass over every report, including clean batches. The reviewer can read
any supplied patch and the corresponding remote source. The final pass can
add findings. A failed pass resumes from the batch cache without publishing.
Alpha reuses a receipt for the same head after unrelated base advances.

For a new head, the worker verifies the last published signed context and
compares that commit with the new head through GitHub. An incompatible merge
base, policy change, rewritten history, missing signed context, truncated
patch or comparison at the 300-file API limit triggers full PR review.
An earlier finding remains blocking unless the reviewer identifies a fix
on a changed line and supplies a reason. Only confirmed publication advances
the baseline. Failures back off independently. After an uncertain
write, verify the remote comments and remove the corresponding `posting`
file only if the request was never accepted. Disable the timer to stop intake.
