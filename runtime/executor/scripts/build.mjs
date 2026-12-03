import { execFileSync } from 'node:child_process';
import { chmodSync, cpSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const file = relative => fileURLToPath(new URL(relative, import.meta.url));
const dist = file('../dist');
rmSync(dist, { recursive: true, force: true });
execFileSync(process.execPath, [file('../node_modules/typescript/bin/tsc'), '-p', file('../tsconfig.build.json')], { stdio: 'inherit' });
cpSync(file('../src/skills'), file('../dist/skills'), { recursive: true });
cpSync(file('../src/issue-relay-issue-completion-policy.json'), file('../dist/issue-relay-issue-completion-policy.json'));
cpSync(file('../src/check-upstream-pr.mjs'), file('../dist/check-upstream-pr.mjs'));
chmodSync(file('../dist/issue-relay.js'), 0o755);
