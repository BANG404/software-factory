import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { isHumanBlocker, Store } from './issue-relay-core.ts';
import { recordTechnicalFailure, reviewLegacyQuestions } from './issue-relay-autonomy.ts';
import { pollConversations } from './issue-relay-conversation.ts';
import type { Blocker, Config, Job } from './issue-relay-core.ts';

function fixture(t: any) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'issue-relay-autonomy-')); t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const config: Config = { commentWakeRules: [{ mention: 'example-bot' }, { mention: 'example-fork' }], repositoryPath: root, stateDirectory: path.join(root, 'state'), upstream: 'example-org/example-project', fork: 'example-fork/example-project',
    upstreamRemote: 'origin', forkRemote: 'contributor', baseBranch: 'dev', label: 'issue-relay', intervalSeconds: 60, jobTimeoutSeconds: 7200, sharedDaemonSocket: path.join(root, 'fixture-daemon.sock'), giteeBin: 'gitee' };
  const store = new Store(config), job: Job = { id: 1, number: 'IAUTO1', status: 'awaiting-input', phase: 'awaiting-issue-reply', attempts: 2,
    updatedAt: '', branch: 'codex/test', worktree: root, threadId: '018cc251-f400-7000-8000-000000000003', reporter: 'reporter',
    pendingInput: { key: 'old', reason: '能否授权补充覆盖率或提供干净候选？' }, notices: { old: { body: '旧问题', commentId: 77 } } };
  store.state.jobs['1'] = job; store.save(); return { config, store, job };
}
const fact: Blocker = { kind: 'business-fact', missing: 'Expected rounding mode is contradictory', evidence: ['Issue examples disagree'], attempted: ['Read the contract and existing tests'], permission: 'none' };

test('human questions need a specific external gap, evidence and attempted alternatives; routine technical blockers never qualify', () => {
  assert.equal(isHumanBlocker(fact), true); assert.equal(isHumanBlocker({ ...fact, kind: 'private-access' }), true);
  for (const blocker of [null, undefined, { ...fact, kind: 'technical' as const }, { ...fact, kind: 'external-wait' as const },
    { ...fact, missing: '' }, { ...fact, evidence: [] }, { ...fact, attempted: [] }, { ...fact, kind: 'new-permission' as const }]) assert.equal(isHumanBlocker(blocker), false);
  assert.equal(isHumanBlocker({ ...fact, kind: 'new-permission', permission: 'new-paid-operation' }), true);
});

test('technical failure preserves the error and thread while clearing stale recovery', t => {
  const f = fixture(t);
  f.job.pendingNotice = 'old';
  f.job.recoveryPending = { phase: 'validate', reason: 'Coverage check failed' };
  recordTechnicalFailure(f.store, f.job, 'Coverage report is not complete');
  const restarted = new Store(f.config);
  assert.deepEqual(restarted.recover(), []);
  const saved = restarted.state.jobs['1'];
  assert.equal(saved.status, 'attention');
  assert.equal(saved.phase, 'technical-failure');
  assert.equal(saved.error, 'Coverage report is not complete');
  assert.equal(saved.threadId, f.job.threadId);
  assert.equal(saved.pendingInput, undefined);
  assert.equal(saved.pendingNotice, undefined);
  assert.equal(saved.recoveryPending, undefined);
});

test('startup retires a timed retry and retains committed evidence', t => {
  const f = fixture(t); f.job.commit = 'a'.repeat(40);
  f.job.result = { status: 'ready', worktreePath: f.job.worktree, title: 'fix: saved candidate', body: 'Saved', reason: '', tests: [] };
  Object.assign(f.job, { status: 'attention', phase: 'technical-retry', pendingInput: undefined,
    recoveryPending: { phase: 'push', reason: 'Network request uncertain' },
    retryAfter: '2024-01-19T06:00:00Z', technicalFailureCount: 2 });
  f.store.save();
  assert.deepEqual(new Store(f.config).recover(), []);
  const saved = new Store(f.config).state.jobs['1'];
  assert.equal(saved.status, 'attention');
  assert.equal(saved.phase, 'technical-failure');
  assert.equal(saved.error, 'Network request uncertain');
  assert.equal(saved.attempts, f.job.attempts);
  assert.equal(saved.recoveryPending, undefined);
  assert.equal('retryAfter' in saved, false);
  assert.equal('technicalFailureCount' in saved, false);
  assert.equal(saved.commit, f.job.commit);
  assert.deepEqual(saved.result, f.job.result);
});

test('old routine questions are reassessed once in their original thread, with confirmed human gaps left alone', t => {
  const f = fixture(t), second: Job = { ...f.job, id: 2, number: 'IAUTO2', pendingInput: { key: 'real', reason: '请提供期望金额', blocker: fact } };
  f.store.state.jobs['2'] = second;
  assert.equal(reviewLegacyQuestions(f.store), 1); assert.equal(f.job.status, 'queued'); assert.equal(f.job.pendingInput?.needsReview, true);
  assert.ok(f.job.recoveryPending?.reason.includes('相关测试')); assert.equal(second.status, 'awaiting-input');
  assert.equal(reviewLegacyQuestions(new Store(f.config)), 0);
});

test('a question under autonomous reassessment cannot publish its old unsent approval request', async t => {
  const f = fixture(t); f.job.notices = {}; reviewLegacyQuestions(f.store); let posts = 0;
  await pollConversations(f.config, f.store, async (_endpoint, method): Promise<any> => { if (method === 'POST') posts++; return []; });
  assert.equal(posts, 0); assert.equal(f.job.pendingInput?.needsReview, true);
});
