import { readFileSync } from 'node:fs';

const entries = readFileSync(0, 'utf8').trim().split('\n');
const allowed = /^package\/(?:LICENSE|README(?:\.zh-CN)?\.md|package\.json|examples\/config\.example\.json|dist\/(?:[a-z-]+\.(?:m?js)|issue-relay-issue-completion-policy\.json|skills\/issue-relay-issue\/(?:SKILL\.md|references\/[a-z-]+\.md)))$/;
for (const entry of entries) {
  if (!allowed.test(entry) || /(?:\.test\.|-test-fixtures\.)/.test(entry)) throw new Error(`Unexpected package entry: ${entry}`);
}
for (const entry of [
  'package/LICENSE',
  'package/dist/issue-relay.js',
  'package/dist/check-upstream-pr.mjs',
  'package/dist/skills/issue-relay-issue/SKILL.md',
  'package/examples/config.example.json',
]) {
  if (!entries.includes(entry)) throw new Error(`Missing package entry: ${entry}`);
}
