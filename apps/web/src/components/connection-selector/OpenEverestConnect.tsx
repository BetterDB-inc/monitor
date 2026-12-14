import { useId, useState, type ReactNode } from 'react';
import type { AgentConnectionInfo } from '@betterdb/shared';
import type { GeneratedToken } from '../../api/agent-tokens';

const CHART = 'oci://ghcr.io/betterdb-inc/charts/betterdb-openeverest';
const IN_CLUSTER_URL = 'ws://betterdb-monitor.<namespace>.svc:3001/api/agent/ws';
const URL_PLACEHOLDER = '<agent URL>';

export function openEverestAgentUrl({
  isCloud,
  wsScheme,
  host,
  hostIsLoopback,
}: {
  isCloud: boolean;
  wsScheme: string;
  host: string;
  hostIsLoopback: boolean;
}): string {
  if (hostIsLoopback) return '';
  return `${wsScheme}://${host}${isCloud ? '/agent/ws' : '/api/agent/ws'}`;
}

function connectedSummary(token: GeneratedToken, agents: AgentConnectionInfo[]): string | null {
  const nodes = agents.filter((agent) => agent.tokenId === token.id);
  if (nodes.length === 0) return null;
  const instances = [
    ...new Set(
      nodes.map((node) =>
        node.identity ? `${node.identity.namespace}/${node.identity.instance}` : node.name,
      ),
    ),
  ];
  const noun = nodes.length === 1 ? 'node' : 'nodes';
  return `${nodes.length} ${noun} connected from ${instances.join(', ')}`;
}

export function OpenEverestConnect({
  token,
  agents,
  defaultUrl,
  isCloud,
  hostIsLoopback,
  warning,
  onDone,
}: {
  token: GeneratedToken;
  agents: AgentConnectionInfo[];
  defaultUrl: string;
  isCloud: boolean;
  hostIsLoopback: boolean;
  warning: ReactNode;
  onDone: () => void;
}) {
  const urlInputId = useId();
  const [url, setUrl] = useState(defaultUrl);
  const [copied, setCopied] = useState<string | null>(null);

  const agentUrl = url.trim() || URL_PLACEHOLDER;
  const installCommand = `helm install betterdb-openeverest ${CHART} \\
  --namespace everest-system \\
  --set betterdb.url=${agentUrl} \\
  --set betterdb.token=${token.token}`;
  const upgradeCommand = `helm upgrade betterdb-openeverest ${CHART} \\
  --namespace everest-system --reuse-values \\
  --set betterdb.url=${agentUrl} \\
  --set betterdb.token=${token.token}`;
  const summary = connectedSummary(token, agents);

  const copy = (key: string, text: string) => {
    navigator.clipboard.writeText(text);
    setCopied(key);
    setTimeout(() => setCopied(null), 2000);
  };

  const copyButton = (key: string, text: string) => (
    <button
      onClick={() => copy(key, text)}
      className="px-3 py-1 text-xs border rounded hover:bg-muted flex-shrink-0"
    >
      {copied === key ? 'Copied!' : 'Copy'}
    </button>
  );

  return (
    <div className="border rounded-md p-3 bg-amber-500/5 border-amber-500/30 space-y-3">
      <h3 className="text-sm font-medium text-amber-600">
        Save this token - it won't be shown again
      </h3>
      <div className="flex gap-2">
        <code className="flex-1 text-xs bg-background p-2 rounded border font-mono break-all select-all">
          {token.token}
        </code>
        {copyButton('token', token.token)}
      </div>

      {warning}

      <div>
        <label htmlFor={urlInputId} className="block text-xs font-medium mb-1">
          BetterDB agent URL
        </label>
        <input
          id={urlInputId}
          type="text"
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          placeholder={IN_CLUSTER_URL}
          className="w-full px-3 py-2 border rounded-md bg-background text-xs font-mono focus:outline-none focus:ring-2 focus:ring-primary"
        />
        {hostIsLoopback ? (
          <p className="text-xs border rounded-md border-amber-300 bg-amber-50 text-amber-800 p-2 mt-2">
            This page is open on a loopback address, and a cluster cannot reach localhost. Enter the
            address the cluster should use for this Monitor, for example{' '}
            <code className="font-mono">{IN_CLUSTER_URL}</code> for a Monitor in the same cluster.
          </p>
        ) : (
          !isCloud && (
            <p className="text-xs text-muted-foreground mt-1">
              Monitor running in the same cluster? Its Service works too:{' '}
              <code className="font-mono">{IN_CLUSTER_URL}</code>
            </p>
          )
        )}
      </div>

      <div>
        <div className="flex items-center justify-between mb-1">
          <h4 className="text-xs font-medium">Install the plugin with Helm:</h4>
          {copyButton('install', installCommand)}
        </div>
        <pre
          data-testid="openeverest-install-command"
          className="text-xs bg-background p-2 rounded border overflow-x-auto"
        >
          {installCommand}
        </pre>
      </div>

      <div>
        <div className="flex items-center justify-between mb-1">
          <h4 className="text-xs font-medium">Or update a release you already installed:</h4>
          {copyButton('upgrade', upgradeCommand)}
        </div>
        <pre
          data-testid="openeverest-upgrade-command"
          className="text-xs bg-background p-2 rounded border overflow-x-auto"
        >
          {upgradeCommand}
        </pre>
      </div>

      {!isCloud && (
        <details className="text-xs">
          <summary className="cursor-pointer font-medium">Private CA?</summary>
          <p className="text-muted-foreground mt-1">
            If this Monitor's certificate is signed by a private CA, add this line to the command,
            pointing at the CA bundle:
          </p>
          <pre className="bg-background p-2 rounded border overflow-x-auto mt-1">
            {'  --set-file betterdb.ca=./internal-ca.pem'}
          </pre>
        </details>
      )}

      {summary ? (
        <p className="text-xs p-2 rounded-md bg-green-500/10 text-green-700">{summary}</p>
      ) : (
        <p className="text-xs text-muted-foreground">
          Waiting for the plugin to connect. Enable BetterDB on a Valkey instance in OpenEverest and
          its nodes appear here.
        </p>
      )}

      <button onClick={onDone} className="text-xs text-primary hover:underline">
        I've saved the token
      </button>
    </div>
  );
}
