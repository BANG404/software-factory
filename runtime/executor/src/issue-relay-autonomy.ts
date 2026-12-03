import { isHumanBlocker } from './issue-relay-core.ts';
import type { Job, Store } from './issue-relay-core.ts';

export function recordTechnicalFailure(store: Store, job: Job, reason: string) {
  store.update(job, { status: 'attention', phase: 'technical-failure', error: reason,
    recoveryPending: undefined, pendingInput: undefined,
    pendingNotice: job.pendingNotice === job.pendingInput?.key ? undefined : job.pendingNotice,
    result: job.commit ? job.result : undefined });
}

// Reassess old questions in their original threads once. Existing confirmed
// requests for genuinely external information keep their receipt and wait state.
export function reviewLegacyQuestions(store: Store) {
  if (store.state.autonomyPolicyVersion === 1) return 0;
  let reviewed = 0;
  for (const job of Object.values(store.state.jobs)) {
    if (job.status !== 'awaiting-input' || !job.pendingInput || isHumanBlocker(job.pendingInput.blocker)) continue;
    const reason = job.pendingInput.reason;
    store.update(job, { status: 'queued', phase: 'reviewing-question', autoRecoveryCount: 0,
      pendingInput: { ...job.pendingInput, needsReview: true },
      pendingNotice: job.pendingNotice === job.pendingInput.key ? undefined : job.pendingNotice,
      recoveryPending: { phase: 'agent', reason: `重新自主评估此前的人工问题：${reason}。相关测试、覆盖率、候选清理和依赖分析均已授权，不需要请求许可；先自行解决。只有明确缺少外部业务事实、私有访问或新增受限操作许可，才附完整 blocker 证据。` } });
    reviewed++;
  }
  store.state.autonomyPolicyVersion = 1; store.save();
  return reviewed;
}
