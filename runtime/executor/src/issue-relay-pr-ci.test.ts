import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createApi, GitHubApiError, Store, validateConfig } from './issue-relay-core.ts';
import type { Api, Job } from './issue-relay-core.ts';
import { trackGitHubPulls } from './issue-relay-pr-ci.ts';

test('PR CI tracks startup failures, verifies the required job for the latest attempt, and follows a new head', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'issue-relay-pr-ci-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = 'example/team';
  const config = validateConfig({ provider: 'github', githubLogin: 'example', label: 'issue-relay', intervalSeconds: 60,
    jobTimeoutSeconds: 7200, repositoryPath: root, stateDirectory: root, sharedDaemonSocket: path.join(root, 'daemon.sock'),
    upstream: repo, fork: repo, forkRemote: 'origin', upstreamRemote: 'origin', baseBranch: 'alpha',
    githubPrCi: { workflow: 'ci.yml', requiredJob: 'Verified source' } });
  const firstHead = 'a'.repeat(40), secondHead = 'b'.repeat(40);
  const store = new Store(config);
  const job: Job = { id: 1, number: '7', status: 'done', phase: 'complete', attempts: 1, updatedAt: '',
    branch: 'codex/issue-relay-7', worktree: '', commit: firstHead, pr: `https://github.com/${repo}/pull/10` };
  store.state.jobs['1'] = job;
  const pull = { number: 10, state: 'open', base: { ref: 'alpha', repo: { full_name: repo } },
    head: { ref: job.branch, sha: firstHead, repo: { full_name: repo } } };
  const run = { id: 11, run_attempt: 1, path: '.github/workflows/ci.yml', event: 'pull_request', head_sha: firstHead,
    status: 'completed', conclusion: 'success', pull_requests: [pull] };
  let runs = [{ ...run, id: 12, event: 'workflow_dispatch' }, { ...run, id: 13, pull_requests: [{ ...pull, number: 18 }] },
    { ...run, id: 14, path: 'BuildFailed', conclusion: 'startup_failure' }];
  let jobs: { name: string; status: string; conclusion: string; steps?: { name: string; conclusion: string }[] }[] = [{ name: 'Verified source', status: 'completed', conclusion: 'skipped' }];
  const requests: string[] = [];
  const api: Api = async (endpoint, method = 'GET'): Promise<any> => {
    assert.equal(method, 'GET');
    requests.push(endpoint);
    if (endpoint.includes('/pulls?')) return [pull];
    if (endpoint.endsWith('/pulls/10')) return pull;
    if (endpoint.includes('/actions/runs?')) return { workflow_runs: runs };
    if (endpoint.includes('/jobs?')) return { jobs };
    assert.fail(`Unexpected request ${endpoint}`);
  };
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const track = trackGitHubPulls(config, store, api, new AbortController().signal);
  await track();
  assert.equal(job.prCi?.status, 'startup_failure');
  assert.equal(job.prCi?.runId, 14);
  await track();
  assert.equal(requests.length, 2);

  const scan = async () => { now += 60_000; await track(); };
  runs = [{ ...run, status: 'in_progress' }];
  await scan();
  assert.equal(job.prCi?.status, 'running');

  const gate = jobs[0];
  jobs = [{ name: 'Check Software Factory receipt', status: 'completed', conclusion: 'success',
    steps: [{ name: 'Defer Alpha verification until review publication', conclusion: 'success' }] }];
  runs = [run];
  await scan();
  assert.equal(job.prCi?.status, 'waiting');
  assert.equal(job.prCi?.runId, 11);
  jobs = [gate];
  await scan();
  assert.equal(job.prCi?.status, 'failed');
  assert.equal(job.prCi?.conclusion, 'skipped');

  runs = [{ ...run, run_attempt: 2 }];
  jobs = [{ ...jobs[0], conclusion: 'success' }];
  await scan();
  assert.equal(job.prCi?.status, 'passed');
  assert.equal(job.prCi?.attempt, 2);
  assert.ok(requests.some(endpoint => endpoint.includes('/runs/11/attempts/2/jobs')));

  runs.unshift({ ...run, id: 15, conclusion: 'skipped' });
  await scan();
  assert.equal(job.prCi?.status, 'passed');
  assert.equal(job.prCi?.runId, 11);

  pull.head.sha = secondHead;
  await scan();
  assert.equal(job.prCi?.status, 'waiting');
  assert.equal(job.prCi?.headSha, secondHead);
  assert.equal(new Store(config).state.jobs['1'].prCi?.headSha, secondHead);
});

test('the GitHub lifecycle requests the Issue status API and reads GitHub rate-limit deadlines', async t => {
  const now = 1_796_000_000_000;
  t.mock.method(Date, 'now', () => now);
  let response = 'HTTP/2.0 200 OK\r\nContent-Type: application/json\r\n\r\n{"status":{"category":"started"}}';
  const api = createApi({ provider: 'github', githubIssueLifecycle: true } as Parameters<typeof createApi>[0],
    async (_command, args, options) => {
      assert.ok(args.includes('--include'));
      assert.ok(args.includes('X-GitHub-Api-Version: 2026-03-10'));
      assert.deepEqual(options?.allowedExitCodes, [1]);
      return response;
    });
  const endpoint = '/repos/example/team/issues/7';
  assert.deepEqual(await api(endpoint), { status: { category: 'started' } });
  response = 'HTTP/2.0 429 Too Many Requests\nRetry-After: 180\n\n{"message":"Rate limited"}';
  await assert.rejects(api(endpoint), (error: unknown) => error instanceof GitHubApiError && error.retryAt === now + 180_000);
  response = 'HTTP/2.0 403 Forbidden\nX-RateLimit-Remaining: 0\nX-RateLimit-Reset: 1796000300\n\n';
  await assert.rejects(api(endpoint), (error: unknown) => error instanceof GitHubApiError && error.retryAt === now + 300_000);
});
