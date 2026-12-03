import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { changedBranchCounts, changedCoverage, changedLines, coverageDiffArgs } from './issue-relay-diff-coverage.ts';

const loc = (first: number, last = first, endColumn = 4) => ({ start: { line: first, column: 0 }, end: { line: last, column: endColumn } });
const oneLine = (start: number) => [{ start, count: 1 }];

test('modified conditions check both outcomes and body changes exclude an unchanged alternative', () => {
  const coverage = {
    branchMap: {
      0: { loc: loc(2, 12), locations: [loc(4, 7), loc(9, 12)] },
      1: { loc: loc(5), locations: [loc(5), loc(5)] },
      2: { loc: loc(20), locations: [loc(20), {}] },
    },
    b: { 0: [1, 0], 1: [0, 0], 2: [1, 0] },
  };
  for (const [line, total, covered] of [[3, 2, 1], [6, 1, 1], [10, 1, 0], [20, 2, 1], [24, 0, 0]]) {
    assert.deepEqual(changedBranchCounts(coverage, oneLine(line), 'fixture.ts'), { total, covered });
  }
  assert.deepEqual(changedBranchCounts(coverage, [{ start: 2, count: 0 }], 'fixture.ts'), { total: 2, covered: 1 });
});

test('branch endpoints and missing coordinates do not expand changes to an adjacent line', () => {
  const coverage = { branchMap: { 0: { locations: [loc(5, 7, 0)] } }, b: { 0: [1] } };
  assert.deepEqual(changedBranchCounts(coverage, oneLine(7), 'case.ts'), { total: 0, covered: 0 });
  assert.deepEqual(changedBranchCounts(coverage, oneLine(6), 'case.ts'), { total: 1, covered: 1 });
  for (const bad of [
    { branches: { covered: 8, total: 10 } },
    { ...coverage, b: { 0: [-1] } },
    { ...coverage, b: { 0: [1, 1] } },
    { ...coverage, b: { 1: [1] } },
    { branchMap: { 0: { locations: [{}] } }, b: { 0: [1] } },
  ]) assert.throws(() => changedBranchCounts(bad, oneLine(6), 'case.ts'), /Invalid or unmapped raw/);
});

test('reports require mapped raw coverage only for surviving changed files', () => {
  const root = path.resolve('fixture');
  const coverage = { 'current.ts': { branchMap: {}, b: {} } };
  const diff = new Map([['current.ts', oneLine(1)]]);
  assert.deepEqual(changedCoverage([coverage], root, ['current.ts', 'removed.ts'], diff), [{ file: 'current.ts', total: 0, covered: 0 }]);
  assert.throws(() => changedCoverage([], root, ['current.ts'], diff), /coverage-final.json/);
  assert.throws(() => changedCoverage([coverage, coverage], root, ['current.ts'], diff), /combine matching branch maps/);
});

test('real Git diffs keep only the introduced hunks across rename, add, deletion and mode changes', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'issue-relay-coverage-git-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
  git('init', '-q'); git('config', 'user.name', 'test'); git('config', 'user.email', 'test@example.invalid'); git('config', 'core.filemode', 'true');
  const lines = Array.from({ length: 25 }, (_, index) => `export const a${index} = ${index};\n`).join('');
  for (const file of ['old name.ts', 'delete.ts', 'mode.ts', 'seam.ts']) fs.writeFileSync(path.join(root, file), file + '\n' + lines);
  git('add', '.'); git('commit', '-qm', 'base');
  assert.deepEqual(changedLines(git(...coverageDiffArgs, 'HEAD')), new Map());
  fs.renameSync(path.join(root, 'old name.ts'), path.join(root, 'new\tname.ts'));
  fs.appendFileSync(path.join(root, 'new\tname.ts'), 'export const added = 1;\n');
  fs.writeFileSync(path.join(root, 'fresh.ts'), 'export const fresh = true;\n');
  fs.unlinkSync(path.join(root, 'delete.ts'));
  fs.chmodSync(path.join(root, 'mode.ts'), 0o755);
  fs.writeFileSync(path.join(root, 'seam.ts'), 'seam.ts\n' + lines.replace('export const a2 = 2;\n', ''));
  git('add', '-A');
  const tree = git('write-tree').trim();
  const patch = git(...coverageDiffArgs, 'HEAD', tree);
  assert.deepEqual(changedLines(patch), new Map([
    ['fresh.ts', [{ start: 1, count: 1 }]], ['new\tname.ts', [{ start: 27, count: 1 }]], ['seam.ts', [{ start: 3, count: 0 }]],
  ]));
  assert.throws(() => changedLines('invalid'), /raw file index/);
  assert.throws(() => changedLines(patch.slice(0, patch.indexOf('\0\0') + 2)), /does not match/);
});
