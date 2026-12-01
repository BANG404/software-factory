# Dispatch repair work through an existing executor

Run the review API and workers with their repository-scoped GitHub App. Run
issue dispatch as a separate Linux process. A review is evidence for a
maintainer. The execution account handles repair work authorized by dispatch
labels and trusted replies. Review decisions grant permission to publish an
Issue according to the review configuration.

## Executor contract

Pin an IssueRelay release that provides the external listener protocol. Start
its controller with `ISSUE_RELAY_LISTENER=kubernetes`. This disables its
standalone Issue scan and exposes the Unix socket under
`<stateDirectory>/listener/listener.sock`. Serve `GET /health`,
`GET /snapshot`, and `POST /commit`. The executor owns its persistent
state, its repository lock, and its existing GitHub and Codex credentials.

The dispatcher uses the executor's scan interval, with a minimum of 60 seconds.
It selects open or progressing items matching the configured label and comments
matching the configured wake rules. The executor verifies the snapshot and
enforces the trusted-author checks before it dispatches any work. A retry
resends the same selection and snapshot ID. A conflict clears that selection so
the dispatcher can obtain a new snapshot. Logs contain IDs and counts of
accepted snapshots.

The compatibility adapter sends the `leave-open` policy at delivery. Use it
with an executor configured for that policy. Merge and completion still use the
repository's existing rules and the executor's established delivery checks.

## Deploy and verify

1. Verify the pinned executor and repository target. Record active jobs,
   waiting Codex turns, pending deliveries, and the executor state location.
   Back up the state with the original controller drained.
2. Verify the worker contract in an independent fixture. Build both binaries
   with `cargo build --locked --release --bin software-factory --bin issue-dispatch`.
3. Stop the standalone scan and run one instance of the executor in listener
   mode with the same state and versioned worker paths. Keep the worker Job
   namespace and execution account during migration.
4. Set `SOFTWARE_FACTORY_ISSUE_EXECUTOR_SOCKET` to the absolute socket path
   and run `issue-dispatch` as the socket's authorized user. Mount the
   listener directory read-only if the processes run in separate Pods. The
   dispatcher needs access to that socket directory, while the executor
   requires writable state. Keep it on the same node as the socket, with one
   replica and no GitHub or Kubernetes credentials.
5. Verify socket readiness with `issue-dispatch --check`. While the continuous
   dispatcher is stopped, `issue-dispatch --once` can accept one snapshot for
   a cutover check. Verify a successful dispatch in the executor state and
   confirm existing session and delivery records are still available.

For rollback, stop the dispatcher, drain and stop the listener-mode controller,
and start the previous controller with its original settings and the current
state. Kubernetes attempt receipts and repository locks let the controller
reconcile work that already started. The backup is for state recovery.
