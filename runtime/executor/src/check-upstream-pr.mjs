import { execFileSync, spawnSync } from 'node:child_process';

const [base = 'origin/main', head = 'HEAD', ...extra] = process.argv.slice(2);
if (extra.length || base.startsWith('-') || head.startsWith('-')) {
  throw new Error('Usage: node check-upstream-pr.mjs [base] [head]');
}

const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
// Resolve user-supplied revisions before passing them into revision ranges.
const baseSha = git('rev-parse', '--verify', `${base}^{commit}`).trim();
const headSha = git('rev-parse', '--verify', `${head}^{commit}`).trim();
const range = `${baseSha}...${headSha}`;
const finalPaths = git('diff', '--name-only', '-z', range, '--').split('\0').filter(Boolean);
const commitPaths = git('log', '--format=', '--name-only', '-z', `${baseSha}..${headSha}`, '--')
  .split('\0').map(value => value.replace(/^\n+/, '')).filter(Boolean);
const blocked = path => /(^|\/)AGENTS\.md$/.test(path)
  || /^(docs|scripts)\/personal\//.test(path)
  || /(^|\/)\.env(?:\.|$)/.test(path)
  || /\.(?:pem|key|p12|pfx|sqlite|sqlite3|dump)$/.test(path);
const denied = [...new Set([...finalPaths, ...commitPaths].filter(blocked))].sort();
if (denied.length) {
  console.error('Upstream delivery contains personal instructions, configuration or private files:');
  for (const path of denied) console.error(`  ${path}`);
  process.exitCode = 1;
} else if (!finalPaths.length) {
  console.error('No upstream changes to deliver.');
  process.exitCode = 1;
} else {
  const whitespace = spawnSync('git', ['diff', '--check', range, '--'], { stdio: 'inherit' });
  if (whitespace.error) throw whitespace.error;
  process.exitCode = whitespace.status ?? 1;
  if (process.exitCode === 0) {
    console.log(`Upstream file gate passed for ${finalPaths.length} changed file(s):`);
    for (const path of finalPaths) console.log(`  ${path}`);
  }
}
