import { readFileSync } from 'fs';
import * as https from 'https';

// The two calls BetterDB makes on an operator's custom resource, GET and a JSON merge patch,
// as its own pod's ServiceAccount. Taken from packages/agent/src/openeverest/kube-client.ts,
// which is not exported from that package, with a timeout added. In-cluster only: BetterDB
// never accepts or stores a kubeconfig or a token.

const SA_DIR = '/var/run/secrets/kubernetes.io/serviceaccount';
export const KUBE_TIMEOUT_MS = 10_000;
// Connections kept open to the API server. Calls beyond them wait for one, so a burst does not
// open a TLS connection per call.
export const KUBE_MAX_SOCKETS = 4;

export class KubeApiError extends Error {
  constructor(
    readonly status: number,
    readonly path: string,
    readonly body: string,
  ) {
    super(`Kubernetes API ${status} on ${path}: ${body.slice(0, 200)}`);
  }
}

// No ServiceAccount is mounted: BetterDB does not run in a pod, or automounting is off.
export class KubeNotInClusterError extends Error {}

// The API server could not be reached or did not answer in time. `code` is Node's, such as
// ECONNREFUSED, when there is one.
export class KubeUnreachableError extends Error {
  constructor(
    message: string,
    readonly code?: string,
  ) {
    super(message);
  }
}

const unreachable = (err: NodeJS.ErrnoException) => new KubeUnreachableError(err.message, err.code);

export interface KubePort {
  get<T>(path: string): Promise<T>;
  mergePatch<T>(path: string, body: unknown): Promise<T>;
}

// The namespace BetterDB's own pod runs in, or null outside a pod.
export function inClusterNamespace(
  read: (path: string) => Buffer = (path) => readFileSync(path),
): string | null {
  try {
    return read(`${SA_DIR}/namespace`).toString('utf8').trim() || null;
  } catch {
    return null;
  }
}

export function hostForUrl(host: string): string {
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
}

export class InClusterKubeClient implements KubePort {
  private agent: https.Agent | null = null;

  constructor(
    private readonly env: NodeJS.ProcessEnv = process.env,
    private readonly read: (path: string) => Buffer = (path) => readFileSync(path),
    private readonly timeoutMs: number = KUBE_TIMEOUT_MS,
  ) {}

  private server(): URL {
    const host = this.env.KUBERNETES_SERVICE_HOST;
    if (!host) {
      throw new KubeNotInClusterError(
        'BetterDB is not running in a Kubernetes pod (KUBERNETES_SERVICE_HOST is not set).',
      );
    }
    return new URL(`https://${hostForUrl(host)}:${this.env.KUBERNETES_SERVICE_PORT || '443'}`);
  }

  // Projected tokens rotate, so the token is read again for every request.
  private secret(name: string): Buffer {
    try {
      return this.read(`${SA_DIR}/${name}`);
    } catch (err) {
      const { code, message } = err as NodeJS.ErrnoException;
      // Mounted, and not readable now, as when no file descriptor is free: that may pass.
      if (code !== undefined && code !== 'ENOENT' && code !== 'ENOTDIR') {
        throw new KubeUnreachableError(`Could not read ${SA_DIR}/${name}: ${message}`, code);
      }
      throw new KubeNotInClusterError(
        `No ServiceAccount ${name} is mounted at ${SA_DIR}. Set automountServiceAccountToken on the BetterDB pod.`,
      );
    }
  }

  private request<T>(method: 'GET' | 'PATCH', path: string, body?: unknown): Promise<T> {
    const url = new URL(path, this.server());
    const token = this.secret('token').toString('utf8').trim();
    // Set outright: NODE_TLS_REJECT_UNAUTHORIZED=0, which some installs set for Valkey's own
    // TLS, would otherwise send the token to any server at the API's address.
    this.agent ??= new https.Agent({
      ca: this.secret('ca.crt'),
      keepAlive: true,
      maxSockets: KUBE_MAX_SOCKETS,
      rejectUnauthorized: true,
    });
    const payload = body === undefined ? undefined : JSON.stringify(body);
    return new Promise<T>((resolve, reject) => {
      const req = https.request(
        url,
        {
          method,
          agent: this.agent as https.Agent,
          timeout: this.timeoutMs,
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: 'application/json',
            ...(payload !== undefined
              ? {
                  'Content-Type': 'application/merge-patch+json',
                  'Content-Length': Buffer.byteLength(payload),
                }
              : {}),
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('error', (err) => reject(unreachable(err)));
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            const status = res.statusCode ?? 0;
            if (status < 200 || status >= 300) {
              reject(new KubeApiError(status, path, text));
              return;
            }
            try {
              resolve(JSON.parse(text) as T);
            } catch {
              reject(new KubeApiError(status, path, 'The answer is not JSON.'));
            }
          });
        },
      );
      req.on('timeout', () =>
        req.destroy(new Error(`no answer within ${Math.round(this.timeoutMs / 1000)}s`)),
      );
      req.on('error', (err) => reject(unreachable(err)));
      if (payload !== undefined) req.write(payload);
      req.end();
    });
  }

  get<T>(path: string): Promise<T> {
    return this.request<T>('GET', path);
  }

  mergePatch<T>(path: string, body: unknown): Promise<T> {
    return this.request<T>('PATCH', path, body);
  }
}
