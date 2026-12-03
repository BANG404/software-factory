# IssueRelay

English | [简体中文](README.zh-CN.md)

IssueRelay picks up labeled GitHub or Gitee issues, assigns each issue a Codex session and a Git worktree, and returns a verified pull request or an answer to the issue. IssueRelay keeps the session and delivery receipts so a follow-up can continue where the previous turn ended.

[![CI](https://github.com/BANG404/IssueRelay/actions/workflows/ci.yml/badge.svg)](https://github.com/BANG404/IssueRelay/actions/workflows/ci.yml)

## Quick start

Use Linux with Node.js 24+, Git 2.38+, `flock`, and a reachable Codex App Server that exposes its JSON-RPC interface over a local Unix socket. Authenticate `gh` for GitHub or the Gitee CLI with `gitee api` support for Gitee. Use a dedicated account and a dedicated checkout for IssueRelay.

Install from a [GitHub release](https://github.com/BANG404/IssueRelay/releases), or build from source.

```sh
git clone https://github.com/BANG404/IssueRelay.git
cd IssueRelay
npm ci
npm run build
node dist/issue-relay.js --help
```

Copy [the sample config](examples/config.example.json) to `~/.config/issue-relay/config.json` and replace the placeholders. Create the dispatch label on the upstream repository and point `sharedDaemonSocket` at your Codex daemon socket. GitHub supports branches in the upstream repository and a contributor fork. See [GitHub configuration](docs/operations.md#github-configuration) for the corresponding settings.

```sh
node dist/issue-relay.js check
node dist/issue-relay.js once
```

Use `run` for continuous scheduling or `install` to enable the Linux systemd user service. The installed package exposes the `issue-relay` command. See the [operator guide](docs/operations.md) for commands, configuration, and data handling.

## How delivery works

1. The scheduler queries the configured provider for the dispatch label and records each eligible issue in local state.
2. A worker opens a worktree at the upstream base SHA and starts or resumes the issue's Codex session.
3. The session hands its result to the local delivery command. The scheduler reruns checks, validates changed paths and evidence, and verifies the resulting remote PR.
4. The scheduler posts the result to the issue and records the remote receipt. Trusted replies beginning with `/issue-relay` can resume the original session.

GitHub delivery can attach screenshots and GIFs directly to the PR and enable automatic merge for an authorized, protected branch. See the [operator guide](docs/operations.md#github-configuration).

IssueRelay can follow background command results in the same session when the daemon has [TerminalHook](https://github.com/BANG404/Codex_Terminalhook) configured.

## Development

```sh
npm ci
npm test
npm run package:verify
```

The test suite uses temporary Git repositories and mock GitHub, Gitee, Codex, and browser services. [CI and releases](docs/releases.md) describes how the GitHub workflows test and package an identified commit.

[MIT License](LICENSE)
