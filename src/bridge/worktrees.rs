use std::{
    borrow::Cow,
    collections::{BTreeMap, BTreeSet},
    ffi::OsStr,
    io::{ErrorKind, Write},
    path::{Path, PathBuf},
    process::{Output, Stdio},
    sync::Arc,
    time::Duration,
};

use anyhow::{Context, Result, bail, ensure};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use sha2::{Digest, Sha256};
use tokio::{
    io::AsyncReadExt,
    process::Command,
    sync::{Mutex, OwnedMutexGuard},
    time::{sleep, timeout},
};
use uuid::Uuid;

use crate::contracts::BridgeBatch;

const PROJECT_PLAN: &str = "native-project-plan.json";
const PROJECT_CHECKOUT: &str = "native-project-checkout.json";
const PROJECT_CLAIM: &str = "native-project-claim.json";
const MAX_OWNERSHIP_BYTES: u64 = 1024 * 1024;

pub(super) struct GitWorktrees {
    binary: PathBuf,
    template: PathBuf,
    git_dir: PathBuf,
    root: PathBuf,
    commit: String,
    lock: Mutex<()>,
    projects: BTreeMap<u64, NativeProject>,
}

pub(super) struct NativeWorkspace {
    pub(super) root: PathBuf,
    pub(super) seed: PathBuf,
    pub(super) linked: PathBuf,
    project_plan: Option<ProjectPlan>,
    _project_guard: Option<OwnedMutexGuard<()>>,
}

struct NativeProject {
    source: PathBuf,
    common_dir: PathBuf,
    lock: Arc<Mutex<()>>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct ProjectPlan {
    repository_id: u64,
    source: PathBuf,
    commit: String,
    existing: BTreeSet<PathBuf>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct ClaimedWorktree {
    path: PathBuf,
    thread_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CodexOwner {
    version: u8,
    owner_thread_id: String,
}

impl GitWorktrees {
    pub(super) async fn set_native_projects(
        &mut self,
        projects: BTreeMap<u64, PathBuf>,
    ) -> Result<()> {
        let mut registered = BTreeMap::<u64, NativeProject>::new();
        for (id, path) in projects {
            ensure!(
                id > 0 && path.is_absolute(),
                "native project mappings require a repository ID and absolute path"
            );
            let source = tokio::fs::canonicalize(path)
                .await
                .context("resolve registered native project")?;
            ensure!(
                !overlap(&source, &self.root) && !overlap(&source, &self.template),
                "native project must be separate from the bridge scratch and template directories"
            );
            ensure!(
                !registered
                    .values()
                    .any(|project| overlap(&project.source, &source)),
                "native projects must have distinct repository roots"
            );
            let common_dir = self.primary_git_dir(&source).await?;
            registered.insert(
                id,
                NativeProject {
                    source,
                    common_dir,
                    lock: Arc::new(Mutex::new(())),
                },
            );
        }
        self.projects = registered;
        Ok(())
    }

    pub(super) async fn prepare_native(
        &self,
        path: &Path,
        linked: &Path,
        recovering: bool,
        batch: &BridgeBatch,
    ) -> Result<NativeWorkspace> {
        self.prepare_native_root(path, linked, recovering).await?;
        let current: Option<ProjectPlan> = read_record(&path.join(PROJECT_PLAN)).await?;
        let plan = if let Some(plan) = current {
            ensure!(
                plan.repository_id == batch.repository_id && plan.commit == batch.commit,
                "native project plan does not match the batch"
            );
            Some(plan)
        } else {
            None
        };
        if recovering && plan.is_none() && tokio::fs::try_exists(path.join("seed")).await? {
            return self.prepare_independent_seed(path, linked, true).await;
        }
        let Some(project) = self.projects.get(&batch.repository_id) else {
            ensure!(
                plan.is_none(),
                "a recoverable native project is no longer configured"
            );
            return self
                .prepare_independent_seed(path, linked, recovering)
                .await;
        };
        ensure!(
            !overlap(&project.source, linked),
            "project must be separate from Codex's native worktree root"
        );
        let guard = project.lock.clone().lock_owned().await;
        if let Some(saved) = &plan {
            ensure!(
                saved.source == project.source,
                "a recoverable batch has a different registered project"
            );
        }
        let plan = if recovering {
            plan.context("missing native project launch plan; keep the worktree for inspection")?
        } else {
            self.validate_project_launch(project, &batch.commit).await?;
            let plan = ProjectPlan {
                repository_id: batch.repository_id,
                source: project.source.clone(),
                commit: batch.commit.clone(),
                existing: self.registered_paths(&project.source).await?,
            };
            write_record(path, PROJECT_PLAN, &plan)?;
            plan
        };
        Ok(NativeWorkspace {
            root: path.to_owned(),
            seed: project.source.clone(),
            linked: linked.to_owned(),
            project_plan: Some(plan),
            _project_guard: Some(guard),
        })
    }

    async fn prepare_native_root(
        &self,
        path: &Path,
        linked: &Path,
        recovering: bool,
    ) -> Result<()> {
        self.verify_child(path)?;
        if !recovering && !tokio::fs::try_exists(path).await? {
            tokio::fs::create_dir(path).await?;
        }
        ensure!(
            tokio::fs::canonicalize(path).await? == path
                && tokio::fs::canonicalize(linked).await? == linked,
            "unexpected native workspace directory"
        );
        Ok(())
    }

    async fn prepare_independent_seed(
        &self,
        path: &Path,
        linked: &Path,
        recovering: bool,
    ) -> Result<NativeWorkspace> {
        let _guard = self.lock.lock().await;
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
        Ok(NativeWorkspace {
            root,
            seed,
            linked,
            project_plan: None,
            _project_guard: None,
        })
    }

    async fn primary_git_dir(&self, source: &Path) -> Result<PathBuf> {
        let top = git_text(
            &self.binary,
            source,
            &["rev-parse".as_ref(), "--show-toplevel".as_ref()],
        )
        .await?;
        let git_directory = source.join(".git");
        ensure!(
            tokio::fs::canonicalize(top).await? == source
                && tokio::fs::symlink_metadata(&git_directory)
                    .await?
                    .file_type()
                    .is_dir()
                && self.common_dir(source).await? == git_directory,
            "a native project requires its primary Git checkout at the configured root"
        );
        Ok(git_directory)
    }

    async fn common_dir(&self, source: &Path) -> Result<PathBuf> {
        let raw = git_text(
            &self.binary,
            source,
            &[
                "rev-parse".as_ref(),
                "--path-format=absolute".as_ref(),
                "--git-common-dir".as_ref(),
            ],
        )
        .await?;
        Ok(tokio::fs::canonicalize(raw).await?)
    }

    async fn validate_project_launch(&self, project: &NativeProject, commit: &str) -> Result<()> {
        ensure!(
            self.primary_git_dir(&project.source).await? == project.common_dir,
            "registered native Git directory changed"
        );
        let head = git_text(
            &self.binary,
            &project.source,
            &["rev-parse".as_ref(), "--verify".as_ref(), "HEAD".as_ref()],
        )
        .await?;
        ensure!(
            head == commit,
            "registered native project HEAD does not match the review's pinned commit"
        );
        self.validate_project_config(&project.source).await?;
        for filename in ["AGENTS.md", "AGENTS.override.md", ".codex", ".agents"] {
            match tokio::fs::symlink_metadata(project.source.join(filename)).await {
                Err(error) if error.kind() == ErrorKind::NotFound => {}
                Ok(_) => bail!(
                    "native project contains an automatically loaded instruction or configuration file"
                ),
                Err(error) => {
                    return Err(error)
                        .context("inspect native project for instruction and configuration files");
                }
            }
        }
        let paths = git(
            &self.binary,
            &project.source,
            &[
                "ls-tree".as_ref(),
                "-r".as_ref(),
                "-z".as_ref(),
                "--name-only".as_ref(),
                commit.as_ref(),
            ],
        )
        .await?;
        let paths =
            String::from_utf8(paths.stdout).context("native project has non-UTF-8 paths")?;
        ensure!(
            !paths
                .split('\0')
                .flat_map(|path| path.split('/'))
                .any(forbidden_instructions),
            "native project's pinned Git tree contains an automatically loaded instruction or configuration file"
        );
        Ok(())
    }

    async fn validate_project_config(&self, source: &Path) -> Result<()> {
        // Checkout and status may execute configured filters. Inspect both local config layers without including other files.
        let extension = git_output(
            &self.binary,
            source,
            &[
                "config",
                "--local",
                "--no-includes",
                "--type=bool",
                "--get",
                "extensions.worktreeConfig",
            ]
            .map(OsStr::new),
        )
        .await?;
        ensure!(
            extension.status.success() || extension.status.code() == Some(1),
            "native project has invalid Git worktree configuration"
        );
        let per_worktree =
            extension.status.success() && std::str::from_utf8(&extension.stdout)?.trim() == "true";
        for scope in std::iter::once("--local").chain(per_worktree.then_some("--worktree")) {
            let config = git_output(
                &self.binary,
                source,
                &[
                    "config".as_ref(),
                    scope.as_ref(),
                    "--no-includes".as_ref(),
                    "--name-only".as_ref(),
                    "--get-regexp".as_ref(),
                    r"^(filter|include|includeif)\.".as_ref(),
                ],
            )
            .await?;
            ensure!(
                config.status.code() == Some(1) && config.stdout.is_empty(),
                "native project has local Git filters or includes"
            );
            let recurse = git_output(
                &self.binary,
                source,
                &[
                    "config".as_ref(),
                    scope.as_ref(),
                    "--no-includes".as_ref(),
                    "--type=bool".as_ref(),
                    "--get".as_ref(),
                    "submodule.recurse".as_ref(),
                ],
            )
            .await?;
            ensure!(
                recurse.status.code() == Some(1)
                    || (recurse.status.success()
                        && std::str::from_utf8(&recurse.stdout)?.trim() == "false"),
                "native project has automatic Git submodule recursion"
            );
        }
        Ok(())
    }

    async fn registered_paths(&self, source: &Path) -> Result<BTreeSet<PathBuf>> {
        let data = git(
            &self.binary,
            source,
            &[
                "worktree".as_ref(),
                "list".as_ref(),
                "--porcelain".as_ref(),
                "-z".as_ref(),
            ],
        )
        .await?;
        let mut paths = BTreeSet::new();
        for path in String::from_utf8(data.stdout)?
            .split('\0')
            .filter_map(|field| field.strip_prefix("worktree "))
        {
            let path = PathBuf::from(path);
            // Retain the literal name of stale registrations too, so a later recreation cannot be claimed accidentally.
            paths.insert(path.clone());
            if let Ok(resolved) = tokio::fs::canonicalize(path).await {
                paths.insert(resolved);
            }
        }
        ensure!(
            !paths.is_empty(),
            "could not read the native project's worktree registrations"
        );
        Ok(paths)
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

    pub(super) async fn wait_native_checkout(&self, workspace: &NativeWorkspace) -> Result<()> {
        let Some(plan) = &workspace.project_plan else {
            return Ok(());
        };
        let project = self.planned_project(plan)?;
        timeout(Duration::from_secs(20), async {
            loop {
                let candidates = self.new_project_checkouts(workspace, plan).await?;
                ensure!(
                    candidates.len() <= 1,
                    "multiple new native project worktrees appeared before prompt delivery"
                );
                if let Some(candidate) = candidates.first()
                    && tokio::fs::try_exists(candidate.join(".git")).await?
                {
                    ensure!(
                        self.owner_for_candidate(project, candidate)
                            .await?
                            .is_none(),
                        "native project checkout is already owned by a thread"
                    );
                    self.verify_project_checkout(plan, candidate).await?;
                    write_record(&workspace.root, PROJECT_CHECKOUT, candidate)?;
                    return Ok(());
                }
                sleep(Duration::from_millis(100)).await;
            }
        })
        .await
        .context("timed out waiting for the pinned native worktree before prompt delivery")?
    }

    async fn new_project_checkouts(
        &self,
        workspace: &NativeWorkspace,
        plan: &ProjectPlan,
    ) -> Result<Vec<PathBuf>> {
        let registered = self.registered_paths(&plan.source).await?;
        let mut candidates = Vec::new();
        for candidate in registered {
            if !plan.existing.contains(&candidate)
                && managed_project_checkout(&workspace.linked, &plan.source, &candidate)
                && tokio::fs::try_exists(&candidate).await?
            {
                candidates.push(candidate);
            }
        }
        Ok(candidates)
    }

    pub(super) async fn claim_native_worktree(
        &self,
        workspace: &NativeWorkspace,
        thread_id: &str,
    ) -> Result<PathBuf> {
        let Some(plan) = &workspace.project_plan else {
            return self.native_linked_worktree(workspace).await;
        };
        ensure!(
            Uuid::parse_str(thread_id).is_ok(),
            "native session returned an invalid worktree owner ID"
        );
        let project = self.planned_project(plan)?;
        let path: PathBuf = read_record(&workspace.root.join(PROJECT_CHECKOUT))
            .await?
            .context("native session worktree was not verified before prompt delivery")?;
        let candidates = self.new_project_checkouts(workspace, plan).await?;
        ensure!(
            candidates.len() == 1 && candidates[0] == path,
            "native session worktree identity changed after prompt delivery"
        );
        let owner = self.owner_for_candidate(project, &path).await?;
        ensure!(
            owner.as_deref() == Some(thread_id),
            "native session did not register an owned worktree for this batch"
        );
        self.verify_project_checkout(plan, &path).await?;
        write_record(
            &workspace.root,
            PROJECT_CLAIM,
            &ClaimedWorktree {
                path: path.clone(),
                thread_id: thread_id.to_owned(),
            },
        )?;
        Ok(path)
    }

    fn planned_project(&self, plan: &ProjectPlan) -> Result<&NativeProject> {
        self.projects
            .get(&plan.repository_id)
            .filter(|project| project.source == plan.source)
            .context("native worktree plan does not match a registered project")
    }

    async fn owner_for_candidate(
        &self,
        project: &NativeProject,
        worktree: &Path,
    ) -> Result<Option<String>> {
        ensure!(
            tokio::fs::canonicalize(worktree).await? == worktree
                && tokio::fs::symlink_metadata(worktree.join(".git"))
                    .await?
                    .file_type()
                    .is_file()
                && self.common_dir(worktree).await? == project.common_dir,
            "native worktree is not a regular linked checkout of the registered project"
        );
        let registration = git_text(
            &self.binary,
            worktree,
            &[
                "rev-parse".as_ref(),
                "--path-format=absolute".as_ref(),
                "--git-dir".as_ref(),
            ],
        )
        .await?;
        let registration = tokio::fs::canonicalize(registration).await?;
        ensure!(
            registration.parent() == Some(project.common_dir.join("worktrees").as_path()),
            "native worktree registration is outside the registered Git directory"
        );
        let owner: Option<CodexOwner> =
            read_record(&registration.join("codex-thread.json")).await?;
        if let Some(owner) = owner {
            ensure!(
                owner.version == 1 && !owner.owner_thread_id.is_empty(),
                "native worktree ownership metadata is invalid"
            );
            return Ok(Some(owner.owner_thread_id));
        }
        Ok(None)
    }

    async fn verify_project_checkout(&self, plan: &ProjectPlan, worktree: &Path) -> Result<()> {
        let head = git_text(
            &self.binary,
            worktree,
            &["rev-parse".as_ref(), "--verify".as_ref(), "HEAD".as_ref()],
        )
        .await?;
        let detached = git_output(
            &self.binary,
            worktree,
            &["symbolic-ref".as_ref(), "-q".as_ref(), "HEAD".as_ref()],
        )
        .await?;
        ensure!(
            head == plan.commit && detached.status.code() == Some(1),
            "native worktree is not detached at the review's pinned commit"
        );
        Ok(())
    }

    async fn native_linked_worktree(&self, workspace: &NativeWorkspace) -> Result<PathBuf> {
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
        self.prepare_native_root(path, linked, true).await?;
        if let Some(plan) = read_record::<ProjectPlan>(&path.join(PROJECT_PLAN)).await? {
            return self
                .remove_claimed_project_worktree(path, linked, &plan)
                .await;
        }
        let workspace = self.prepare_independent_seed(path, linked, true).await?;
        let _guard = self.lock.lock().await;
        let worktree = self.native_linked_worktree(&workspace).await?;
        self.remove_clean_linked(&workspace.seed, linked, &worktree)
            .await?;
        // The root has been verified to be a dedicated child and its linked checkout is already gone.
        tokio::fs::remove_dir_all(path).await?;
        Ok(())
    }

    async fn remove_claimed_project_worktree(
        &self,
        path: &Path,
        linked: &Path,
        plan: &ProjectPlan,
    ) -> Result<()> {
        let project = self.planned_project(plan)?;
        let _project_guard = project.lock.lock().await;
        let claim: ClaimedWorktree = read_record(&path.join(PROJECT_CLAIM)).await?.context(
            "native project worktree ownership was not confirmed; retain it for inspection",
        )?;
        ensure!(
            managed_project_checkout(linked, &project.source, &claim.path)
                && !plan.existing.contains(&claim.path),
            "native project worktree ownership does not match its launch plan"
        );
        ensure!(
            self.primary_git_dir(&project.source).await? == project.common_dir,
            "registered native Git directory changed"
        );
        self.validate_project_config(&project.source).await?;
        let registered = self.registered_paths(&project.source).await?;
        if registered.contains(&claim.path) {
            let owner = self.owner_for_candidate(project, &claim.path).await?;
            ensure!(
                owner.as_deref() == Some(claim.thread_id.as_str()),
                "native project worktree has a different owner"
            );
            self.verify_project_checkout(plan, &claim.path).await?;
            self.remove_clean_linked(&project.source, linked, &claim.path)
                .await?;
        } else {
            // A restart may occur after registration removal and before scratch cleanup.
            ensure!(
                !tokio::fs::try_exists(&claim.path).await?,
                "owned worktree is no longer registered; retain it for inspection"
            );
        }
        tokio::fs::remove_dir_all(path).await?;
        Ok(())
    }

    async fn remove_clean_linked(
        &self,
        source: &Path,
        linked: &Path,
        worktree: &Path,
    ) -> Result<()> {
        ensure!(
            self.is_clean(worktree).await?,
            "native worktree has changes and must be retained"
        );
        let argument = git_path(worktree);
        git(
            &self.binary,
            source,
            &[
                "worktree".as_ref(),
                "remove".as_ref(),
                "--".as_ref(),
                argument.as_ref(),
            ],
        )
        .await?;
        if let Some(bucket) = worktree.parent().filter(|parent| *parent != linked) {
            let _ = tokio::fs::remove_dir(bucket).await;
        }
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
            projects: BTreeMap::new(),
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

fn overlap(left: &Path, right: &Path) -> bool {
    left.starts_with(right) || right.starts_with(left)
}

fn forbidden_instructions(name: &str) -> bool {
    ["AGENTS.md", "AGENTS.override.md", ".codex", ".agents"]
        .iter()
        .any(|value| name.eq_ignore_ascii_case(value))
}

fn managed_project_checkout(root: &Path, source: &Path, worktree: &Path) -> bool {
    worktree.file_name() == source.file_name()
        && worktree.parent().and_then(Path::parent) == Some(root)
}

async fn read_record<T: DeserializeOwned>(path: &Path) -> Result<Option<T>> {
    let metadata = match tokio::fs::symlink_metadata(path).await {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error).context("inspect worktree ownership record"),
    };
    ensure!(
        metadata.file_type().is_file(),
        "worktree ownership record is not a regular file"
    );
    let mut data = Vec::new();
    tokio::fs::File::open(path)
        .await?
        .take(MAX_OWNERSHIP_BYTES + 1)
        .read_to_end(&mut data)
        .await?;
    ensure!(
        data.len() as u64 <= MAX_OWNERSHIP_BYTES,
        "worktree ownership record exceeds its limit"
    );
    Ok(Some(
        serde_json::from_slice(&data).context("decode worktree ownership record")?,
    ))
}

fn write_record(root: &Path, name: &str, record: &impl Serialize) -> Result<()> {
    let data = serde_json::to_vec(record)?;
    ensure!(
        data.len() as u64 <= MAX_OWNERSHIP_BYTES,
        "worktree ownership record exceeds its limit"
    );
    let mut staged = tempfile::NamedTempFile::new_in(root)?;
    staged.write_all(&data)?;
    staged.as_file().sync_all()?;
    staged.persist(root.join(name))?;
    #[cfg(unix)]
    std::fs::File::open(root)?.sync_all()?;
    Ok(())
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
        .env("GIT_OPTIONAL_LOCKS", "0")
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
        let workspace = managed
            .prepare_native(&second, &linked, false, &batch)
            .await?;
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

    #[tokio::test]
    async fn claims_only_new_pinned_project_worktree_and_preserves_primary_index() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let template = temp.path().join("template");
        let scratch = temp.path().join("scratch");
        let source = temp.path().join("project");
        let linked = temp.path().join("codex-worktrees");
        for directory in [&template, &scratch, &source, &linked] {
            tokio::fs::create_dir(directory).await?;
        }
        let template = tokio::fs::canonicalize(template).await?;
        let scratch = tokio::fs::canonicalize(scratch).await?;
        let source = tokio::fs::canonicalize(source).await?;
        let linked = tokio::fs::canonicalize(linked).await?;
        let binary = PathBuf::from("git");
        for repository in [&template, &source] {
            git(&binary, repository, &["init", "-q"].map(OsStr::new)).await?;
            git(
                &binary,
                repository,
                &["config", "user.email", "test@example.com"].map(OsStr::new),
            )
            .await?;
            git(
                &binary,
                repository,
                &["config", "user.name", "Fixture"].map(OsStr::new),
            )
            .await?;
            git(
                &binary,
                repository,
                &["commit", "--allow-empty", "-qm", "Initial commit"].map(OsStr::new),
            )
            .await?;
        }
        tokio::fs::write(source.join("tracked.txt"), b"tracked fixture").await?;
        git(&binary, &source, &["add", "tracked.txt"].map(OsStr::new)).await?;
        git(
            &binary,
            &source,
            &["commit", "-qm", "Tracked project content"].map(OsStr::new),
        )
        .await?;
        let commit = git_text(&binary, &source, &["rev-parse", "HEAD"].map(OsStr::new)).await?;
        let old = linked.join("existing").join("project");
        let old_git = git_path(&old);
        git(
            &binary,
            &source,
            &[
                "worktree".as_ref(),
                "add".as_ref(),
                "--detach".as_ref(),
                "--".as_ref(),
                old_git.as_ref(),
                commit.as_ref(),
            ],
        )
        .await?;

        let mut manager = GitWorktrees::new(binary.clone(), template, scratch, None).await?;
        manager
            .set_native_projects(BTreeMap::from([(42, source.clone())]))
            .await?;
        let mut batch = BridgeBatch {
            id: "mapped".into(),
            run_id: Uuid::new_v4().to_string(),
            repository_id: 42,
            commit: "a".repeat(40),
            checks: vec![Check::Code],
            model: None,
            input: "fixture".into(),
            deadline: None,
        };
        let run = manager.path(&batch)?;
        assert!(
            manager
                .prepare_native(&run, &linked, false, &batch)
                .await
                .is_err()
        );
        batch.commit = commit.clone();
        tokio::fs::write(source.join("AGENTS.md"), "fixture").await?;
        assert!(
            manager
                .prepare_native(&run, &linked, false, &batch)
                .await
                .is_err()
        );
        tokio::fs::remove_file(source.join("AGENTS.md")).await?;
        git(
            &binary,
            &source,
            &["config", "filter.example.smudge", "fixture"].map(OsStr::new),
        )
        .await?;
        assert!(
            manager
                .prepare_native(&run, &linked, false, &batch)
                .await
                .is_err()
        );
        git(
            &binary,
            &source,
            &["config", "--remove-section", "filter.example"].map(OsStr::new),
        )
        .await?;

        tokio::fs::write(source.join("tracked.txt"), b"unstaged primary edit").await?;
        let index_before = tokio::fs::read(source.join(".git/index")).await?;
        let workspace = manager.prepare_native(&run, &linked, false, &batch).await?;
        assert_eq!(workspace.seed, source);
        let candidate = linked.join("new").join("project");
        let candidate_arg = git_path(&candidate);
        git(
            &binary,
            &source,
            &[
                "worktree".as_ref(),
                "add".as_ref(),
                "--detach".as_ref(),
                "--".as_ref(),
                candidate_arg.as_ref(),
                commit.as_ref(),
            ],
        )
        .await?;
        manager.wait_native_checkout(&workspace).await?;
        assert_eq!(
            tokio::fs::read(candidate.join("tracked.txt")).await?,
            b"tracked fixture"
        );
        let thread_id = Uuid::new_v4().to_string();
        assert!(
            manager
                .claim_native_worktree(&workspace, &thread_id)
                .await
                .is_err()
        );
        let owner_file = git_text(
            &binary,
            &candidate,
            &[
                "rev-parse",
                "--path-format=absolute",
                "--git-path",
                "codex-thread.json",
            ]
            .map(OsStr::new),
        )
        .await?;
        tokio::fs::write(
            owner_file,
            serde_json::to_vec(&serde_json::json!({"version":1,"ownerThreadId":thread_id}))?,
        )
        .await?;
        assert_eq!(
            manager
                .claim_native_worktree(&workspace, &thread_id)
                .await?,
            candidate
        );
        drop(workspace);
        assert_eq!(
            tokio::fs::read(source.join(".git/index")).await?,
            index_before
        );
        assert_eq!(
            tokio::fs::read(source.join("tracked.txt")).await?,
            b"unstaged primary edit"
        );
        git(
            &binary,
            &source,
            &["commit", "--allow-empty", "-qm", "Move primary HEAD"].map(OsStr::new),
        )
        .await?;
        let resumed = manager.prepare_native(&run, &linked, true, &batch).await?;
        assert_eq!(resumed.seed, source);
        drop(resumed);
        manager.remove_native(&run, &linked).await?;
        assert!(!run.exists() && !candidate.exists() && old.exists());
        assert_eq!(
            tokio::fs::read(source.join("tracked.txt")).await?,
            b"unstaged primary edit"
        );
        Ok(())
    }
}
