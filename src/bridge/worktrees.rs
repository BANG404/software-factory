use std::{
    borrow::Cow,
    ffi::OsStr,
    io::ErrorKind,
    path::{Path, PathBuf},
    process::{Output, Stdio},
    time::Duration,
};

use anyhow::{Context, Result, bail, ensure};
use sha2::{Digest, Sha256};
use tokio::{process::Command, sync::Mutex, time::timeout};
use uuid::Uuid;

use crate::contracts::BridgeBatch;

pub(super) struct GitWorktrees {
    binary: PathBuf,
    template: PathBuf,
    git_dir: PathBuf,
    root: PathBuf,
    commit: String,
    lock: Mutex<()>,
}

pub(super) struct NativeWorkspace {
    pub(super) root: PathBuf,
    pub(super) seed: PathBuf,
    pub(super) linked: PathBuf,
}

impl GitWorktrees {
    pub(super) async fn prepare_native(
        &self,
        path: &Path,
        linked: &Path,
        recovering: bool,
    ) -> Result<NativeWorkspace> {
        self.verify_child(path)?;
        let _guard = self.lock.lock().await;
        if !recovering && !tokio::fs::try_exists(path).await? {
            tokio::fs::create_dir(path).await?;
        }
        ensure!(
            tokio::fs::canonicalize(path).await? == path,
            "unexpected native workspace directory"
        );
        let root = path.to_owned();
        let seed = root.join("seed");
        let linked = linked.to_owned();
        if !recovering && !tokio::fs::try_exists(&seed).await? {
            let template_arg = git_path(&self.template);
            let seed_arg = git_path(&seed);
            git(
                &self.binary,
                &root,
                &[
                    "clone".as_ref(),
                    "--no-checkout".as_ref(),
                    "--no-hardlinks".as_ref(),
                    "--".as_ref(),
                    template_arg.as_ref(),
                    seed_arg.as_ref(),
                ],
            )
            .await?;
            git(
                &self.binary,
                &seed,
                &[
                    "update-ref".as_ref(),
                    "--no-deref".as_ref(),
                    "HEAD".as_ref(),
                    self.commit.as_ref(),
                ],
            )
            .await?;
        }
        ensure!(
            tokio::fs::canonicalize(&seed).await? == seed
                && tokio::fs::canonicalize(&linked).await? == linked,
            "unexpected native seed or worktree directory"
        );
        self.verify_native_seed(&seed).await?;
        Ok(NativeWorkspace { root, seed, linked })
    }

    async fn verify_native_seed(&self, seed: &Path) -> Result<PathBuf> {
        let top = git_text(
            &self.binary,
            seed,
            &["rev-parse".as_ref(), "--show-toplevel".as_ref()],
        )
        .await?;
        let common = git_text(
            &self.binary,
            seed,
            &[
                "rev-parse".as_ref(),
                "--path-format=absolute".as_ref(),
                "--git-common-dir".as_ref(),
            ],
        )
        .await?;
        let common = tokio::fs::canonicalize(common).await?;
        let head = git_text(&self.binary, seed, &["rev-parse".as_ref(), "HEAD".as_ref()]).await?;
        ensure!(
            tokio::fs::canonicalize(top).await? == seed
                && common == seed.join(".git")
                && head == self.commit,
            "native seed does not match the trusted pinned commit"
        );
        ensure!(
            self.is_clean(seed).await?,
            "native seed has unexpected files"
        );
        Ok(common)
    }

    async fn is_clean(&self, worktree: &Path) -> Result<bool> {
        Ok(git(
            &self.binary,
            worktree,
            &[
                "status".as_ref(),
                "--porcelain=v1".as_ref(),
                "-z".as_ref(),
                "--untracked-files=all".as_ref(),
                "--ignored=matching".as_ref(),
            ],
        )
        .await?
        .stdout
        .is_empty())
    }

    pub(super) async fn native_linked_worktree(
        &self,
        workspace: &NativeWorkspace,
    ) -> Result<PathBuf> {
        let seed_git = self.verify_native_seed(&workspace.seed).await?;
        let data = git(
            &self.binary,
            &workspace.seed,
            &[
                "worktree".as_ref(),
                "list".as_ref(),
                "--porcelain".as_ref(),
                "-z".as_ref(),
            ],
        )
        .await?;
        let list = String::from_utf8(data.stdout)?;
        let mut linked = None;
        for path in list
            .split('\0')
            .filter_map(|field| field.strip_prefix("worktree "))
        {
            let path = tokio::fs::canonicalize(path).await?;
            if path == workspace.seed {
                continue;
            }
            ensure!(
                path.starts_with(&workspace.linked) && path != workspace.linked && linked.is_none(),
                "native session has an unexpected linked worktree"
            );
            let common = git_text(
                &self.binary,
                &path,
                &[
                    "rev-parse".as_ref(),
                    "--path-format=absolute".as_ref(),
                    "--git-common-dir".as_ref(),
                ],
            )
            .await?;
            let head = git_text(
                &self.binary,
                &path,
                &["rev-parse".as_ref(), "HEAD".as_ref()],
            )
            .await?;
            ensure!(
                tokio::fs::canonicalize(common).await? == seed_git && head == self.commit,
                "native linked worktree does not belong to its seed"
            );
            linked = Some(path);
        }
        linked.context("native CLI did not register a linked worktree")
    }

    pub(super) async fn remove_native(&self, path: &Path, linked: &Path) -> Result<()> {
        self.verify_child(path)?;
        if !tokio::fs::try_exists(path).await? {
            return Ok(());
        }
        let workspace = self.prepare_native(path, linked, true).await?;
        let _guard = self.lock.lock().await;
        let worktree = self.native_linked_worktree(&workspace).await?;
        ensure!(
            self.is_clean(&worktree).await?,
            "native worktree has changes and must be retained"
        );
        let argument = git_path(&worktree);
        git(
            &self.binary,
            &workspace.seed,
            &[
                "worktree".as_ref(),
                "remove".as_ref(),
                "--".as_ref(),
                argument.as_ref(),
            ],
        )
        .await?;
        if let Some(bucket) = worktree
            .parent()
            .filter(|parent| *parent != workspace.linked.as_path())
        {
            let _ = tokio::fs::remove_dir(bucket).await;
        }
        // The root has been verified to be a dedicated child and its linked checkout is already gone.
        tokio::fs::remove_dir_all(path).await?;
        Ok(())
    }
    pub(super) async fn new(
        binary: PathBuf,
        template: PathBuf,
        root: PathBuf,
        reference: Option<String>,
    ) -> Result<Self> {
        ensure!(
            !root.starts_with(&template) && !template.starts_with(&root),
            "template and scratch worktree root must be separate"
        );
        let reference = reference.unwrap_or_else(|| "HEAD".to_owned());
        ensure!(
            reference == "HEAD"
                || (reference.len() == 40
                    && reference.bytes().all(|byte| byte.is_ascii_hexdigit())),
            "template reference must be HEAD or a full commit hash"
        );
        let top = git_text(
            &binary,
            &template,
            &["rev-parse".as_ref(), "--show-toplevel".as_ref()],
        )
        .await?;
        ensure!(
            tokio::fs::canonicalize(top).await? == template,
            "template must be the dedicated Git repository root"
        );
        let git_dir = git_text(
            &binary,
            &template,
            &[
                "rev-parse".as_ref(),
                "--path-format=absolute".as_ref(),
                "--git-common-dir".as_ref(),
            ],
        )
        .await?;
        let git_dir = tokio::fs::canonicalize(git_dir).await?;
        ensure!(
            git_dir == tokio::fs::canonicalize(template.join(".git")).await?,
            "template Git directory must belong to its root"
        );
        let revision = format!("{reference}^{{commit}}");
        let commit = git_text(
            &binary,
            &template,
            &["rev-parse".as_ref(), "--verify".as_ref(), revision.as_ref()],
        )
        .await?;
        let contents = git(
            &binary,
            &template,
            &["ls-tree".as_ref(), "-z".as_ref(), commit.as_ref()],
        )
        .await?;
        ensure!(
            contents.stdout.is_empty(),
            "trusted Codex worktree template commit must have an empty tree"
        );
        Ok(Self {
            binary,
            template,
            git_dir,
            root,
            commit,
            lock: Mutex::new(()),
        })
    }

    pub(super) fn path(&self, batch: &BridgeBatch) -> Result<PathBuf> {
        let run = Uuid::parse_str(&batch.run_id).context("invalid worktree run ID")?;
        let batch_digest = hex::encode(Sha256::digest(batch.id.as_bytes()));
        Ok(self.root.join(format!(
            "repo-{}-run-{}-batch-{batch_digest}",
            batch.repository_id,
            run.simple()
        )))
    }

    pub(super) async fn prepare(&self, path: &Path, recovering: bool) -> Result<PathBuf> {
        self.verify_child(path)?;
        let _guard = self.lock.lock().await;
        match tokio::fs::symlink_metadata(path).await {
            Ok(_) => {}
            Err(error) if error.kind() == ErrorKind::NotFound && !recovering => {
                let path = git_path(path);
                git(
                    &self.binary,
                    &self.template,
                    &[
                        "worktree".as_ref(),
                        "add".as_ref(),
                        "--detach".as_ref(),
                        "--no-checkout".as_ref(),
                        "--".as_ref(),
                        path.as_ref(),
                        self.commit.as_ref(),
                    ],
                )
                .await?;
            }
            Err(error) => return Err(error).context("resolve review worktree"),
        }
        self.validate(path).await?;
        Ok(path.to_owned())
    }

    pub(super) async fn remove(&self, path: &Path) -> Result<()> {
        self.verify_child(path)?;
        let _guard = self.lock.lock().await;
        match tokio::fs::symlink_metadata(path).await {
            Ok(_) => self.validate(path).await?,
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(()),
            Err(error) => return Err(error).context("resolve completed worktree"),
        }
        let path = git_path(path);
        git(
            &self.binary,
            &self.template,
            &[
                "worktree".as_ref(),
                "remove".as_ref(),
                "--force".as_ref(),
                "--".as_ref(),
                path.as_ref(),
            ],
        )
        .await?;
        Ok(())
    }

    fn verify_child(&self, path: &Path) -> Result<()> {
        ensure!(
            path.parent() == Some(self.root.as_path())
                && path
                    .file_name()
                    .and_then(OsStr::to_str)
                    .is_some_and(|name| name.starts_with("repo-")),
            "review workspace is outside the managed worktree root"
        );
        Ok(())
    }

    async fn validate(&self, path: &Path) -> Result<()> {
        let metadata = tokio::fs::symlink_metadata(path).await?;
        ensure!(
            metadata.is_dir()
                && !metadata.is_symlink()
                && tokio::fs::canonicalize(path).await? == path,
            "unexpected worktree path"
        );
        let root = git_text(
            &self.binary,
            path,
            &["rev-parse".as_ref(), "--show-toplevel".as_ref()],
        )
        .await?;
        let common = git_text(
            &self.binary,
            path,
            &[
                "rev-parse".as_ref(),
                "--path-format=absolute".as_ref(),
                "--git-common-dir".as_ref(),
            ],
        )
        .await?;
        let head = git_text(
            &self.binary,
            path,
            &["rev-parse".as_ref(), "--verify".as_ref(), "HEAD".as_ref()],
        )
        .await?;
        let detached = git_output(
            &self.binary,
            path,
            &["symbolic-ref".as_ref(), "-q".as_ref(), "HEAD".as_ref()],
        )
        .await?;
        ensure!(
            tokio::fs::canonicalize(root).await? == path
                && tokio::fs::canonicalize(common).await? == self.git_dir
                && head == self.commit
                && detached.status.code() == Some(1),
            "workspace is not the expected detached worktree"
        );
        Ok(())
    }
}

fn git_path(path: &Path) -> Cow<'_, OsStr> {
    // Windows canonicalization adds a Win32 verbatim prefix that Git does not accept in worktree arguments.
    if cfg!(windows)
        && let Some(path) = path.to_str().and_then(|path| path.strip_prefix(r"\\?\"))
    {
        if let Some(unc) = path.strip_prefix(r"UNC\") {
            return Cow::Owned(format!(r"\\{unc}").into());
        }
        return Cow::Borrowed(OsStr::new(path));
    }
    Cow::Borrowed(path.as_os_str())
}

async fn git_text(binary: &Path, cwd: &Path, args: &[&OsStr]) -> Result<String> {
    Ok(String::from_utf8(git(binary, cwd, args).await?.stdout)?
        .trim_end_matches(['\r', '\n'])
        .to_owned())
}

async fn git(binary: &Path, cwd: &Path, args: &[&OsStr]) -> Result<Output> {
    let output = git_output(binary, cwd, args).await?;
    if !output.status.success() {
        bail!("managed worktree Git command failed: {}", output.status);
    }
    Ok(output)
}

async fn git_output(binary: &Path, cwd: &Path, args: &[&OsStr]) -> Result<Output> {
    let mut command = Command::new(binary);
    command
        .current_dir(git_path(cwd))
        .env_clear()
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_TERMINAL_PROMPT", "0")
        .env(
            "GIT_CONFIG_GLOBAL",
            if cfg!(windows) { "NUL" } else { "/dev/null" },
        )
        .args([
            "-c",
            "core.hooksPath=/dev/null",
            "-c",
            "core.fsmonitor=false",
            "-c",
            "submodule.recurse=false",
        ])
        .args(args)
        .stdin(Stdio::null())
        .kill_on_drop(true);
    for key in ["PATH", "SystemRoot", "WINDIR", "TEMP", "TMP"] {
        if let Some(value) = std::env::var_os(key) {
            command.env(key, value);
        }
    }
    timeout(Duration::from_secs(15), command.output())
        .await?
        .context("run managed worktree Git command")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::contracts::Check;

    #[tokio::test]
    async fn creates_isolated_detached_worktrees_and_restores_same_path() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let template = dir.path().join("template");
        let root = dir.path().join("worktrees");
        tokio::fs::create_dir(&template).await?;
        tokio::fs::create_dir(&root).await?;
        let template = tokio::fs::canonicalize(template).await?;
        let root = tokio::fs::canonicalize(root).await?;
        let git_bin = PathBuf::from("git");
        git(&git_bin, &template, &["init".as_ref(), "-q".as_ref()]).await?;
        git(
            &git_bin,
            &template,
            &[
                "-c".as_ref(),
                "user.email=test@example.com".as_ref(),
                "-c".as_ref(),
                "user.name=Fixture".as_ref(),
                "commit".as_ref(),
                "--allow-empty".as_ref(),
                "-qm".as_ref(),
                "Empty review template".as_ref(),
            ],
        )
        .await?;
        let managed = GitWorktrees::new(git_bin, template, root, None).await?;
        let mut batch = BridgeBatch {
            id: "test".to_owned(),
            run_id: Uuid::new_v4().to_string(),
            repository_id: 1,
            commit: "a".repeat(40),
            checks: vec![Check::Code],
            model: None,
            input: "filtered evidence".to_owned(),
            deadline: None,
        };
        let first = managed.path(&batch)?;
        assert_eq!(managed.prepare(&first, false).await?, first);
        assert_eq!(managed.prepare(&first, true).await?, first);
        assert!(!first.join("AGENTS.md").exists());
        batch.repository_id += 1;
        let second = managed.path(&batch)?;
        assert_ne!(first, second);
        managed.prepare(&second, false).await?;
        managed.remove(&first).await?;
        assert!(!first.exists() && second.is_dir());
        managed.remove(&second).await?;

        let linked = dir.path().join("native-worktrees");
        tokio::fs::create_dir(&linked).await?;
        let linked = tokio::fs::canonicalize(&linked).await?;
        let workspace = managed.prepare_native(&second, &linked, false).await?;
        let actual = workspace.linked.join("fixture");
        let arg = git_path(&actual);
        // Simulate the CLI's native registration into the independent seed, then exercise cleanup.
        git(
            &managed.binary,
            &workspace.seed,
            &[
                "worktree".as_ref(),
                "add".as_ref(),
                "--detach".as_ref(),
                "--no-checkout".as_ref(),
                "--".as_ref(),
                arg.as_ref(),
                managed.commit.as_ref(),
            ],
        )
        .await?;
        assert_eq!(managed.native_linked_worktree(&workspace).await?, actual);
        let unexpected = actual.join("unexpected.txt");
        tokio::fs::write(&unexpected, "fixture").await?;
        assert!(managed.remove_native(&second, &linked).await.is_err());
        assert!(unexpected.is_file());
        tokio::fs::remove_file(unexpected).await?;
        managed.remove_native(&second, &linked).await?;
        assert!(!second.exists());
        Ok(())
    }
}
