import path from 'node:path';

type Hunk = { start: number; count: number };
export type ChangedLines = Map<string, Hunk[]>;
type Position = { line: number; column: number | null };
type Location = { start?: Position; end?: Position };
type Branch = { loc?: Location; locations: Location[] };
type FileCoverage = { branchMap: Record<string, Branch>; b: Record<string, number[]> };

export const coverageDiffArgs = ['diff', '--raw', '-z', '--patch', '--find-renames', '--unified=0',
  '--no-ext-diff', '--no-textconv', '--no-color', '--no-relative', '--no-indent-heuristic', '--diff-algorithm=myers'];

export function changedLines(diff: string): ChangedLines {
  if (!diff) return new Map();
  // -z gives the unquoted paths separately from the human-readable patch.
  const delimiter = diff.indexOf('\0\0');
  if (delimiter < 0) throw new Error('Git diff is missing its raw file index');
  const raw = diff.slice(0, delimiter).split('\0');
  const sections = diff.slice(delimiter + 2).split(/^diff --git /m).slice(1);
  const changes: ChangedLines = new Map();
  let section = 0;
  for (let index = 0; index < raw.length;) {
    const header = /^:[\da-f ]+ ([ACDMRT][0-9]*)$/.exec(raw[index++]);
    if (!header || section >= sections.length) throw new Error('Git diff file index does not match its patch');
    const status = header[1][0];
    const oldFile = raw[index++];
    const file = status === 'R' || status === 'C' ? raw[index++] : oldFile;
    if (!file) throw new Error('Git diff is missing a changed path');
    const patch = sections[section++];
    if (status === 'D') continue;
    const hunks = [...patch.matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm)]
      .map(match => ({ start: Number(match[1]), count: Number(match[2] ?? 1) }));
    if (hunks.length) changes.set(file, hunks);
  }
  if (section !== sections.length) throw new Error('Git diff has unexpected patch sections');
  return changes;
}

function lineRange(location?: Location) {
  const first = location?.start?.line, last = location?.end?.line;
  if (first === undefined || last === undefined || !Number.isSafeInteger(first) || !Number.isSafeInteger(last)
    || first < 1 || last < first) return;
  return { first, last: last > first && location?.end?.column === 0 ? last - 1 : last };
}

function touched(location: Location | undefined, hunks: Hunk[]) {
  const range = lineRange(location);
  return Boolean(range && hunks.some(({ start, count }) => count
    ? start <= range.last && start + count > range.first
    // A removed line has no current coordinate. Check ranges spanning its seam.
    : range.first <= start && start < range.last));
}

export function changedBranchCounts(coverage: unknown, hunks: Hunk[], file: string) {
  const invalid = () => new Error(`Invalid or unmapped raw branch coverage for ${file}`);
  const entry = coverage as Partial<FileCoverage> | undefined;
  if (!entry?.branchMap || !entry.b || Array.isArray(entry.branchMap) || Array.isArray(entry.b)
    || typeof entry.branchMap !== 'object' || typeof entry.b !== 'object'
    || Object.keys(entry.branchMap).length !== Object.keys(entry.b).length) throw invalid();
  let total = 0, covered = 0;
  for (const [id, branch] of Object.entries(entry.branchMap)) {
    const hits = entry.b[id];
    if (!Array.isArray(branch?.locations) || !Array.isArray(hits) || !hits.length
      || hits.length !== branch.locations.length || hits.some(hit => !Number.isSafeInteger(hit) || hit < 0)) throw invalid();
    const location = branch.loc;
    const firstArm = branch.locations.find(arm => lineRange(arm))?.start;
    if (!lineRange(location) && !firstArm) throw invalid();
    // Both outcomes matter when the condition changes. For edits inside one arm,
    // use its own range so an unchanged alternate arm is not pulled into scope.
    const decision = { start: location?.start, end: firstArm ?? location?.start };
    const decisionChanged = touched(decision, hunks);
    for (const [index, arm] of branch.locations.entries()) {
      if (!decisionChanged && !touched(arm, hunks)) continue;
      total++;
      if (hits[index] > 0) covered++;
    }
  }
  return { total, covered };
}

export function changedCoverage(reports: Record<string, unknown>[], worktree: string, files: string[], changes: ChangedLines) {
  const affected = new Set(files.filter(file => changes.has(file)).map(file => path.resolve(worktree, file)));
  const sources = new Map<string, unknown>();
  for (const report of reports) {
    for (const [file, entry] of Object.entries(report)) {
      const source = path.resolve(worktree, file);
      if (!affected.has(source)) continue;
      if (!sources.has(source)) sources.set(source, entry);
      else throw new Error(`Multiple raw coverage entries for ${path.relative(worktree, source)}; combine matching branch maps first`);
    }
  }
  return files.flatMap(file => {
    const hunks = changes.get(file);
    if (!hunks?.length) return [];
    const source = sources.get(path.resolve(worktree, file));
    if (!source) throw new Error(`Missing raw branch coverage for ${file} (provide coverage-final.json)`);
    return [{ file, ...changedBranchCounts(source, hunks, file) }];
  });
}
