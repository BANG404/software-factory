import { eligible, readIssue, sameIdentity } from './issue-relay-core.ts';
import type { Api, Config, GitHubPrCi, Job, Runner, Store } from './issue-relay-core.ts';
import { issueStateLock, isGitHubMergeCandidate } from './issue-relay-issue-state.ts';
import { githubDisplayMedia } from './issue-relay-github-attachments.ts';

export type GitHubPull = {
  number: number; state: string; merged?: boolean; merge_commit_sha?: string; draft?: boolean;
  node_id?: string; auto_merge?: { merge_method: string } | null;
  base: { ref: string; repo: { full_name: string } };
  head: { ref: string; sha: string; repo: { full_name: string } | null };
};
export type GitHubMerge = {
  headSha: string; status: 'waiting' | 'enabled' | 'merged'; reason?: string; mergeSha?: string;
};
const graph = async <T>(api: Api, query: string, variables: object): Promise<T> => {
  const { data, errors } = await api<{ data?: T; errors?: { message: string }[] }>('/graphql', 'POST', { query, variables });
  if (!data || errors?.length) throw new Error(errors?.map(error => error.message).join('; ') || 'Empty GitHub GraphQL response');
  return data;
};

export function matchesGitHubPull(config: Config, job: Job, pull: GitHubPull) {
  return pull.base?.ref === config.baseBranch && pull.head?.ref === job.branch
    && sameIdentity(config, pull.base.repo?.full_name, config.upstream)
    && sameIdentity(config, pull.head.repo?.full_name, config.fork) && /^[\da-f]{40}$/.test(pull.head.sha);
}

export async function verifyGitHubMerge(config: Config, api: Api, pull: GitHubPull): Promise<string | undefined> {
  const mergeSha = pull.merge_commit_sha;
  if (pull.state !== 'closed' || pull.merged !== true || !mergeSha || !/^[\da-f]{40}$/.test(mergeSha)) return;
  const repository = `/repos/${config.upstream}`;
  const commit = await api<{ parents: { sha: string }[] }>(`${repository}/commits/${mergeSha}`);
  if (commit.parents.length !== 2 || commit.parents[1].sha !== pull.head.sha) throw new Error('GitHub merge commit does not identify the verified PR head');
  const comparison = await api<{ status: string }>(`${repository}/compare/${mergeSha}...${encodeURIComponent(config.baseBranch)}`);
  if (!['ahead', 'identical'].includes(comparison.status)) throw new Error('GitHub merge commit is absent from the destination branch');
  return mergeSha;
}

export async function hasGitHubMergeGate(config: Config, api: Api) {
  const rules = await api<{ type: string; parameters?: { required_status_checks?: { context: string }[] } }[]>(
    `/repos/${config.upstream}/rules/branches/${encodeURIComponent(config.baseBranch)}`);
  return rules.some(rule => rule.type === 'pull_request')
    && rules.some(rule => rule.type === 'required_status_checks'
      && rule.parameters?.required_status_checks?.some(check => check.context === config.githubPrCi!.requiredJob));
}

type MergeStatus = { headRefOid: string; baseRefName: string; state: string; isDraft: boolean; mergeable: string; mergeStateStatus: string;
  reviewDecision: string | null; autoMergeRequest: { mergeMethod: string } | null };
type ReviewThreads = { nodes: { isResolved: boolean }[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } };

async function readMergeStatus(api: Api, id: string) {
  const { node } = await graph<{ node: MergeStatus }>(api, `query($id: ID!) { node(id: $id) { ... on PullRequest {
    headRefOid baseRefName state isDraft mergeable mergeStateStatus reviewDecision autoMergeRequest { mergeMethod }
  } } }`, { id });
  return node;
}

async function reviewsResolved(api: Api, id: string) {
  let cursor: string | null = null;
  for (;;) {
    const { node } = await graph<{ node: { reviewThreads: ReviewThreads } }>(api,
      `query($id: ID!, $cursor: String) { node(id: $id) { ... on PullRequest {
        reviewThreads(first: 100, after: $cursor) { nodes { isResolved } pageInfo { hasNextPage endCursor } }
      } } }`, { id, cursor });
    if (node.reviewThreads.nodes.some(thread => !thread.isResolved)) return false;
    if (!node.reviewThreads.pageInfo.hasNextPage) return true;
    cursor = node.reviewThreads.pageInfo.endCursor;
    if (!cursor) throw new Error('GitHub omitted a review thread cursor');
  }
}

export async function advanceGitHubAutoMerge(config: Config, store: Store, job: Job, pull: GitHubPull, ci: GitHubPrCi,
  api: Api, runner: Runner, signal: AbortSignal, gate: () => Promise<boolean>, stillEnabled = () => true) {
  await issueStateLock(job).run(async () => {
    const pr = `https://github.com/${config.upstream}/pull/${pull.number}`;
    const headSha = pull.head.sha;
    const valid = () => isGitHubMergeCandidate(job) && job.pr === pr && job.commit === headSha && job.prCi === ci;
    if (!valid() || !stillEnabled() || ci.headSha !== headSha || !pull.node_id || pull.draft) return;
    const record = (status: GitHubMerge['status'], reason?: string, mergeSha?: string) => {
      if (!valid()) return;
      const value = { headSha, status, reason, mergeSha };
      if (JSON.stringify(value) !== JSON.stringify(job.githubMerge)) store.update(job, { githubMerge: value });
    };
    if (config.githubPrAttachments && githubDisplayMedia(job.validationReceipt!.artifacts).length
      && job.githubAttachments?.sourceCommit !== headSha) return record('waiting', 'PR attachments are pending');
    if (['startup_failure', 'failed'].includes(ci.status)) return record('waiting', 'Required CI has failed');
    if (!await gate()) return record('waiting', 'The target branch does not enforce the configured GitHub check and PR rules');

    const state = await readMergeStatus(api, pull.node_id);
    if (state.state !== 'OPEN' || state.isDraft || state.baseRefName !== config.baseBranch || state.headRefOid !== headSha) return;
    if (state.mergeable !== 'MERGEABLE' || !['CLEAN', 'BLOCKED', 'UNSTABLE'].includes(state.mergeStateStatus)) {
      return record('waiting', `GitHub merge state: ${state.mergeStateStatus}`);
    }
    if (state.reviewDecision === 'CHANGES_REQUESTED') return record('waiting', 'Changes requested in review');
    if (state.autoMergeRequest) {
      return state.autoMergeRequest.mergeMethod === 'MERGE'
        ? record('enabled') : record('waiting', 'A different merge method is already queued');
    }
    const direct = state.mergeStateStatus === 'CLEAN';
    if (direct && ci.status !== 'passed') return record('waiting', 'The exact PR head is awaiting its CI receipt');
    if (direct && (state.reviewDecision === 'REVIEW_REQUIRED' || !await reviewsResolved(api, pull.node_id))) {
      return record('waiting', 'Required PR review is pending');
    }
    const issue = await readIssue(api, config, job.number);
    if (issue.id !== job.id || issue.number !== job.number || !eligible(issue, config)) return record('waiting', 'Issue authorization is no longer active');
    signal.throwIfAborted();
    if (!valid() || !stillEnabled()) return;
    const subject = `Merge pull request #${pull.number}`, body = 'Merge verified source.';
    record('waiting', 'Reconciling GitHub merge request');
    let failure: unknown;
    try {
      if (direct) {
        await runner(config.ghBin ?? 'gh', ['pr', 'merge', String(pull.number), '--repo', `github.com/${config.upstream}`,
          '--merge', '--match-head-commit', headSha, '--subject', subject, '--body', body],
        { cwd: config.repositoryPath, signal, finishOnInterrupt: true });
      } else {
        await graph(api, `mutation($id: ID!, $head: GitObjectID!, $subject: String!, $body: String!) {
          enablePullRequestAutoMerge(input: {pullRequestId: $id, expectedHeadOid: $head, mergeMethod: MERGE,
            commitHeadline: $subject, commitBody: $body}) { pullRequest { id } }
        }`, { id: pull.node_id, head: headSha, subject, body });
      }
    } catch (error) { failure = error; }

    const saved = await api<GitHubPull>(`/repos/${config.upstream}/pulls/${pull.number}`);
    if (saved.number !== pull.number || !matchesGitHubPull(config, job, saved) || saved.head.sha !== headSha) return;
    if (saved.merged === true) {
      const sha = await verifyGitHubMerge(config, api, saved);
      if (sha) return record('merged', undefined, sha);
    }
    if (saved.auto_merge?.merge_method === 'merge') return record('enabled');
    if (!direct && saved.state === 'open' && (await readMergeStatus(api, pull.node_id)).mergeStateStatus === 'CLEAN') {
      // A check can pass between the decision and the auto-merge mutation. Read fresh CI on the next scan.
      return record('waiting', 'Merge readiness changed during the request');
    }
    if (failure) throw failure;
    throw new Error(`GitHub did not confirm merge or auto-merge for PR #${pull.number}`);
  }, signal);
}

export async function disableAutoMergeBeforePush(config: Config, job: Job, api: Api, remoteHead: string, signal: AbortSignal) {
  const number = job.pr?.split('/').at(-1);
  if (!number || !/^[1-9]\d*$/.test(number) || job.pr !== `https://github.com/${config.upstream}/pull/${number}`) return;
  const endpoint = `/repos/${config.upstream}/pulls/${number}`;
  const pull = await api<GitHubPull>(endpoint);
  if (String(pull.number) !== number || pull.state !== 'open' || !matchesGitHubPull(config, job, pull) || pull.head.sha !== remoteHead) {
    throw new Error('PR changed before its replacement head could be pushed');
  }
  if (!pull.auto_merge) return;
  if (!pull.node_id) throw new Error('GitHub did not return the ID needed to disable auto-merge');
  signal.throwIfAborted();
  let failure: unknown;
  try {
    await graph(api, `mutation($id: ID!) {
      disablePullRequestAutoMerge(input: {pullRequestId: $id}) { pullRequest { id } }
    }`, { id: pull.node_id });
  } catch (error) { failure = error; }
  const saved = await api<GitHubPull>(endpoint);
  if (saved.number !== pull.number || saved.state !== 'open' || !matchesGitHubPull(config, job, saved)
    || saved.head.sha !== remoteHead || saved.auto_merge) {
    if (failure) throw failure;
    throw new Error('GitHub did not confirm auto-merge was disabled for the existing PR head');
  }
}
