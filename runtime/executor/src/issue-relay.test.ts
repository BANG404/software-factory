import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createApi, eligible, listIssues, pages, run, Store, validateConfig, validateResult } from './issue-relay-core.ts';
import { processJob, remoteRepository } from './issue-relay-delivery.ts';
import { Scheduler, servicePath, systemdUnit, userBusEnvironment } from './agent-automation.ts';
import { pollConversations, scheduleMessages } from './issue-relay-conversation.ts';
import { fixtureDaemon, readTaskManifest, testVerification } from './issue-relay-test-fixtures.ts';
import { sha256 } from './issue-relay-validation.ts';
import { trackGitHubPulls } from './issue-relay-pr-ci.ts';
import type { Api, Config, Issue, Job, Runner } from './issue-relay-core.ts';

const issue: Issue = { id: 123, number: 'IABC12', state: 'open', title: 'Correct the answer', body: 'Expected 42',
  html_url: 'https://gitee.com/example-org/example-project/issues/IABC12', labels: [{ name: 'issue-relay' }] };

function configuration(root: string): Config {
  return { onVerifiedDelivery: 'mark-completed', evidenceRepository: 'example-org/example-evidence',
    commentWakeRules: [{ mention: 'example-bot' }, { mention: 'example-fork' }], repositoryPath: path.join(root, 'personal'), stateDirectory: path.join(root, 'state'), upstream: 'example-org/example-project',
    fork: 'example-fork/example-project', upstreamRemote: 'origin', forkRemote: 'contributor', baseBranch: 'dev', label: 'issue-relay',
    intervalSeconds: 60, jobTimeoutSeconds: 7200, sharedDaemonSocket: path.join(root, 'fixture-daemon.sock'), giteeBin: 'fake-gitee' };
}

function temporary(t: any) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'issue-relay-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test('config rejects unsafe names and preserves the requested label and interval', t => {
  const config = configuration(temporary(t));
  assert.equal(validateConfig(config).intervalSeconds, 60);
  assert.equal(config.label, 'issue-relay');
  assert.equal(config.maxConcurrentJobs, 3);
  for (const values of [{ upstream: '../oops' }, { baseBranch: '-dev' }, { intervalSeconds: 0 }, { fork: config.upstream }, { repositoryPath: 'relative' },
    { maxConcurrentJobs: 0 }, { maxConcurrentJobs: 9 }, { maxConcurrentJobs: 1.5 }]) {
    assert.throws(() => validateConfig({ ...config, ...values }));
  }
  assert.equal(remoteRepository('git@gitee.com:example-org/example-project.git'), config.upstream);
  assert.equal(remoteRepository('https://gitee.com/example-fork/example-project.git'), config.fork);
  assert.equal(remoteRepository('https://example.com/example-org/example-project.git'), undefined);
});

test('filter uses exact labels and includes progressing issues, rejects closed and malformed issues', t => {
  const config = configuration(temporary(t));
  assert.ok(eligible(issue, config));
  assert.ok(eligible({ ...issue, state: 'progressing' }, config));
  for (const changes of [{ state: 'closed' }, { labels: [{ name: 'issue-relay-later' }] }, { number: '../../escape' }, { id: 0 }]) {
    assert.equal(Boolean(eligible({ ...issue, ...changes }, config)), false);
  }
});

test('pagination scans beyond 100 results and locally verifies state and labels', async t => {
  const config = configuration(temporary(t));
  const requests: string[] = [];
  const api: Api = async (endpoint): Promise<any> => {
    requests.push(endpoint);
    return new URL(endpoint, 'https://gitee.com').searchParams.get('page') === '1'
      ? Array.from({ length: 100 }, () => ({ ...issue, state: 'closed' })) : [issue];
  };
  assert.deepEqual(await listIssues(api, config), [issue]);
  assert.equal(requests.length, 2);
  assert.ok(requests[0].includes('labels=issue-relay'));
  assert.ok(requests[0].includes('state=all'));
  await assert.rejects(pages(async () => ({}) as any, '/anything'), /non-array/);
});

test('API uses authenticated CLI argument arrays without exposing or parsing credentials', async t => {
  const config = configuration(temporary(t));
  const seen: any[] = [];
  const runner: Runner = async (command, args, options) => { seen.push({ command, args, options }); return '{"ok":true}'; };
  const body = { title: 'literal $(touch nope) `id`\nnew line' };
  assert.deepEqual(await createApi(config, runner)('/repos/a/b/pulls', 'POST', body), { ok: true });
  assert.equal(seen[0].command, config.giteeBin);
  assert.equal(seen[0].args.at(-1), JSON.stringify(body));
  await assert.rejects(createApi(config, runner)('https://example.com'), /relative/);
});

test('GitHub API uses stdin for JSON and excludes pull requests from Issue scans', async t => {
  const config = validateConfig({ ...configuration(temporary(t)), provider: 'github', giteeBin: undefined, ghBin: 'fake-gh' });
  const githubIssue = { ...issue, number: 42 };
  const runner: Runner = async (command, args, options) => {
    assert.equal(command, 'fake-gh');
    assert.deepEqual(args.slice(0, 4), ['api', '--hostname', 'github.com', '--method']);
    if (args[4] === 'POST') {
      assert.deepEqual(args.slice(-2), ['--input', '-']);
      assert.deepEqual(JSON.parse(options!.input!), { body: 'literal $(id)' });
      return '{"id":5}';
    }
    return JSON.stringify([githubIssue, { ...githubIssue, number: 43, pull_request: { url: 'fixture' } }]);
  };
  const api = createApi(config, runner);
  assert.deepEqual(await listIssues(api, config), [{ ...githubIssue, number: '42' }]);
  assert.deepEqual(await api('/repos/example-org/example-project/issues/42/comments', 'POST', { body: 'literal $(id)' }), { id: 5 });
  new Store(config).save();
  assert.throws(() => new Store({ ...config, provider: 'gitee' }), /mismatch/);
});

test('persistent state deduplicates every status and interrupts running jobs without replay', t => {
  const config = configuration(temporary(t));
  const store = new Store(config);
  assert.equal(store.enqueue([issue, issue], config), 1);
  const job = store.state.jobs['123'];
  store.update(job, { status: 'running', phase: 'pr' });
  const reopened = new Store(config);
  reopened.recover();
  assert.equal(reopened.state.jobs['123'].status, 'attention');
  assert.equal(reopened.enqueue([issue], config), 0);
  reopened.update(reopened.state.jobs['123'], { status: 'done' });
  assert.equal(reopened.enqueue([issue], config), 0);
  assert.equal(fs.statSync(store.file).mode & 0o777, 0o600);
  assert.throws(() => new Store({ ...config, upstream: 'other/repo' }), /mismatch/);
});

test('scheduler keeps polling during a long repair and serializes workers', async t => {
  const config = configuration(temporary(t));
  config.maxConcurrentJobs = 1;
  const store = new Store(config);
  let pollCount = 0, running = 0, maximum = 0;
  let release!: () => void;
  const barrier = new Promise<void>(resolve => { release = resolve; });
  const second = { ...issue, id: 124, number: 'IABC13' };
  const api: Api = async (): Promise<any> => (++pollCount === 1 ? [issue] : [issue, second]);
  const visited: number[] = [];
  const scheduler = new Scheduler(config, store, api, async job => {
    visited.push(job.id); maximum = Math.max(maximum, ++running);
    if (job.id === issue.id) await barrier;
    store.update(job, { status: 'done' }); running--;
  });
  await scheduler.poll();
  const work = scheduler.drain();
  await scheduler.poll();
  assert.equal(Object.values(store.state.jobs).length, 2);
  assert.equal(store.state.lastPollCount, 2);
  assert.ok(store.state.lastPollAt);
  const sameWork = scheduler.drain();
  assert.equal(work, sameWork);
  release(); await work;
  assert.deepEqual(visited, [123, 124]);
  assert.equal(maximum, 1);
});

test('query errors persist and a later successful query clears them without losing jobs', async t => {
  const config = configuration(temporary(t)), store = new Store(config);
  let failing = true;
  const api: Api = async (): Promise<any> => { if (failing) throw new Error('Gitee unavailable'); return [issue]; };
  const scheduler = new Scheduler(config, store, api, async () => {});
  await assert.rejects(scheduler.poll(), /unavailable/);
  assert.equal(new Store(config).state.lastPollError, 'Gitee unavailable');
  failing = false;
  await scheduler.poll();
  assert.equal(new Store(config).state.lastPollError, undefined);
  assert.equal(store.state.lastPollCount, 1);
  assert.equal(Object.values(store.state.jobs).length, 1);
});

test('result contract refuses ready responses without regression checks', () => {
  assert.throws(() => validateResult({ status: 'ready', worktreePath: '/tmp/work', title: 'fix: answer', body: 'Fixed', reason: '', tests: [] }), /regression/);
  assert.throws(() => validateResult({ status: 'ready', worktreePath: '/tmp/work', title: 'fix: answer', body: 'Fixed', reason: '', tests: [{ command: 'node', args: [1] }] }), /Invalid/);
});

async function fixture(t: any, github = false, baseIssue = issue) {
  const root = temporary(t), config = configuration(root);
  const issue = github ? { ...baseIssue, number: '123', html_url: `https://github.com/${config.upstream}/issues/123`, user: { login: 'Reporter' } } : baseIssue;
  if (github) Object.assign(config, { provider: 'github', fork: config.upstream, forkRemote: config.upstreamRemote, githubLogin: 'delivery-user', ghBin: 'fake-gh', giteeBin: undefined });
  const deliveryUser = config.githubLogin ?? 'example-fork';
  const upstream = path.join(root, 'upstream.git'), fork = path.join(root, 'fork.git');
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  fs.mkdirSync(config.repositoryPath);
  git(root, 'init', '--bare', upstream); git(root, 'init', '--bare', fork);
  git(config.repositoryPath, 'init', '-b', 'dev');
  git(config.repositoryPath, 'config', 'user.email', 'test@example.invalid');
  git(config.repositoryPath, 'config', 'user.name', 'Fixture');
  fs.writeFileSync(path.join(config.repositoryPath, 'answer.mjs'), 'export const answer = 41;\n');
  fs.writeFileSync(path.join(config.repositoryPath, 'check.mjs'), "import assert from 'node:assert/strict'; import { answer } from './answer.mjs'; assert.equal(answer, 42);\n");
  git(config.repositoryPath, 'add', '.'); git(config.repositoryPath, 'commit', '-m', 'baseline');
  git(config.repositoryPath, 'remote', 'add', 'origin', upstream);
  git(config.repositoryPath, 'remote', 'add', 'contributor', fork);
  git(config.repositoryPath, 'push', 'origin', 'dev');
  fs.mkdirSync(path.join(config.repositoryPath, 'docs/personal'), { recursive: true });
  fs.writeFileSync(path.join(config.repositoryPath, 'docs/personal/development-workflow.md'), 'Personal only. Never deliver this file upstream.\n');
  git(config.repositoryPath, 'add', '.'); git(config.repositoryPath, 'commit', '-m', 'personal workflow');
  git(config.repositoryPath, 'push', 'contributor', 'dev');
  const store = new Store(config); store.enqueue([issue], config);
  const job = store.state.jobs['123'];
  let currentIssue = structuredClone(issue);
  let pr: any, mergedHead: string | undefined, postCount = 0, agentCount = 0, testCount = 0, uncertain = false, privateChange = false;
  let wrongBase = false, failTest = false, dirtyDuringAgent = false, wrongFiles = false, nextAnswer = 42, answerOnly = false, patches = 0, editDuringAnswer = false;
  let loseProgressReceipt = false, linked = true, frontend = false;
  let publishFrontend = false, mediaEntry: { path: string; commit: string; sha256: string } | undefined;
  const screenshot = Buffer.from('89504e470d0a1a0a', 'hex');
  const mediaScenario = 'Check frontend style';
  let completionWrites = 0, completionMode = 'normal', loseCompletionReadback = false, failDeliveryComment = false;
  let liveVerification: 'pending' | 'passed' | undefined;
  const comments: any[] = [];
  const runner: Runner = async (command, args, options = {}) => {
    if (command === 'gh' && mediaEntry) {
      const manifest = { sourceCommit: job.commit, pr: 77, artifacts: [{ ...mediaEntry, scenario: mediaScenario }] };
      return JSON.stringify({ encoding: 'base64', content: Buffer.from(JSON.stringify(manifest)).toString('base64') });
    }
    if (command === 'fixture-browser' && mediaEntry) {
      const url = `https://cdn.jsdelivr.net/gh/example-org/example-evidence@${mediaEntry.commit}/${mediaEntry.path}`;
      return `ISSUE_RELAY_BROWSER_RESULT=${JSON.stringify([{ url, loaded: true, frames: 1 }])}`;
    }
    if (command === 'git' && args[0] === 'remote' && args[1] === 'get-url') {
      const repo = args.at(-1) === 'origin' ? config.upstream : config.fork;
      return `git@${github ? 'github' : 'gitee'}.com:${repo}.git\n`;
    }
    if (command === process.execPath && args[0] === 'check.mjs') {
      testCount++;
      if (failTest) throw new Error('Regression test failed');
      return run(command, args, options);
    }
    return run(command, args, options);
  };
  let driveDelivery = true;
  const requests = await fixtureDaemon(t, config.sharedDaemonSocket, ({ cwd, prompt, deliveryTask, threadId }) => {
    if (frontend && deliveryTask) {
      assert.equal(deliveryTask.stage, 'publish-evidence');
      assert.equal(threadId, job.threadId);
      assert.match(comments.at(-1).body, /PR #77.*前端截图或交互录制仍待发布和验证/);
      if (publishFrontend) {
        mediaEntry = { path: 'example-org/example-project/pr-77/screen.png', sha256: sha256(screenshot), commit: 'b'.repeat(40) };
        assert.equal(deliveryTask.sourceCommit, job.commit);
        return { status: 'ready', reason: '', entries: [mediaEntry], browserCheck: { command: 'fixture-browser', args: [] } };
      }
      return { status: 'blocked', reason: '证据仓库暂时不可用。', entries: [], browserCheck: { command: '', args: [] } };
    }
    assert.equal(cwd, job.worktree);
    assert.ok(prompt.includes(`Issue ${issue.number}`));
    const task = readTaskManifest(prompt);
    assert.equal(task.repository, config.upstream);
    assert.equal(task.giteeBin, config.giteeBin);
    if (github) {
      assert.equal(task.provider, 'github');
      assert.equal(task.ghBin, config.ghBin);
    }
    assert.ok(!prompt.includes(currentIssue.title));
    assert.ok(!prompt.includes(currentIssue.body!));
    assert.doesNotMatch(prompt, /TerminalHook|check_background|submit_task|task_key/);
    if (task.committedCandidate) return job.result;
    agentCount++;
    if (wrongBase) git(cwd, 'switch', '--detach', 'dev');
    else assert.ok(!fs.existsSync(path.join(cwd, 'docs/personal')));
    if (!answerOnly || editDuringAnswer) fs.writeFileSync(path.join(cwd, 'answer.mjs'), `export const answer = ${editDuringAnswer ? 999 : nextAnswer};\n`);
    if (nextAnswer !== 42 && !answerOnly) fs.writeFileSync(path.join(cwd, 'check.mjs'), `import assert from 'node:assert/strict'; import { answer } from './answer.mjs'; assert.equal(answer, ${nextAnswer});\n`);
    if (dirtyDuringAgent) fs.writeFileSync(path.join(config.repositoryPath, 'human-edit.txt'), 'preserve');
    if (privateChange) {
      fs.mkdirSync(path.join(cwd, 'scripts/personal'), { recursive: true });
      fs.writeFileSync(path.join(cwd, 'scripts/personal/leak.ts'), 'personal');
    }
    const evidence = answerOnly ? undefined : testVerification(cwd);
    if (frontend && evidence) {
      const css = path.join(cwd, 'apps/frontend/style.css');
      fs.mkdirSync(path.dirname(css), { recursive: true });
      fs.writeFileSync(css, 'body { color: black; }\n');
      const directory = path.join(cwd, 'node_modules/.cache/issue-relay-fixture');
      const scenario = mediaScenario;
      const report = JSON.stringify({ browser: 'Fixture', baseUrl: 'http://localhost', fixtureBoundary: 'Synthetic',
        scenarios: [{ name: scenario, status: 'passed', steps: ['Open page'], artifactHashes: [sha256(screenshot)] }] });
      for (const [kind, name, data] of [['screenshot', 'screen.png', screenshot], ['browser-report', 'browser.json', report]] as const) {
        const file = path.join(directory, name);
        fs.writeFileSync(file, data);
        evidence.artifacts.push({ kind, path: file, sha256: sha256(data), scenario });
      }
      Object.assign(evidence.verification.find(check => check.kind === 'e2e')!, { status: 'passed', testIndexes: [0] });
    }
    return { status: answerOnly ? 'answered' : 'ready', worktreePath: cwd, title: 'fix: correct answer',
      body: answerOnly ? '已经核验，本次只回复状态。' : `Return ${nextAnswer}.\n\nValidation: node check.mjs passed.`, reason: '',
      tests: answerOnly ? [] : [{ command: process.execPath, args: ['check.mjs'] }], ...evidence, liveVerification };
  }, { threadId: '018cc251-f400-7000-8000-000000000001', driveDelivery: () => driveDelivery });
  const api: Api = async (endpoint, method = 'GET', body: any): Promise<any> => {
    if (['POST', 'PATCH'].includes(method)) {
      assert.doesNotMatch(body?.title ?? '', /个人(?:交付)?工作流|personal.*workflow/i);
      assert.doesNotMatch(body?.body ?? '', /个人(?:交付)?工作流|personal.*workflow/i);
    }
    const issuePath = `/repos/${config.upstream}/issues/${issue.number}`;
    const completionPath = github ? issuePath : `/repos/example-org/issues/${issue.number}`;
    if (github && method === 'PATCH' && endpoint === issuePath && body.status) {
      assert.deepEqual(body, { status: 'In progress' });
      assert.equal(agentCount, 0);
      currentIssue.status = { category: 'started' };
      return { ...currentIssue, number: Number(issue.number) };
    }
    if (endpoint === completionPath && method === 'PATCH') {
      assert.deepEqual(body, github ? { state: 'closed', state_reason: 'completed' } : { repo: 'example-project', state: 'closed' });
      assert.ok(job.notices?.[job.issueCompletionPending ?? job.commit!]?.commentId);
      assert.equal(job.status, config.githubIssueLifecycle && !job.issueCompletionPending ? 'done' : 'running');
      completionWrites++;
      if (completionMode === 'deny') throw new Error('Issue update forbidden');
      currentIssue.state = 'closed';
      if (github) Object.assign(currentIssue, { closed_at: new Date().toISOString(), closed_by: { login: deliveryUser }, state_reason: 'completed' });
      if (completionMode === 'lose-readback') loseCompletionReadback = true;
      if (completionMode === 'lose-response') throw new Error('Issue mutation response disconnected');
      return currentIssue;
    }
    if (endpoint === issuePath) {
      assert.equal(method, 'GET');
      if (loseCompletionReadback) { loseCompletionReadback = false; throw new Error('Issue readback disconnected'); }
      return { ...currentIssue, number: github ? Number(issue.number) : issue.number };
    }
    if (endpoint.startsWith(`/repos/${config.upstream}/issues/${issue.number}/comments`)) {
      if (method === 'POST') {
        if (failDeliveryComment && !body.body.includes('progress-')) throw new Error('Delivery comment failed');
        const comment = { ...body, id: comments.length + 1, user: { login: deliveryUser } };
        comments.push(comment);
        if (loseProgressReceipt && body.body.includes('progress-')) throw new Error('Simulated progress comment disconnect');
        return comment;
      }
      return comments;
    }
    if (endpoint === `/repos/${config.upstream}/pulls` && method === 'POST') {
      postCount++;
      assert.equal(body.head, github ? job.branch : `${config.fork}:${job.branch}`);
      assert.equal(body.base, 'dev');
      assert.equal(body.close_related_issue, github ? undefined : false);
      assert.ok(body.body.includes(`#${issue.number}\n${issue.html_url}`));
      assert.equal(body.prune_source_branch, github ? undefined : true);
      if (github) assert.equal(git(config.repositoryPath, 'rev-parse', 'origin/dev'), job.baseSha);
      else assert.equal(git(config.repositoryPath, 'merge-base', 'dev', job.commit!), job.commit);
      pr = { number: 77, state: 'open', body: body.body, head: { ref: job.branch, sha: job.commit, repo: { full_name: config.fork } },
        base: { ref: 'dev', repo: { full_name: config.upstream } } };
      if (uncertain) { uncertain = false; throw new Error('Simulated connection loss after accepted POST'); }
      return pr;
    }
    if (endpoint.includes('/pulls?')) return pr && (!endpoint.includes('state=open') || pr.state === 'open') ? [pr] : [];
    if (endpoint.includes('/pulls/77/issues?') && !github) return linked ? [issue] : [];
    if (endpoint === `/repos/${config.upstream}/pulls/77/files${github ? '?per_page=100&page=1' : ''}`) return wrongFiles ? [{ filename: 'unexpected.mjs' }]
      : git(config.repositoryPath, 'diff', '--name-only', `${job.baseSha}...${job.commit}`).split('\n').map(filename => ({ filename }));
    if (endpoint.endsWith('/pulls/77')) {
      if (method === 'PATCH') { patches++; Object.assign(pr, body); }
      pr.head.sha = mergedHead ?? git(config.repositoryPath, 'rev-parse', `refs/remotes/${config.forkRemote}/${job.branch}`);
      return pr;
    }
    throw new Error(`Unexpected API endpoint ${endpoint}`);
  };
  const execute = async () => {
    store.update(job, { status: 'running', attempts: job.attempts + 1 });
    try { await processJob(config, store, job, api, runner, new AbortController().signal); }
    catch (error) { store.update(job, { status: 'attention' }); throw error; }
  };
  return { config, store, job, execute, git, api, runner, comments, requests, skipDelivery: () => { driveDelivery = false; },
    get counts() { return { postCount, agentCount, testCount }; }, get patches() { return patches; },
    get completionWrites() { return completionWrites; }, get issueState() { return currentIssue.state; },
    get issueStatus() { return currentIssue.status; },
    completionMode: (value: string) => { completionMode = value; },
    liveVerification: (value: 'pending' | 'passed') => { liveVerification = value; },
    failDeliveryComment: () => { failDeliveryComment = true; },
    revoke: () => { currentIssue = { ...issue, labels: [] }; },
    uncertainPost: () => { uncertain = true; }, privateChange: () => { privateChange = true; },
    wrongBase: () => { wrongBase = true; }, failTest: (value = true) => { failTest = value; },
    dirtyDuringAgent: () => { dirtyDuringAgent = true; }, wrongFiles: () => { wrongFiles = true; },
    loseProgressReceipt: () => { loseProgressReceipt = true; }, unlink: () => { linked = false; }, frontend: () => { frontend = true; },
    completeFrontend: () => {
      frontend = true;
      publishFrontend = true;
      t.mock.method(globalThis, 'fetch', async () => new Response(screenshot, { headers: { 'content-type': 'image/png' } }));
    },
    followup: (value: number) => { nextAnswer = value; currentIssue.body = `Expected ${value}`; },
    closePr: () => { pr.state = 'closed'; },
    mergePr: (baseRef: string, headSha?: string) => {
      Object.assign(pr, { state: 'closed', merged: true, base: { ...pr.base, ref: baseRef } });
      mergedHead = headSha;
    },
    answerOnly: () => { answerOnly = true; }, editDuringAnswer: () => { editDuringAnswer = true; } };
}

test('full delivery uses clean upstream baseline, tests, isolated commit, personal integration and verified PR/comment', async t => {
  const f = await fixture(t); await f.execute();
  assert.equal(f.job.status, 'done');
  assert.equal(f.issueState, 'closed');
  assert.equal(f.completionWrites, 1);
  assert.equal(f.job.issueCompletionVerified, true);
  assert.equal(f.job.pr, 'https://gitee.com/example-org/example-project/pulls/77');
  assert.deepEqual(f.counts, { agentCount: 1, testCount: 1, postCount: 1 });
  assert.equal(f.git(f.job.worktree, 'diff', '--name-only', `${f.job.baseSha}...HEAD`), 'answer.mjs');
  assert.ok(fs.existsSync(path.join(f.config.repositoryPath, 'docs/personal/development-workflow.md')));
  assert.equal(f.git(f.config.repositoryPath, 'merge-base', 'contributor/dev', f.job.commit!), f.job.commit);
  assert.equal(f.comments.length, 2);
  assert.match(f.comments[0].body, /Agent 已完成本地修复.*复跑相关检查/);
  assert.ok(f.comments[1].body.startsWith(`${f.job.result!.body}\n\n[PR #77](${f.job.pr})（待上游合并）`));
  assert.doesNotMatch(f.comments[1].body, /关联列表暂未确认/);
});

test('GitHub same-repository delivery publishes a task branch, confirms the PR and closes the Issue through readback', async t => {
  const f = await fixture(t, true);
  assert.equal(validateConfig(f.config).provider, 'github');
  assert.throws(() => validateConfig({ ...f.config, githubLogin: undefined }), /githubLogin/);
  f.uncertainPost();
  await assert.rejects(f.execute(), /connection loss/);
  await f.execute();
  assert.equal(f.counts.postCount, 1);
  assert.equal(f.job.pr, 'https://github.com/example-org/example-project/pull/77');
  assert.equal(f.git(f.config.repositoryPath, 'rev-parse', 'origin/dev'), f.job.baseSha);
  assert.equal(f.git(f.config.repositoryPath, 'rev-parse', `origin/${f.job.branch}`), f.job.commit);
  assert.equal(f.issueState, 'closed');
  assert.equal(f.completionWrites, 1);
  assert.equal(f.job.issueCompletionVerified, true);
  assert.match(f.comments.at(-1).body, /\[PR #77\].*待上游合并/);
});

test('GitHub lifecycle starts the Issue, leaves it open at delivery, and closes it once after the verified merge', async t => {
  const f = await fixture(t, true);
  assert.throws(() => validateConfig({ ...f.config, githubIssueLifecycle: true }), /stays open/);
  Object.assign(f.config, { githubIssueLifecycle: true, onVerifiedDelivery: 'leave-open' });
  await f.execute();
  assert.equal(f.issueStatus?.category, 'started');
  assert.equal(f.issueState, 'open');
  assert.equal(f.completionWrites, 0);

  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const track = trackGitHubPulls(f.config, f.store, f.api, new AbortController().signal);
  const scan = async () => { now += 60_000; await track(); };
  await scan();
  f.closePr();
  await scan();
  f.mergePr('main');
  await scan();
  f.mergePr(f.config.baseBranch, 'a'.repeat(40));
  await scan();
  assert.equal(f.issueState, 'open');

  f.mergePr(f.config.baseBranch);
  f.completionMode('lose-response');
  await scan();
  assert.equal(f.issueState, 'closed');
  assert.equal(f.job.githubIssueClosedPr, undefined);
  now += 60_000;
  await track();
  assert.equal(f.job.githubIssueClosedPr, undefined);
  await scan();
  assert.equal(new Store(f.config).state.jobs[String(f.job.id)].githubIssueClosedPr, f.job.pr);
  await scan();
  assert.equal(f.completionWrites, 1);
});

test('GitHub leaves a merged live fix open until the same Issue receives verified live evidence', async t => {
  const f = await fixture(t, true);
  Object.assign(f.config, { githubIssueLifecycle: true, onVerifiedDelivery: 'leave-open', commentWakeRules: [{ command: '/issue-relay' }] });
  f.liveVerification('pending');
  await f.execute();
  const threadId = f.job.threadId;
  assert.equal(f.job.liveVerificationPending, true);
  f.mergePr(f.config.baseBranch);
  await trackGitHubPulls(f.config, f.store, f.api, new AbortController().signal)();
  assert.equal(f.issueState, 'open');
  assert.equal(f.completionWrites, 0);

  f.store.update(f.job, { messages: [{ id: 110, author: 'reporter', body: '/issue-relay Verify now', status: 'pending' }] });
  f.answerOnly();
  f.liveVerification('passed');
  await scheduleMessages(f.config, f.store, f.job, f.api);
  await f.execute();
  assert.equal(f.job.threadId, threadId);
  assert.equal(f.job.liveVerificationPending, undefined);
  assert.equal(f.issueState, 'closed');
  assert.equal(f.completionWrites, 1);
  assert.ok(f.job.githubIssueAutoClosedAt);
  assert.equal(f.counts.postCount, 1);
});

test('GitHub repository comments resume only the tracked Issue and the original session', async t => {
  const f = await fixture(t, true);
  f.config.onVerifiedDelivery = 'leave-open';
  f.config.commentWakeRules = [{ command: '/issue-relay' }];
  await f.execute();
  const threadId = f.job.threadId;
  const before = new Date().toISOString();
  const issueUrl = `https://api.github.com/repos/${f.config.upstream}/issues/123`;
  const reply = { id: 80, issue_url: issueUrl, body: '/issue-relay 继续', created_at: before, user: { login: 'reporter' } };
  const api: Api = (endpoint, method, body) => endpoint.includes('/issues/comments?') ? Promise.resolve([
    reply, { ...reply, id: 81, issue_url: issueUrl.replace(/123$/, '77') },
    { ...reply, id: 82, user: { login: 'outsider' } },
  ] as any) : f.api(endpoint, method, body);
  f.closePr();
  await pollConversations(f.config, f.store, api);
  assert.equal(f.job.threadId, threadId);
  assert.equal(f.job.status, 'queued');
  assert.equal(f.job.branch, 'codex/issue-relay-123-followup-2');
  assert.equal(f.issueState, 'open');
  assert.deepEqual(f.job.messages?.map(message => message.id), [80]);
});

test('an uncertain progress receipt can be reconciled without blocking delivery or duplicating the comment', async t => {
  const f = await fixture(t); f.loseProgressReceipt(); f.failTest();
  await assert.rejects(f.execute(), /Regression test failed/);
  assert.equal(f.job.pendingNotice, undefined);
  f.failTest(false); await f.execute();
  assert.equal(f.job.status, 'done');
  assert.equal(f.comments.length, 2);
  assert.equal(Object.values(f.job.notices!).find(notice => notice.body.includes('Agent 已完成本地修复'))?.commentId, 1);
});

test('delivery provides the verified PR link when Gitee does not confirm its Issue association', async t => {
  const f = await fixture(t); f.unlink(); await f.execute();
  assert.equal(f.job.status, 'done');
  assert.ok(f.comments.at(-1).body.includes(f.job.pr));
  assert.match(f.comments.at(-1).body, /关联列表暂未确认/);
});

test('a verified frontend PR is shared even when evidence publication cannot finish', async t => {
  const f = await fixture(t); f.frontend();
  await assert.rejects(f.execute(), /证据仓库暂时不可用/);
  assert.equal(f.job.status, 'attention');
  assert.equal(f.completionWrites, 0);
  assert.equal(f.comments.length, 2);
  assert.match(f.comments.at(-1).body, /PR #77.*待上游合并/);
  assert.equal(f.requests.filter(call => call.method === 'thread/start').length, 1);
  assert.equal(f.requests.filter(call => call.method === 'turn/start').length, 1);
  await assert.rejects(f.execute(), /证据仓库暂时不可用/);
  assert.equal(f.comments.length, 2);
  assert.equal(f.requests.filter(call => call.method === 'thread/start').length, 1);
  assert.equal(f.requests.filter(call => call.method === 'thread/resume').at(-1)?.params.threadId, f.job.threadId);
});

test('a session that writes ready but never requests delivery cannot publish', async t => {
  const f = await fixture(t); f.skipDelivery();
  await assert.rejects(f.execute(), /The Issue session ended before completing delivery/);
  assert.equal(f.counts.postCount, 0);
  assert.equal(f.completionWrites, 0);
  assert.equal(f.job.commit, undefined);
});

test('the original turn drives PR creation, frontend evidence verification and Issue completion', async t => {
  const f = await fixture(t); f.completeFrontend();
  await f.execute();
  assert.equal(f.job.status, 'done');
  assert.equal(f.issueState, 'closed');
  assert.ok(f.job.publication?.verifiedAt);
  assert.equal(f.counts.postCount, 1);
  assert.equal(f.patches, 1);
  assert.equal(f.completionWrites, 1);
  assert.equal(f.requests.filter(call => call.method === 'thread/start').length, 1);
  assert.equal(f.requests.filter(call => call.method === 'turn/start').length, 1);
  assert.equal(f.requests.some(call => call.method === 'thread/resume' || call.method === 'turn/interrupt'), false);
});

test('a failed delivery comment leaves the Issue open', async t => {
  const f = await fixture(t); f.failDeliveryComment();
  await assert.rejects(f.execute(), /Delivery comment failed/);
  assert.equal(f.issueState, 'open');
  assert.equal(f.completionWrites, 0);
  assert.equal(f.job.issueCompletionPending, undefined);
});

test('a K3s leave-open policy keeps the verified delivery and skips the Gitee status mutation', async t => {
  const f = await fixture(t);
  f.store.update(f.job, { issueCompletionPolicy: { version: 'fixture', onVerifiedDelivery: 'leave-open' } });
  await f.execute();
  assert.equal(f.job.status, 'done');
  assert.equal(f.issueState, 'open');
  assert.equal(f.completionWrites, 0);
  assert.equal(f.job.issueCompletionPending, undefined);
  assert.match(f.comments.at(-1).body, /待上游合并/);
});

test('a lost completion PATCH response succeeds after authoritative readback', async t => {
  const f = await fixture(t); f.completionMode('lose-response');
  await f.execute();
  assert.equal(f.issueState, 'closed');
  assert.equal(f.completionWrites, 1);
  assert.equal(f.job.status, 'done');
});

test('completion retry reads the saved intent without rerunning Git, comments or the Agent', async t => {
  const f = await fixture(t); f.completionMode('lose-readback');
  await assert.rejects(f.execute(), /Issue readback disconnected/);
  assert.equal(f.job.status, 'attention');
  const store = new Store(f.config);
  const job = store.state.jobs['123'];
  assert.equal(job.issueCompletionPending, job.commit);
  await processJob(f.config, store, job, f.api, f.runner, new AbortController().signal);
  assert.equal(job.status, 'done');
  assert.equal(job.issueCompletionPending, undefined);
  assert.equal(f.completionWrites, 1);
  assert.equal(f.comments.length, 2);
  assert.deepEqual(f.counts, { agentCount: 1, testCount: 1, postCount: 1 });
});

test('a rejected completion update preserves the delivery and retries only the Issue state', async t => {
  const f = await fixture(t); f.completionMode('deny');
  await assert.rejects(f.execute(), /Gitee did not confirm Issue completion.*forbidden/);
  assert.equal(f.issueState, 'open');
  assert.equal(f.job.phase, 'confirming-issue-completion');
  assert.equal(f.job.issueCompletionVerified, undefined);
  f.completionMode('normal');
  await f.execute();
  assert.equal(f.job.status, 'done');
  assert.equal(f.issueState, 'closed');
  assert.equal(f.completionWrites, 2);
  assert.equal(f.comments.length, 2);
  assert.deepEqual(f.counts, { agentCount: 1, testCount: 1, postCount: 1 });
});

test('uncertain PR POST stops and explicit retry reconciles without duplicate PR or agent execution', async t => {
  const f = await fixture(t); f.uncertainPost();
  await assert.rejects(f.execute(), /connection loss/);
  assert.equal(f.job.status, 'attention');
  assert.ok(f.job.commit);
  await f.execute();
  assert.equal(f.job.status, 'done');
  assert.deepEqual(f.counts, { agentCount: 1, testCount: 1, postCount: 1 });
  await f.execute();
  assert.equal(f.comments.length, 2);
  assert.equal(f.counts.postCount, 1);
});

test('an Issue follow-up resumes its thread, fast-forwards its own branch and updates the existing PR', async t => {
  const f = await fixture(t); await f.execute();
  const original = f.job.commit!, thread = '018cc251-f400-7000-8000-000000000001';
  f.store.update(f.job, { threadId: thread, messages: [{ id: 99, author: 'example-fork', body: '@example-bot 改为43', status: 'pending' }] });
  f.followup(43); await scheduleMessages(f.config, f.store, f.job, f.api); await f.execute();
  assert.equal(f.job.status, 'done'); assert.equal(f.job.threadId, thread); assert.notEqual(f.job.commit, original);
  assert.equal(f.git(f.job.worktree, 'merge-base', original, f.job.commit!), original);
  assert.equal(f.counts.postCount, 1); assert.equal(f.patches, 1); assert.equal(f.job.messages?.[0].status, 'delivered');
  assert.equal(f.issueState, 'closed');
  assert.equal(f.completionWrites, 1);
});

test('a follow-up after the old PR closes uses a fresh worktree and the same thread', async t => {
  const f = await fixture(t);
  await f.execute();
  const { threadId, worktree, commit } = f.job;
  f.closePr();
  f.store.update(f.job, { messages: [{ id: 98, author: 'example-fork', body: '@example-bot 进展如何？', status: 'pending' }] });
  f.answerOnly();
  await scheduleMessages(f.config, f.store, f.job, f.api);
  await f.execute();
  assert.equal(f.job.status, 'done');
  assert.equal(f.job.threadId, threadId);
  assert.notEqual(f.job.worktree, worktree);
  assert.equal(f.git(worktree, 'rev-parse', 'HEAD'), commit);
  assert.equal(f.git(f.job.worktree, 'rev-parse', 'HEAD'), f.job.baseSha);
  assert.equal(f.counts.postCount, 1);
});

test('a status question replies in the Issue without creating a new commit or PR', async t => {
  const f = await fixture(t); await f.execute(); const original = f.job.commit;
  f.store.update(f.job, { threadId: '018cc251-f400-7000-8000-000000000001', messages: [{ id: 100, author: 'example-fork', body: '@example-bot 进展如何？', status: 'pending' }] });
  f.answerOnly(); await scheduleMessages(f.config, f.store, f.job, f.api); await f.execute();
  assert.equal(f.job.status, 'done'); assert.equal(f.job.phase, 'answered'); assert.equal(f.job.commit, original);
  assert.equal(f.counts.postCount, 1); assert.ok(f.comments.some(comment => comment.body.includes('本次只回复状态')));
});

test('continuation after an interrupted local commit preserves it and fast-forwards from the actual older remote head', async t => {
  const f = await fixture(t); await f.execute(); const remote = f.job.commit!;
  fs.writeFileSync(path.join(f.job.worktree, 'retained-fix.txt'), 'Retain the already validated local commit\n');
  f.git(f.job.worktree, 'add', 'retained-fix.txt'); f.git(f.job.worktree, 'commit', '-m', 'fix: retained local change');
  const local = f.git(f.job.worktree, 'rev-parse', 'HEAD');
  f.store.update(f.job, { commit: undefined, result: undefined, previousCommit: local, agentBaseSha: local, remoteBaseSha: remote,
    messages: [{ id: 199, author: 'example-fork', body: '@example-bot continue the updated Issue', status: 'pending' }] });
  f.followup(43); await f.execute();
  assert.equal(f.job.status, 'done'); assert.equal(f.counts.postCount, 1); assert.equal(f.patches, 1);
  assert.equal(f.git(f.job.worktree, 'merge-base', local, f.job.commit!), local);
  assert.equal(f.git(f.config.repositoryPath, 'rev-parse', `refs/remotes/contributor/${f.job.branch}`), f.job.commit);
  assert.equal(f.job.remoteBaseSha, f.job.commit);
});

test('a clarification that needs no further code still receives an Issue reply', async t => {
  const f = await fixture(t); await f.execute(); const original = f.job.commit;
  f.store.update(f.job, { threadId: '018cc251-f400-7000-8000-000000000001', messages: [{ id: 101, author: 'example-fork', body: '@example-bot 确认保持42', status: 'pending' }] });
  await scheduleMessages(f.config, f.store, f.job, f.api); await f.execute();
  assert.equal(f.job.commit, original); assert.equal(f.counts.postCount, 1);
  assert.ok(f.comments.some(comment => comment.body.includes('continued-101')));
});

test('a status reply after interruption preserves unfinished code without forcing a commit or PR', async t => {
  const f = await fixture(t); f.failTest(); await assert.rejects(f.execute(), /Regression test failed/);
  fs.writeFileSync(path.join(f.job.worktree, 'unfinished.txt'), 'preserve this unfinished file');
  fs.symlinkSync('unfinished.txt', path.join(f.job.worktree, 'unfinished-link'));
  f.store.update(f.job, { result: undefined, messages: [{ id: 200, author: 'example-fork', body: '@example-bot 当前进度如何', status: 'pending' }] });
  f.answerOnly(); await f.execute();
  assert.equal(f.job.phase, 'answered'); assert.equal(f.job.commit, undefined); assert.equal(f.counts.postCount, 0);
  assert.equal(f.completionWrites, 0);
  assert.ok(f.git(f.job.worktree, 'status', '--porcelain')); assert.ok(fs.readFileSync(path.join(f.job.worktree, 'answer.mjs'), 'utf8').includes('42'));
  assert.equal(fs.readFileSync(path.join(f.job.worktree, 'unfinished.txt'), 'utf8'), 'preserve this unfinished file');
  assert.equal(fs.readlinkSync(path.join(f.job.worktree, 'unfinished-link')), 'unfinished.txt');
});

test('a text-only resumed answer cannot silently alter the retained source snapshot', async t => {
  const f = await fixture(t); await f.execute(); f.answerOnly();
  f.store.update(f.job, { messages: [{ id: 201, author: 'example-fork', body: '@example-bot 只回复进度', status: 'pending' }] });
  await scheduleMessages(f.config, f.store, f.job, f.api);
  f.editDuringAnswer();
  await assert.rejects(f.execute(), /Text-only answer changed code/);
  assert.equal(f.comments.length, 2); assert.equal(f.counts.postCount, 1);
});

test('label removal prevents execution before worktree creation', async t => {
  const f = await fixture(t); f.revoke();
  await assert.rejects(f.execute(), /label removed/);
  assert.equal(f.counts.agentCount, 0);
  assert.equal(fs.existsSync(f.job.worktree), false);
});

test('personal paths block delivery before commit/push/PR', async t => {
  const f = await fixture(t); f.privateChange();
  await assert.rejects(f.execute(), /Private\/personal/);
  assert.equal(f.job.commit, undefined);
  assert.equal(f.counts.postCount, 0);
});

test('dirty personal dev prevents native dispatch and is preserved for retry', async t => {
  const f = await fixture(t);
  const unrelated = path.join(f.config.repositoryPath, 'unrelated.txt');
  fs.writeFileSync(unrelated, 'user work');
  await assert.rejects(f.execute(), /source checkout clean/);
  assert.equal(fs.readFileSync(unrelated, 'utf8'), 'user work');
  assert.equal(f.counts.agentCount, 0);
  fs.unlinkSync(unrelated);
  await f.execute();
  assert.equal(f.job.status, 'done');
  assert.equal(f.counts.agentCount, 1);
});

test('native worktree on personal dev instead of the frozen upstream baseline cannot be delivered', async t => {
  const f = await fixture(t); f.wrongBase();
  await assert.rejects(f.execute(), /changed worktree history/);
  assert.equal(f.job.result, undefined);
  assert.equal(f.job.commit, undefined);
  assert.equal(f.counts.postCount, 0);
});

test('failed regression checks prevent commit and PR', async t => {
  const f = await fixture(t); f.failTest();
  await assert.rejects(f.execute(), /Regression test failed/);
  assert.equal(f.job.commit, undefined);
  assert.equal(f.counts.postCount, 0);
});

test('human edits arriving during a repair pause integration without overwriting them', async t => {
  const f = await fixture(t); f.dirtyDuringAgent();
  await assert.rejects(f.execute(), /must be clean/);
  assert.ok(f.job.commit);
  assert.equal(fs.readFileSync(path.join(f.config.repositoryPath, 'human-edit.txt'), 'utf8'), 'preserve');
  assert.equal(f.counts.postCount, 0);
});

test('unexpected remote PR files prevent a success comment and completion', async t => {
  const f = await fixture(t); f.wrongFiles();
  await assert.rejects(f.execute(), /file set differs/);
  assert.equal(f.job.status, 'attention');
  assert.equal(f.comments.length, 1);
  assert.doesNotMatch(f.comments[0].body, /PR #77/);
});

test('command timeout cancels child process groups and nonzero exits propagate', async t => {
  const root = temporary(t), marker = path.join(root, 'should-not-exist');
  const childCode = `setTimeout(() => require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'bad'), 400)`;
  const parentCode = `require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(childCode)}], {stdio:'inherit'}); setInterval(()=>{},1000)`;
  await assert.rejects(run(process.execPath, ['-e', parentCode], { timeoutMs: 100 }), /timed out/);
  await delay(500);
  assert.equal(fs.existsSync(marker), false);
  await assert.rejects(run(process.execPath, ['-e', 'process.exit(7)']), /exited 7/);
});

test('service uses the 60-second scheduler, private files and complete process-group cleanup', t => {
  const config = configuration(temporary(t));
  const unit = systemdUnit(config, '/tmp/config with spaces.json', '/usr/bin/node', '/usr/bin:/bin');
  assert.ok(unit.includes('KillMode=control-group'));
  assert.ok(unit.includes('RestartSec=60'));
  assert.ok(unit.includes('UMask=0077'));
  assert.ok(unit.includes('ISSUE_RELAY_CONFIG=/tmp/config with spaces.json'));
  assert.throws(() => systemdUnit(config, '/tmp/config\ninjected'), /Invalid/);
});

test('installer locates an existing user bus in tool sessions without login environment', () => {
  assert.deepEqual(userBusEnvironment({}, 1000, file => file === '/run/user/1000/bus'), {
    XDG_RUNTIME_DIR: '/run/user/1000', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
  });
  assert.deepEqual(userBusEnvironment({ XDG_RUNTIME_DIR: '/custom', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/custom/bus' }, 1000, () => true), {});
  assert.deepEqual(userBusEnvironment({}, 1000, () => false), {});
});

test('service PATH excludes temporary Codex app shims and preserves the local toolchain', () => {
  assert.equal(servicePath('/home/me/.codex/tmp/arg0/x:/home/me/.codex/packages/app-server-daemon/releases/1/bin:/home/me/.local/bin:/usr/bin:/usr/bin:.'),
    '/home/me/.local/bin:/usr/bin');
});

test('generated service is accepted by the actual systemd parser, including working directory spaces', {
  skip: !fs.existsSync('/usr/bin/systemd-analyze'),
}, t => {
  const root = temporary(t), config = configuration(root);
  config.repositoryPath = path.join(root, 'personal checkout');
  fs.mkdirSync(config.repositoryPath);
  const file = path.join(root, 'agent-automation.service');
  fs.writeFileSync(file, systemdUnit(config, path.join(root, 'config.json')));
  execFileSync('/usr/bin/systemd-analyze', ['--user', 'verify', file], {
    env: { ...process.env, ...userBusEnvironment() }, stdio: ['ignore', 'pipe', 'pipe'],
  });
});
