# Software Factory automation runtime

The automation runtime runs two task entry points from one Software Factory
release. The Kubernetes CronJob enqueues a repository review directly. The
integrated executor selects authorized issues and resume comments, starts the
Codex worktree tasks, and validates and delivers their pull requests.

Both entry points use GitHub CLI credentials. Each daily review takes the
current base branch head from GitHub and runs Codex in a writable, temporary
checkout pinned to that commit. The review covers product and application code,
Skills and documentation, and tests and CI. Branch test runs can change
independently of the source revision, so the same revision is eligible on
each daily slot. The local review receipt records observations for all checks.

The review uses both open and closed issues to identify existing proposals.
Codex returns at most one proposal across the checks. The publisher validates
source locations against the pinned commit, rechecks the branch tip and
duplicates, and limits publication to one Issue per day.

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

The host review service requires Python 3.11+, Git, Codex CLI and GitHub CLI.
Set `SOFTWARE_FACTORY_REPOSITORY`, `SOFTWARE_FACTORY_BASE_BRANCH`,
`SOFTWARE_FACTORY_REVIEW_STATE`, and `SOFTWARE_FACTORY_REVIEW_QUEUE`
in the systemd environment file. Keep state and queue paths outside Git.
Set `SOFTWARE_FACTORY_GITHUB_LOGIN` to pin the expected GitHub account and
`SOFTWARE_FACTORY_GH` or `SOFTWARE_FACTORY_CODEX` if either binary is outside
the service PATH. The default time zone is `Asia/Shanghai`. If changed, update
both the CronJob and `SOFTWARE_FACTORY_REVIEW_TIME_ZONE`.
Create the `software-factory-review` and `enhancement` labels in the target
repository before enabling publication. The publisher adds both to review
Issues. Fix authorization is granted separately through the executor label.

Adapt the CronJob example to mount the release and the same host queue
directory used by the review service. The CronJob only needs Python and
write access to that queue. The `.path` unit starts the review service when
a completed enqueue becomes visible. Requests are unique per local schedule
date. The host retains separate completed and failed receipts and the
publication ledger.

## Cut over an existing installation

1. Test the bundle and run `python3 -B runtime/review/review.py --dry-run`
   with the real repository credentials and a temporary state directory.
2. Deploy the packaged controller at zero replicas. Drain the old controller,
   keep its state, and stop its polling and executor before starting the new
   controller. Read back its queue and sessions before resuming dispatch.
3. Install the direct CronJob and host queue consumer. Preserve the review
   publication ledger when changing its location. Disable the old report
   trigger and audit schedule after verifying direct execution.
4. Retain the previous release and state for rollback. Stop the active
   controller before restarting a previous controller against that state.

The existing GitHub App review service remains available as a separate
deployment mode for installations that use its approval and publishing flow.
