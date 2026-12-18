import { GitHubApiError, pages, run } from './issue-relay-core.ts';
import type { Api, Config, GitHubPrCi, Job, Runner, Store } from './issue-relay-core.ts';
import { closeGitHubMergedIssue, isGitHubMergeCandidate } from './issue-relay-issue-state.ts';
import { advanceGitHubAutoMerge, hasGitHubMergeGate, matchesGitHubPull, verifyGitHubMerge } from './issue-relay-github-merge.ts';
import type { GitHubPull } from './issue-relay-github-merge.ts';

type Run = {
  id: number; run_attempt: number; path: string; event: string; head_sha: string;
  status: string; conclusion: string | null;
  pull_requests: { number: number; base: { ref: string } }[];
};
type ActionJob = { name: string; status: string; conclusion: string | null;
  steps?: { name: string; conclusion: string | null }[] };

async function inspect(config: Config, api: Api, pull: GitHubPull, previous?: GitHubPrCi): Promise<GitHubPrCi> {
  const { workflow, requiredJob } = config.githubPrCi!;
  const endpoint = `/repos/${config.upstream}/actions/runs`;
  const headSha = pull.head.sha;
  const candidate = { headSha, workflow, requiredJob };
  const query = `event=pull_request&head_sha=${headSha}&per_page=100`;
  const response = await api<{ workflow_runs: Run[] }>(`${endpoint}?${query}`);
  const matched = response.workflow_runs.filter(run => run.event === 'pull_request' && run.head_sha === headSha
    && run.pull_requests.some(pr => pr.number === pull.number && pr.base.ref === config.baseBranch))
    .sort((left, right) => right.id - left.id);
  // GitHub can fail before assigning a workflow or creating a check run.
  // A metadata edit can create a skipped run for an unchanged head without
  // running the configured job. Only an actual verification can replace its receipt.
  const run = matched.find(run => run.path === `.github/workflows/${workflow}` && run.conclusion !== 'skipped')
    ?? matched.find(run => run.path === 'BuildFailed' && run.conclusion === 'startup_failure');
  if (!run) return { ...candidate, status: 'waiting' };
  const source = { ...candidate, runId: run.id, attempt: run.run_attempt };
  if (run.status !== 'completed') return { ...source, status: 'running' };
  if (run.conclusion === 'startup_failure') return { ...source, status: 'startup_failure', conclusion: run.conclusion };
  if (run.conclusion !== 'success') return { ...source, status: 'failed', conclusion: run.conclusion ?? 'unknown' };
  if (previous?.headSha === headSha && previous.runId === run.id && previous.attempt === run.run_attempt
    && previous.workflow === workflow && previous.requiredJob === requiredJob && ['passed', 'failed'].includes(previous.status)) return previous;

  const jobs = await pages<ActionJob>(async <T>(path: string) => (await api<{ jobs: T }>(path)).jobs,
    `${endpoint}/${run.id}/attempts/${run.run_attempt}/jobs`);
  const checks = jobs.filter(job => job.name === requiredJob);
  if (checks.length === 0 && config.baseBranch === 'alpha' && requiredJob === 'Verified source'
    && jobs.some(job => job.name === 'Check Software Factory receipt' && job.conclusion === 'success'
      && job.steps?.some(step => step.name === 'Defer Alpha verification until review publication' && step.conclusion === 'success'))) {
    return { ...source, status: 'waiting' };
  }
  const check = checks.length === 1 ? checks[0] : undefined;
  const passed = check?.status === 'completed' && check.conclusion === 'success';
  return { ...source, status: passed ? 'passed' : 'failed', conclusion: check?.conclusion ?? 'required_job_missing_or_ambiguous' };
}

export function trackGitHubPulls(liveConfig: Config, store: Store, api: Api, signal: AbortSignal, runner: Runner = run) {
  const prefix = `https://github.com/${liveConfig.upstream}/pull/`;
  let nextScan = 0;
  let backoff = 60_000;
  return async () => {
    const config = { ...liveConfig };
    const sameCiPolicy = () => config.githubPrCi === liveConfig.githubPrCi;
    const mayCloseIssue = () => liveConfig.githubIssueLifecycle === true && config.label === liveConfig.label;
    const mayMerge = () => liveConfig.githubAutoMerge === true && sameCiPolicy() && config.label === liveConfig.label
      && config.githubPrAttachments === liveConfig.githubPrAttachments;
    const now = Date.now();
    if ((!config.githubPrCi && !config.githubIssueLifecycle) || signal.aborted || now < nextScan) return;
    const candidates = new Map<number, Job>();
    for (const job of Object.values(store.state.jobs)) {
      if (!job.pr?.startsWith(prefix) || job.githubIssueClosedPr === job.pr
        || job.liveVerificationPending && job.githubMerge?.status === 'merged' && job.githubMerge.headSha === job.commit) continue;
      if (!config.githubPrCi && !isGitHubMergeCandidate(job)) continue;
      const number = job.pr.slice(prefix.length);
      if (/^[1-9]\d*$/.test(number) && Number.isSafeInteger(Number(number))) candidates.set(Number(number), job);
    }
    if (!candidates.size) return;
    nextScan = Infinity;
    try {
      const endpoint = `/repos/${config.upstream}/pulls`;
      const pulls = await pages<GitHubPull>(api, `${endpoint}?state=open&base=${encodeURIComponent(config.baseBranch)}`);
      const open = new Map(pulls.map(pull => [pull.number, pull]));
      if (config.githubIssueLifecycle || config.githubAutoMerge) {
        for (const [number, job] of candidates) {
          if (open.has(number) || !isGitHubMergeCandidate(job)) continue;
          const pull = await api<GitHubPull>(`${endpoint}/${number}`);
          if (pull.number === number && pull.state === 'closed' && pull.merged === true
            && matchesGitHubPull(config, job, pull) && pull.head.sha === job.commit) {
            if (config.githubAutoMerge && job.githubMerge?.headSha === pull.head.sha && job.githubMerge.status !== 'merged') {
              const mergeSha = await verifyGitHubMerge(config, api, pull);
              if (!mergeSha) throw new Error(`Missing merge commit for PR #${number}`);
              store.update(job, { githubMerge: { headSha: pull.head.sha, status: 'merged', mergeSha } });
            }
            if (config.githubIssueLifecycle) await closeGitHubMergedIssue(config, store, job, `${prefix}${number}`, pull.head.sha, api, signal, mayCloseIssue);
          }
        }
      }
      let mergeGate: Promise<boolean> | undefined;
      for (const [number, job] of candidates) {
        const pull = open.get(number);
        if (!config.githubPrCi || !sameCiPolicy() || pull?.state !== 'open' || !matchesGitHubPull(config, job, pull)) continue;
        const previous = job.prCi;
        const result = await inspect(config, api, pull, previous);
        const changed = JSON.stringify(result) !== JSON.stringify(previous);
        if (changed && result.status === 'passed') {
          const current = await api<GitHubPull>(`${endpoint}/${pull.number}`);
          if (current.state !== 'open' || !matchesGitHubPull(config, job, current) || current.head.sha !== result.headSha) continue;
        }
        signal.throwIfAborted();
        if (!sameCiPolicy() || job.pr !== `${prefix}${pull.number}` || job.prCi !== previous) continue;
        if (changed) {
          store.update(job, { prCi: result });
          console.log(`PR #${pull.number} ${config.githubPrCi.requiredJob} at ${result.headSha}: ${result.status}${result.runId ? ` (run ${result.runId})` : ''}`);
        }
        if (config.githubAutoMerge) {
          await advanceGitHubAutoMerge(config, store, job, pull, job.prCi!, api, runner, signal,
            () => mergeGate ??= hasGitHubMergeGate(config, api), mayMerge);
        }
      }
      if (store.state.lastPrCiError) {
        delete store.state.lastPrCiError;
        store.save();
      }
      backoff = 60_000;
      nextScan = now + backoff;
    } catch (error) {
      backoff = Math.min(backoff * 2, 30 * 60_000);
      nextScan = Math.max(Date.now() + backoff, error instanceof GitHubApiError ? error.retryAt ?? 0 : 0);
      if (signal.aborted) return;
      const message = (error instanceof Error ? error.message : String(error)).slice(0, 1000);
      if (message !== store.state.lastPrCiError) {
        store.state.lastPrCiError = message;
        store.save();
        console.warn(`GitHub PR scan failed: ${message}`);
      }
    }
  };
}
