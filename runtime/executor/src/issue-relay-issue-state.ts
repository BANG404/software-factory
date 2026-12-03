import { deliveryLogin, eligible, pages, providerName, readIssue, RepositoryMutex, sameIdentity } from './issue-relay-core.ts';
import type { Api, Config, Issue, Job, Store } from './issue-relay-core.ts';

const issueStateLocks = new WeakMap<Job, RepositoryMutex>();

export function issueStateLock(job: Job) {
  let lock = issueStateLocks.get(job);
  if (!lock) { lock = new RepositoryMutex(); issueStateLocks.set(job, lock); }
  return lock;
}

async function readBoundIssue(config: Config, job: Job, api: Api) {
  const issue = await readIssue(api, config, job.number);
  if (issue.id !== job.id || issue.number !== job.number) throw new Error('Issue identity mismatch');
  return issue;
}

export async function markGitHubIssueActive(config: Config, job: Job, issue: Issue, api: Api, signal: AbortSignal) {
  if (!config.githubIssueLifecycle || issue.state !== 'open' || issue.status?.category === 'started') return issue;
  signal.throwIfAborted();
  const updated = await api<{ id: number; number: number; state: string; status?: Issue['status'] }>(
    `/repos/${config.upstream}/issues/${job.number}`, 'PATCH', { status: 'In progress' });
  if (updated.id !== job.id || String(updated.number) !== job.number || updated.state !== 'open'
    || updated.status?.category !== 'started') throw new Error(`GitHub did not confirm Issue #${job.number} is in progress`);
  return { ...issue, status: updated.status };
}

export function isGitHubMergeCandidate(job: Job) {
  return job.status === 'done' && job.phase === 'complete' && job.pr && job.commit
    && job.githubIssueClosedPr !== job.pr && job.validationReceipt?.commit === job.commit
    && Boolean(job.notices?.[job.commit]?.commentId);
}

function githubAutomaticCloseTime(config: Config, issue: Issue) {
  return issue.state === 'closed' && issue.state_reason === 'completed'
    && sameIdentity(config, issue.closed_by?.login, deliveryLogin(config))
    && issue.closed_at && Number.isFinite(Date.parse(issue.closed_at)) ? issue.closed_at : null;
}

function automaticClosureReceipt(config: Config, issue: Issue, job: Job) {
  const closedAt = githubAutomaticCloseTime(config, issue);
  return closedAt && Math.floor(Date.parse(job.githubIssueCloseRequestedAt ?? '') / 1000) <= Date.parse(closedAt) / 1000
    ? closedAt : null;
}

// The caller holds the Issue state lock through queueing the next turn.
export async function reopenGitHubIssueForFollowup(config: Config, store: Store, job: Job, api: Api, commentTime?: string) {
  const issue = await readBoundIssue(config, job, api);
  if (!eligible({ ...issue, state: 'open' }, config)) return false;
  if (issue.state === 'closed') {
    const closedAt = githubAutomaticCloseTime(config, issue);
    if (!closedAt || !(Date.parse(commentTime ?? '') >= Date.parse(closedAt))) return false;
    if (job.githubIssueAutoClosedAt !== undefined) {
      if (job.githubIssueAutoClosedAt !== closedAt) return false;
    } else {
      // Older receipts only recorded which PR closed. A later reopening
      // invalidates that receipt as evidence for the current closure.
      const deliveredAt = Date.parse(job.validationReceipt?.validatedAt ?? '');
      if (!(deliveredAt <= Date.parse(closedAt))) return false;
      const events = await pages<{ event: string; created_at: string }>(api, `/repos/${config.upstream}/issues/${job.number}/events`);
      if (events.some(event => event.event === 'reopened' && Date.parse(event.created_at) >= deliveredAt)) return false;
      const current = await readBoundIssue(config, job, api);
      if (githubAutomaticCloseTime(config, current) !== closedAt || !eligible({ ...current, state: 'open' }, config)) return false;
    }
    let writeError: unknown;
    try { await api(`/repos/${config.upstream}/issues/${job.number}`, 'PATCH', { state: 'open', state_reason: 'reopened' }); }
    catch (error) { writeError = error; }
    const reopened = await readBoundIssue(config, job, api);
    if (reopened.state !== 'open') {
      if (writeError) throw writeError;
      throw new Error(`GitHub did not confirm reopening of Issue #${job.number}`);
    }
    if (!eligible(reopened, config)) return false;
  } else if (!eligible(issue, config)) return false;
  store.update(job, { githubIssueAutoClosedAt: null, issueCompletionVerified: undefined });
  return true;
}

export async function closeGitHubMergedIssue(config: Config, store: Store, job: Job, pr: string, head: string,
  api: Api, signal: AbortSignal, stillEnabled = () => true) {
  await issueStateLock(job).run(async () => {
    const matchesDelivery = () => isGitHubMergeCandidate(job) && job.pr === pr && job.commit === head
      && !job.liveVerificationPending;
    if (!matchesDelivery() || !stillEnabled()) return;
    let issue = await readBoundIssue(config, job, api);
    signal.throwIfAborted();
    if (!matchesDelivery() || !stillEnabled()) return;
    const needsClose = issue.state !== 'closed';
    if (needsClose) {
      if (!eligible(issue, config)) return;
      store.update(job, { githubIssueCloseRequestedAt: new Date().toISOString() });
      await api(`/repos/${config.upstream}/issues/${job.number}`, 'PATCH', { state: 'closed', state_reason: 'completed' });
      issue = await readBoundIssue(config, job, api);
      if (issue.state !== 'closed') throw new Error(`GitHub did not confirm closure of Issue #${job.number}`);
    }
    store.update(job, { githubIssueClosedPr: pr, githubIssueAutoClosedAt: automaticClosureReceipt(config, issue, job),
      githubIssueCloseRequestedAt: undefined });
    console.log(`Issue #${job.number} confirmed closed after ${pr} merged into ${config.baseBranch}`);
  }, signal);
}

export async function completeIssue(config: Config, store: Store, job: Job, api: Api, signal: AbortSignal) {
  await issueStateLock(job).run(async () => {
    const key = job.issueCompletionPending;
    if (!key || !job.notices?.[key]?.commentId) throw new Error('Missing verified delivery comment for Issue completion');
    const read = () => readBoundIssue(config, job, api);
    let issue = await read();
    signal.throwIfAborted();
    const needsClose = issue.state !== 'closed';
    if (needsClose) {
      if (!eligible(issue, config)) throw new Error(`Issue #${job.number} is no longer eligible for completion (state: ${issue.state})`);
      const [owner, repo] = config.upstream.split('/');
      let writeError: unknown;
      try {
        if (config.provider === 'github') {
          store.update(job, { githubIssueCloseRequestedAt: new Date().toISOString() });
          await api(`/repos/${config.upstream}/issues/${job.number}`, 'PATCH', { state: 'closed', state_reason: 'completed' });
        } else await api(`/repos/${owner}/issues/${job.number}`, 'PATCH', { repo, state: 'closed' });
      }
      catch (error) { writeError = error; }
      issue = await read();
      if (issue.state !== 'closed') {
        throw new Error(`${providerName(config)} did not confirm Issue completion (state: ${issue.state})${writeError ? `: ${String(writeError)}` : ''}`);
      }
    }
    store.update(job, { status: 'done', phase: 'complete', issueCompletionPending: undefined, issueCompletionVerified: true, error: undefined,
      ...(config.provider === 'github' ? { githubIssueAutoClosedAt: automaticClosureReceipt(config, issue, job),
        githubIssueCloseRequestedAt: undefined } : {}) });
  }, signal);
}
