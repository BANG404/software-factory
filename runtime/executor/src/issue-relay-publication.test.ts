import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Store } from './issue-relay-core.ts';
import { sha256 } from './issue-relay-validation.ts';
import { publishEvidence } from './issue-relay-publication.ts';
import type { Api, Config, Job, Runner } from './issue-relay-core.ts';

async function fixture(t: any) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'issue-relay-publish-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const config: Config = { evidenceRepository: 'example-org/example-evidence', commentWakeRules: [{ mention: 'example-bot' }, { mention: 'example-fork' }], repositoryPath: root, stateDirectory: path.join(root, 'state'), upstream: 'example-org/example-project', fork: 'example-fork/example-project',
    upstreamRemote: 'origin', forkRemote: 'contributor', baseBranch: 'dev', label: 'issue-relay', intervalSeconds: 60, jobTimeoutSeconds: 7200,
    sharedDaemonSocket: path.join(root, 'fixture-daemon.sock'), giteeBin: 'fake-gitee' };
  const store = new Store(config), sourceCommit = 'a'.repeat(40), evidenceCommit = 'b'.repeat(40);
  const file = path.join(root, 'screen.png'), data = Buffer.from('image fixture'); fs.writeFileSync(file, data);
  const artifact = { kind: 'screenshot' as const, path: file, sha256: sha256(data), scenario: 'Open refresh screen' };
  const recording = { kind: 'recording' as const, path: path.join(root, 'screen.webm'), sha256: sha256('recording fixture'), scenario: artifact.scenario };
  const entry = { sha256: artifact.sha256, commit: evidenceCommit, path: 'example-org/example-project/pr-77/screen.png' };
  const url = `https://cdn.jsdelivr.net/gh/example-org/example-evidence@${evidenceCommit}/${entry.path}`;
  const job: Job = { id: 1, number: 'IMEDIA1', status: 'running', phase: 'pr', attempts: 1, updatedAt: '', branch: 'codex/test', worktree: root,
    threadId: '018cc251-f400-7000-8000-000000000001', commit: sourceCommit,
    result: { status: 'ready', worktreePath: root, title: 'fix: refresh', body: 'Fix refresh behavior', reason: '', tests: [], artifacts: [artifact, recording] },
    messages: [{ id: 200, author: 'example-fork', body: '@example-bot 补充后续问题', status: 'pending' }] };
  store.state.jobs['1'] = job; store.save();
  let body = 'Existing explanation and human edits', patches = 0, nativeCalls = 0, browserCalls = 0, httpStatus = 200, mime = 'image/png', payload = data;
  const metadata = { sourceCommit, pr: 77, artifacts: [{ path: entry.path, sha256: artifact.sha256, scenario: artifact.scenario }] };
  const result = { status: 'ready', reason: '', entries: [entry], browserCheck: { command: 'fixture-browser', args: ['verify-remote-images'] } };
  const observations = [{ url, loaded: true, frames: 1 }];
  const runner: Runner = async (command, args, options) => {
    if (command === 'git') return args[0] === 'rev-parse' ? sourceCommit : '';
    if (command === 'gh') { assert.ok(args[1].includes(evidenceCommit)); return JSON.stringify({ encoding: 'base64', content: Buffer.from(JSON.stringify(metadata)).toString('base64') }); }
    assert.equal(command, 'fixture-browser'); browserCalls++; return `browser execution fixture\nISSUE_RELAY_BROWSER_RESULT=${JSON.stringify(observations)}\n`;
  };
  const ask = async (task: object) => {
    nativeCalls++;
    assert.deepEqual(task, { stage: 'publish-evidence', issue: job.number, pr: 77, url: job.pr, sourceCommit,
      repository: 'example-org/example-evidence', targetDirectory: 'example-org/example-project/pr-77', artifacts: [artifact, recording] });
    return result;
  };
  const api: Api = async (_endpoint, method, input: any): Promise<any> => {
    if (method === 'PATCH') { patches++; body = input.body; }
    return { body, head: { sha: sourceCommit }, state: 'open' };
  };
  const download: typeof fetch = async input => { assert.equal(input, url); return new Response(payload, { status: httpStatus, headers: { 'content-type': mime } }); };
  const publish = () => publishEvidence(config, store, job, api, runner, new AbortController().signal, ['apps/frontend/src/Page.vue'], 77, ask, download);
  return { config, store, job, runner, api, publish, entry, metadata, result, observations,
    get body() { return body; }, get patches() { return patches; }, get nativeCalls() { return nativeCalls; }, get browserCalls() { return browserCalls; },
    http: (status: number, type = mime, content = payload) => { httpStatus = status; mime = type; payload = content; } };
}

test('frontend delivery binds immutable CDN and GitHub embeds to the exact source and checks real browser command receipts', async t => {
  const f = await fixture(t); await f.publish();
  assert.ok(f.job.publication?.verifiedAt); assert.equal(f.patches, 1); assert.equal(f.browserCalls, 1);
  assert.ok(f.body.startsWith('Existing explanation and human edits')); assert.ok(f.body.includes('https://cdn.jsdelivr.net/gh/'));
  assert.ok(f.body.includes('https://github.com/example-org/example-evidence/blob/')); assert.equal(f.job.messages?.[0].status, 'pending');
  await f.publish(); assert.equal(f.nativeCalls, 1); assert.equal(f.patches, 1); assert.equal(f.browserCalls, 2);
});

test('CDN errors leave delivery incomplete and reuse the existing publication receipt on recovery', async t => {
  const f = await fixture(t); f.http(503); await assert.rejects(f.publish(), /HTTP\/MIME/);
  assert.equal(f.patches, 0); assert.equal(f.job.publication?.verifiedAt, undefined);
  f.http(200); await f.publish(); assert.equal(f.nativeCalls, 1); assert.ok(new Store(f.config).state.jobs['1'].publication?.verifiedAt);
});

test('wrong MIME, altered CDN bytes, or the wrong source manifest cannot pass publication', async t => {
  const f = await fixture(t); f.http(200, 'text/html'); await assert.rejects(f.publish(), /HTTP\/MIME/);
  f.http(200, 'image/png', Buffer.from('wrong bytes')); await assert.rejects(f.publish(), /CDN hash/);
  f.http(200, 'image/png', Buffer.from('image fixture')); f.metadata.sourceCommit = 'c'.repeat(40);
  await assert.rejects(f.publish(), /source commit/); assert.equal(f.patches, 0);
});

test('unsafe publication paths, stale sources and a missing browser observation cannot be treated as delivered', async t => {
  const f = await fixture(t); f.entry.path = 'example-org/example-project/pr-77/../../secret.png'; await assert.rejects(f.publish(), /path or hash/);
  f.job.publication = undefined; f.entry.path = 'example-org/example-project/pr-77/screen.png'; f.observations[0].loaded = false;
  await assert.rejects(f.publish(), /browser loading/); assert.equal(new Store(f.config).state.jobs['1'].publication?.verifiedAt, undefined);
  f.observations[0].loaded = true; f.job.publication = undefined; f.result.status = 'blocked'; f.result.reason = '展示仓库暂时不可用，请确认访问权限。';
  await assert.rejects(f.publish(), error => error instanceof Error && error.name === 'NeedsIssueInput');
  assert.equal(f.patches, 0);
});

test('non-frontend tasks never invoke evidence publication', async t => {
  const f = await fixture(t);
  await publishEvidence(f.config, f.store, f.job, f.api, f.runner, new AbortController().signal, ['docs/guide.md'], 77, async () => assert.fail('Evidence is not required'));
  assert.equal(f.nativeCalls, 0);
});

test('a corrupted saved publication receipt is cleared so recovery can rebuild it without replaying a completed upload', async t => {
  const f = await fixture(t);
  f.job.publication = { sourceCommit: f.job.commit!, result: { ...f.result, browserCheck: { command: '', args: [] } } as any };
  await assert.rejects(f.publish(), /Invalid cached evidence receipt/);
  assert.equal(f.job.publication, undefined); assert.equal(f.nativeCalls, 0);
  await f.publish(); assert.equal(f.nativeCalls, 1); assert.equal(f.patches, 1);
});

test('frontend evidence stays local until a publication repository is configured', async t => {
  const f = await fixture(t);
  delete f.config.evidenceRepository;
  await f.publish();
  assert.equal(f.job.publication, undefined);
  assert.equal(f.nativeCalls, 0);
  assert.equal(f.browserCalls, 0);
  assert.equal(f.patches, 0);
});
