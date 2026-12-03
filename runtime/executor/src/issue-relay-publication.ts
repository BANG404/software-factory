import fs from 'node:fs';
import path from 'node:path';
import { assertPublicCopy } from './issue-relay-policy.ts';
import { artifactData, changedScope, sha256 } from './issue-relay-validation.ts';
import type { AskDeliveryAgent } from './issue-relay-session-delivery.ts';

import type { Api, Config, Job, Result, Runner, Store } from './issue-relay-core.ts';

export type PublicationResult = {
  status: 'ready' | 'blocked'; reason: string;
  entries: { sha256: string; commit: string; path: string }[];
  browserCheck: Result['tests'][number];
};
function validate(value: any): asserts value is PublicationResult {
  if (!value || !['ready', 'blocked'].includes(value.status) || typeof value.reason !== 'string' || !Array.isArray(value.entries)
    || value.entries.length > 100 || value.entries.some((entry: any) => !entry || !/^[a-f0-9]{64}$/.test(entry.sha256)
      || !/^[a-f0-9]{40}$/.test(entry.commit) || typeof entry.path !== 'string')
    || !value.browserCheck || typeof value.browserCheck.command !== 'string' || !Array.isArray(value.browserCheck.args)
    || value.browserCheck.args.some((arg: unknown) => typeof arg !== 'string') || value.status === 'ready' && !value.browserCheck.command) {
    throw new Error('Invalid evidence publication result');
  }
  assertPublicCopy(value.reason);
}

export async function publishEvidence(config: Config, store: Store, job: Job, api: Api, runner: Runner, signal: AbortSignal,
  files: string[], prNumber: number, ask: AskDeliveryAgent, download: typeof fetch = fetch) {
  const repository = config.evidenceRepository;
  if (!repository || !changedScope(files, config).frontend) return;
  const media = job.result!.artifacts!.filter(a => a.kind === 'screenshot' || a.kind === 'gif');
  if (!media.length) throw new Error('Frontend evidence media is missing');
  const targetDirectory = `${config.upstream}/pr-${prNumber}`;
  store.update(job, { phase: 'publishing-evidence' });
  const directory = path.join(config.stateDirectory, 'jobs', job.number.toLowerCase());
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (job.publication?.sourceCommit !== job.commit) {
    const task = { stage: 'publish-evidence', issue: job.number, pr: prNumber, url: job.pr, sourceCommit: job.commit, repository,
      targetDirectory, artifacts: job.result!.artifacts };
    const result = await ask(task);
    validate(result);
    if (result.status === 'blocked') { const error = new Error(result.reason); error.name = 'NeedsIssueInput'; throw error; }
    store.update(job, { publication: { sourceCommit: job.commit!, result } });
  }
  const publication = job.publication!;
  const invalid = (message: string): never => { store.update(job, { publication: undefined }); throw new Error(message); };
  try { validate(publication.result); } catch { invalid('Invalid cached evidence receipt; regenerate it from authoritative repository state'); }
  const entries = publication.result.entries;
  if (entries.length !== media.length || new Set(entries.map(entry => entry.path)).size !== entries.length
    || new Set(entries.map(entry => entry.commit)).size !== 1) invalid('Evidence publication does not match the media set');
  const links: { url: string; github: string; scenario: string; kind: string }[] = [];
  const used = new Set<string>();
  for (const artifact of media) {
    artifactData(job.worktree, artifact);
    const entry = entries.find(entry => entry.sha256 === artifact.sha256 && !used.has(entry.path));
    if (!entry || path.posix.dirname(entry.path) !== targetDirectory || !/^[\w.-]+$/.test(path.posix.basename(entry.path))
      || !/\.(?:png|jpe?g|webp|gif)$/i.test(entry.path)) invalid('Evidence path or hash does not match the task media');
    used.add(entry!.path);
    const url = `https://cdn.jsdelivr.net/gh/${repository}@${entry!.commit}/${entry!.path}`;
    const response = await download(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(45_000)]) });
    if (!response.ok || !/^image\//i.test(response.headers.get('content-type') ?? '')) throw new Error(`Evidence CDN HTTP/MIME check failed (${response.status})`);
    const chunks: Uint8Array[] = []; let size = 0;
    if (!response.body) throw new Error('Evidence CDN response is empty');
    for await (const chunk of response.body as any) { size += chunk.length; if (size > 32 * 1024 * 1024) { await response.body.cancel().catch(() => {}); throw new Error('Evidence CDN response exceeds size bound'); } chunks.push(chunk); }
    if (sha256(Buffer.concat(chunks)) !== artifact.sha256) invalid('Evidence CDN hash differs from the local artifact');
    links.push({ url, github: `https://github.com/${repository}/blob/${entry!.commit}/${entry!.path}`, scenario: artifact.scenario, kind: artifact.kind });
  }
  const manifest = JSON.parse(await runner(config.ghBin ?? 'gh', ['api', `/repos/${repository}/contents/${targetDirectory}/manifest.json?ref=${entries[0].commit}`, '--hostname', 'github.com'], { cwd: job.worktree, signal }));
  if (manifest.encoding !== 'base64' || typeof manifest.content !== 'string') throw new Error('Evidence manifest receipt is missing');
  const metadata = JSON.parse(Buffer.from(manifest.content, 'base64').toString());
  if (metadata.sourceCommit !== job.commit || metadata.pr !== prNumber || !Array.isArray(metadata.artifacts)
    || media.some(artifact => !metadata.artifacts.some((item: any) => item.sha256 === artifact.sha256 && item.scenario === artifact.scenario
      && entries.some(entry => entry.sha256 === item.sha256 && entry.path === item.path)))) invalid('Evidence manifest does not identify this source commit and media');
  const check = publication.result.browserCheck;
  const output = await runner(check.command, check.args, { cwd: job.worktree, signal, timeoutMs: 120_000,
    log: path.join(directory, `evidence-browser-${job.attempts}.log`) });
  const line = output.split('\n').findLast(line => line.startsWith('ISSUE_RELAY_BROWSER_RESULT='));
  const observations = line ? JSON.parse(line.slice('ISSUE_RELAY_BROWSER_RESULT='.length)) : undefined;
  if (!Array.isArray(observations) || links.some(link => !observations.some(item => item.url === link.url && item.loaded === true
    && Number.isInteger(item.frames) && item.frames >= (link.kind === 'gif' ? 2 : 1)))) throw new Error('Remote evidence browser loading or animation check failed');
  if ((await runner('git', ['rev-parse', 'HEAD'], { cwd: job.worktree, signal })).trim() !== job.commit
    || (await runner('git', ['status', '--porcelain'], { cwd: job.worktree, signal })).trim()) throw new Error('Evidence publication changed the source worktree');
  const endpoint = `/repos/${config.upstream}/pulls/${prNumber}`;
  const readPull = async () => {
    const pull = await api<{ body: string; head?: { sha?: string }; state: string; merged?: boolean }>(endpoint);
    const merged = pull.state === 'merged' || config.provider === 'github' && pull.merged === true;
    if (pull.head?.sha !== job.commit || pull.state !== 'open' && !merged) throw new Error('PR changed while publishing evidence');
    return pull;
  };
  const current = await readPull();
  const marker = `<!-- issue-relay-evidence:${job.id} -->`, end = '<!-- /issue-relay-evidence -->';
  const block = `${marker}\n${links.map(link => `[![${link.scenario.replace(/[\[\]\r\n]/g, ' ')}](${link.url})](${link.github})`).join('\n\n')}\n${end}`;
  let body = current.body ?? '';
  const start = body.indexOf(marker), finish = body.indexOf(end, start);
  if (start >= 0 && finish < start) throw new Error('Existing PR evidence block is incomplete; preserve the current description');
  body = start < 0 ? `${body}\n\n${block}` : body.slice(0, start) + block + body.slice(finish + end.length);
  assertPublicCopy(body);
  if (body !== current.body) await api(endpoint, 'PATCH', { body });
  const saved = await readPull();
  if (!saved.body?.includes(block)) throw new Error('PR evidence embed verification failed');
  store.update(job, { publication: { ...publication, verifiedAt: new Date().toISOString() } });
}
