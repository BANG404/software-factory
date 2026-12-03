import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { Store } from './issue-relay-core.ts';
import type { Api, Config, Issue } from './issue-relay-core.ts';
import { completeIssue, issueStateLock } from './issue-relay-issue-state.ts';

function fixture(t: TestContext) {
  const stateDirectory = mkdtempSync(path.join(tmpdir(), 'issue-relay-issue-state-'));
  t.after(() => rmSync(stateDirectory, { recursive: true, force: true }));
  const config = { stateDirectory, upstream: 'owner/repo', label: 'issue-relay' } as Config;
  const store = new Store(config);
  const issue: Issue = { id: 42, number: 'I42', state: 'open', title: 'Fixture', body: '', html_url: '', labels: [{ name: 'issue-relay' }] };
  store.enqueue([issue], config);
  const job = store.state.jobs[issue.id];
  store.update(job, { status: 'running', issueCompletionPending: 'delivery', notices: { delivery: { body: 'Delivered', commentId: 10 } } });
  return { config, store, job, issue };
}

test('completion guards the receipt, Issue identity, current label and terminal rejection', async t => {
  const f = fixture(t);
  const api: Api = async (endpoint, method) => {
    assert.equal(endpoint, '/repos/owner/repo/issues/I42');
    assert.equal(method, undefined);
    return f.issue as never;
  };
  const complete = () => completeIssue(f.config, f.store, f.job, api, new AbortController().signal);
  f.job.notices!.delivery.commentId = undefined;
  await assert.rejects(complete(), /Missing verified delivery comment/);
  f.job.notices!.delivery.commentId = 10;
  f.issue.number = 'I43';
  await assert.rejects(complete(), /identity mismatch/);
  f.issue.number = 'I42';
  f.issue.labels = [];
  await assert.rejects(complete(), /no longer eligible/);
  f.issue.labels = [{ name: 'issue-relay' }];
  f.issue.state = 'rejected';
  await assert.rejects(complete(), /no longer eligible/);
  assert.equal(f.job.issueCompletionPending, 'delivery');
  assert.equal(f.job.issueCompletionVerified, undefined);
});

test('completion waits for an in-flight progress write and honors cancellation before PATCH', async t => {
  const f = fixture(t);
  let finishProgress!: () => void;
  const gate = new Promise<void>(resolve => { finishProgress = resolve; });
  const progress = issueStateLock(f.job).run(async () => {
    await gate;
    f.issue.state = 'progressing';
  });
  const controller = new AbortController();
  let writes = 0;
  const api: Api = async (endpoint, method) => {
    assert.equal(endpoint, '/repos/owner/repo/issues/I42');
    assert.equal(method, undefined);
    assert.equal(f.issue.state, 'progressing');
    controller.abort(new Error('Canceled before mutation'));
    return f.issue as never;
  };
  const completion = completeIssue(f.config, f.store, f.job, async (endpoint, method, body) => {
    if (method === 'PATCH') writes++;
    return api(endpoint, method, body);
  }, controller.signal);
  finishProgress();
  await progress;
  await assert.rejects(completion, /Canceled before mutation/);
  assert.equal(writes, 0);
  assert.equal(f.job.issueCompletionPending, 'delivery');
});
