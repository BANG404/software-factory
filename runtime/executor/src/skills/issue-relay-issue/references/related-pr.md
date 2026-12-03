# Related PR delivery

Determine whether the faulty behavior is already on the configured upstream base. If the change depends on an unmerged PR, verify the PR's current head and validate the candidate in an isolated worktree. Keep the independent candidate and report the dependency when the requested target differs from the one assigned by IssueRelay.

A maintainer-authorized manual update to an existing PR requires a verified source repository, branch and head. Recheck the head before a fast-forward push and verify the resulting remote head and state.
