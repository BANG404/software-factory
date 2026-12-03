import fs from 'node:fs';
import https from 'node:https';
import readline from 'node:readline';

export type KubernetesJob = {
  apiVersion: 'batch/v1'; kind: 'Job';
  metadata: { name: string; namespace: string; uid?: string; resourceVersion?: string; labels: Record<string, string> };
  spec: {
    backoffLimit: number; activeDeadlineSeconds: number;
    template: { metadata: { labels: Record<string, string> }; spec: Record<string, unknown> };
  };
  status?: { conditions?: { type: string; status: string; message?: string }[] };
};

export class KubernetesApiError extends Error {
  readonly status: number;
  constructor(status: number, method: string, endpoint: string) {
    super(`Kubernetes ${method} ${endpoint.split('?')[0]} returned HTTP ${status}`);
    this.status = status;
  }
}

export type KubernetesJobs = {
  get: (name: string, signal: AbortSignal) => Promise<KubernetesJob | undefined>;
  create: (job: KubernetesJob, signal: AbortSignal) => Promise<KubernetesJob>;
  watch: (name: string, version: string, signal: AbortSignal) => AsyncIterable<KubernetesJob>;
};

const account = '/var/run/secrets/kubernetes.io/serviceaccount';

export function kubernetesJobs(namespace: string): KubernetesJobs {
  const host = process.env.KUBERNETES_SERVICE_HOST;
  const port = Number(process.env.KUBERNETES_SERVICE_PORT_HTTPS ?? 443);
  if (!host) throw new Error('Kubernetes execution requires in-cluster service discovery');
  const ca = fs.readFileSync(`${account}/ca.crt`);
  const root = `/apis/batch/v1/namespaces/${namespace}/jobs`;
  const agent = new https.Agent({ ca, keepAlive: true });

  function request(endpoint: string, signal: AbortSignal, value?: KubernetesJob) {
    return new Promise<import('node:http').IncomingMessage>((resolve, reject) => {
      const body = value ? JSON.stringify(value) : undefined;
      const method = body ? 'POST' : 'GET';
      const token = fs.readFileSync(`${account}/token`, 'utf8').trim();
      const req = https.request({ hostname: host, port, path: endpoint, method, agent, signal,
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/json',
          ...(body ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } : {}) } }, response => {
        if ((response.statusCode ?? 0) >= 200 && (response.statusCode ?? 0) < 300) resolve(response);
        else {
          response.resume();
          reject(new KubernetesApiError(response.statusCode ?? 0, method, endpoint));
        }
      });
      req.on('error', reject);
      req.end(body);
    });
  }

  async function json(endpoint: string, signal: AbortSignal, value?: KubernetesJob): Promise<KubernetesJob> {
    const response = await request(endpoint, AbortSignal.any([signal, AbortSignal.timeout(30_000)]), value);
    const chunks = [];
    let length = 0;
    for await (const chunk of response) {
      length += chunk.length;
      if (length > 1024 * 1024) throw new Error('Kubernetes Job response exceeds 1 MiB');
      chunks.push(chunk);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  }

  return {
    async get(name, signal) {
      try { return await json(`${root}/${name}`, signal); }
      catch (error) { if (!(error instanceof KubernetesApiError) || error.status !== 404) throw error; }
    },
    create: (job, signal) => json(root, signal, job),
    async *watch(name, version, signal) {
      const params = new URLSearchParams({ watch: 'true', fieldSelector: `metadata.name=${name}`, resourceVersion: version, timeoutSeconds: '300' });
      const response = await request(`${root}?${params}`, signal);
      const lines = readline.createInterface({ input: response, crlfDelay: Infinity });
      try {
        for await (const line of lines) {
          if (!line.trim()) continue;
          const event = JSON.parse(line);
          if (event.type === 'ERROR') throw new KubernetesApiError(event.object?.code ?? 0, 'GET', root);
          if (event.type === 'DELETED') throw new Error('Kubernetes Job was deleted before a terminal receipt');
          if (event.type === 'ADDED' || event.type === 'MODIFIED') yield event.object as KubernetesJob;
        }
      } finally { lines.close(); response.destroy(); }
    },
  };
}
