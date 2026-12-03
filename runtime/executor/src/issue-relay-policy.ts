import { fileURLToPath } from 'node:url';
import type { Result } from './issue-relay-core.ts';

export const issueSkillPath = fileURLToPath(new URL('./skills/issue-relay-issue/SKILL.md', import.meta.url));

export const agentDeliveryPolicy = `使用 $issue-relay-issue（${issueSkillPath}）。`;

// Prompts guide the model; outbound sinks also reject internal-process wording.
// Do not silently strip text: the native thread must rewrite it accurately.
export function assertPublicCopy(value: string) {
  if (/个人\s*(?:(?:交付|开发)\s*)?(?:工作流|交付流程|开发流程|交付规范|开发规范)|个人\s*(?:dev|开发分支)|personal\s+(?:(?:delivery|development|fork)\s+)?workflow|personal\s+(?:dev\b|development\s+branch)|(?:docs|scripts)\/personal\//i.test(value)) {
    const error = new Error('Public copy contains internal delivery details; rewrite it around the issue, behavior, verification and limitations.');
    error.name = 'PublicCopyViolation';
    throw error;
  }
}

export function assertPublicResult(result: Result) {
  for (const value of [result.title, result.body, result.reason]) assertPublicCopy(value);
}
