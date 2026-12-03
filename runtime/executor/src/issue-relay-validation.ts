import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { validateResult } from './issue-relay-core.ts';
import type { Artifact, Config, Result } from './issue-relay-core.ts';
import { changedCoverage } from './issue-relay-diff-coverage.ts';
import type { ChangedLines } from './issue-relay-diff-coverage.ts';

export const sha256 = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');
type ScopeConfig = Pick<Config, 'frontendPaths' | 'integrationPaths' | 'githubPrAttachments'>;

export function changedScope(files: string[], config: ScopeConfig = {}) {
  const source = files.filter(file => !/(?:^|\/)(?:__tests__|tests|fixtures)\/|\.(?:test|spec)\.|\.(?:md|mdx|rst|txt)$/.test(file));
  const code = source.filter(file => /\.(?:[cm]?[jt]sx?|vue)$/.test(file));
  const frontendPaths = config.frontendPaths ?? ['apps/frontend/', 'apps/web/', 'frontend/', 'web/'];
  const integrationPaths = config.integrationPaths ?? ['apps/server/', 'server/', 'backend/'];
  const frontendFiles = source.filter(file => frontendPaths.some(prefix => file.startsWith(prefix)));
  const frontend = frontendFiles.length > 0;
  const interaction = frontendFiles.some(file => /\.(?:[cm]?[jt]sx?|vue)$/.test(file));
  const integration = source.some(file => integrationPaths.some(prefix => file.startsWith(prefix))
    || /(?:^|\/)(?:prisma|migrations)\/|(?:controller|gateway|transport|repository|client)\.[cm]?[jt]s$/.test(file));
  return { code, frontend, interaction, integration };
}

export function artifactData(worktree: string, artifact: Artifact) {
  const root = fs.realpathSync(worktree), actual = fs.realpathSync(artifact.path);
  const relative = path.relative(root, actual);
  if (!relative || relative.startsWith(`..${path.sep}`) || relative === '..' || path.isAbsolute(relative)
    || fs.lstatSync(artifact.path).isSymbolicLink()) throw new Error('Validation artifact is outside the task worktree');
  const stat = fs.statSync(actual);
  if (!stat.isFile() || stat.size <= 0 || stat.size > 32 * 1024 * 1024) throw new Error('Invalid validation artifact size');
  const data = fs.readFileSync(actual);
  if (sha256(data) !== artifact.sha256) throw new Error('Validation artifact hash differs from its receipt');
  return data;
}

// Parse GIF blocks rather than counting byte patterns inside compressed pixels.
export function gifFrames(data: Buffer) {
  if (!/^GIF8[79]a$/.test(data.subarray(0, 6).toString()) || data.length < 14) throw new Error('Invalid GIF');
  let cursor = 13 + (data[10] & 128 ? 3 * (2 ** ((data[10] & 7) + 1)) : 0), frames = 0;
  const skipBlocks = () => { while (true) { if (cursor >= data.length) throw new Error('Truncated GIF'); const size = data[cursor++]; if (!size) return; cursor += size; } };
  while (cursor < data.length) {
    const tag = data[cursor++];
    if (tag === 0x3b) return frames;
    if (tag === 0x21) { cursor++; skipBlocks(); }
    else if (tag === 0x2c) {
      if (cursor + 9 >= data.length) throw new Error('Truncated GIF');
      const packed = data[cursor + 8]; cursor += 9;
      if (packed & 128) cursor += 3 * (2 ** ((packed & 7) + 1));
      cursor++; skipBlocks(); frames++;
    } else throw new Error('Invalid GIF block');
  }
  throw new Error('Missing GIF trailer');
}

export function githubImageExtension(data: Buffer, artifact: Artifact) {
  if (data.length > 10 * 1024 * 1024) throw new Error('GitHub PR images must be at most 10 MiB per attachment');
  if (artifact.kind === 'gif' && gifFrames(data) > 1) return 'gif';
  if (artifact.kind === 'screenshot') {
    if (data.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'png';
    if (data.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'))) return 'jpg';
    if (data.toString('ascii', 0, 4) === 'RIFF' && data.toString('ascii', 8, 12) === 'WEBP') return 'webp';
  }
  throw new Error('Use PNG, JPEG, or WebP screenshots and multi-frame GIFs for GitHub PR attachments');
}

export function assertValidation(result: Result, files: string[], worktree: string, changes: ChangedLines, config: ScopeConfig = {}) {
  validateResult(result);
  if (result.status !== 'ready') throw new Error('Only ready results can pass the delivery gate');
  const scope = changedScope(files, config);
  const checks = new Map(result.verification!.map(check => [check.kind, check]));
  for (const kind of ['boundary', 'black-box', 'white-box', 'integration', 'e2e'] as const) {
    const required = kind === 'integration' ? scope.integration : kind === 'e2e' ? scope.frontend : scope.code.length > 0;
    if (required && checks.get(kind)!.status !== 'passed') throw new Error(`Missing required ${kind} verification for changed scope`);
  }
  const artifacts = result.artifacts!;
  if (artifacts.some(artifact => files.some(file => path.resolve(worktree, file) === path.resolve(artifact.path)))) {
    throw new Error('Validation artifacts must be Git-ignored and excluded from source delivery');
  }
  const content = new Map(artifacts.map(artifact => [artifact, artifactData(worktree, artifact)]));
  const reports = artifacts.filter(artifact => artifact.kind === 'coverage')
    .map(artifact => JSON.parse(content.get(artifact)!.toString()));
  for (const { file, total, covered } of changedCoverage(reports, worktree, scope.code, changes)) {
    if (covered * 5 < total * 4) {
      throw new Error(`Insufficient changed branch coverage for ${file}: ${covered}/${total} (minimum 80%)`);
    }
  }
  for (const artifact of artifacts) {
    const data = content.get(artifact)!;
    if (artifact.kind === 'screenshot' && !(data.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))
      || data.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex')) || data.toString('ascii', 0, 4) === 'RIFF' && data.toString('ascii', 8, 12) === 'WEBP')) {
      throw new Error('Screenshot artifact is not a PNG, JPEG or WebP');
    }
    if (artifact.kind === 'gif' && gifFrames(data) < 2) throw new Error('Interaction GIF must contain multiple frames');
    if (artifact.kind === 'recording' && !(data.subarray(0, 4).equals(Buffer.from('1a45dfa3', 'hex')) || data.toString('ascii', 4, 8) === 'ftyp')) {
      throw new Error('Interaction recording must be an original WebM or MP4');
    }
  }
  if (scope.frontend) {
    const screenshots = artifacts.filter(artifact => artifact.kind === 'screenshot');
    if (config.githubPrAttachments) {
      const images = artifacts.filter(artifact => artifact.kind === 'screenshot' || artifact.kind === 'gif');
      if (images.length > 50) throw new Error('GitHub PR evidence permits at most 50 images');
      for (const image of images) githubImageExtension(content.get(image)!, image);
    }
    if (!screenshots.length) throw new Error('Frontend changes require real browser screenshots');
    if (scope.interaction && (!artifacts.some(a => a.kind === 'gif') || !artifacts.some(a => a.kind === 'recording'))) {
      throw new Error('Frontend interactions require the original recording and an animated GIF');
    }
    const reports = artifacts.filter(a => a.kind === 'browser-report').map(a => JSON.parse(content.get(a)!.toString()));
    const scenarios = reports.flatMap(report => report.scenarios ?? []);
    if (!reports.length || reports.some(report => typeof report.browser !== 'string' || !report.browser.trim() || typeof report.baseUrl !== 'string'
      || !/^https?:\/\//.test(report.baseUrl) || typeof report.fixtureBoundary !== 'string') || !scenarios.length
      || scenarios.some(s => s.status !== 'passed' || !Array.isArray(s.steps) || !s.steps.length || typeof s.name !== 'string')) {
      throw new Error('Frontend verification requires browser scenario reports with steps, outcomes and fixture boundaries');
    }
    for (const media of artifacts.filter(a => ['screenshot', 'gif', 'recording'].includes(a.kind))) {
      if (!scenarios.some(s => s.name === media.scenario && Array.isArray(s.artifactHashes) && s.artifactHashes.includes(media.sha256))) {
        throw new Error('Browser scenario report does not bind every media artifact hash');
      }
    }
  }
}
