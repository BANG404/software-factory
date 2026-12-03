import { createHash } from 'node:crypto';

export type CommentWakeRule = { mention?: string; command?: string };
export type IssueCandidate = { id: number; number: string; state: string; labels: { name: string }[] };
export type ListenerSnapshot = {
  id: string;
  label: string;
  commentWakeRules?: CommentWakeRule[];
  issues: IssueCandidate[];
  comments: { id: number; body: string }[];
};
export type ListenerSelection = { id: string; issues: number[]; comments: number[] };
export type IssueCompletionPolicy = {
  readonly version: string;
  readonly onVerifiedDelivery: 'mark-completed' | 'leave-open';
};
export type ListenerCommit = ListenerSelection & { issueCompletionPolicy: IssueCompletionPolicy };

export function defineIssueCompletionPolicy(onVerifiedDelivery: unknown): IssueCompletionPolicy | undefined {
  if (onVerifiedDelivery !== 'mark-completed' && onVerifiedDelivery !== 'leave-open') return;
  const version = 'v1-' + createHash('sha256').update(onVerifiedDelivery).digest('hex').slice(0, 16);
  return { version, onVerifiedDelivery };
}

export function readIssueCompletionPolicy(input: unknown): IssueCompletionPolicy | undefined {
  if (!input || typeof input !== 'object') return;
  const { version, onVerifiedDelivery } = input as Partial<IssueCompletionPolicy>;
  const expected = defineIssueCompletionPolicy(onVerifiedDelivery);
  if (expected && expected.version === version) return expected;
}

export function mentionsAccount(body: string, aliases: string[]) {
  return aliases.some(alias => new RegExp(`(^|[^\\w@])@${alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w.-])`, 'i').test(body));
}

export const DEFAULT_COMMENT_WAKE_RULES = [{ command: '/issue-relay' }];

export function isResumeComment(body: string, rules: readonly CommentWakeRule[] = DEFAULT_COMMENT_WAKE_RULES) {
  const firstToken = body.trimStart().split(/\s/, 1)[0];
  return rules.some(rule => (!rule.mention || mentionsAccount(body, [rule.mention]))
    && (!rule.command || firstToken === rule.command));
}

export function matchesIssue(issue: IssueCandidate, label: string) {
  return Number.isSafeInteger(issue.id) && issue.id > 0 && /^[A-Z0-9]+$/.test(issue.number)
    && ['open', 'progressing'].includes(issue.state) && issue.labels?.some(item => item.name === label);
}

export function selectGiteeEvents(snapshot: ListenerSnapshot): ListenerSelection {
  return {
    id: snapshot.id,
    issues: [...new Set(snapshot.issues.filter(issue => matchesIssue(issue, snapshot.label)).map(issue => issue.id))],
    comments: [...new Set(snapshot.comments.filter(comment => isResumeComment(comment.body, snapshot.commentWakeRules)).map(comment => comment.id))],
  };
}
