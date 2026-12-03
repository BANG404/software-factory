import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { Store } from './issue-relay-core.ts';
import { superviseFailure } from './issue-relay-supervision.ts';
import type { Api, Config, Job } from './issue-relay-core.ts';

function fixture(t: any) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'issue-relay-supervise-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const worktree = path.join(root, 'native'); fs.mkdirSync(worktree);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: worktree, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-b', 'codex/test'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@example.invalid');
  fs.writeFileSync(path.join(worktree, 'code.txt'), 'before'); git('add', '.'); git('commit', '-m', 'initial fix');
  const config: Config = { commentWakeRules: [{ mention: 'example-bot' }, { mention: 'example-fork' }], repositoryPath: path.join(root, 'main'), stateDirectory: path.join(root, 'state'), upstream: 'example-org/example-project', fork: 'example-fork/example-project',
    upstreamRemote: 'origin', forkRemote: 'contributor', baseBranch: 'dev', label: 'issue-relay', intervalSeconds: 60, jobTimeoutSeconds: 7200,
    sharedDaemonSocket: path.join(root, 'fixture-daemon.sock'), giteeBin: 'fake-gitee' };
  const store = new Store(config), thread = '018cc251-f400-7000-8000-000000000001';
  const job: Job = { id: 1, number: 'ISUP1', status: 'attention', phase: 'validate', attempts: 1, updatedAt: '', branch: 'codex/test', worktree,
    threadId: thread, baseSha: git('rev-parse', 'HEAD'), reporter: 'reporter' };
  store.state.jobs['1'] = job; store.save();
  const comments: any[] = [];
  const api: Api = async (_endpoint, method = 'GET', body: any): Promise<any> => {
    if (method === 'POST') { const comment = { id: comments.length + 1, body: body.body, user: { login: 'example-fork' } }; comments.push(comment); return comment; }
    return comments;
  };
  return { config, store, job, api, comments };
}

test('a genuine information request asks in the Issue without launching another model', async t => {
  const f = fixture(t); const error = new Error('表格中正确金额是多少？'); error.name = 'NeedsIssueInput';
  Object.assign(error, { blocker: { kind: 'business-fact', missing: 'Customer expected amount', evidence: ['Issue provides conflicting expected values'], attempted: ['Checked existing examples and precision tests'], permission: 'none' } });
  await superviseFailure(f.config, f.store, f.job, f.api, error, new AbortController().signal);
  assert.equal(f.job.status, 'awaiting-input');
  assert.ok(f.comments[0].body.includes('正确金额')); assert.ok(f.comments[0].body.startsWith('@reporter，'));
  assert.equal(f.comments[0].body.includes('@example-bot'), false); assert.equal(f.comments[0].body.includes('@example-fork'), false);
});

test('exhausted diagnosis records a failure without asking or scheduling a retry', async t => {
  const f = fixture(t); f.store.update(f.job, { autoRecoveryCount: 2 });
  await superviseFailure(f.config, f.store, f.job, f.api, new Error('still failing'), new AbortController().signal);
  assert.equal(f.job.status, 'attention'); assert.equal(f.job.phase, 'technical-failure');
  assert.equal(f.job.error, 'still failing'); assert.equal(f.comments.length, 0); assert.equal(f.job.recoveryPending, undefined);
});

test('a shared host failure retains the committed candidate and stops dispatch', async t => {
  const f = fixture(t);
  const result = { status: 'ready' as const, worktreePath: f.job.worktree, title: 'Fix', body: '', reason: '', tests: [] };
  f.store.update(f.job, { commit: f.job.baseSha, result });
  await superviseFailure(f.config, f.store, f.job, f.api, new Error('Upstream dependency missing'), new AbortController().signal);
  assert.equal(f.job.status, 'attention'); assert.equal(f.job.phase, 'technical-failure');
  assert.equal(f.job.error, 'Upstream dependency missing'); assert.equal(f.job.result, result);
  assert.equal(f.job.recoveryPending, undefined);
});

test('an unevidenced request is recorded as technical failure without posting a question', async t => {
  const f = fixture(t); const error = new Error('能否授权补充钱包服务回归以达到80%？'); error.name = 'NeedsIssueInput';
  await superviseFailure(f.config, f.store, f.job, f.api, error, new AbortController().signal);
  assert.equal(f.job.phase, 'technical-failure'); assert.equal(f.comments.length, 0);
});

test('missing native bindings are technical diagnostics rather than generic requests for human confirmation', async t => {
  const f = fixture(t); f.job.threadId = undefined; f.job.worktree = '';
  await superviseFailure(f.config, f.store, f.job, f.api, new Error('Native receipt missing'), new AbortController().signal);
  assert.equal(f.job.phase, 'technical-failure'); assert.equal(f.comments.length, 0);
});

test('a human classification without a concrete question cannot publish an empty Issue request', async t => {
  const f = fixture(t);
  const error = Object.assign(new Error(''), { blocker: { kind: 'business-fact', missing: 'Expected rounding mode',
    evidence: ['Conflicting examples'], attempted: ['Read the documented contract'], permission: 'none' } });
  await superviseFailure(f.config, f.store, f.job, f.api, error, new AbortController().signal);
  assert.equal(f.comments.length, 0); assert.equal(f.job.phase, 'technical-failure');
});

test('reassessment asks only for an evidenced private resource and replaces a stale technical question', async t => {
  const f = fixture(t);
  f.store.update(f.job, { pendingInput: { key: 'old-question', reason: '是否允许补充测试？', needsReview: true },
    notices: { 'old-question': { body: '是否允许补充测试？', commentId: 77 } } });
  const error = Object.assign(new Error('请提供缺失的脱敏客户样本'), { blocker: { kind: 'private-access', missing: 'Customer-only encrypted sample',
    evidence: ['Issue link requires an unavailable download key'], attempted: ['Checked Issue attachments and local fixtures'], permission: 'none' } });
  await superviseFailure(f.config, f.store, f.job, f.api, error, new AbortController().signal);
  assert.equal(f.job.status, 'awaiting-input'); assert.equal(f.comments.length, 1); assert.ok(f.comments[0].body.includes('脱敏客户样本'));
  assert.equal(f.comments[0].body.includes('是否允许补充测试'), false); assert.equal(f.job.pendingInput?.blocker?.kind, 'private-access');
});

test('a saved question with a verified information gap keeps its reply receipt after a delivery error', async t => {
  const f = fixture(t);
  const reason = '请提供保留的订单样本';
  const blocker = { kind: 'private-access' as const, missing: 'Order sample', evidence: ['Restricted attachment'],
    attempted: ['Checked public examples'], permission: 'none' as const };
  f.store.update(f.job, { pendingInput: { key: 'saved-question', reason, blocker }, pendingNotice: 'saved-question' });
  const signal = new AbortController().signal;
  await superviseFailure(f.config, f.store, f.job, f.api, 'Issue comment publish was interrupted', signal);
  await superviseFailure(f.config, f.store, f.job, f.api, Object.assign(new Error(''), { blocker }), signal);
  assert.equal(f.job.status, 'awaiting-input');
  assert.equal(f.job.pendingInput?.key, 'saved-question');
  assert.equal(f.comments.length, 1);
  assert.ok(f.comments[0].body.includes(reason));
});

test('a saved question under review stays private when the reassessment fails', async t => {
  const f = fixture(t);
  f.store.update(f.job, { pendingInput: { key: 'old-question', reason: '是否允许补充测试？', needsReview: true } });
  await superviseFailure(f.config, f.store, f.job, f.api, new Error('Daemon disconnected'), new AbortController().signal);
  assert.equal(f.job.phase, 'technical-failure');
  assert.equal(f.comments.length, 0);
});

test('a pending outbound receipt is reconciled without another agent or a misleading second question', async t => {
  const f = fixture(t); f.store.update(f.job, { pendingNotice: 'completion', notices: { completion: { body: '修复已提交 PR', attempted: true } } });
  await superviseFailure(f.config, f.store, f.job, f.api, new Error('Comment receipt lost'), new AbortController().signal);
  assert.equal(f.comments.length, 0); assert.equal(f.job.status, 'attention'); assert.equal(f.job.phase, 'reconciling-issue-notice');
});

test('an unconfirmed completion keeps its PR and delivery receipt available for state-only recovery', async t => {
  const f = fixture(t);
  const pr = 'https://gitee.com/example-org/example-project/pulls/77';
  f.store.update(f.job, { pr, issueCompletionPending: 'delivery', notices: { delivery: { body: '修复已提交 PR', commentId: 10 } } });
  await superviseFailure(f.config, f.store, f.job, f.api, new Error('Issue readback lost'), new AbortController().signal);
  assert.equal(f.job.status, 'attention');
  assert.equal(f.job.phase, 'confirming-issue-completion');
  assert.equal(f.job.pr, pr);
  assert.equal(f.job.notices?.delivery.commentId, 10);
  assert.equal(f.job.error, 'Issue readback lost');
  assert.equal(f.comments.length, 0);
});
