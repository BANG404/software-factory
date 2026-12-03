import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sameIdentity } from './issue-relay-core.ts';
import type { Api, Artifact, Config, Job, Runner, Store } from './issue-relay-core.ts';
import { assertPublicCopy } from './issue-relay-policy.ts';
import { artifactData, githubImageExtension, sha256 } from './issue-relay-validation.ts';

type Pull = { number: number; state: string; body?: string | null;
  base: { ref: string; repo: { full_name: string } }; head: { ref: string; sha: string; repo: { full_name: string } } };
const attachmentUrl = /^https:\/\/github\.com\/user-attachments\/assets\/[\da-f-]+$/i;

export function githubDisplayMedia(artifacts: Artifact[]) {
  return artifacts.filter(artifact => artifact.kind === 'screenshot' || artifact.kind === 'gif');
}

function readBlock(body: string, marker: string, end: string) {
  const lines = body.split(/\r?\n/);
  const start = lines.indexOf(marker), finish = lines.indexOf(end);
  if (start === -1 && finish === -1) return { lines, start: lines.length, finish: lines.length, urls: new Map<string, string>() };
  if (start === -1 || finish <= start || lines.lastIndexOf(marker) !== start || lines.lastIndexOf(end) !== finish) {
    throw new Error('The existing PR attachment section is malformed');
  }
  const urls = new Map<string, string>();
  for (const line of lines.slice(start + 1, finish)) {
    const entry = /^!\[[^\]]*\]\(([^)]+)\) <!-- ([\da-f]{64}) -->$/.exec(line);
    if (entry && attachmentUrl.test(entry[1])) urls.set(entry[2], entry[1]);
  }
  return { lines, start, finish, urls };
}

export async function attachGitHubEvidence(config: Config, store: Store, job: Job, api: Api, runner: Runner,
  signal: AbortSignal, number: number) {
  const sourceCommit = job.commit!;
  const media = githubDisplayMedia(job.validationReceipt!.artifacts);
  if (!media.length || media.length > 50) throw new Error('GitHub PR evidence requires between 1 and 50 images');
  const endpoint = `/repos/${config.upstream}/pulls/${number}`;
  const read = async () => {
    const pull = await api<Pull>(endpoint);
    if (pull.number !== number || pull.state !== 'open' || pull.head?.sha !== sourceCommit
      || pull.head.ref !== job.branch || pull.base?.ref !== config.baseBranch
      || !sameIdentity(config, pull.head.repo?.full_name, config.fork)
      || !sameIdentity(config, pull.base.repo?.full_name, config.upstream)) {
      throw new Error('PR changed before its attachments could be verified');
    }
    return pull.body ?? '';
  };
  const marker = `<!-- issue-relay-attachments:${job.id} -->`;
  const end = '<!-- /issue-relay-attachments -->';
  const keys = media.map((artifact, index) => sha256(Buffer.from(JSON.stringify([sourceCommit, index, artifact.kind, artifact.scenario, artifact.sha256]))));
  const current = readBlock(await read(), marker, end);
  if (!keys.every(key => current.urls.has(key))) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'issue-relay-attachments-'));
    try {
      const files: string[] = [];
      const pictures = media.map((artifact, index) => {
        const key = keys[index];
        let url = current.urls.get(key);
        if (!url) {
          const data = artifactData(job.worktree, artifact);
          const filename = `${artifact.kind}-${index + 1}.${githubImageExtension(data, artifact)}`;
          const file = path.join(directory, filename);
          fs.writeFileSync(file, data, { mode: 0o600 });
          files.push(file);
          url = `./${filename}`;
        }
        const label = artifact.scenario.replace(/[\[\]\\<>\r\n]/g, ' ').trim() || artifact.kind;
        return `![${label}](${url}) <!-- ${key} -->`;
      });
      const block = [marker, '### 前端验证', '', ...pictures.flatMap(picture => [picture, '']), end];
      const lines = current.lines.slice(0, current.start);
      if (current.start === current.lines.length && lines.at(-1) !== '') lines.push('');
      const body = [...lines, ...block, ...current.lines.slice(current.finish + 1)].join('\n');
      const bodyFile = path.join(directory, 'body.md');
      assertPublicCopy(body);
      fs.writeFileSync(bodyFile, body, { mode: 0o600 });
      signal.throwIfAborted();
      let failure: unknown;
      try {
        await runner(config.ghBin ?? 'gh', ['pr', 'edit', String(number), '--repo', `github.com/${config.upstream}`,
          '--body-file', bodyFile, ...files.flatMap(file => ['--attach', file])],
        { cwd: job.worktree, signal, finishOnInterrupt: true });
      } catch (error) { failure = error; }
      const saved = readBlock(await read(), marker, end);
      if (!keys.every(key => saved.urls.has(key))) {
        if (failure) throw failure;
        throw new Error('GitHub did not confirm all PR images in the attachment section');
      }
    } finally { fs.rmSync(directory, { recursive: true, force: true }); }
  }
  store.update(job, { githubAttachments: { sourceCommit, verifiedAt: new Date().toISOString() } });
}
