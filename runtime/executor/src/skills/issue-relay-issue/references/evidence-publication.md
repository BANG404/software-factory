# Frontend evidence publication

Use the `repository`, `targetDirectory`, `sourceCommit`, `pr`, and `artifacts` from the `publish-evidence` task.

1. Confirm the worktree HEAD and artifact SHA-256 values. Inspect screenshots and GIFs for credentials, personal data, internal URLs, and real customer material. Use display media from sanitized fixtures suitable for public distribution. Keep browser reports and original recordings local.
2. Use the authenticated GitHub CLI to publish the audited screenshots or GIFs and one `manifest.json` under the requested directory in a single commit. The manifest records `sourceCommit`, `pr`, and an `artifacts` array containing `path`, `sha256`, and `scenario` for each published item.
3. Use a browser against the jsDelivr URLs pinned to the complete publication commit SHA. Print `ISSUE_RELAY_BROWSER_RESULT=` followed by a JSON array of `{url, loaded, frames}` observations. Observe at least two distinct frames for an animated GIF.
4. Write JSON with `status: "ready"`, an empty `reason`, `entries` containing `path`, `sha256`, and `commit`, and a rerunnable `browserCheck` with `command` and `args`. Use `status: "blocked"`, a concrete reason, and empty entries and command fields if suitable display assets cannot be published.
