import { askForInput } from './issue-relay-conversation.ts';
import { isHumanBlocker } from './issue-relay-core.ts';
import type { Api, Blocker, Config, Job, Store } from './issue-relay-core.ts';
import { recordTechnicalFailure } from './issue-relay-autonomy.ts';

export async function superviseFailure(config: Config, store: Store, job: Job, api: Api, error: unknown, signal: AbortSignal) {
  signal.throwIfAborted();
  const reason = error instanceof Error ? error.message : String(error);
  if (job.pendingNotice && !job.pendingInput) {
    store.update(job, { status: 'attention', phase: 'reconciling-issue-notice', error: reason });
    return;
  }
  if (job.issueCompletionPending) {
    store.update(job, { status: 'attention', phase: 'confirming-issue-completion', error: reason });
    return;
  }
  const blocker = error instanceof Error && 'blocker' in error ? (error as Error & { blocker?: Blocker }).blocker : undefined;
  if (isHumanBlocker(blocker) && reason.trim()) {
    await askForInput(config, store, job, api, reason, Date.now(), blocker);
    return;
  }
  const pending = job.pendingInput;
  if (pending && !pending.needsReview && pending.reason.trim() && isHumanBlocker(pending.blocker)) {
    await askForInput(config, store, job, api, pending.reason, Date.now(), pending.blocker);
    return;
  }
  recordTechnicalFailure(store, job, reason);
}
