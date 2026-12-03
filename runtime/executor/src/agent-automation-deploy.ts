import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { hostname } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineIssueCompletionPolicy } from './agent-automation-rules.ts';

const [stateDirectory] = process.argv.slice(2);
const uid = process.getuid?.(), gid = process.getgid?.();
if (!stateDirectory || !path.isAbsolute(stateDirectory) || !uid || gid === undefined) {
  throw new Error('Run as the execution user with the absolute Agent Automation state directory');
}
const bridgeDirectory = path.join(stateDirectory, 'listener');
const directory = lstatSync(bridgeDirectory);
const socket = lstatSync(path.join(bridgeDirectory, 'listener.sock'));
if (!directory.isDirectory() || directory.uid !== uid || (directory.mode & 0o777) !== 0o700) throw new Error('Expected the execution user’s private listener directory');
if (!socket.isSocket() || socket.uid !== uid || (socket.mode & 0o777) !== 0o600) throw new Error('Expected the execution user’s private listener socket');

const namespace = 'issue-relay';
const name = 'gitee-listener';
const labels = { 'app.kubernetes.io/name': name };
const metadata = { name, namespace, labels };
const policyFile = 'issue-relay-issue-completion-policy.json';
const extension = path.extname(fileURLToPath(import.meta.url));
const listener = `agent-automation-listener${extension}`;
const files = [listener, `agent-automation-rules${extension}`, policyFile];
const data = {
  ...Object.fromEntries(files.map(file => [file, readFileSync(new URL(file, import.meta.url), 'utf8')])),
  'package.json': JSON.stringify({ type: 'module' }),
};
if (!defineIssueCompletionPolicy(JSON.parse(data[policyFile])?.onVerifiedDelivery)) throw new Error('Invalid IssueRelay Issue completion policy');
const tag = createHash('sha256').update(JSON.stringify(data)).digest('hex').slice(0, 16);
const configMap = `${name}-${tag}`;
const deployment = {
  apiVersion: 'apps/v1', kind: 'Deployment', metadata,
  spec: {
    replicas: 1, strategy: { type: 'Recreate' }, selector: { matchLabels: labels },
    template: {
      metadata: { labels },
      spec: {
        automountServiceAccountToken: false,
        enableServiceLinks: false,
        nodeSelector: { 'kubernetes.io/hostname': process.env.ISSUE_RELAY_NODE ?? hostname().toLowerCase() },
        securityContext: { runAsNonRoot: true, runAsUser: uid, runAsGroup: gid, fsGroup: gid, seccompProfile: { type: 'RuntimeDefault' } },
        containers: [{
          name, image: 'docker.io/library/node:24-alpine3.24@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5',
          command: ['node', `/app/${listener}`],
          resources: { requests: { cpu: '25m', memory: '48Mi' }, limits: { memory: '192Mi' } },
          securityContext: { readOnlyRootFilesystem: true, allowPrivilegeEscalation: false, capabilities: { drop: ['ALL'] } },
          readinessProbe: { exec: { command: ['node', '-e', 'try { process.exit(Number(require("node:fs").readFileSync("/tmp/last-success", "utf8")) > Date.now() ? 0 : 1) } catch { process.exit(1) }'] }, periodSeconds: 10 },
          volumeMounts: [{ name: 'source', mountPath: '/app', readOnly: true }, { name: 'bridge', mountPath: '/bridge', readOnly: true }, { name: 'temporary', mountPath: '/tmp' }],
        }],
        volumes: [{ name: 'source', configMap: { name: configMap } }, { name: 'bridge', hostPath: { path: bridgeDirectory, type: 'Directory' } }, { name: 'temporary', emptyDir: { medium: 'Memory', sizeLimit: '1Mi' } }],
      },
    },
  },
};

execFileSync('kubectl', ['apply', '-f', '-'], { stdio: ['pipe', 'inherit', 'inherit'], input: JSON.stringify({ apiVersion: 'v1', kind: 'List', items: [
  { apiVersion: 'v1', kind: 'Namespace', metadata: { name: namespace } },
  { apiVersion: 'networking.k8s.io/v1', kind: 'NetworkPolicy', metadata,
    spec: { podSelector: { matchLabels: labels }, policyTypes: ['Ingress', 'Egress'] } },
  { apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: configMap, namespace }, immutable: true, data },
  deployment,
] }) });
