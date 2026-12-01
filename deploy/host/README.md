# Host Codex bridge

The deployment baseline uses Linux and a dedicated host or VM with Git. Install a complete, pinned Codex CLI package and set `REVIEW_CODEX_VERSION` to its version. The example is pinned to `0.171.0` and uses Codex's native worktree lifecycle. The bridge also supports a dedicated App Server daemon mode.

## Directories and permissions

| Location | Action |
| --- | --- |
| `/var/lib/software-factory/empty` | Create an administrator-owned empty working directory readable by `software-factory`. Keep its directory chain free of repositories, project configuration, and agent instructions. |
| `/var/lib/software-factory/runtime` | Create a dedicated Codex state directory owned by `software-factory` with mode `0700`. Install `codex.config.toml` as `config.toml`. |
| `/var/lib/software-factory/worktree-template` | Initialize a dedicated Git repository with an empty commit as `software-factory`. Keep it separate from monitored repositories and give the bridge write access to its `.git` directory. |
| `/var/lib/software-factory/worktrees` | Create a separate `0700` scratch directory owned by `software-factory` for automatically managed, run-scoped worktrees. The daemon can read the worktrees. |
| `/var/lib/software-factory/runtime/app-server-daemon/settings.json` | Install `daemon.settings.json` to disable unattended daemon updates and Cloud remote control. |
| `/var/lib/software-factory/checkpoints` | Create a bridge state directory owned by `software-factory` with mode `0700`. Keep the SQLite database on a local filesystem and back it up alongside the daemon's state. |
| `/etc/software-factory/bridge` | Install the bridge environment, TLS certificate and key, and repository allowlist. Give the service account read access and restrict the private key. The daemon unit hides this directory. |

Create a `software-factory` system account and use it to configure the dedicated `CODEX_HOME`. Authenticate Codex with an identity permitted by the workspace's policy. Use the supplied Codex configuration and keep the dedicated home and trust hierarchy free of hooks, custom MCP servers, plugins, and personal instructions. Use an empty or explicitly approved global instruction set.

```bash
sudo -u software-factory git -C /var/lib/software-factory/worktree-template init
sudo -u software-factory git -C /var/lib/software-factory/worktree-template \
  -c user.name=Software-Factory -c user.email=software-factory@example.invalid \
  commit --allow-empty -m 'Initialize review worktree template'
```

Build with `cargo build --release --locked --bin bridge`. Install `target/release/bridge` as `/usr/local/bin/software-factory-bridge`, install the unit files, and install `bridge.env.example` as `/etc/software-factory/bridge/bridge.env`. Set `REVIEW_BRIDGE_BIND` to the private address and port reachable by K3s workers. Limit inbound connections to the workers' network and restrict Codex egress to the authentication and model endpoints required by the deployment.

Start `software-factory-bridge.service` for the default native mode. To use daemon mode, set `REVIEW_CODEX_MODE=daemon`, run `codex app-server daemon bootstrap` as `software-factory` in the dedicated home, stop the bootstrap instance, and enable `software-factory-codex.service` before the bridge. The bridge checks both the installed CLI and running daemon versions and uses its local control socket. Preserve separate runtime, worktree, and SQLite state when moving between modes. [Codex daemon lifecycle](https://github.com/openai/codex/blob/main/codex-rs/app-server-daemon/README.md)

| Environment setting | Purpose |
| --- | --- |
| `REVIEW_CODEX_BINARY`, `REVIEW_CODEX_HOME`, `REVIEW_CODEX_CWD` | Absolute paths to the installed CLI, dedicated home, and trusted proxy working directory |
| `REVIEW_CODEX_MODE` | `native-worktree` by default. `daemon` selects guarded App Server RPC |
| `REVIEW_CODEX_VERSION` | Expected CLI version. Daemon mode checks the running daemon version as well |
| `REVIEW_CODEX_TEMPLATE_REPO`, `REVIEW_CODEX_WORKTREES` | Absolute paths to the dedicated template repository and scratch root |
| `REVIEW_CODEX_TEMPLATE_REF`, `REVIEW_GIT_BINARY` | Optional full template commit SHA and absolute Git executable path. Defaults are the template's `HEAD` at startup and `git` from the service's `PATH` |
| `REVIEW_CODEX_PROJECTS_FILE` | Optional absolute JSON file mapping numeric GitHub repository IDs to trusted Git roots. Read at bridge startup in native mode |
| `REVIEW_CODEX_TRUSTED_INSTRUCTIONS` | Daemon mode JSON allowlist of absolute instruction file paths. Defaults to `[]` |
| `REVIEW_CODEX_SOCKET` | Optional daemon mode override for the dedicated control socket path |
| `REVIEW_BRIDGE_CA_FILE`, `REVIEW_BRIDGE_CERT_FILE`, `REVIEW_BRIDGE_KEY_FILE` | PEM trust bundle, server certificate chain, and server key |
| `REVIEW_BRIDGE_PEERS_FILE` | JSON allowlist binding client certificate fingerprints to GitHub repository IDs |
| `REVIEW_BRIDGE_DB` | Path to the bridge checkpoint database |
| `REVIEW_BRIDGE_BIND` | Private bind address and port. Defaults to `127.0.0.1:8443` |
| `REVIEW_BRIDGE_CONCURRENCY`, `REVIEW_BRIDGE_MAX_RUN_MS` | Concurrent proxy sessions and local wait duration. Defaults are 2 and 180,000 milliseconds |

## Mutual TLS

The server certificate SAN must match the DNS name or IP workers use. Give each worker identity a certificate with `clientAuth`. Workers verify the server CA and SAN. The bridge verifies the client chain, then checks the SHA-256 hash of the leaf certificate's DER bytes against the repository allowlist.

Each `peers.json` key is a lowercase, 64-digit hexadecimal fingerprint. Its value is an array of GitHub repository IDs. Obtain a fingerprint with `openssl x509 -in client.pem -outform DER | openssl dgst -sha256`. Replace the allowlist atomically. For rotation, authorize the new leaf fingerprint, replace the worker's credentials, verify the new connection, and remove the old fingerprint. The server rereads its TLS files every 10 seconds and applies the replacement to new connections. Workers reread TLS files on each poll.

`GET /healthz` requires a client certificate present in the allowlist. `POST /v1/review` also requires access to the specified repository. The bridge records each batch's input hash, workspace, and result in SQLite. Retry the same batch ID with the same input to recover a lost response. Run each bridge with its own Codex state and checkpoint database.

## Worktree lifecycle

In `native-worktree` mode the bridge launches `codex exec --worktree --cd <root>`. For an unmapped repository it creates an independent seed clone pinned to the trusted empty commit, and repository content arrives as bounded, redacted input data. For a mapped repository it uses the specified trusted Git root and requires its local `HEAD` to equal the batch commit. Codex registers the detached checkout under the dedicated `CODEX_HOME/worktrees` directory. Keep the default Codex worktree root for this mode.

The native CLI runs its App Server in the same process and keeps session history separate from the resident daemon. Both native paths use the read-only sandbox and disable approvals, command execution, hooks, and connectors. A successful process and completion event produce a durable result receipt. The bridge removes only clean, registered checkouts it owns after saving the result. Interrupted, dirty, and ambiguous worktrees remain available for recovery or inspection.

In `daemon` mode the bridge provisions a detached worktree from the trusted template and sends its path with the thread and turn requests. It validates instruction sources before sending evidence, saves thread and turn IDs, and reconciles uncertain requests with the daemon's stored history. The installed CLI's `exec --remote` path does not accept native worktree flags. [Codex 0.171.0 remote exec contract](https://github.com/openai/codex/blob/rust-v0.171.0/codex-rs/exec/src/remote.rs#L24-L31)

For either mode, preserve the template, working root, Codex home, and SQLite checkpoints during recovery. Changing modes is a host rollout. Drain the old mode and route new batches to the replacement instance.

### Use a trusted host checkout in native mode

Copy [the project mapping example](projects.example.json) to `/etc/software-factory/bridge/projects.json` and set `REVIEW_CODEX_PROJECTS_FILE` to that path. Replace the example key and value with the GitHub repository's numeric ID and the absolute Git root on the host. The operator registers the correspondence and keeps the checkout at the exact commit to be reviewed. A mismatch prevents the batch from launching. Roll the bridge when changing the mapping file.

Use a trusted primary Git checkout outside `REVIEW_CODEX_HOME`. The bridge rejects automatically loaded project instructions and configuration, Git config includes, checkout filters, and automatic submodule recursion. It verifies the detached worktree's commit before sending evidence. The service account needs read access to the checkout and write access to its Git metadata to register and retire worktrees. For the supplied systemd unit, keep the mapped checkout outside `/home` and add only its Git metadata path to `ReadWritePaths` in a service drop-in. Keep the bridge and its dedicated Codex home writable.

## Multiple Codex accounts

Run a bridge process for each authenticated Codex identity. Give each instance a separate OS service account, dedicated `REVIEW_CODEX_HOME`, proxy working directory, template, scratch root, and SQLite database. Use distinct private bind endpoints and server certificates whose SAN matches each endpoint. Configure each instance's `peers.json` and CA to authorize its worker certificate and repositories. In daemon mode, start a dedicated daemon under each instance's account and `CODEX_HOME`.

The supplied systemd units describe one account. For additional accounts, copy the units to distinct names and set each unit's `User`, `Group`, `WorkingDirectory`, `EnvironmentFile`, and filesystem policy to the account's own directories. Keep each bridge and daemon pair on the same account and match the `REVIEW_CODEX_HOME` to that daemon's `CODEX_HOME`.

Register endpoints in `SOFTWARE_FACTORY_BRIDGE_ACCOUNTS_FILE` on the worker. A profile's `codexAccount` takes precedence over the repository selection and the registry default. Base each alias on a stable identity. To move new reviews to another identity, update repository or profile rules in a new revision and leave the old endpoint available until its assigned work drains. [Account registry example](../codex-accounts.example.json) · [K3s deployment](../k3s/README.md)
