import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { resultSchema } from './issue-relay-core.ts';
import type { Runner } from './issue-relay-core.ts';

export function visibleRegisteredWorktrees(listing: string) {
  const worktrees: string[] = [];
  for (const field of listing.split('\0')) {
    if (!field.startsWith('worktree ')) continue;
    try {
      worktrees.push(fs.realpathSync(field.slice(9)));
    } catch (error) {
      // A worker's mount namespace can omit unrelated host worktrees.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  return worktrees;
}

export async function assertLinkedWorktree(repository: string, worktree: string, runner: Runner, signal: AbortSignal) {
  const root = fs.realpathSync(worktree);
  const commonArgs = ['rev-parse', '--path-format=absolute', '--git-common-dir'];
  const common = (await runner('git', commonArgs, { cwd: repository, signal })).trim();
  const worktreeCommon = (await runner('git', commonArgs, { cwd: root, signal })).trim();
  const gitDir = (await runner('git', ['rev-parse', '--absolute-git-dir'], { cwd: root, signal })).trim();
  if (root !== worktree || common !== worktreeCommon || path.dirname(gitDir) !== path.join(common, 'worktrees')) {
    throw new Error('Recorded Issue worktree is not linked to its repository');
  }
}

export async function withTaskManifest<T>(task: object, run: (manifestPath: string) => Promise<T>) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'issue-relay-task-'));
  const manifestPath = path.join(directory, 'task.json');
  try {
    fs.writeFileSync(manifestPath, JSON.stringify(task, null, 2), { mode: 0o600 });
    return await run(manifestPath);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

export type IssueResultFile = { schemaPath: string; resultPath: string; readResult: () => unknown };

export async function withIssueResultFile<T>(cwd: string, run: (result: IssueResultFile) => Promise<T>) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'issue-relay-result-'));
  const schemaFile = path.join(directory, 'result-schema.json');
  const resultFile = path.join('node_modules', '.cache', 'issue-relay-evidence', `result-${randomUUID()}.json`);
  const readResult = () => {
    const file = path.join(cwd, resultFile);
    if (!fs.existsSync(file)) throw new Error('Agent finished without writing the local Issue result file');
    return JSON.parse(readIssueResultFile(cwd, file));
  };
  try {
    fs.writeFileSync(schemaFile, JSON.stringify(resultSchema, null, 2), { mode: 0o600 });
    return await run({ schemaPath: schemaFile, resultPath: resultFile, readResult });
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

function readIssueResultFile(worktree: string, file: string) {
  const root = fs.realpathSync(worktree);
  const real = fs.realpathSync(path.resolve(root, file));
  const relative = path.relative(root, real);
  if (!relative || path.isAbsolute(relative) || relative === '..' || relative.startsWith(`..${path.sep}`)) {
    throw new Error('Result file is outside the Issue worktree');
  }
  const stat = fs.statSync(real);
  if (!stat.isFile() || stat.size > 1024 * 1024) throw new Error('Invalid Issue result file');
  if (spawnSync('git', ['check-ignore', '-q', '--', relative], { cwd: root }).status !== 0) {
    throw new Error('Put the Issue result file in a Git-ignored location');
  }
  return fs.readFileSync(real, 'utf8');
}

// A text-only reply may retain interrupted work, but must not change that work.
export async function workspaceSnapshot(worktree: string, runner: Runner, signal: AbortSignal) {
  const git = (...args: string[]) => runner('git', args, { cwd: worktree, signal });
  const head = (await git('rev-parse', 'HEAD')).trim(), index = (await git('write-tree')).trim();
  const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
  const diff = hash(await git('diff', '--binary', 'HEAD'));
  const files = (await git('ls-files', '--others', '--exclude-standard', '-z')).split('\0').filter(Boolean).sort();
  const untracked = hash(JSON.stringify(files.map(file => {
    const absolute = path.join(worktree, file), stat = fs.lstatSync(absolute);
    return [file, stat.mode, stat.isSymbolicLink() ? fs.readlinkSync(absolute) : hash(fs.readFileSync(absolute))];
  })));
  return { head, index, diff, untracked, dirty: Boolean((await git('status', '--porcelain')).trim()) };
}
