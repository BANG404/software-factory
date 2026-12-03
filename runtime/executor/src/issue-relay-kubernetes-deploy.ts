import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateConfig } from './issue-relay-core.ts';
import type { Config } from './issue-relay-core.ts';
import { runtimeBindings } from './issue-relay-kubernetes-executor.ts';

export function kubernetesController(config: Config, configFile: string, script: string) {
  const settings = config.kubernetesExecution;
  if (!settings || !path.isAbsolute(configFile) || !path.isAbsolute(script)) throw new Error('Expected a Kubernetes config and absolute paths');
  const covers = (target: string, writable = false) => settings.volumes.some(volume =>
    (!writable || !volume.readOnly) && (target === volume.path || target.startsWith(volume.path + path.sep)));
  if (!covers(path.dirname(configFile)) || !covers(script) || !covers(settings.workerEntrypoint) || !covers(settings.nodeBinary)
    || !covers(config.repositoryPath, true) || !covers(config.stateDirectory, true) || !covers(config.sharedDaemonSocket)
    || settings.temporaryPath && !covers(settings.temporaryPath, true)) {
    throw new Error('Mount the config directory, programs, repository, writable state, and Codex socket for controller and workers');
  }
  const name = 'github-issue-relay';
  const namespace = settings.namespace;
  const labels = { 'app.kubernetes.io/name': name };
  const metadata = { name, namespace, labels };
  const { env, volumes, volumeMounts, nodeSelector, securityContext } = runtimeBindings(config);
  return { apiVersion: 'v1', kind: 'List', items: [
    { apiVersion: 'v1', kind: 'ServiceAccount', metadata },
    { apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'Role', metadata,
      rules: [{ apiGroups: ['batch'], resources: ['jobs'], verbs: ['get', 'list', 'watch', 'create'] }] },
    { apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'RoleBinding', metadata,
      roleRef: { apiGroup: 'rbac.authorization.k8s.io', kind: 'Role', name },
      subjects: [{ kind: 'ServiceAccount', name, namespace }] },
    { apiVersion: 'apps/v1', kind: 'Deployment', metadata,
      spec: { replicas: 1, strategy: { type: 'Recreate' }, selector: { matchLabels: labels },
        template: { metadata: { labels }, spec: {
          serviceAccountName: name, enableServiceLinks: false, nodeSelector, securityContext, terminationGracePeriodSeconds: 30,
          containers: [{ name: 'controller', image: settings.workerImage, imagePullPolicy: 'IfNotPresent',
            command: [settings.nodeBinary, script, 'run'], workingDir: config.repositoryPath,
            env: [...env, { name: 'ISSUE_RELAY_CONFIG', value: configFile }],
            volumeMounts, resources: { requests: { cpu: '50m', memory: '128Mi' } },
            securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: ['ALL'] } },
          }], volumes,
        } },
      } },
  ] };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [configuration, controller] = process.argv.slice(2);
  if (!configuration || !controller) throw new Error('Usage: issue-relay-kubernetes-deploy CONFIG CONTROLLER');
  const config = validateConfig(JSON.parse(fs.readFileSync(configuration, 'utf8')));
  console.log(JSON.stringify(kubernetesController(config, path.resolve(configuration), path.resolve(controller))));
}
