import { createHash } from 'node:crypto';
import { deliveryLogin, discardUnmatchedMessages, eligible, identityKey, isResumeComment, keepLatestMessage, latestPendingMessage, messageKey, pages, providerName, readIssue, replyTriggerInstruction, sameIdentity, trustedReplyAccounts } from './issue-relay-core.ts';
import { hydrateThread } from './issue-relay-native.ts';
import type { Api, Blocker, Config, Issue, Job, Store } from './issue-relay-core.ts';
import { assertPublicCopy } from './issue-relay-policy.ts';
import { issueStateLock, reopenGitHubIssueForFollowup } from './issue-relay-issue-state.ts';

type Comment = { id: number; body: string; created_at: string; updated_at?: string; user: { login: string };
  issue_url?: string; target?: { issue?: { id: number; number: string } } };
export type CommentObservation = { now: number; watchStart: string; reconcile: boolean; comments: Comment[] };
const REPLAY_MS = 10 * 60_000, RECONCILE_MS = 15 * 60_000;
function noticeError(message: string) { const error = new Error(message); error.name = 'NoticeDeliveryPending'; return error; }
const noticeWrites = new WeakMap<Job, Map<string, Promise<number>>>();
async function hydrateReporter(config: Config, store: Store, job: Job, api: Api) {
  if (job.reporter && /^[\w.-]+$/.test(job.reporter)) return;
  const issue = await readIssue(api, config, job.number);
  if (issue.id !== job.id || issue.number !== job.number || !issue.user?.login || !/^[\w.-]+$/.test(issue.user.login)) {
    throw new Error('Cannot verify Issue reporter identity');
  }
  store.update(job, { reporter: issue.user.login });
}

export function publishNotice(config: Config, store: Store, job: Job, api: Api, key: string, body: string, now = Date.now()) {
  return queueNotice(config, store, job, api, key, body, now, true);
}

export async function publishProgressNotice(config: Config, store: Store, job: Job, api: Api, key: string, body: string, signal: AbortSignal) {
  signal.throwIfAborted();
  try { await queueNotice(config, store, job, api, `progress-${key}`, body, Date.now(), false); }
  catch (error) { console.warn(`Issue #${job.number} progress comment ${key} unconfirmed: ${String(error)}`); }
  signal.throwIfAborted();
}

function queueNotice(config: Config, store: Store, job: Job, api: Api, key: string, body: string, now: number, trackPending: boolean) {
  // Poll reconciliation and a finishing worker can encounter the same outbox.
  // They share one operation, including its authoritative lookup and receipt.
  let writes = noticeWrites.get(job);
  if (!writes) { writes = new Map(); noticeWrites.set(job, writes); }
  const existing = writes.get(key);
  if (existing) {
    try { assertPublicCopy(body); } catch (error) { return Promise.reject(error); }
    return existing;
  }
  const operation = publishNoticeOnce(config, store, job, api, key, body, now, trackPending).finally(() => writes!.delete(key));
  writes.set(key, operation);
  return operation;
}

async function publishNoticeOnce(config: Config, store: Store, job: Job, api: Api, key: string, body: string, now: number, trackPending: boolean) {
  assertPublicCopy(body);
  job.notices ??= {};
  job.notices[key] ??= { body };
  const notice = job.notices[key];
  assertPublicCopy(notice.body);
  function acknowledge(commentId: number) {
    notice.commentId = commentId;
    if (job.pendingNotice === key) job.pendingNotice = undefined;
    store.save();
    return commentId;
  }
  if (notice.commentId) return job.pendingNotice === key ? acknowledge(notice.commentId) : notice.commentId;
  if (trackPending) job.pendingNotice = key;
  store.save();
  const marker = `<!-- issue-relay:${job.id}:${key} -->`;
  const comments = await pages<Comment>(api, `/repos/${config.upstream}/issues/${job.number}/comments`);
  if (notice.commentId) return acknowledge(notice.commentId);
  const found = comments.find(comment => Number.isSafeInteger(comment.id) && comment.id > 0 && typeof comment.body === 'string'
    && comment.body.includes(marker) && sameIdentity(config, comment.user?.login, deliveryLogin(config)));
  if (found) return acknowledge(found.id);
  if (notice.attempted) {
    // No idempotency primitive is available in the comment API. Require several
    // complete authoritative reads and a grace period before a bounded retry.
    notice.lastAttemptAt ??= new Date(now).toISOString();
    notice.attempts ??= 1;
    if (!notice.lastScanAt || now - Date.parse(notice.lastScanAt) >= 60_000) {
      notice.absentScans = (notice.absentScans ?? 0) + 1;
      notice.lastScanAt = new Date(now).toISOString();
    }
    store.save();
    if (notice.attempts >= 3) throw noticeError(`Issue comment has no confirmed receipt after three attempts; inspect ${providerName(config)} before explicitly retrying`);
    if ((notice.absentScans ?? 0) < 3 || now - Date.parse(notice.lastAttemptAt) < 120_000 * notice.attempts) {
      throw noticeError('Issue comment has no confirmed receipt; automatic reconciliation and bounded retry are pending');
    }
  }
  notice.body = body; // Refresh unsent copy only after receipt reconciliation.
  notice.attempted = true;
  notice.attempts = (notice.attempts ?? 0) + 1;
  notice.lastAttemptAt = new Date(now).toISOString();
  notice.absentScans = 0; notice.lastScanAt = undefined;
  store.save(); // Durable intent before a potentially ambiguous external write.
  const posted = await api<Comment>(`/repos/${config.upstream}/issues/${job.number}/comments`, 'POST', { body: `${notice.body}\n\n${marker}` });
  if (!Number.isSafeInteger(posted.id) || posted.id <= 0) throw new Error('Issue comment receipt missing');
  return acknowledge(posted.id);
}

async function syncIssueProgress(config: Config, store: Store, job: Job, api: Api) {
  const round = job.round ?? 1;
  const progress = job.issueProgressState;
  if (job.status !== 'running' || job.interruption || job.issueCompletionPending || progress?.round !== round
    || !['pending', 'requested'].includes(progress.status)) return;
  const read = async () => {
    const issue = await readIssue(api, config, job.number);
    if (issue.id !== job.id || issue.number !== job.number) throw new Error('Issue progress identity mismatch');
    return issue;
  };
  let issue = await read();
  let stateWriteError: string | undefined;
  if (!eligible(issue, config) || job.status !== 'running' || job.interruption || job.issueCompletionPending
    || job.issueProgressState !== progress) return;
  if (progress.status === 'pending' && issue.state === 'open') {
    const [owner, repo] = config.upstream.split('/');
    store.update(job, { issueProgressState: { round, status: 'requested' } });
    try { await api(`/repos/${owner}/issues/${job.number}`, 'PATCH', { repo, state: 'progressing' }); }
    catch (error) { stateWriteError = String(error).slice(0, 500); }
    issue = await read();
  }
  if (job.issueProgressState?.round === round) {
    store.update(job, { issueProgressState: issue.state === 'progressing' ? { round, status: 'verified' }
      : { round, status: 'unconfirmed', error: stateWriteError ?? `Gitee returned Issue state ${issue.state}` } });
  }
}

export async function askForInput(config: Config, store: Store, job: Job, api: Api, reason: string, now = Date.now(), blocker?: Blocker) {
  const base = `question-${job.attempts}-${job.autoRecoveryCount ?? 0}`;
  const key = job.pendingInput?.reason === reason ? job.pendingInput.key : job.pendingInput
    ? `${base}-${createHash('sha256').update(reason).digest('hex').slice(0, 12)}` : base;
  store.update(job, { status: 'attention', phase: 'delivering-issue-question', pendingInput: { key, reason, blocker: blocker ?? job.pendingInput?.blocker } });
  await hydrateReporter(config, store, job, api);
  const recipient = job.reporter!.toLowerCase() === deliveryLogin(config).toLowerCase() ? '' : `@${job.reporter}，`;
  await publishNotice(config, store, job, api, key, `${recipient}${reason.trim()}\n\n${replyTriggerInstruction(config.commentWakeRules)}`, now);
  store.update(job, { status: 'awaiting-input', phase: 'awaiting-issue-reply', error: undefined });
}

export async function scheduleMessages(config: Config, store: Store, job: Job, api: Api) {
  await issueStateLock(job).run(() => queueFollowup(config, store, job, api));
}

async function queueFollowup(config: Config, store: Store, job: Job, api: Api) {
  if (discardUnmatchedMessages(job, config)) store.save();
  if (job.interruption) return;
  if (['running', 'queued'].includes(job.status)) return;
  const latest = latestPendingMessage(job, config);
  const recordedGitHubClosure = config.provider === 'github' && (job.githubIssueClosedPr || job.issueCompletionVerified);
  const retryClosedIssue = recordedGitHubClosure && job.error === 'Issue closed, label removed, or identity changed';
  if (!latest || job.phase === 'technical-failure' && job.attemptedMessageKey === messageKey(latest) && !retryClosedIssue) return;
  if (job.issueCompletionPending) {
    if (job.attemptedMessageKey !== messageKey(latest)) store.update(job, { status: 'queued', error: undefined });
    return;
  }
  keepLatestMessage(job, config); store.save();
  hydrateThread(config, store, job);
  if (!job.threadId) throw new Error('Original Codex thread binding is missing; refusing to create an unrelated thread');
  let freshRound = false;
  if (job.pr) {
    const urlPattern = config.provider === 'github' ? /\/pull\/(\d+)$/ : /\/pulls\/(\d+)$/;
    const number = urlPattern.exec(job.pr)?.[1];
    if (!number) throw new Error('Invalid saved PR URL');
    const pr = await api<{ state: string }>(`/repos/${config.upstream}/pulls/${number}`);
    freshRound = pr.state !== 'open';
  }
  if (recordedGitHubClosure && !await reopenGitHubIssueForFollowup(config, store, job, api, latest.observedAt)) return;
  const previous = freshRound ? undefined : job.commit ?? job.previousCommit;
  const values: Partial<Job> = { status: 'queued', phase: 'agent', agentBaseSha: previous ?? job.baseSha,
    previousCommit: previous, commit: undefined, result: undefined, error: undefined, pendingInput: undefined,
    autoRecoveryCount: 0, recoveryPending: undefined, pendingNotice: undefined, issueCompletionPolicy: undefined };
  values.answerKey = undefined;
  if (freshRound) {
    const round = (job.round ?? 1) + 1;
    Object.assign(values, { round, previousPrs: [...(job.previousPrs ?? []), job.pr!], pr: undefined,
      baseSha: undefined, agentBaseSha: undefined, previousCommit: undefined, worktree: '', worktreesBefore: undefined,
      nativeWorktreeThreadId: undefined,
      integration: undefined,
      branch: `codex/issue-relay-${job.number.toLowerCase()}-followup-${round}` });
  }
  store.update(job, values);
}

export async function readCommentObservation(config: Config, store: Store, api: Api, now: number, issues: Issue[] = []): Promise<CommentObservation> {
  const { commentsSince, commentsWatchStart, lastCommentReconcileAt, jobs } = store.state;
  const watchStart = commentsWatchStart ?? config.commentWatchSince ?? commentsSince ?? new Date(now - 60_000).toISOString();
  const floor = Date.parse(watchStart);
  const watermark = Date.parse(commentsSince ?? watchStart);
  const since = new Date(Math.max(floor, Math.min(watermark, now) - REPLAY_MS)).toISOString();
  const endpoint = `/repos/${config.upstream}/issues`;
  const recent = await pages<Comment>(api, `${endpoint}/comments?sort=updated&direction=asc&since=${encodeURIComponent(since)}`);
  const tracked = [...issues.filter(issue => eligible(issue, config)), ...Object.values(jobs)];
  let comments = recent;
  if (config.provider === 'github') {
    const targets = new Map(tracked.map(({ id, number }) => [`https://api.github.com${endpoint}/${number}`.toLowerCase(), { id, number }]));
    comments = recent.flatMap(comment => {
      const issue = targets.get(comment.issue_url?.toLowerCase() ?? '');
      return issue ? [{ ...comment, target: { issue } }] : [];
    });
  }
  // Reconcile the full lists to catch late indexing and moving pagination boundaries.
  const reconcile = !lastCommentReconcileAt || now - Date.parse(lastCommentReconcileAt) >= RECONCILE_MS;
  if (reconcile) {
    const numbers = new Map(tracked.map(item => [item.id, item.number]));
    for (const [id, number] of numbers) {
      const full = await pages<Comment>(api, `${endpoint}/${number}/comments`);
      comments.push(...full.map(comment => ({ ...comment, target: { issue: { id, number } } })));
    }
  }
  return { now, watchStart, reconcile, comments };
}

export async function pollConversations(config: Config, store: Store, api: Api, now = Date.now(), isActive?: (job: Job) => boolean,
  observed?: { batch: CommentObservation; selected: ReadonlySet<number> }) {
  const failures: string[] = [];
  let reporterFailed = false;
  for (const job of Object.values(store.state.jobs)) {
    hydrateThread(config, store, job);
    if (!job.reporter) {
      try {
        await hydrateReporter(config, store, job, api);
      } catch (error) { reporterFailed = true; failures.push(`${job.number}: ${String(error)}`); }
    }
    if (job.pendingInput && !job.pendingInput.needsReview && !job.notices?.[job.pendingInput.key]?.commentId) {
      try { await askForInput(config, store, job, api, job.pendingInput.reason, now); }
      catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (job.error !== message) store.update(job, { error: message });
        failures.push(`${job.number}: ${message}`);
      }
    } else if (job.pendingNotice && !['running', 'queued'].includes(job.status)) {
      const key = job.pendingNotice, notice = job.notices?.[key];
      try {
        if (!notice) throw new Error('Pending notice is missing its durable body');
        await publishNotice(config, store, job, api, key, notice.body, now);
        store.update(job, { status: 'queued', error: undefined });
      } catch (error) { const message = String(error); store.update(job, { error: message }); failures.push(`${job.number}: ${message}`); }
    }
    if (config.provider !== 'github' && !job.issueCompletionPending) {
      try { await issueStateLock(job).run(() => syncIssueProgress(config, store, job, api)); }
      catch (error) { failures.push(`${job.number}: ${String(error)}`); }
    }
  }
  const { watchStart, reconcile, comments } = observed?.batch ?? await readCommentObservation(config, store, api, now);
  store.state.commentsWatchStart ??= watchStart;
  const floor = Date.parse(store.state.commentsWatchStart);
  const watermark = Date.parse(store.state.commentsSince ?? store.state.commentsWatchStart);
  const latest = new Map<number, Comment>();
  for (const comment of comments) {
    const previous = latest.get(comment.id);
    if (!previous || Date.parse(comment.updated_at ?? comment.created_at) >= Date.parse(previous.updated_at ?? previous.created_at)) latest.set(comment.id, comment);
  }
  let high = Math.min(watermark, now);
  for (const comment of [...latest.values()].sort((a, b) => a.id - b.id)) {
    const target = comment.target?.issue;
    const time = Date.parse(comment.updated_at ?? comment.created_at);
    if (!target || !Number.isSafeInteger(comment.id) || comment.id <= 0 || typeof comment.body !== 'string' || !Number.isFinite(time) || time < floor) continue;
    high = Math.max(high, Math.min(time, now));
    const job = store.state.jobs[String(target.id)];
    if (!job || job.number !== target.number) continue;
    const actor = comment.user?.login;
    const trusted = trustedReplyAccounts(config, job);
    if (!actor || !trusted.includes(identityKey(config, actor))) continue;
    if (sameIdentity(config, actor, deliveryLogin(config)) && comment.body.includes('<!-- issue-relay:') && comment.body.trim().endsWith('-->')) continue;
    const history = (job.messages ?? []).filter(message => message.id === comment.id);
    const previous = history.at(-1);
    const version = createHash('sha256').update(JSON.stringify([comment.updated_at ?? comment.created_at, actor, comment.body])).digest('hex');
    if (history.some(message => message.version === version)) continue;
    if (previous?.observedAt && time < Date.parse(previous.observedAt)) continue;
    if (previous && !previous.version && previous.author === actor && previous.body === comment.body) {
      Object.assign(previous, { version, observedAt: comment.updated_at ?? comment.created_at }); store.save(); continue;
    }
    const matchesRule = isResumeComment(comment.body, config.commentWakeRules);
    // A listener can propose a wake, while the host verifies the authoritative comment.
    // Rule removals still supersede pending revisions regardless of the proposal.
    if (matchesRule && observed && !observed.selected.has(comment.id)) continue;
    if (!matchesRule && !previous) continue;
    for (const message of history) if (message.status === 'pending') message.status = 'superseded';
    job.messages ??= [];
    job.messages.push({ id: comment.id, author: actor, body: comment.body, version, observedAt: comment.updated_at ?? comment.created_at, edited: Boolean(previous), status: matchesRule ? 'pending' : 'superseded' });
    store.save();
  }
  for (const job of Object.values(store.state.jobs)) {
    try { if (!isActive?.(job)) await scheduleMessages(config, store, job, api); }
    catch (error) { failures.push(`${job.number}: ${String(error)}`); store.update(job, { error: String(error) }); }
  }
  if (!reporterFailed) {
    store.state.commentsSince = new Date(high).toISOString();
    if (reconcile) store.state.lastCommentReconcileAt = new Date(now).toISOString();
  }
  store.save();
  if (failures.length) throw new Error(failures.join('\n'));
}
