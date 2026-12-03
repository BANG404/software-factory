import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { isResumeComment, mentionsAccount, messageKey, Store, validateConfig } from './issue-relay-core.ts';
import { askForInput, pollConversations, publishNotice, scheduleMessages } from './issue-relay-conversation.ts';
import { fixtureDaemon, readTaskManifest } from './issue-relay-test-fixtures.ts';
import { hydrateThread, reconcileMessages, runNative } from './issue-relay-native.ts';
import type { Api, Config, Issue, Job } from './issue-relay-core.ts';
import { defineIssueCompletionPolicy } from './agent-automation-rules.ts';

const THREAD = '018cc251-f400-7000-8000-000000000001';
const answer = (job: Job) => ({ schemaPath: '', resultPath: '', readResult: () => ({ status: 'answered', worktreePath: job.worktree,
  title: '', body: '已核对 Issue。', reason: '', tests: [] }) });

function fixture(t: any) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'issue-relay-comments-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const config: Config = { commentWakeRules: [{ mention: 'example-bot' }, { mention: 'example-fork' }], repositoryPath: path.join(root, 'source'), stateDirectory: path.join(root, 'state'), upstream: 'example-org/example-project', fork: 'example-fork/example-project',
    upstreamRemote: 'origin', forkRemote: 'contributor', baseBranch: 'dev', label: 'issue-relay', intervalSeconds: 60, jobTimeoutSeconds: 7200,
    sharedDaemonSocket: path.join(root, 'fixture-daemon.sock'), giteeBin: 'fake-gitee' };
  const store = new Store(config), worktree = path.join(root, 'native'); fs.mkdirSync(worktree);
  const job: Job = { id: 1, number: 'ICOM1', status: 'done', phase: 'complete', attempts: 1, updatedAt: '', branch: 'codex/test', worktree,
    threadId: THREAD, baseSha: 'a'.repeat(40), commit: 'b'.repeat(40), reporter: 'reporter' };
  store.state.jobs['1'] = job; store.save();
  let id = 100, uncertain = false, posts = 0, prState = 'open';
  const notes: any[] = [];
  const comment = (body: string, actor = 'example-fork') => { const note = { id: ++id, body, user: { login: actor }, created_at: new Date().toISOString(), updated_at: undefined as string | undefined, target: { issue: { id: 1, number: job.number } } }; notes.push(note); return note; };
  const api: Api = async (endpoint, method = 'GET', body: any): Promise<any> => {
    if (endpoint.includes('/pulls/77')) return { state: prState };
    if (method === 'POST') { posts++; const note = comment(body.body); if (uncertain) { uncertain = false; throw new Error('Connection lost after accepted comment'); } return note; }
    return notes;
  };
  return { root, config, store, job, notes, comment, api, get posts() { return posts; }, uncertain: () => { uncertain = true; }, merged: () => { prState = 'merged'; } };
}

test('IssueRelay reconciles the Issue state once across restart without posting a progress comment', async t => {
  const f = fixture(t);
  const issue = { id: f.job.id, number: f.job.number, state: 'open', labels: [{ name: f.config.label }] };
  let patches = 0;
  const api: Api = async (endpoint, method, body): Promise<any> => {
    if (method === 'PATCH') {
      patches++;
      assert.equal(endpoint, '/repos/example-org/issues/ICOM1');
      assert.deepEqual(body, { repo: 'example-project', state: 'progressing' });
      issue.state = 'progressing';
      throw new Error('Connection lost after state change');
    }
    if (endpoint.endsWith('/issues/ICOM1')) return { ...issue };
    return f.api(endpoint, method, body);
  };
  f.store.update(f.job, { status: 'running', phase: 'agent', issueProgressState: { round: 1, status: 'pending' } });
  await pollConversations(f.config, f.store, api);
  const reopened = new Store(f.config);
  const job = reopened.state.jobs['1'];
  await pollConversations(f.config, reopened, api);
  assert.equal(patches, 1);
  assert.equal(f.posts, 0);
  assert.equal(job.issueProgressState?.status, 'verified');
  assert.equal(job.pendingNotice, undefined);
  assert.equal(job.status, 'running');
  assert.equal(job.messages?.length ?? 0, 0);

  reopened.update(job, { status: 'attention', phase: 'technical-failure' });
  await pollConversations(f.config, reopened, api);
  assert.equal(f.posts, 0);
  assert.equal(job.status, 'attention');
  assert.equal(patches, 1);
});

test('a denied Issue state update is recorded once and a closed Issue gets no update', async t => {
  const f = fixture(t);
  const issue = { id: f.job.id, number: f.job.number, state: 'open', labels: [{ name: f.config.label }] };
  let patches = 0;
  const api: Api = async (endpoint, method, body): Promise<any> => {
    if (method === 'PATCH') { patches++; throw new Error('Permission denied'); }
    if (endpoint.endsWith('/issues/ICOM1')) return issue;
    return f.api(endpoint, method, body);
  };
  f.store.update(f.job, { status: 'running', phase: 'agent', issueProgressState: { round: 1, status: 'pending' } });
  await pollConversations(f.config, f.store, api);
  await pollConversations(f.config, f.store, api);
  assert.equal(f.job.issueProgressState?.status, 'unconfirmed');
  assert.equal(f.posts, 0);
  assert.equal(patches, 1);
  assert.equal(f.job.status, 'running');

  issue.state = 'closed';
  f.store.update(f.job, { round: 2, issueProgressState: { round: 2, status: 'pending' } });
  await pollConversations(f.config, f.store, api);
  assert.equal(f.posts, 0);
  assert.equal(patches, 1);
});

test('a new mention first reconciles the pending completion and then resumes the original thread', async t => {
  const f = fixture(t);
  const message: NonNullable<Job['messages']>[number] = { id: 120, author: 'example-fork', body: '@example-bot 继续', status: 'pending' };
  const issueCompletionPolicy = defineIssueCompletionPolicy('mark-completed');
  f.store.update(f.job, { status: 'attention', phase: 'confirming-issue-completion', issueCompletionPending: 'delivery',
    issueCompletionPolicy, messages: [message] });
  await scheduleMessages(f.config, f.store, f.job, f.api);
  assert.equal(f.job.status, 'queued');
  assert.equal(f.job.issueCompletionPending, 'delivery');
  assert.deepEqual(f.job.issueCompletionPolicy, issueCompletionPolicy);
  assert.equal(f.job.commit, 'b'.repeat(40));
  f.store.update(f.job, { status: 'attention', attemptedMessageKey: messageKey(message) });
  await scheduleMessages(f.config, f.store, f.job, f.api);
  assert.equal(f.job.status, 'attention');
  f.store.update(f.job, { status: 'done', issueCompletionPending: undefined, issueCompletionVerified: true });
  await scheduleMessages(f.config, f.store, f.job, f.api);
  assert.equal(f.job.status, 'queued');
  assert.equal(f.job.commit, undefined);
  assert.equal(f.job.previousCommit, 'b'.repeat(40));
  assert.equal(f.job.threadId, THREAD);
  assert.equal(f.job.issueCompletionPolicy, undefined);
});

test('mention matching supports the display name and login without matching emails or a longer account', () => {
  assert.ok(mentionsAccount('请继续 @example-bot。', ['example-bot']));
  assert.ok(mentionsAccount('[@example-bot](https://gitee.com/example-fork)', ['example-bot']));
  assert.equal(mentionsAccount('email@example-bot.example.invalid @example-bot-other', ['example-bot']), false);
});

test('the default wake rule requires the slash command at the start', () => {
  assert.equal(isResumeComment('/issue-relay use the new fixture'), true);
  assert.equal(isResumeComment('Please run /issue-relay'), false);
  assert.equal(isResumeComment('/issue-relayer'), false);
});

test('the resume gate recognizes the same account display name and canonical Gitee login, excluding emails and longer names', () => {
  for (const text of ['@example-bot 请继续', '请继续 @example-bot。', '[@example-bot](https://gitee.com/example-fork)', '@example-fork 请继续']) assert.equal(isResumeComment(text, [{ mention: 'example-bot' }, { mention: 'example-fork' }]), true);
  for (const text of ['example-bot 请继续', 'mail@example-bot.example.invalid', '@example-bot-extra', '@example-bot_name', '@example-bot.com', '@example-fork-other', 'mail@example-fork.example.invalid', '@someone-else', '普通补充']) assert.equal(isResumeComment(text, [{ mention: 'example-bot' }, { mention: 'example-fork' }]), false);
});

test('questions hydrate an uncached reporter, do not tag the sender on self-authored issues, and fail closed on an identity mismatch', async t => {
  const f = fixture(t); f.job.reporter = undefined; let lookups = 0;
  const api: Api = async (endpoint, method, body): Promise<any> => {
    if (endpoint.endsWith('/issues/ICOM1')) { lookups++; return { id: 1, number: 'ICOM1', user: { login: 'original-author' } }; }
    return f.api(endpoint, method, body);
  };
  await askForInput(f.config, f.store, f.job, api, '请提供复现步骤');
  assert.equal(lookups, 1);
  assert.ok(f.notes[0].body.startsWith('@original-author，请提供复现步骤\n\n回复时请提及 example-bot。'));
  const own = fixture(t); own.job.reporter = 'example-fork'; await askForInput(own.config, own.store, own.job, own.api, '请补充场景');
  assert.equal(own.notes[0].body.includes('@example-fork'), false); assert.equal(own.notes[0].body.includes('@example-bot'), false);
  const wrong = fixture(t); wrong.job.reporter = undefined;
  await assert.rejects(askForInput(wrong.config, wrong.store, wrong.job, async () => ({ id: 2, number: 'ICOM1', user: { login: 'other' } }) as any, '请补充场景'), /reporter identity/);
  assert.equal(wrong.posts, 0); assert.equal(wrong.job.status, 'attention');
});

test('an unsent cached question uses the current reporter template when eventually posted', async t => {
  const f = fixture(t);
  const key = `question-${f.job.attempts}-0`;
  f.store.update(f.job, { notices: { [key]: { body: '@example-fork（example-bot），旧问题模板' } } });
  await askForInput(f.config, f.store, f.job, f.api, '请补充正确金额');
  assert.equal(f.posts, 1); assert.ok(f.notes[0].body.startsWith('@reporter，')); assert.equal(f.notes[0].body.includes('@example-fork'), false);
});

test('plain comments cannot wake either a completed job or one waiting for input, even with obsolete alias configuration', async t => {
  for (const status of ['done', 'awaiting-input'] as const) {
    const f = fixture(t); f.job.status = status;
    Object.assign(f.config, { mentionAliases: ['example-bot', 'unrelated-account'] });
    f.comment('补充日志及附件', 'reporter'); f.comment('@unrelated-account 已补充', 'example-fork');
    await pollConversations(f.config, f.store, f.api);
    assert.equal(f.job.status, status); assert.equal(f.job.messages?.length ?? 0, 0);
  }
});

test('configured commands and mentions require a matching leading command and a trusted account', async t => {
  const f = fixture(t);
  const rules = [{ command: '/resume', mention: 'maintainer' }, { command: '/continue' }];
  f.config.commentWakeRules = rules;
  for (const malformed of [[], [{}], [{ mention: '@invalid' }], [{ command: 'resume' }], [{ command: '/resume', action: 'publish' }]]) {
    assert.throws(() => validateConfig({ ...f.config, commentWakeRules: malformed }), /commentWakeRules/);
  }
  assert.deepEqual(validateConfig(f.config).commentWakeRules, rules);
  f.comment('/resume @maintainer 修复', 'outsider');
  f.comment('请运行 /continue', 'reporter');
  f.comment('/continue-more', 'reporter');
  f.comment('/resume 缺少提及', 'reporter');
  f.comment('@example-bot 默认规则已被替换', 'reporter');
  await pollConversations(f.config, f.store, f.api);
  assert.equal(f.job.messages?.length ?? 0, 0);
  assert.equal(f.job.status, 'done');
  await askForInput(f.config, f.store, f.job, f.api, '请补充现象。');
  assert.match(f.notes.at(-1).body, /以 \/resume 开头并提及 @maintainer/);
  const note = f.comment('  /continue\n现象已补充', 'reporter');
  await pollConversations(f.config, f.store, f.api);
  assert.equal(f.job.status, 'queued');
  await fixtureDaemon(t, f.config.sharedDaemonSocket, ({ prompt, resumed }) => {
    assert.equal(resumed, true);
    assert.deepEqual(readTaskManifest(prompt).wakeComment, { id: note.id, author: 'reporter', updatedAt: note.created_at });
    assert.doesNotMatch(prompt, /现象已补充/);
  });
  await runNative(f.config, f.store, f.job, new AbortController().signal, answer(f.job));
  assert.equal(f.job.messages?.[0].status, 'delivered');
});

test('pending slash commands are superseded when their author loses wake permission', async t => {
  const f = fixture(t);
  f.config.commentWakeRules = [{ command: '/resume' }];
  f.config.trustedReplyUsers = ['maintainer'];
  f.comment('/resume 请继续', 'maintainer');
  await pollConversations(f.config, f.store, f.api, Date.now(), () => true);
  assert.equal(f.job.messages?.[0].status, 'pending');
  f.config.trustedReplyUsers = [];
  await scheduleMessages(f.config, f.store, f.job, f.api);
  assert.equal(f.job.messages?.[0].status, 'superseded');
  assert.equal(f.job.status, 'done');
});

test('a saved GitHub follow-up reopens the automatic closure once and resumes the original thread', async t => {
  const f = fixture(t);
  const message = { id: 120, author: 'reporter', body: '/issue-relay continue', observedAt: '2026-12-02T00:00:00Z', status: 'pending' as const };
  Object.assign(f.config, { provider: 'github', commentWakeRules: [{ command: '/issue-relay' }] });
  const closedAt = '2026-12-01T04:31:14Z';
  const pr = `https://github.com/${f.config.upstream}/pull/77`;
  f.store.update(f.job, { number: '123', status: 'attention', phase: 'technical-failure', githubIssueClosedPr: pr,
    error: 'Issue closed, label removed, or identity changed', messages: [message], attemptedMessageKey: messageKey(message),
    validationReceipt: { commit: f.job.commit!, tree: 'c'.repeat(40), validatedAt: '2026-12-01T04:00:00Z', verification: [], artifacts: [], tests: [] } });
  const issuePath = `/repos/${f.config.upstream}/issues/${f.job.number}`;
  let state = 'closed', writes = 0;
  const api: Api = async (endpoint, method, body) => {
    if (endpoint.startsWith(issuePath + '/events?')) return [] as never;
    assert.equal(endpoint, issuePath);
    if (method === 'PATCH') {
      writes++;
      assert.deepEqual(body, { state: 'open', state_reason: 'reopened' });
      state = 'open';
      throw new Error('Reopen response disconnected');
    }
    return { id: f.job.id, number: 123, state, state_reason: 'completed', closed_at: closedAt,
      labels: [{ name: f.config.label }], closed_by: { login: 'example-fork' } } as never;
  };
  await Promise.all([scheduleMessages(f.config, f.store, f.job, api), scheduleMessages(f.config, f.store, f.job, api)]);
  assert.equal(writes, 1);
  assert.equal(f.job.status, 'queued');
  assert.equal(f.job.threadId, THREAD);
  assert.equal(f.job.githubIssueAutoClosedAt, null);
  await fixtureDaemon(t, f.config.sharedDaemonSocket, ({ prompt, resumed, threadId }) => {
    assert.ok(resumed);
    assert.equal(threadId, THREAD);
    assert.equal(readTaskManifest(prompt).wakeComment.id, message.id);
  });
  await runNative(f.config, f.store, f.job, new AbortController().signal, answer(f.job));
  assert.equal(f.job.messages?.[0].status, 'delivered');
});

test('a GitHub wake respects manual closures, revoked labels, the close time and trusted authors', async t => {
  for (const scenario of ['manual', 'reclosed', 'revoked', 'old-comment', 'unauthorized'] as const) {
    const f = fixture(t);
    Object.assign(f.config, { provider: 'github', commentWakeRules: [{ command: '/issue-relay' }] });
    const closedAt = '2026-12-01T04:31:14Z';
    f.store.update(f.job, { number: '123', githubIssueClosedPr: `https://github.com/${f.config.upstream}/pull/77`,
      githubIssueAutoClosedAt: scenario === 'manual' ? null : closedAt,
      messages: [{ id: 120, author: scenario === 'unauthorized' ? 'outsider' : 'reporter', body: '/issue-relay',
        observedAt: scenario === 'old-comment' ? '2026-11-30T00:00:00Z' : '2026-12-02T00:00:00Z', status: 'pending' }] });
    const remote: Partial<Issue> = { id: f.job.id, state: 'closed', state_reason: 'completed', closed_by: { login: 'example-fork' },
      closed_at: scenario === 'reclosed' ? '2026-12-01T04:45:00Z' : closedAt, labels: scenario === 'revoked' ? [] : [{ name: f.config.label }] };
    await scheduleMessages(f.config, f.store, f.job, async (_endpoint, method) => {
      assert.notEqual(method, 'PATCH', scenario);
      return { ...remote, number: 123 } as never;
    });
    assert.equal(f.job.status, 'done', scenario);
  }
});

test('adding an explicit mention by editing an ordinary comment queues one version, while removing it cancels pending input', async t => {
  const f = fixture(t); const note = f.comment('补充材料', 'reporter');
  await pollConversations(f.config, f.store, f.api); assert.equal(f.job.status, 'done');
  note.body = '@example-bot 补充材料'; note.updated_at = new Date(Date.now() + 1000).toISOString(); f.job.status = 'running';
  await pollConversations(f.config, f.store, f.api); assert.equal(f.job.messages?.[0].status, 'pending');
  note.body = '先不要继续'; note.updated_at = new Date(Date.now() + 2000).toISOString();
  await pollConversations(f.config, f.store, f.api); assert.equal(f.job.messages?.[0].status, 'superseded');
  assert.equal(f.job.messages?.[1].status, 'superseded'); f.job.status = 'done';
  await scheduleMessages(f.config, f.store, f.job, f.api); assert.equal(f.job.status, 'done');
});

test('persisted unmentioned pending comments cannot bypass scheduling or enter a native recovery context', async t => {
  const f = fixture(t);
  f.store.update(f.job, { messages: [{ id: 50, author: 'reporter', body: '旧规则收下的普通补充', status: 'pending' }] });
  await scheduleMessages(f.config, f.store, f.job, f.api); assert.equal(f.job.status, 'done'); assert.equal(f.job.messages?.[0].status, 'superseded');
  f.job.messages![0].status = 'pending';
  await fixtureDaemon(t, f.config.sharedDaemonSocket, ({ prompt }) => {
    assert.ok(!prompt.includes('旧规则收下的普通补充'));
  });
  await runNative(f.config, f.store, f.job, new AbortController().signal, answer(f.job));
  assert.equal(f.job.messages?.[0].status, 'superseded');
});

test('a completed job resumes on a trusted mention, with comment-ID deduplication across restart', async t => {
  const f = fixture(t);
  f.comment('@example-bot 请继续核对金额'); f.comment('@example-bot do unrelated work', 'outsider');
  await pollConversations(f.config, f.store, f.api);
  assert.equal(f.job.status, 'queued'); assert.equal(f.job.threadId, THREAD);
  assert.equal(f.job.previousCommit, 'b'.repeat(40)); assert.equal(f.job.commit, undefined);
  assert.equal(f.job.messages?.length, 1);
  const reopened = new Store(f.config); await pollConversations(f.config, reopened, f.api);
  assert.equal(reopened.state.jobs['1'].messages?.length, 1);
});

test('questions address the Issue reporter and only an explicit example-bot mention resumes the original thread', async t => {
  const f = fixture(t); f.job.commit = undefined; f.store.save();
  await askForInput(f.config, f.store, f.job, f.api, '请提供具体平台和复现步骤？');
  assert.equal(f.job.status, 'awaiting-input'); assert.equal(f.posts, 1);
  assert.ok(f.notes[0].body.includes('具体平台'));
  assert.ok(f.notes[0].body.startsWith('@reporter，'));
  assert.equal(f.notes[0].body.includes('@example-fork'), false); assert.equal(f.notes[0].body.includes('@example-bot'), false);
  f.comment('小红书，点击余额后文字金额放大了100倍。', 'reporter');
  await pollConversations(f.config, f.store, f.api);
  assert.equal(f.job.status, 'awaiting-input'); assert.equal(f.job.messages?.length ?? 0, 0); assert.ok(f.job.pendingInput);
  f.comment('@someone-else 请继续', 'reporter'); await pollConversations(f.config, f.store, f.api);
  assert.equal(f.job.status, 'awaiting-input'); assert.equal(f.job.messages?.length ?? 0, 0);
  f.comment('@example-bot 小红书，点击余额后文字金额放大了100倍。', 'reporter');
  await pollConversations(f.config, f.store, f.api);
  assert.equal(f.job.status, 'queued'); assert.equal(f.job.pendingInput, undefined);
  assert.equal(f.job.messages?.length, 1); assert.equal(f.posts, 1);
});

test('a Gitee reply using canonical login resumes the original thread once and survives native input filtering', async t => {
  const f = fixture(t); f.job.reporter = 'example-reporter'; f.job.pr = 'https://gitee.com/example-org/example-project/pulls/77';
  f.config.commentWatchSince = '2024-01-17T00:00:00+08:00';
  const body = '能说明这个示例失败的原因吗？ @example-fork \r\n';
  f.notes.push({ id: 1202, body, user: { login: 'example-reporter' }, in_reply_to_id: 1201,
    created_at: '2024-01-17T12:30:00+08:00', updated_at: '2024-01-17T12:30:00+08:00', target: { issue: { id: f.job.id, number: f.job.number } } });
  f.comment('@example-fork copied signal', 'outsider');
  f.comment('@example-fork 自动评论\n<!-- issue-relay:1:question -->', 'example-fork');
  await pollConversations(f.config, f.store, f.api);
  assert.equal(f.job.status, 'queued'); assert.equal(f.job.threadId, THREAD); assert.equal(f.job.messages?.length, 1);
  await fixtureDaemon(t, f.config.sharedDaemonSocket, ({ prompt, resumed, threadId }) => {
    assert.ok(resumed);
    assert.equal(threadId, THREAD);
    assert.ok(prompt.includes('issue 已更新'));
    assert.ok(prompt.includes(`Issue ${f.job.number}`));
    assert.equal(readTaskManifest(prompt).previousPr, f.job.pr);
    assert.ok(!prompt.includes('能说明这个示例失败的原因吗？ @example-fork'));
  });
  await runNative(f.config, f.store, f.job, new AbortController().signal, answer(f.job));
  assert.equal(f.job.messages?.[0].status, 'delivered');
  f.store.update(f.job, { status: 'done' });
  const reopened = new Store(f.config); await pollConversations(f.config, reopened, f.api);
  assert.equal(reopened.state.jobs['1'].status, 'done'); assert.equal(reopened.state.jobs['1'].messages?.length, 1);
});

test('a comment accepted before connection loss is reconciled without posting the question twice', async t => {
  const f = fixture(t); f.uncertain();
  await assert.rejects(askForInput(f.config, f.store, f.job, f.api, '请补充预期值？'), /Connection lost/);
  assert.equal(f.job.status, 'attention'); assert.equal(f.job.phase, 'delivering-issue-question'); assert.equal(f.posts, 1);
  await pollConversations(f.config, f.store, f.api);
  assert.equal(f.posts, 1); assert.ok(f.job.notices?.[f.job.pendingInput!.key]?.commentId);
  assert.equal(f.job.messages?.length ?? 0, 0); // The bot's own @ mention cannot resume itself.
});

test('an active turn persists mentions and resume sends a fixed update notification with the same thread identity', async t => {
  const f = fixture(t); f.job.status = 'running'; f.store.save();
  const url = 'https://diagnostics.example.test/download/logs.zip';
  f.comment(`@example-bot 请检查诊断 ZIP ${url}`);
  await pollConversations(f.config, f.store, f.api);
  assert.equal(f.job.status, 'running'); assert.equal(f.job.messages?.[0].status, 'pending');
  f.store.update(f.job, { status: 'done' });
  await scheduleMessages(f.config, f.store, f.job, f.api);
  let calls = 0;
  await fixtureDaemon(t, f.config.sharedDaemonSocket, ({ prompt, resumed, threadId }) => {
    calls++;
    assert.ok(resumed); assert.equal(threadId, THREAD);
    assert.ok(prompt.includes('\nissue 已更新。'));
    const task = readTaskManifest(prompt);
    assert.equal(task.issue, f.job.number);
    assert.equal(task.repository, f.config.upstream);
    assert.equal(task.giteeBin, f.config.giteeBin);
    assert.ok(!prompt.includes(url));
    assert.ok(!JSON.stringify(task).includes(url));
    assert.match(prompt, /\$issue-relay-issue/);
    assert.doesNotMatch(prompt, /补齐任务范围内的测试|返回 answered/);
  });
  await runNative(f.config, f.store, f.job, new AbortController().signal, answer(f.job));
  assert.equal(calls, 1); assert.equal(f.job.threadId, THREAD); assert.equal(f.job.messages?.[0].status, 'delivered');
});

test('new and resumed Issue turns use the configured Codex model, effort and standard speed', async t => {
  const f = fixture(t);
  const codex = { model: 'example-model', effort: 'max', serviceTier: null };
  const config = validateConfig({ ...f.config, codex });
  const requests = await fixtureDaemon(t, config.sharedDaemonSocket, () => {});
  f.job.threadId = undefined;
  await runNative(config, f.store, f.job, new AbortController().signal, answer(f.job));
  await runNative(config, f.store, f.job, new AbortController().signal, answer(f.job));
  assert.deepEqual(requests.filter(request => request.method.startsWith('thread/')).map(request => request.method),
    ['thread/start', 'thread/resume']);
  const settings = requests.filter(request => request.method === 'turn/start')
    .map(({ params: { model, effort, serviceTier } }) => ({ model, effort, serviceTier }));
  assert.deepEqual(settings, [codex, codex]);
});

test('an archived Issue thread is restored and receives the pending mention once', async t => {
  const f = fixture(t);
  f.comment('@example-bot 继续核对');
  await pollConversations(f.config, f.store, f.api);
  const requests = await fixtureDaemon(t, f.config.sharedDaemonSocket, ({ resumed, threadId, cwd, prompt }) => {
    assert.ok(resumed); assert.equal(threadId, THREAD); assert.equal(cwd, f.job.worktree);
    assert.ok(prompt.includes('issue 已更新'));
  }, { archived: true });
  await runNative(f.config, f.store, f.job, new AbortController().signal, answer(f.job));
  assert.deepEqual(requests.map(request => request.method), ['initialize', 'thread/resume', 'thread/unarchive', 'thread/resume', 'turn/start']);
  assert.deepEqual(requests[2].params, { threadId: THREAD });
  assert.equal(f.job.threadId, THREAD);
  assert.equal(f.job.messages?.[0].status, 'delivered');
});

test('a missing thread or an unexpected unarchive receipt cannot start a turn or consume a mention', async t => {
  for (const options of [{ resumeError: 'No saved session for the requested thread' }, { archived: true, unarchiveId: 'another-thread' }]) {
    const f = fixture(t);
    f.comment('@example-bot 继续核对');
    await pollConversations(f.config, f.store, f.api);
    const requests = await fixtureDaemon(t, f.config.sharedDaemonSocket, () => assert.fail('unexpected turn'), options);
    await assert.rejects(runNative(f.config, f.store, f.job, new AbortController().signal, answer(f.job)), /No saved session|unarchived a different thread/);
    assert.equal(f.job.threadId, THREAD);
    assert.equal(f.job.messages?.[0].status, 'pending');
    assert.equal(requests.some(request => ['thread/start', 'turn/start'].includes(request.method)), false);
    assert.equal(requests.some(request => request.method === 'thread/unarchive'), Boolean(options.archived));
  }
});

test('a failed archived continuation retains the mention without requeuing it on every poll', async t => {
  const f = fixture(t);
  f.comment('@example-bot 继续核对');
  await pollConversations(f.config, f.store, f.api);
  const original = f.job.messages![0];
  f.store.update(f.job, { status: 'attention', phase: 'technical-failure', attemptedMessageKey: messageKey(original) });
  await pollConversations(f.config, f.store, f.api);
  assert.equal(f.job.status, 'attention');
  assert.equal(original.status, 'pending');
  f.comment('@example-bot 再试一次');
  await pollConversations(f.config, f.store, f.api);
  assert.equal(f.job.status, 'queued');
  assert.equal(original.status, 'superseded');
});

test('native resume refuses a replacement thread identity', async t => {
  const f = fixture(t);
  await fixtureDaemon(t, f.config.sharedDaemonSocket, () => assert.fail('cannot start another thread'),
    { threadId: '018cc251-f400-7000-8000-000000000002' });
  await assert.rejects(runNative(f.config, f.store, f.job, new AbortController().signal, answer(f.job)), /different thread/);
  assert.equal(f.job.threadId, THREAD);
});

test('a first execution without an authoritative native thread receipt cannot become a completed unrelated conversation', async t => {
  const f = fixture(t); f.job.threadId = undefined;
  await fixtureDaemon(t, f.config.sharedDaemonSocket, () => assert.fail('cannot start an unbound turn'), { emptyThread: true });
  await assert.rejects(runNative(f.config, f.store, f.job, new AbortController().signal, answer(f.job)), /different thread/);
  assert.equal(f.job.threadId, undefined);
});

test('failed native startup retains pending input, while an acknowledged turn is not delivered twice on restart', async t => {
  const f = fixture(t);
  f.store.update(f.job, { messages: [{ id: 12, author: 'example-fork', body: '@example-bot 继续', status: 'pending' }] });
  await assert.rejects(runNative(f.config, f.store, f.job, new AbortController().signal, answer(f.job)), /ENOENT/);
  assert.equal(f.job.messages?.[0].status, 'pending');
  f.job.messages![0].status = 'sending'; f.store.save();
  const directory = path.join(f.config.stateDirectory, 'jobs', f.job.number.toLowerCase());
  fs.writeFileSync(path.join(directory, 'codex-1.jsonl'), `${JSON.stringify({ type: 'thread.started', thread_id: THREAD })}\n${JSON.stringify({ method: 'turn/started', params: { threadId: THREAD } })}\n`);
  reconcileMessages(f.config, f.store, f.job);
  assert.equal(f.job.messages?.[0].status, 'delivered');
  assert.equal(f.job.status, 'done'); // Acceptance of input is not proof of new business completion.
});

test('existing jobs recover their original thread binding from the most recent available native log', t => {
  const f = fixture(t); f.job.threadId = undefined; f.job.attempts = 2;
  const directory = path.join(f.config.stateDirectory, 'jobs', f.job.number.toLowerCase()); fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, 'codex-1.jsonl'), `${JSON.stringify({ type: 'thread.started', thread_id: THREAD })}\n`);
  hydrateThread(f.config, f.store, f.job); assert.equal(f.job.threadId, THREAD);
});

test('follow-up to a merged PR uses a fresh delivery branch but preserves the native thread', async t => {
  const f = fixture(t); f.job.pr = 'https://gitee.com/example-org/example-project/pulls/77'; f.store.save(); f.merged();
  f.comment('@example-bot 再补充一个回归场景'); await pollConversations(f.config, f.store, f.api);
  assert.equal(f.job.threadId, THREAD); assert.equal(f.job.worktree, ''); assert.equal(f.job.baseSha, undefined);
  assert.equal(f.job.branch, 'codex/issue-relay-icom1-followup-2');
  assert.deepEqual(f.job.previousPrs, ['https://gitee.com/example-org/example-project/pulls/77']);
});

test('a never-accepted question retries only after three complete negative reads and the grace period', async t => {
  const f = fixture(t), now = Date.now(); let writes = 0;
  const api: Api = async (endpoint, method, body): Promise<any> => {
    if (method === 'POST' && ++writes === 1) throw new Error('Connection failed before acceptance');
    return f.api(endpoint, method, body);
  };
  await assert.rejects(askForInput(f.config, f.store, f.job, api, '请提供复现数据', now), /before acceptance/);
  assert.equal(f.job.status, 'attention'); assert.equal(f.job.notices?.[f.job.pendingInput!.key].commentId, undefined);
  for (const offset of [0, 30_000, 60_000]) {
    await assert.rejects(pollConversations(f.config, f.store, api, now + offset), /receipt/);
  }
  assert.equal(writes, 1);
  const reopened = new Store(f.config);
  await pollConversations(f.config, reopened, api, now + 120_000);
  assert.equal(writes, 2); assert.equal(reopened.state.jobs['1'].status, 'awaiting-input');
  assert.ok(reopened.state.jobs['1'].notices?.[f.job.pendingInput!.key].commentId);
});

test('unknown comment writes stop after three attempts and remain visibly unresolved', async t => {
  const f = fixture(t), now = Date.now(); let writes = 0;
  const api: Api = async (_endpoint, method): Promise<any> => { if (method === 'POST') { writes++; throw new Error('No receipt'); } return []; };
  const publish = (offset: number) => publishNotice(f.config, f.store, f.job, api, 'limited', '请补充预期', now + offset);
  await assert.rejects(publish(0));
  for (const offset of [0, 60_000, 120_000, 180_000, 240_000, 360_000, 420_000, 480_000, 600_000, 720_000]) await assert.rejects(publish(offset));
  assert.equal(writes, 3); assert.equal(f.job.pendingNotice, 'limited');
  await assert.rejects(publish(900_000), /three attempts/);
});

test('legacy reporter identity is hydrated authoritatively before accepting their mention', async t => {
  const f = fixture(t); f.job.reporter = undefined; let lookups = 0;
  f.comment('@example-bot 作者补充', 'original-author'); f.comment('@example-bot 非作者', 'outsider');
  const api: Api = async (endpoint, method, body): Promise<any> => {
    if (endpoint.endsWith('/issues/ICOM1')) { lookups++; return { id: 1, number: 'ICOM1', user: { login: 'original-author' } }; }
    return f.api(endpoint, method, body);
  };
  await pollConversations(f.config, f.store, api); await pollConversations(f.config, new Store(f.config), api);
  assert.equal(lookups, 1); assert.equal(f.job.reporter, 'original-author'); assert.equal(f.job.messages?.length, 1);
});

test('reporter lookup failure retains the cursor and does not prevent another trusted job from scheduling', async t => {
  const f = fixture(t); f.job.reporter = undefined; const before = '2024-01-16T00:00:00Z'; f.store.state.commentsSince = before;
  f.comment('@example-bot 所有者补充');
  const api: Api = async (endpoint, method, body): Promise<any> => {
    if (endpoint.endsWith('/issues/ICOM1')) throw new Error('Issue API offline');
    return f.api(endpoint, method, body);
  };
  await assert.rejects(pollConversations(f.config, f.store, api), /offline/);
  assert.equal(f.job.status, 'queued'); assert.equal(f.store.state.commentsSince, before);
});

test('edits retain the explicit mention requirement and pending text is superseded without an automatic wake', async t => {
  const f = fixture(t); f.job.status = 'running'; const note = f.comment('@example-bot 原始问题');
  await pollConversations(f.config, f.store, f.api);
  note.body = '@example-bot 修正后的问题'; note.updated_at = new Date(Date.now() + 1000).toISOString();
  await pollConversations(f.config, f.store, f.api);
  assert.equal(f.job.messages?.[0].status, 'superseded'); assert.equal(f.job.messages?.[1].status, 'pending');
  f.job.messages![1].status = 'delivered'; f.job.status = 'done';
  note.body = '已经去掉 @，请按此修订内容处理'; note.updated_at = new Date(Date.now() + 2000).toISOString();
  await pollConversations(f.config, f.store, f.api);
  assert.equal(f.job.status, 'done'); assert.equal(f.job.threadId, THREAD); assert.equal(f.job.messages?.[2].edited, true);
  assert.equal(f.job.messages?.[2].status, 'superseded');
  await pollConversations(f.config, new Store(f.config), f.api);
  assert.equal(new Store(f.config).state.jobs['1'].messages?.length, 3);
});

test('removing a mention during an accepted turn preserves its receipt and never queues the unmentioned edit', async t => {
  const f = fixture(t); f.job.status = 'running'; const note = f.comment('@example-bot 原始');
  await pollConversations(f.config, f.store, f.api); f.job.messages![0].status = 'sending';
  note.body = ''; note.updated_at = new Date(Date.now() + 1000).toISOString();
  await pollConversations(f.config, f.store, f.api);
  assert.equal(f.job.messages![0].status, 'sending'); assert.equal(f.job.messages![1].status, 'superseded'); assert.equal(f.job.messages![1].body, '');
});

test('late-indexed comments outside the overlap are recovered by per-Issue reconciliation', async t => {
  const f = fixture(t), now = Date.now(); f.config.commentWatchSince = new Date(now - 3_600_000).toISOString();
  f.store.state.commentsSince = new Date(now).toISOString(); f.store.state.lastCommentReconcileAt = new Date(now).toISOString();
  const note = f.comment('@example-bot 延迟可见'); note.created_at = new Date(now - 1_800_000).toISOString();
  const queries: string[] = [];
  const api: Api = async (endpoint, method, body): Promise<any> => {
    queries.push(endpoint);
    if (endpoint.includes('/issues/comments?')) return [];
    return f.api(endpoint, method, body);
  };
  await pollConversations(f.config, f.store, api, now + 60_000); assert.equal(f.job.messages?.length ?? 0, 0);
  await pollConversations(f.config, f.store, api, now + 900_000); assert.equal(f.job.messages?.length, 1);
  assert.ok(queries.some(query => query.includes('/issues/ICOM1/comments')));
});

test('future record timestamps cannot move the cursor past local time and an interrupted full scan is never checkpointed', async t => {
  const f = fixture(t), now = Date.now(); f.config.commentWatchSince = new Date(now - 60_000).toISOString();
  const note = f.comment('@example-bot 时钟漂移'); note.created_at = new Date(now + 86_400_000).toISOString();
  const api: Api = async (endpoint, method, body): Promise<any> => {
    if (endpoint.includes('/issues/ICOM1/comments')) throw new Error('Pagination failed');
    return f.api(endpoint, method, body);
  };
  await assert.rejects(pollConversations(f.config, f.store, api, now), /Pagination/);
  assert.equal(f.store.state.commentsSince, undefined); assert.equal(f.store.state.lastCommentReconcileAt, undefined);
  await pollConversations(f.config, f.store, f.api, now);
  assert.equal(Date.parse(f.store.state.commentsSince!), now);
});

test('one broken thread binding does not hold back another Issue and partial global pagination never advances the cursor', async t => {
  const f = fixture(t), now = Date.now(); f.job.threadId = undefined;
  const second: Job = { ...f.job, id: 2, number: 'ICOM2', threadId: THREAD, reporter: 'reporter', messages: undefined };
  f.store.state.jobs['2'] = second;
  f.comment('@example-bot 原线程记录缺失'); const other = f.comment('@example-bot 第二个任务'); other.target.issue = { id: 2, number: 'ICOM2' };
  const api: Api = async (endpoint, method, body): Promise<any> => {
    if (endpoint.includes('/issues/ICOM1/comments') || endpoint.includes('/issues/ICOM2/comments')) return [];
    return f.api(endpoint, method, body);
  };
  await assert.rejects(pollConversations(f.config, f.store, api, now), /thread binding/);
  assert.equal(second.status, 'queued'); assert.equal(f.job.status, 'done');
  const cursor = f.store.state.commentsSince;
  const broken: Api = async (endpoint): Promise<any> => {
    if (endpoint.includes('page=2')) throw new Error('Page two unavailable');
    return Array.from({ length: 100 }, (_, index) => ({ ...other, id: 1000 + index }));
  };
  await assert.rejects(pollConversations(f.config, f.store, broken, now + 60_000), /Page two/);
  assert.equal(f.store.state.commentsSince, cursor);
});

test('a finishing worker and the poller share one outbound operation and never accept a zero comment receipt', async t => {
  const f = fixture(t); let release!: () => void, reads = 0;
  const barrier = new Promise<void>(resolve => { release = resolve; });
  const api: Api = async (endpoint, method, body): Promise<any> => { if (method !== 'POST') { reads++; await barrier; } return f.api(endpoint, method, body); };
  const first = publishNotice(f.config, f.store, f.job, api, 'shared', '同一个问题');
  const second = publishNotice(f.config, f.store, f.job, api, 'shared', '同一个问题');
  assert.equal(first, second); release(); const receipts = await Promise.all([first, second]);
  assert.equal(receipts[0], receipts[1]); assert.equal(f.posts, 1); assert.equal(reads, 1);
  const malformed: Api = async (_endpoint, method): Promise<any> => method === 'POST' ? { id: 0 } : [];
  await assert.rejects(publishNotice(f.config, f.store, f.job, malformed, 'invalid', '问题'), /receipt missing/);
  assert.equal(f.job.notices?.invalid.commentId, undefined);
});
