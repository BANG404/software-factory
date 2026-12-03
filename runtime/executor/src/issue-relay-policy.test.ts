import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Store } from './issue-relay-core.ts';
import { agentDeliveryPolicy, assertPublicCopy, assertPublicResult, issueSkillPath } from './issue-relay-policy.ts';
import { publishNotice } from './issue-relay-conversation.ts';
import { fixtureDaemon, readTaskManifest, taskManifestPath } from './issue-relay-test-fixtures.ts';
import { runNative } from './issue-relay-native.ts';
import type { Config, Job } from './issue-relay-core.ts';

function fixture(t: any) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'issue-relay-public-copy-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const config: Config = { commentWakeRules: [{ mention: 'example-bot' }, { mention: 'example-fork' }], repositoryPath: path.join(root, 'source'), stateDirectory: path.join(root, 'state'), upstream: 'example-org/example-project', fork: 'example-fork/example-project',
    upstreamRemote: 'origin', forkRemote: 'contributor', baseBranch: 'dev', label: 'issue-relay', intervalSeconds: 60, jobTimeoutSeconds: 7200,
    sharedDaemonSocket: path.join(root, 'fixture-daemon.sock'), giteeBin: 'fake-gitee' };
  const store = new Store(config);
  const job: Job = { id: 1, number: 'IPUBLIC1', status: 'running', phase: 'agent', attempts: 1, updatedAt: '', branch: 'codex/test', worktree: path.join(root, 'native') };
  store.state.jobs['1'] = job; store.save();
  return { config, store, job };
}

test('public copy accepts issue facts and validation limitations but rejects internal workflow details', () => {
  assert.doesNotThrow(() => assertPublicCopy('修复已提交 PR。47 项回归通过；浏览器 E2E 尚未执行，需要补充测试环境。'));
  assert.doesNotThrow(() => assertPublicCopy('修复用户个人设置页面的刷新问题。'));
  for (const body of ['按个人交付工作流提交 PR', '遵循个人开发规范', '已合入个人 dev', 'following the personal delivery workflow', 'merged into personal dev', '参见 docs/personal/development-workflow.md']) {
    assert.throws(() => assertPublicCopy(body), error => error instanceof Error && error.name === 'PublicCopyViolation');
  }
  assert.throws(() => assertPublicResult({ status: 'blocked', worktreePath: '/fixture', title: '', body: '', reason: '请确认个人交付工作流', tests: [] }), /internal delivery details/);
});

test('an Issue reply containing private workflow details is stopped before any API access', async t => {
  const f = fixture(t); let calls = 0;
  await assert.rejects(publishNotice(f.config, f.store, f.job, async () => { calls++; return {} as any; }, 'reply',
    '已按个人交付工作流完成。'), /internal delivery details/);
  assert.equal(calls, 0); assert.equal(f.job.notices, undefined);
});

test('cached notices also cannot publish older internal-process wording', async t => {
  const f = fixture(t); let calls = 0;
  f.store.update(f.job, { notices: { reply: { body: '合入个人 dev 后提交。' } } });
  await assert.rejects(publishNotice(f.config, f.store, f.job, async () => { calls++; return {} as any; }, 'reply',
    '修复已提交 PR。'), /internal delivery details/);
  assert.equal(calls, 0); assert.equal(f.job.notices?.reply.attempted, undefined);
});

test('native results are checked and the first dispatch invokes the Issue skill', async t => {
  const f = fixture(t);
  await fixtureDaemon(t, f.config.sharedDaemonSocket, ({ prompt }) => {
    assert.ok(prompt.startsWith(agentDeliveryPolicy));
  });
  await assert.rejects(runNative(f.config, f.store, f.job, new AbortController().signal, {
    schemaPath: '', resultPath: '', readResult: () => ({ status: 'answered', worktreePath: f.job.worktree, title: '',
      body: '根据个人交付工作流已经完成。', reason: '', tests: [] }),
  }), /internal delivery details/);
});

test('first dispatch invokes the skill and retries send only the new handoff in the same thread', async t => {
  for (const resumed of [false, true]) {
    await t.test(resumed ? 'retry' : 'first turn', async t => {
      const f = fixture(t);
      f.job.threadId = resumed ? '018cc251-f400-7000-8000-000000000001' : undefined;
      f.job.baseSha = 'a'.repeat(40);
      const url = 'https://diagnostics.example.test/download/logs.zip';
      f.config.upstream = 'fixture/example-project';
      f.config.trustedReplyUsers = ['maintainer'];
      const resultPath = 'node_modules/.cache/result-current.json';
      const schemaPath = '/fixture/result-schema.json';
      let manifestPath: string | undefined;
      const answer = { status: 'answered', worktreePath: f.job.worktree, title: '', body: '已核对诊断资料。', reason: '', tests: [] };
      if (resumed) {
        f.job.messages = [{ id: 12, author: 'example-fork', body: `@example-bot 诊断 ZIP：${url}`, status: 'delivered' }];
        f.job.previousPrs = ['https://gitee.com/example-org/example-project/pulls/77'];
      }
      await fixtureDaemon(t, f.config.sharedDaemonSocket, turn => {
        assert.equal(turn.resumed, resumed);
        if (resumed) assert.equal(turn.threadId, f.job.threadId);
        manifestPath = taskManifestPath(turn.prompt);
        assert.ok(manifestPath);
        const handoff = `读取任务清单 ${JSON.stringify(manifestPath)}。`;
        assert.deepEqual(turn.prompt.split('\n'), resumed
          ? [agentDeliveryPolicy, `继续处理 Issue ${f.job.number}。`, handoff]
          : [agentDeliveryPolicy, `处理 Issue ${f.job.number}。`, handoff]);
        assert.deepEqual(readTaskManifest(turn.prompt), {
          issue: f.job.number, repository: f.config.upstream, giteeBin: f.config.giteeBin,
          trustedReplyUsers: ['example-fork', 'fixture', 'maintainer'], skillPath: issueSkillPath,
          coverage: { scope: 'changed-branches', baseline: f.job.baseSha, minimumPercent: 80, artifact: 'Istanbul coverage-final.json' },
          ...(resumed ? { previousPr: f.job.previousPrs![0] } : {}), result: { schemaPath, path: resultPath },
        });
        return answer;
      });
      const result = await runNative(f.config, f.store, f.job, new AbortController().signal, {
        schemaPath, resultPath, readResult: () => JSON.parse(fs.readFileSync(path.join(f.job.worktree, resultPath), 'utf8')),
      });
      assert.deepEqual(result, answer);
      assert.ok(manifestPath && !fs.existsSync(manifestPath));
    });
  }
});
