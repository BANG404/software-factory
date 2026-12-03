import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Store, validateConfig } from './issue-relay-core.ts';
import type { Api, Job, Runner } from './issue-relay-core.ts';
import { attachGitHubEvidence } from './issue-relay-github-attachments.ts';
import { advanceGitHubAutoMerge, disableAutoMergeBeforePush, hasGitHubMergeGate } from './issue-relay-github-merge.ts';
import { sha256 } from './issue-relay-validation.ts';

function fixture(t: { after: (f: () => void) => void }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-native-github-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = 'example/team';
  const config = validateConfig({ provider: 'github', githubLogin: 'example', label: 'issue-relay', intervalSeconds: 60,
    jobTimeoutSeconds: 7200, repositoryPath: root, stateDirectory: root, sharedDaemonSocket: path.join(root, 'socket'),
    upstream: repo, fork: repo, upstreamRemote: 'origin', forkRemote: 'origin', baseBranch: 'alpha',
    githubAutoMerge: true, githubPrAttachments: true, githubPrCi: { workflow: 'ci.yml', requiredJob: 'Verified source' } });
  const head = 'a'.repeat(40), mergeSha = 'b'.repeat(40);
  const store = new Store(config);
  const job: Job = { id: 1, number: '7', status: 'done', phase: 'complete', attempts: 1, updatedAt: '', worktree: root,
    branch: 'codex/issue-relay-7', commit: head, pr: `https://github.com/${repo}/pull/10`,
    prCi: { headSha: head, workflow: 'ci.yml', requiredJob: 'Verified source', status: 'passed', runId: 77 },
    validationReceipt: { commit: head, tree: 'tree', validatedAt: '', tests: [], verification: [], artifacts: [] },
    notices: { [head]: { body: 'Verified', commentId: 99 } } };
  store.state.jobs['1'] = job;
  const pull = { number: 10, node_id: 'PR_10', state: 'open', draft: false, body: 'Original reviewer-facing text.',
    merged: false, merge_commit_sha: mergeSha, auto_merge: null as null | { merge_method: string },
    base: { ref: 'alpha', repo: { full_name: repo } }, head: { ref: job.branch, sha: head, repo: { full_name: repo } } };
  return { root, config, job, store, pull, head, mergeSha, signal: new AbortController().signal };
}

test('GitHub displays only verified screenshots and GIFs and reuses partial uploads and the final receipt', async t => {
  const f = fixture(t);
  const png = Buffer.from('89504e470d0a1a0a', 'hex');
  const gifHeader = '47494638396101000100000000';
  const frame = '2c0000000001000100000200';
  const gif = Buffer.from(gifHeader + frame + frame + '3b', 'hex');
  const inputs = [{ name: 'screen.png', kind: 'screenshot' as const, data: png }, { name: 'flow.gif', kind: 'gif' as const, data: gif },
    { name: 'raw.webm', kind: 'recording' as const, data: Buffer.from('local only') }];
  for (const input of inputs) {
    const file = path.join(f.root, input.name);
    fs.writeFileSync(file, input.data);
    f.job.validationReceipt!.artifacts.push({ kind: input.kind, path: file, sha256: sha256(input.data), scenario: 'Review flow' });
  }
  const api: Api = async (endpoint): Promise<any> => {
    assert.equal(endpoint, '/repos/example/team/pulls/10');
    return f.pull;
  };
  let uploads = 0;
  const runner: Runner = async (cmd, args) => {
    uploads++;
    assert.equal(cmd, 'gh');
    assert.deepEqual(args.slice(0, 5), ['pr', 'edit', '10', '--repo', 'github.com/example/team']);
    const files = args.filter((_, index) => args[index - 1] === '--attach');
    assert.equal(files.length, uploads === 1 ? 2 : 1);
    assert.deepEqual(files.map(file => path.extname(file)), uploads === 1 ? ['.png', '.gif'] : ['.gif']);
    f.pull.body = fs.readFileSync(args[args.indexOf('--body-file') + 1], 'utf8').replace(`./${path.basename(files[0])}`,
      `https://github.com/user-attachments/assets/a${uploads}`);
    if (uploads === 1) throw new Error('One attachment failed');
    return '';
  };
  const publish = () => attachGitHubEvidence(f.config, f.store, f.job, api, runner, f.signal, 10);
  await assert.rejects(publish(), /One attachment failed/);
  assert.equal(f.job.githubAttachments, undefined);
  f.pull.body += '\n\nReviewer note.';
  await publish();
  await publish();
  assert.equal(uploads, 2);
  assert.match(f.pull.body, /^Original reviewer-facing text\./);
  assert.match(f.pull.body, /Reviewer note\.$/);
  assert.equal((f.pull.body.match(/github.com\/user-attachments\/assets\//g) ?? []).length, 2);
  assert.equal(f.job.githubAttachments?.sourceCommit, f.head);
  f.pull.head.sha = 'd'.repeat(40);
  await assert.rejects(publish(), /PR changed/);
  assert.equal(uploads, 2);
});

test('GitHub auto-merge binds a protected PR to its delivered head and confirms its merge commit', async t => {
  const f = fixture(t);
  let state = 'BLOCKED', rulesActive = false, pendingThread = false, issueAuthorized = true, enabled = true;
  let disableOnIssueRead = false, merges = 0, requests = 0, disables = 0;
  const api: Api = async (endpoint, method, input: any): Promise<any> => {
    if (endpoint.endsWith('/rules/branches/alpha')) return rulesActive ? [{ type: 'pull_request' },
      { type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'Verified source' }] } }] : [];
    if (endpoint === '/graphql') {
      assert.equal(method, 'POST');
      if (input.query.includes('enablePullRequestAutoMerge')) {
        assert.equal(input.variables.head, f.head);
        assert.match(input.query, /expectedHeadOid: \$head, mergeMethod: MERGE/);
        requests++;
        f.pull.auto_merge = { merge_method: 'merge' };
        return { data: { pullRequest: { id: f.pull.node_id } } };
      }
      if (input.query.includes('disablePullRequestAutoMerge')) {
        disables++;
        f.pull.auto_merge = null;
        return { data: {} };
      }
      if (input.query.includes('reviewThreads')) return { data: { node: { reviewThreads: {
        nodes: [{ isResolved: !pendingThread }], pageInfo: { hasNextPage: false },
      } } } };
      return { data: { node: { headRefOid: f.pull.head.sha, baseRefName: 'alpha', state: 'OPEN', isDraft: false,
        mergeable: 'MERGEABLE', mergeStateStatus: state, reviewDecision: null,
        autoMergeRequest: f.pull.auto_merge ? { mergeMethod: 'MERGE' } : null } } };
    }
    if (endpoint.endsWith('/issues/7')) {
      if (disableOnIssueRead) enabled = false;
      return { id: f.job.id, number: 7, state: 'open', labels: issueAuthorized ? [{ name: 'issue-relay' }] : [] };
    }
    if (endpoint.endsWith('/pulls/10')) return f.pull;
    if (endpoint.endsWith(`/commits/${f.mergeSha}`)) return { parents: [{ sha: 'c'.repeat(40) }, { sha: f.head }] };
    if (endpoint.endsWith(`/compare/${f.mergeSha}...alpha`)) return { status: 'ahead' };
    assert.fail(endpoint);
  };
  const runner: Runner = async (cmd, args) => {
    assert.equal(cmd, 'gh');
    assert.deepEqual(args.slice(0, 8), ['pr', 'merge', '10', '--repo', 'github.com/example/team', '--merge', '--match-head-commit', f.head]);
    assert.ok(!args.includes('--admin'));
    merges++;
    f.pull.state = 'closed';
    f.pull.merged = true;
    throw new Error('Lost CLI response');
  };
  const advance = () => advanceGitHubAutoMerge(f.config, f.store, f.job, f.pull, f.job.prCi!, api, runner, f.signal,
    () => hasGitHubMergeGate(f.config, api), () => enabled);
  f.job.prCi!.status = 'running';
  await advance();
  assert.match(f.job.githubMerge?.reason ?? '', /does not enforce/);
  rulesActive = true;
  await advance();
  await advance();
  assert.equal(f.job.githubMerge?.status, 'enabled');
  assert.equal(requests, 1);
  await disableAutoMergeBeforePush(f.config, f.job, api, f.head, f.signal);
  assert.equal(disables, 1);

  state = 'CLEAN';
  await advance();
  assert.match(f.job.githubMerge?.reason ?? '', /awaiting its CI/);
  f.job.prCi!.status = 'passed';
  pendingThread = true;
  await advance();
  assert.match(f.job.githubMerge?.reason ?? '', /review is pending/);
  pendingThread = false;
  issueAuthorized = false;
  await advance();
  assert.match(f.job.githubMerge?.reason ?? '', /authorization/);
  issueAuthorized = true;
  f.pull.head.sha = 'd'.repeat(40);
  await advance();
  assert.equal(merges, 0);
  f.pull.head.sha = f.head;
  disableOnIssueRead = true;
  await advance();
  assert.equal(merges, 0);
  disableOnIssueRead = false;
  enabled = true;
  await advance();
  assert.equal(merges, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(f.job.githubMerge)), { headSha: f.head, status: 'merged', mergeSha: f.mergeSha });
});
