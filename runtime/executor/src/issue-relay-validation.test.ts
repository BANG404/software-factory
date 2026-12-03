import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { validateResult, verificationKinds } from './issue-relay-core.ts';
import { artifactData, assertValidation as validate, changedScope, gifFrames, sha256 } from './issue-relay-validation.ts';
import type { Artifact, Result } from './issue-relay-core.ts';

const assertValidation = (result: Result, files: string[], root: string) =>
  validate(result, files, root, new Map(files.map(file => [file, [{ start: 1, count: 1 }]])));

export function verificationFixture(t: any) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'issue-relay-validation-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const result: Result = { status: 'ready', worktreePath: root, title: 'fix: relevant behavior', body: 'Verified behavior', reason: '',
    tests: [{ command: 'node', args: ['scenario.mjs'] }],
    verification: verificationKinds.map(kind => ({ kind, status: 'passed', reason: `Verify ${kind} behavior`, testIndexes: [0] })), artifacts: [] };
  const artifact = (kind: Artifact['kind'], content: Buffer | string, name: string = kind, scenario = 'refresh') => {
    const file = path.join(root, name); fs.writeFileSync(file, content);
    const entry: Artifact = { kind, path: file, sha256: sha256(content), scenario }; result.artifacts!.push(entry); return entry;
  };
  const coverage = (file: string, covered = 8, total = 10) => {
    const arm = { start: { line: 1, column: 0 }, end: { line: 1, column: 5 } };
    const metrics = total ? { branchMap: { 0: { loc: arm, locations: Array(total).fill(arm) } },
      b: { 0: Array.from({ length: total }, (_, index) => Number(index < covered)) } } : { branchMap: {}, b: {} };
    return artifact('coverage', JSON.stringify({ [file]: metrics }));
  };
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
  const image = Buffer.from('2c0000000001000100000202440100', 'hex');
  const gif = Buffer.concat([Buffer.from('47494638396101000100800000000000ffffff', 'hex'), image, image, Buffer.from([0x3b])]);
  const frontend = () => {
    coverage('apps/frontend/src/Page.vue'); artifact('screenshot', png, 'screen.png');
    artifact('recording', Buffer.from('1a45dfa300000000', 'hex'), 'capture.webm'); artifact('gif', gif, 'interaction.gif');
    artifact('browser-report', JSON.stringify({ browser: 'chromium', baseUrl: 'http://127.0.0.1:4321', fixtureBoundary: 'Isolated API fixtures',
      scenarios: [{ name: 'refresh', status: 'passed', steps: ['Open page', 'Click refresh', 'Observe success'], artifactHashes: result.artifacts!.map(a => a.sha256) }] }));
  };
  return { root, result, artifact, coverage, frontend, png, gif };
}

test('ready responses need a complete matrix with executable references and explicit applicability', t => {
  const f = verificationFixture(t); validateResult(f.result);
  for (const mutate of [
    (r: Result) => { r.verification = []; },
    (r: Result) => { r.verification![0].testIndexes = [5]; },
    (r: Result) => { r.verification![0].status = 'not-applicable'; },
    (r: Result) => { r.verification![0].reason = ''; },
    (r: Result) => { r.verification![0].kind = 'e2e'; },
    (r: Result) => { delete r.artifacts; },
  ]) { const result = structuredClone(f.result); mutate(result); assert.throws(() => validateResult(result), /verification/); }
});

test('documentation can explain non-applicability but source and service changes cannot bypass required layers', t => {
  const f = verificationFixture(t);
  for (const check of f.result.verification!) Object.assign(check, { status: 'not-applicable', testIndexes: [], reason: 'Documentation only' });
  assertValidation(f.result, ['docs/guide.md'], f.root);
  assert.throws(() => assertValidation(f.result, ['apps/server/src/example.service.ts'], f.root), /boundary/);
  for (const check of f.result.verification!.slice(0, 3)) Object.assign(check, { status: 'passed', testIndexes: [0] });
  assert.throws(() => assertValidation(f.result, ['apps/server/src/example.service.ts'], f.root), /integration/);
  assert.throws(() => assertValidation(f.result, ['apps/frontend/src/Page.vue'], f.root), /e2e/);
  assert.deepEqual(changedScope(['apps/frontend/src/Page.spec.ts', 'docs/guide.md']).code, []);
});

test('white-box evidence must cover each affected source file at the actual branch threshold', t => {
  const f = verificationFixture(t); const file = 'apps/agent-runtime/src/loop.ts';
  assert.throws(() => assertValidation(f.result, [file], f.root), /coverage-final/);
  f.coverage(file, 7); assert.throws(() => assertValidation(f.result, [file], f.root), /Insufficient changed branch coverage.*7\/10/);
  f.result.artifacts = []; f.coverage(file, 8); assertValidation(f.result, [file], f.root);
  assert.throws(() => assertValidation(f.result, [file, 'missing.ts'], f.root), /missing.ts/);
  f.result.artifacts = []; f.coverage(file, 0, 0); assertValidation(f.result, [file], f.root);
});

test('artifact checks reject changed hashes, external symlinks, directories, empty files and tracked evidence', t => {
  const f = verificationFixture(t), artifact = f.artifact('coverage', '{}');
  fs.writeFileSync(artifact.path, 'changed'); assert.throws(() => artifactData(f.root, artifact), /hash/);
  fs.writeFileSync(artifact.path, '{}'); fs.symlinkSync(artifact.path, path.join(f.root, 'alias'));
  assert.throws(() => artifactData(f.root, { ...artifact, path: path.join(f.root, 'alias') }), /outside/);
  assert.throws(() => artifactData(f.root, { ...artifact, path: f.root }), /outside/);
  fs.writeFileSync(artifact.path, ''); assert.throws(() => artifactData(f.root, artifact), /size/);
  fs.writeFileSync(artifact.path, '{}'); assert.throws(() => assertValidation(f.result, ['coverage'], f.root), /Git-ignored/);
});

test('frontend interactions require screenshot, original recording, animated GIF and bound browser scenarios', t => {
  const f = verificationFixture(t); f.coverage('apps/frontend/src/Page.vue');
  assert.throws(() => assertValidation(f.result, ['apps/frontend/src/Page.vue'], f.root), /screenshots/);
  f.result.artifacts = []; f.frontend(); assertValidation(f.result, ['apps/frontend/src/Page.vue'], f.root);
  const complete = structuredClone(f.result);
  for (const kind of ['recording', 'gif', 'browser-report']) {
    f.result.artifacts = complete.artifacts!.filter(a => a.kind !== kind) as Artifact[];
    assert.throws(() => assertValidation(f.result, ['apps/frontend/src/Page.vue'], f.root));
  }
  f.result.artifacts = complete.artifacts;
  const report = f.result.artifacts!.find(a => a.kind === 'browser-report')!;
  const data = JSON.parse(fs.readFileSync(report.path, 'utf8')); data.scenarios[0].artifactHashes = [];
  fs.writeFileSync(report.path, JSON.stringify(data)); report.sha256 = sha256(JSON.stringify(data));
  assert.throws(() => assertValidation(f.result, ['apps/frontend/src/Page.vue'], f.root), /bind every/);
});

test('GIF parsing rejects static or malformed animation and does not count compressed marker bytes as frames', t => {
  const f = verificationFixture(t); assert.equal(gifFrames(f.gif), 2);
  assert.throws(() => gifFrames(Buffer.from('not a gif')), /Invalid GIF/);
  assert.throws(() => gifFrames(f.gif.subarray(0, 15)), /GIF/);
  const single = Buffer.concat([f.gif.subarray(0, 34), Buffer.from([0x3b])]); assert.equal(gifFrames(single), 1);
  f.frontend(); const gif = f.result.artifacts!.find(a => a.kind === 'gif')!;
  fs.writeFileSync(gif.path, single); gif.sha256 = sha256(single);
  assert.throws(() => assertValidation(f.result, ['apps/frontend/src/Page.vue'], f.root), /multiple frames/);
});
