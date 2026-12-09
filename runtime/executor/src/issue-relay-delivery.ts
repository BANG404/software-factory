import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { eligible, isHumanBlocker, pages, readIssue, RepositoryMutex, sameIdentity, sameRepository, validateResult } from './issue-relay-core.ts';
import type { Api, Config, Issue, Job, Provider, Runner, Store } from './issue-relay-core.ts';
import { integrateTask } from './issue-relay-integration.ts';
import { hydrateThread, hydrateWorkspace, prepareNativeDispatch, runNative } from './issue-relay-native.ts';
import { publishNotice, publishProgressNotice } from './issue-relay-conversation.ts';
import { assertPublicCopy, assertPublicResult } from './issue-relay-policy.ts';
import { assertValidation, changedScope } from './issue-relay-validation.ts';
import { changedLines, coverageDiffArgs } from './issue-relay-diff-coverage.ts';
import { publishEvidence } from './issue-relay-publication.ts';
import { attachGitHubEvidence } from './issue-relay-github-attachments.ts';
import { disableAutoMergeBeforePush } from './issue-relay-github-merge.ts';
import { assertLinkedWorktree, withIssueResultFile, workspaceSnapshot } from './issue-relay-workspace.ts';
import { completeIssue, markGitHubIssueActive } from './issue-relay-issue-state.ts';
import { withDeliveryCommand } from './issue-relay-session-delivery.ts';
import type { AskDeliveryAgent } from './issue-relay-session-delivery.ts';

const gate = fileURLToPath(new URL('./check-upstream-pr.mjs', import.meta.url));
const repositoryMutex = new RepositoryMutex();

export function remoteRepository(url: string, provider: Provider = 'gitee') {
  const match = /^(?:git@([a-z.]+):|(?:https:\/\/|ssh:\/\/git@)([a-z.]+)\/)([\w.-]+\/[\w.-]+?)(?:\.git)?$/i.exec(url.trim());
  if ((match?.[1] ?? match?.[2])?.toLowerCase() === `${provider}.com`) return match?.[3];
}

export async function verifyRepository(config: Config, runner: Runner, signal?: AbortSignal) {
  for (const [remote, expected] of [[config.upstreamRemote, config.upstream], [config.forkRemote, config.fork]]) {
    for (const mode of [[], ['--push']]) {
      const url = await runner('git', ['remote', 'get-url', ...mode, '--all', remote], { cwd: config.repositoryPath, signal });
      const urls = url.trim().split('\n');
      if (urls.length !== 1 || !sameIdentity(config, remoteRepository(urls[0], config.provider), expected)) throw new Error(`Unexpected repository for ${remote}`);
    }
  }
}

export async function processJob(config: Config, store: Store, job: Job, api: Api, runner: Runner, signal: AbortSignal,
  onCapacityChange?: () => void): Promise<void> {
  let commandSignal = signal;
  const git = (...args: string[]) => runner('git', args, { cwd: config.repositoryPath, signal: commandSignal });
  const workGit = (...args: string[]) => runner('git', args, { cwd: job.worktree, signal: commandSignal });
  const phase = (name: string) => store.update(job, { phase: name });
  const github = config.provider === 'github';
  const upstreamBranches = github && sameRepository(config);
  const round = job.round ?? 1;
  const expectedBranch = `codex/issue-relay-${job.number}${round > 1 ? `-followup-${round}` : ''}`;
  if (upstreamBranches && (!/^[1-9]\d*$/.test(job.number) || job.branch !== expectedBranch)) {
    throw new Error('Invalid GitHub task branch');
  }
  const authorize = async (reconcileCompletion = false) => {
    const issue = await readIssue(api, config, job.number);
    const state = issue.state === 'closed' && (job.issueCompletionVerified || job.issueCompletionPending) ? 'open' : issue.state;
    if (issue.id !== job.id || issue.number !== job.number || !reconcileCompletion && !eligible({ ...issue, state }, config)) {
      throw new Error('Issue closed, label removed, or identity changed');
    }
    if (issue.user?.login && job.reporter !== issue.user.login) store.update(job, { reporter: issue.user.login });
    return issue;
  };
  const logDirectory = path.join(config.stateDirectory, 'jobs', job.number.toLowerCase());
  fs.mkdirSync(logDirectory, { recursive: true, mode: 0o700 });
  await verifyRepository(config, runner, signal);
  let issue = await authorize(Boolean(job.issueCompletionPending));
  if (!job.issueCompletionPending) issue = await markGitHubIssueActive(config, job, issue, api, signal);
  if (!github && job.issueProgressState?.round !== round) store.update(job, { issueProgressState: { round, status: 'pending' } });
  if (job.result) { validateResult(job.result); assertPublicResult(job.result); }
  const validate = async () => {
    const originalHead = (await workGit('rev-parse', 'HEAD')).trim();
    await workGit('add', '--all', '--', '.');
    const tree = (await workGit('write-tree')).trim();
    const files = (await workGit('diff', '--cached', '--name-only', '-z', job.baseSha!)).split('\0').filter(Boolean);
    const changes = changedLines(await workGit(...coverageDiffArgs, job.baseSha!, tree));
    if (job.result!.artifacts?.length) {
      const ignored = new Set((await runner('git', ['check-ignore', '--stdin', '-z'], { cwd: job.worktree, signal: commandSignal,
        input: job.result!.artifacts.map(artifact => artifact.path).join('\0') + '\0', allowedExitCodes: [1] })).split('\0'));
      if (job.result!.artifacts.some(artifact => !ignored.has(artifact.path))) throw new Error('Validation artifacts must be Git-ignored');
    }
    if (files.some(file => /(^|\/)AGENTS\.md$|^(docs|scripts)\/personal\/|(^|\/)\.env(?:\.|$)|\.(?:pem|key|p12|pfx|sqlite|sqlite3|dump)$/.test(file))) {
      throw new Error('Private/personal paths found in task changes');
    }
    assertValidation(job.result!, files, job.worktree, changes, config);
    if (!job.commit && tree !== (await workGit('rev-parse', 'HEAD^{tree}')).trim()) {
      await publishProgressNotice(config, store, job, api, `${round}-candidate-${tree}`,
        `Agent 已完成本地修复，接下来复跑相关检查并准备 PR。\n\n${job.result!.title.trim()}`, commandSignal);
    }
    for (const test of job.result!.tests) {
      await runner(test.command, test.args, { cwd: job.worktree, signal: commandSignal, timeoutMs: 30 * 60_000,
        log: path.join(logDirectory, `tests-${job.attempts}.log`) });
    }
    await workGit('add', '--all', '--', '.');
    if ((await workGit('write-tree')).trim() !== tree || (await workGit('rev-parse', 'HEAD')).trim() !== originalHead) {
      throw new Error('Regression checks changed the source tree or history; revalidate the final changes');
    }
    assertValidation(job.result!, files, job.worktree, changes, config);
    return tree;
  };
  hydrateThread(config, store, job);
  // An existing round may have persisted its thread before its worktree receipt.
  // A new round starts at a fresh upstream baseline and keeps the old thread ID.
  if (job.baseSha && !job.worktree && !job.previousPrs?.length) await hydrateWorkspace(config, store, job, runner, signal);
  phase('prepare');
  await repositoryMutex.run(async () => {
    if (config.nativeWorktree && !job.worktree) {
      if (config.kubernetesExecution) throw new Error('Kubernetes worker requires a prepared native worktree binding');
      await prepareNativeDispatch(config, store, job, api, runner, signal);
    }
    if (!job.baseSha) {
      await git('fetch', '--no-tags', config.upstreamRemote, config.baseBranch);
      const baseSha = (await git('rev-parse', `${config.upstreamRemote}/${config.baseBranch}`)).trim();
      if ((await git('branch', '--list', job.branch)).trim()) throw new Error('Task branch already exists without a recorded baseline');
      store.update(job, { baseSha });
    }
    if (!job.worktree && (await git('status', '--porcelain')).trim()) throw new Error('Keep the source checkout clean before native worktree creation');
    if (!job.worktree) {
      const parent = path.join(config.stateDirectory, 'worktrees');
      fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
      const worktree = path.join(fs.realpathSync(parent), `${job.number.toLowerCase()}-${job.id}${job.round && job.round > 1 ? `-${job.round}` : ''}`);
      if (fs.existsSync(worktree)) {
        await assertLinkedWorktree(config.repositoryPath, worktree, runner, signal);
        if ((await runner('git', ['rev-parse', 'HEAD'], { cwd: worktree, signal })).trim() !== job.baseSha) {
          throw new Error('Existing Issue worktree does not match its registered base');
        }
      } else await git('worktree', 'add', '--detach', worktree, job.baseSha!);
      store.update(job, { worktree });
    }
  }, signal);
  if (job.worktree === fs.realpathSync(config.repositoryPath)
    || Object.values(store.state.jobs).some(other => other.id !== job.id && (other.worktree === job.worktree || other.integration?.worktree === job.worktree))) {
    throw new Error('Recorded Issue worktree is missing or belongs to another task');
  }
  await assertLinkedWorktree(config.repositoryPath, job.worktree, runner, signal);

  phase('agent');
  const baseline = await workspaceSnapshot(job.worktree, runner, signal);
  if (baseline.head !== (job.commit ?? job.agentBaseSha ?? job.baseSha)) throw new Error('Issue worktree HEAD differs from its recorded baseline');
  if (!job.commit) store.update(job, { answerBaseline: baseline });
  try {
    const result = await withIssueResultFile(job.worktree, resultFile => withDeliveryCommand(signal, async (ask, signal) => {
      store.update(job, { sessionDelivering: true });
      commandSignal = signal;
      if (job.issueCompletionPending) {
        phase('confirming-issue-completion');
        await completeIssue(config, store, job, api, signal);
        return job.pr;
      }
      if (!job.commit) {
        const candidate = resultFile.readResult();
        validateResult(candidate);
        assertPublicResult(candidate);
        if (candidate.worktreePath !== job.worktree || candidate.status === 'blocked') {
          throw new Error('Delivery requires a ready repair or text reply from this Issue worktree');
        }
        if ((await workGit('rev-parse', 'HEAD')).trim() !== baseline.head) throw new Error('Agent changed worktree history');
        store.update(job, { result: candidate });
      }
      issue = await authorize();
      await deliver(ask, signal);
      return job.pr;
    }, async (command, failure) => {
      try {
        const result = await runNative(config, store, job, signal, resultFile, command, onCapacityChange);
        if (job.status !== 'done' && result.status !== 'blocked' && failure()) throw failure();
        return result;
      } catch (error) {
        if (job.status !== 'done') throw failure() ?? error;
      }
    }));
    if (job.status === 'done') return;
    if (result?.status === 'blocked') {
      const error = new Error(result.reason || result.blocker?.missing || 'Issue Agent reported an unresolved blocker');
      if (!isHumanBlocker(result.blocker) && result.reason.trim()) {
        await authorize();
        const reason = result.reason.trim();
        const fingerprint = createHash('sha256').update(reason).digest('hex').slice(0, 16);
        await publishProgressNotice(config, store, job, api, `${round}-blocked-${fingerprint}`, `本轮修复遇到阻塞。\n\n${reason}`, signal);
      }
      throw Object.assign(error, { name: 'NeedsIssueInput', blocker: result.blocker });
    }
    throw new Error('The Issue session ended before completing delivery; run the delivery command and handle its response');
  } finally {
    if (job.sessionDelivering) store.update(job, { sessionDelivering: undefined });
  }

  async function deliver(ask: AskDeliveryAgent, signal: AbortSignal) {
    if (!job.commit) {
      if (!job.result) throw new Error('Missing ready delivery result');
      if (job.result!.status === 'answered') {
        const snapshot = await workspaceSnapshot(job.worktree, runner, signal);
        if (snapshot.head !== (job.agentBaseSha ?? job.baseSha) || !job.result!.body.trim()
          || (job.answerBaseline ? JSON.stringify(snapshot) !== JSON.stringify(job.answerBaseline) : snapshot.dirty)) throw new Error('Text-only answer changed code or omitted its reply');
        const key = job.answerKey ?? `answer-${job.attempts}`;
        store.update(job, { answerKey: key, phase: 'replying' });
        await publishNotice(config, store, job, api, key, job.result!.body);
        if (github && config.githubIssueLifecycle && job.result!.liveVerification === 'passed') {
          store.update(job, { phase: 'confirming-issue-completion', issueCompletionPending: key, liveVerificationPending: undefined });
          await completeIssue(config, store, job, api, signal);
          return;
        }
        if (github && job.result!.liveVerification === 'pending') store.update(job, { liveVerificationPending: true });
        store.update(job, { status: 'done', phase: 'answered', commit: job.previousCommit, error: undefined });
        return;
      }
      phase('validate');
      if ((await workGit('rev-parse', 'HEAD')).trim() !== (job.agentBaseSha ?? job.baseSha)) throw new Error('Agent changed commit history; inspect manually');
      const validatedTree = await validate();
      await authorize();
      await workGit('add', '--all', '--', '.');
      await workGit('diff', '--cached', '--check');
      const staged = (await workGit('diff', '--cached', '--name-only', '-z')).split('\0').filter(Boolean);
      if (!staged.length && !job.previousCommit || staged.length >= 300) throw new Error('Expected 1–299 changed files, or an existing fix to continue');
      // Inspect the prospective tree before creating a commit, including added-then-deleted private paths later via the full gate.
      if (staged.some(file => /(^|\/)AGENTS\.md$|^(docs|scripts)\/personal\/|(^|\/)\.env(?:\.|$)|\.(?:pem|key|p12|pfx|sqlite|sqlite3|dump)$/.test(file))) {
        throw new Error('Private/personal paths found in task changes');
      }
      if (!staged.length) store.update(job, { commit: job.previousCommit });
      else {
        const currentBranch = (await workGit('branch', '--show-current')).trim();
        if (currentBranch && currentBranch !== job.branch) throw new Error('Unexpected native worktree branch');
        if (!currentBranch) await workGit('switch', '-c', job.branch);
        store.update(job, { phase: 'commit', commitIntent: { parent: (await workGit('rev-parse', 'HEAD')).trim(), tree: validatedTree } });
        await workGit('commit', '-m', job.result!.title);
        store.update(job, { commit: (await workGit('rev-parse', 'HEAD')).trim(), integration: undefined, commitIntent: undefined });
      }
      store.update(job, { validationReceipt: { commit: job.commit!, tree: validatedTree, validatedAt: new Date().toISOString(),
        verification: job.result!.verification!, artifacts: job.result!.artifacts!, tests: job.result!.tests } });
    }
    const receipt = job.validationReceipt;
    if (!receipt || receipt.commit !== job.commit || receipt.tree !== (await workGit('rev-parse', 'HEAD^{tree}')).trim()
      || JSON.stringify(receipt.tests) !== JSON.stringify(job.result!.tests)
      || JSON.stringify(receipt.verification) !== JSON.stringify(job.result!.verification)
      || JSON.stringify(receipt.artifacts) !== JSON.stringify(job.result!.artifacts)) {
      phase('validate');
      const tree = await validate();
      store.update(job, { validationReceipt: { commit: job.commit!, tree, validatedAt: new Date().toISOString(),
        verification: job.result!.verification!, artifacts: job.result!.artifacts!, tests: job.result!.tests } });
    }
    if ((await workGit('branch', '--show-current')).trim() !== job.branch
      || (await workGit('rev-parse', 'HEAD')).trim() !== job.commit || (await workGit('status', '--porcelain')).trim()) {
      throw new Error('Task worktree changed after validation');
    }
    await runner(process.execPath, [gate, job.baseSha!, job.branch], { cwd: config.repositoryPath, signal });
    const files = (await git('diff', '--name-only', '-z', `${job.baseSha}...${job.commit}`)).split('\0').filter(Boolean).sort();
    if (!files.length || files.length >= 300) throw new Error('Cannot verify PR file set');
    await authorize();
    phase('push');
    const remoteHead = (await git('ls-remote', '--heads', config.forkRemote, `refs/heads/${job.branch}`)).trim().split(/\s/)[0];
    if (remoteHead && remoteHead !== job.commit) {
      if (remoteHead !== (job.remoteBaseSha ?? job.previousCommit) || (await git('merge-base', remoteHead, job.commit!)).trim() !== remoteHead) {
        throw new Error('Remote task branch has an unowned change; refusing overwrite');
      }
      if (config.githubAutoMerge || job.githubMerge?.status === 'enabled') await disableAutoMergeBeforePush(config, job, api, remoteHead, signal);
    }
    if (remoteHead !== job.commit) await git('push', config.forkRemote, `${job.commit}:refs/heads/${job.branch}`);
    const pushed = (await git('ls-remote', '--heads', config.forkRemote, `refs/heads/${job.branch}`)).trim().split(/\s/)[0];
    if (pushed !== job.commit) throw new Error('Task push verification failed');
    store.update(job, { remoteBaseSha: pushed,
      ...(job.prCi && job.prCi.headSha !== pushed ? { prCi: undefined } : {}),
      ...(job.githubMerge && job.githubMerge.headSha !== pushed ? { githubMerge: undefined } : {}) });

    if (!upstreamBranches) await integrateTask(config, store, job, runner, signal, ask);

    phase('pr');
    assertPublicCopy(job.result!.title);
    assertPublicCopy(job.result!.body);
    const [forkOwner, forkName] = config.fork.split('/');
    const headFilter = github ? `&head=${encodeURIComponent(`${forkOwner}:${job.branch}`)}` : '';
    const pulls = await pages<any>(api, `/repos/${config.upstream}/pulls?state=all&base=${config.baseBranch}${headFilter}`);
    const matchesTarget = (pr: any) => pr.head?.ref === job.branch && sameIdentity(config, pr.head?.repo?.full_name, config.fork)
      && pr.base?.ref === config.baseBranch && sameIdentity(config, pr.base?.repo?.full_name, config.upstream);
    const matches = pulls.filter(matchesTarget);
    if (matches.length > 1) throw new Error('Multiple matching PRs; inspect manually');
    let pr = matches[0];
    const prBody = `${job.result!.body.trim()}\n\n关联问题 #${issue.number}\n${issue.html_url}`;
    const copy = { title: job.result!.title, body: prBody };
    if (!pr) {
      // A failed POST is uncertain. The job stops; explicit retry first queries authoritative PR state.
      const source = github
        ? upstreamBranches ? { head: job.branch } : { head: `${forkOwner}:${job.branch}`, head_repo: forkName }
        : { head: `${config.fork}:${job.branch}`, close_related_issue: false, prune_source_branch: true };
      pr = await api(`/repos/${config.upstream}/pulls`, 'POST', { ...copy, ...source, base: config.baseBranch });
    } else if (job.previousCommit && job.previousCommit !== job.commit && pr.state === 'open'
      && (!config.githubPrAttachments || job.githubPrCopyHead !== job.commit)) {
      await api(`/repos/${config.upstream}/pulls/${pr.number}`, 'PATCH', github ? copy : { ...copy, close_related_issue: false });
    }
    const endpoint = `/repos/${config.upstream}/pulls/${pr.number}`;
    pr = await api(endpoint);
    const merged = pr.state === 'merged' || github && pr.merged === true;
    if (pr.head?.sha !== job.commit || !matchesTarget(pr) || pr.state !== 'open' && !merged) {
      throw new Error('PR head/base/state verification failed');
    }
    const remoteFiles = github ? await pages<{ filename: string }>(api, `${endpoint}/files`) : await api<any[]>(`${endpoint}/files`);
    if (!Array.isArray(remoteFiles) || JSON.stringify(remoteFiles.map(file => file.filename).sort()) !== JSON.stringify(files)) {
      throw new Error('Remote PR file set differs from verified changes');
    }
    const url = github ? `https://github.com/${config.upstream}/pull/${pr.number}` : `https://gitee.com/${config.upstream}/pulls/${pr.number}`;
    const prLink = `[PR #${pr.number}](${url})`;
    const prState = merged ? '已合并' : '待上游合并';
    store.update(job, { pr: url, ...(config.githubPrAttachments ? { githubPrCopyHead: job.commit } : {}) });
    if (config.evidenceRepository && changedScope(files, config).frontend && (job.publication?.sourceCommit !== job.commit || !job.publication?.verifiedAt)) {
      await authorize();
      await publishProgressNotice(config, store, job, api, `pr-${job.commit}`,
        `已核验 ${prLink}（${prState}）。前端截图或交互录制仍待发布和验证。`, signal);
    }
    if (config.githubPrAttachments) {
      if (!merged && changedScope(files, config).frontend) {
        await authorize();
        phase('attaching-evidence');
        await attachGitHubEvidence(config, store, job, api, runner, signal, pr.number);
      }
    } else await publishEvidence(config, store, job, api, runner, signal, files, pr.number, ask);

    await authorize();
    signal.throwIfAborted();
    phase('comment');
    const linkedIssues = github ? [] : await pages<Pick<Issue, 'id' | 'number'>>(api, `${endpoint}/issues`).catch(error => {
      signal.throwIfAborted();
      console.warn(`Issue #${job.number} link to PR #${pr.number} unconfirmed: ${String(error)}`);
      return [];
    });
    const linked = linkedIssues.some(link => link.id === job.id && link.number === job.number);
    const followup = job.previousCommit === job.commit ? job.messages?.findLast(message => message.status === 'delivered') : undefined;
    const key = followup ? `continued-${followup.id}-${followup.version ?? 'initial'}` : job.commit!;
    const body = job.result!.body.trim();
    const reply = [body, body.includes(url) ? `PR ${prState}。` : `${prLink}（${prState}）`,
      github || linked ? '' : 'Gitee 的关联列表暂未确认，请使用本评论中的 PR 链接。'].filter(Boolean).join('\n\n');
    await publishNotice(config, store, job, api, key, reply);
    signal.throwIfAborted();
    if (github && job.result!.liveVerification === 'pending') store.update(job, { liveVerificationPending: true });
    if (config.githubIssueLifecycle || job.liveVerificationPending
      || (job.issueCompletionPolicy?.onVerifiedDelivery ?? config.onVerifiedDelivery) !== 'mark-completed') {
      store.update(job, { status: 'done', phase: 'complete', error: undefined });
      return;
    }
    store.update(job, { phase: 'confirming-issue-completion', issueCompletionPending: key });
    await completeIssue(config, store, job, api, signal);
  }
}
