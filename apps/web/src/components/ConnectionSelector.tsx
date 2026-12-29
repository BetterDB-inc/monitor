import { useState, useEffect, useRef } from 'react';
import { useIsDemo } from '../contexts/DemoContext';
import { useAuth } from '../contexts/AuthContext';
import { useCanMutate } from '../hooks/useCanMutate';
import { useConnection } from '../hooks/useConnection';
import { fetchApi } from '../api/client';
import { parseConnectionUrl, looksLikeConnectionUrl } from '../utils/connectionUrl';
import {
  consumePendingAddConnection,
  OPEN_ADD_CONNECTION_EVENT,
  type OpenAddConnectionOptions,
} from '../lib/addConnectionIntent';
import { agentTokensApi, GeneratedToken, TokenListItem } from '../api/agent-tokens';
import { databasesApi, Database, DatabaseStatus, DatabaseCredentials } from '../api/databases';
import { workspaceApi, CloudUser } from '../api/workspace';
import type { Connection } from '../hooks/useConnection';
import type { AgentConnectionInfo, DiscoveredInstance } from '@betterdb/shared';
import { useDiscoveredInstances } from '../hooks/useDiscoveredInstances';
import { DiscoveredInstancesSection } from './connection-selector/DiscoveredInstancesSection';
import { ConnectionSwitcher } from './connection-selector/ConnectionSwitcher';
import { BADGE, ConnectionTypeBadge } from './connection-selector/ConnectionTypeBadge';
import { OtlpPushTab } from './connection-selector/OtlpPushTab';
import { MemoryLimitSetting } from './connection-selector/MemoryLimitSetting';
import { OpenEverestConnect, openEverestAgentUrl } from './connection-selector/OpenEverestConnect';
import {
  autoRegisterDefaultFor,
  deleteConfirmation,
  disableConfirmation,
  showsAutoRegisterToggle,
} from './connection-selector/autoRegisterCopy';
import { isRetiredMember, isUnavailableMember, orderWithMembers, retiredLabel } from '../utils/connectionType';
import {
  groupByInstance,
  instanceClusterLabel,
  instanceGroupLabel,
  instanceNodeName,
  spansClusters,
} from '../utils/agentInstanceGroups';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from './ui/dialog';

interface SshFormData {
  enabled: boolean;
  host: string;
  port: number;
  username: string;
  authMethod: 'password' | 'privateKey';
  password: string;
  keySource: 'inline' | 'file';
  privateKey: string;
  privateKeyPath: string;
  passphrase: string;
  hostKeyFingerprint: string;
}

/** TLS material: custom CA for a private PKI and a client certificate for mutual TLS. */
interface TlsFormData {
  source: 'inline' | 'file';
  ca: string;
  caPath: string;
  cert: string;
  certPath: string;
  key: string;
  keyPath: string;
  passphrase: string;
}

type AuthMode = 'password' | 'certificate';

interface ConnectionFormData {
  name: string;
  host: string;
  port: number;
  username: string;
  password: string;
  nodeUsername: string;
  nodeNoUsername: boolean;
  nodePassword: string;
  dbIndex: number;
  tls: boolean;
  tlsCfg: TlsFormData;
  authMode: AuthMode;
  ssh: SshFormData;
  autoRegisterNodes: boolean | null;
}

const defaultTlsFormData: TlsFormData = {
  source: 'inline',
  ca: '',
  caPath: '',
  cert: '',
  certPath: '',
  key: '',
  keyPath: '',
  passphrase: '',
};

/**
 * Build the TLS material payload (or undefined) from the form. Only the fields
 * matching the chosen source are sent; nothing is sent when TLS is off or no
 * material was entered.
 */
function buildTlsConfigPayload(tls: boolean, cfg: TlsFormData) {
  if (!tls) return undefined;
  const inline = cfg.source === 'inline';
  const payload = {
    source: cfg.source,
    ca: inline ? cfg.ca.trim() || undefined : undefined,
    cert: inline ? cfg.cert.trim() || undefined : undefined,
    key: inline ? cfg.key.trim() || undefined : undefined,
    caPath: !inline ? cfg.caPath.trim() || undefined : undefined,
    certPath: !inline ? cfg.certPath.trim() || undefined : undefined,
    keyPath: !inline ? cfg.keyPath.trim() || undefined : undefined,
    passphrase: cfg.passphrase || undefined,
  };
  const hasMaterial = !!(payload.ca || payload.cert || payload.key || payload.caPath || payload.certPath || payload.keyPath);
  return hasMaterial ? payload : undefined;
}

const defaultSshFormData: SshFormData = {
  enabled: false,
  host: '',
  port: 22,
  username: '',
  authMethod: 'privateKey',
  password: '',
  keySource: 'inline',
  privateKey: '',
  privateKeyPath: '',
  passphrase: '',
  hostKeyFingerprint: '',
};

/**
 * Build the SSH tunnel payload (or undefined) from the form. Secrets that don't
 * apply to the chosen auth method / key source are dropped.
 */
function buildSshTunnelPayload(ssh: SshFormData) {
  if (!ssh.enabled) return undefined;
  const usesKey = ssh.authMethod === 'privateKey';
  return {
    enabled: true,
    host: ssh.host,
    port: ssh.port,
    username: ssh.username,
    authMethod: ssh.authMethod,
    password: ssh.authMethod === 'password' ? ssh.password || undefined : undefined,
    keySource: usesKey ? ssh.keySource : undefined,
    privateKey: usesKey && ssh.keySource === 'inline' ? ssh.privateKey || undefined : undefined,
    privateKeyPath:
      usesKey && ssh.keySource === 'file' ? ssh.privateKeyPath || undefined : undefined,
    passphrase: usesKey ? ssh.passphrase || undefined : undefined,
    hostKeyFingerprint: ssh.hostKeyFingerprint || undefined,
  };
}

function isLocalhostHost(host: string): boolean {
  const h = host.trim().toLowerCase();
  return h === 'localhost' || h === '::1' || h === '0.0.0.0' || /^127\./.test(h);
}

const defaultFormData: ConnectionFormData = {
  name: '',
  host: 'localhost',
  port: 6379,
  username: '',
  password: '',
  nodeUsername: '',
  nodeNoUsername: false,
  nodePassword: '',
  dbIndex: 0,
  tls: false,
  tlsCfg: defaultTlsFormData,
  authMode: 'password',
  ssh: defaultSshFormData,
  autoRegisterNodes: null,
};

type AddTab = 'direct' | 'agent' | 'valkey' | 'otlp';

export function ConnectionSelector({ isCloudMode }: { isCloudMode?: boolean }) {
  const emptyFormData = isCloudMode ? { ...defaultFormData, host: '' } : defaultFormData;
  const isDemo = useIsDemo();
  const canMutate = useCanMutate();
  const { mode } = useAuth();
  const locked = isDemo === true || canMutate === false;
  // The "Via Agent" tab works in cloud and in self-hosted (workspace-enabled): both
  // expose the /agent-tokens mint endpoint and the /agent/ws gateway. The "BetterDB
  // Valkey instances" tab stays cloud-only (it provisions managed instances).
  const showAgentTab = isCloudMode === true || mode === 'self-hosted';
  const {
    currentConnection,
    connections,
    loading,
    error,
    setConnection,
    refreshConnections,
    autoRegisterNodesDefault = false,
    autoRegisterSentinelNodesDefault = false,
  } = useConnection();
  const [showAddDialog, setShowAddDialog] = useState(false);
  const [otlpPrefill, setOtlpPrefill] = useState<DiscoveredInstance | null>(null);
  const discovered = useDiscoveredInstances(locked !== true);

  const registerDiscovered = (instance: DiscoveredInstance) => {
    setOtlpPrefill(instance);
    setAddTab('otlp');
    setShowAddDialog(true);
  };

  const dismissDiscovered = (instance: DiscoveredInstance) => {
    discovered.dismiss(instance).catch(() => undefined);
  };

  useEffect(() => {
    if (!showAddDialog) setOtlpPrefill(null);
  }, [showAddDialog]);

  useEffect(() => {
    const applyOptions = (detail?: OpenAddConnectionOptions) => {
      if (locked === true) {
        return;
      }
      if (detail?.prefill) {
        setFormData({
          ...defaultFormData,
          ...(isCloudMode ? { host: '' } : {}),
          ...(detail.prefill as Partial<ConnectionFormData>),
        });
        setTestResult(null);
        setAddTab('direct');
      } else if (
        detail?.tab &&
        (detail.tab === 'direct' ||
          detail.tab === 'otlp' ||
          (detail.tab === 'agent' && showAgentTab) ||
          (detail.tab === 'valkey' && isCloudMode))
      ) {
        // Direct is always selectable; the agent tab is available in cloud and
        // self-hosted; the valkey (provisioning) tab is cloud-only.
        setAddTab(detail.tab);
        setValkeyMaxmemory(detail.valkeyMaxmemory ?? null);
      }
      setShowAddDialog(true);
    };
    // Live request while we are already mounted (desktop, or an open sidebar).
    const handler = (e: Event) => {
      consumePendingAddConnection();
      applyOptions((e as CustomEvent<OpenAddConnectionOptions | undefined>).detail);
    };
    window.addEventListener(OPEN_ADD_CONNECTION_EVENT, handler);
    // A request made while we were unmounted (on mobile the sidebar Sheet mounts
    // us only after it is revealed) waits in the stash — apply it on mount.
    const stashed = consumePendingAddConnection();
    if (stashed !== null) {
      applyOptions(stashed);
    }
    return () => window.removeEventListener(OPEN_ADD_CONNECTION_EVENT, handler);
  }, [isCloudMode, showAgentTab, locked]);
  const [showManageDialog, setShowManageDialog] = useState(false);
  const [formData, setFormData] = useState<ConnectionFormData>(emptyFormData);
  const [testResult, setTestResult] = useState<{
    success: boolean;
    message: string;
    clusterEnabled?: boolean;
    isSentinel?: boolean;
  } | null>(null);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [addTab, setAddTab] = useState<AddTab>('direct');
  const [valkeyMaxmemory, setValkeyMaxmemory] = useState<string | null>(null);

  const handleInputChange = (field: keyof ConnectionFormData, value: string | number | boolean) => {
    if (field === 'host' && typeof value === 'string') {
      value = value.replace(/^https?:\/\//, '').replace(/\/$/, '');
    }
    setFormData((prev) => ({ ...prev, [field]: value }));
    if (
      field !== 'name' &&
      field !== 'nodeUsername' &&
      field !== 'nodeNoUsername' &&
      field !== 'nodePassword'
    ) {
      setTestResult(null);
    }
  };

  const handleSshChange = (field: keyof SshFormData, value: string | number | boolean) => {
    setFormData((prev) => ({ ...prev, ssh: { ...prev.ssh, [field]: value } }));
    setTestResult(null);
  };

  const handleTlsChange = (field: keyof TlsFormData, value: string) => {
    setFormData((prev) => ({ ...prev, tlsCfg: { ...prev.tlsCfg, [field]: value } }));
    setTestResult(null);
  };

  // Certificate auth only works over TLS, so switching to it turns TLS on.
  const handleAuthModeChange = (authMode: AuthMode) => {
    setFormData((prev) => ({ ...prev, authMode, tls: authMode === 'certificate' ? true : prev.tls }));
    setTestResult(null);
  };

  const usesCertificateAuth = formData.authMode === 'certificate';

  // In cloud mode a loopback host is normally unreachable — but with an SSH
  // tunnel the bastion resolves the host, so localhost/127.* is valid there.
  const cloudLoopbackBlocked =
    !!isCloudMode && !formData.ssh.enabled && isLocalhostHost(formData.host);

  // Pasting a full connection URL (redis://user:pass@host:6379/0) into Host fills the whole
  // form. Paste-only on purpose: expanding on change would fire on intermediate keystrokes
  // while someone types a URL by hand and scatter fragments across the fields.
  const handleHostPaste = (e: React.ClipboardEvent<HTMLInputElement>) => {
    const text = e.clipboardData.getData('text');
    if (!looksLikeConnectionUrl(text)) return;
    const parsed = parseConnectionUrl(text);
    if (!parsed.ok) return;
    e.preventDefault();
    setFormData((prev) => ({
      ...prev,
      name: prev.name || parsed.value.name,
      host: parsed.value.host,
      port: parsed.value.port,
      username: parsed.value.username || prev.username,
      password: parsed.value.password || prev.password,
      dbIndex: parsed.value.dbIndex,
      // Certificate auth only works over TLS (and the checkbox is locked), so a
      // pasted redis:// URL must not switch it off in that mode.
      tls: prev.authMode === 'certificate' ? true : parsed.value.tls,
    }));
    setTestResult(null);
  };

  const handleTestConnection = async () => {
    if (cloudLoopbackBlocked) {
      setTestResult({
        success: false,
        message:
          'localhost is not reachable from the cloud. Please provide a publicly accessible host.',
      });
      return;
    }
    setTesting(true);
    setTestResult(null);
    try {
      const result = await fetchApi<{
        success: boolean;
        message?: string;
        error?: string;
        capabilities?: { clusterEnabled?: boolean; isSentinel?: boolean };
        authenticatedUser?: string;
      }>('/connections/test', {
        method: 'POST',
        body: JSON.stringify({
          name: formData.name || 'Test',
          host: formData.host,
          port: formData.port,
          username: usesCertificateAuth ? undefined : formData.username || undefined,
          password: usesCertificateAuth ? undefined : formData.password || undefined,
          dbIndex: formData.dbIndex,
          tls: formData.tls,
          tlsConfig: buildTlsConfigPayload(formData.tls, formData.tlsCfg),
          authMode: formData.authMode,
          sshTunnel: buildSshTunnelPayload(formData.ssh),
        }),
      });
      setTestResult({
        success: result.success,
        message: result.success
          ? result.authenticatedUser
            ? `Connection successful! Authenticated as ACL user "${result.authenticatedUser}".`
            : 'Connection successful!'
          : result.error || 'Connection failed',
        clusterEnabled: result.capabilities?.clusterEnabled,
        isSentinel: result.capabilities?.isSentinel,
      });
      if (result.capabilities?.isSentinel !== true) {
        setFormData((prev) => ({ ...prev, nodeUsername: '', nodeNoUsername: false, nodePassword: '' }));
      }
    } catch (err) {
      setTestResult({
        success: false,
        message: err instanceof Error ? err.message : 'Connection test failed',
      });
    } finally {
      setTesting(false);
    }
  };

  const handleSaveConnection = async () => {
    if (!formData.name || !formData.host) {
      setTestResult({ success: false, message: 'Name and host are required' });
      return;
    }
    if (cloudLoopbackBlocked) {
      setTestResult({
        success: false,
        message:
          'localhost is not reachable from the cloud. Please provide a publicly accessible host.',
      });
      return;
    }

    setSaving(true);
    try {
      const { id } = await fetchApi<{ id: string }>('/connections', {
        method: 'POST',
        body: JSON.stringify({
          name: formData.name,
          host: formData.host,
          port: formData.port,
          username: usesCertificateAuth ? undefined : formData.username || undefined,
          password: usesCertificateAuth ? undefined : formData.password || undefined,
          // Discovered data nodes inherit certificate auth, so node credentials
          // would never be sent; do not store them in that mode.
          nodeUsername: testResult?.isSentinel && !usesCertificateAuth
            ? formData.nodeNoUsername
              ? ''
              : formData.nodeUsername || undefined
            : undefined,
          nodePassword: testResult?.isSentinel && !usesCertificateAuth ? formData.nodePassword || undefined : undefined,
          dbIndex: formData.dbIndex,
          tls: formData.tls,
          tlsConfig: buildTlsConfigPayload(formData.tls, formData.tlsCfg),
          authMode: formData.authMode,
          sshTunnel: buildSshTunnelPayload(formData.ssh),
          setAsDefault: connections.length === 0,
        }),
      });
      const autoRegisterNodes = formData.autoRegisterNodes;
      const formDefault = testResult?.isSentinel
        ? autoRegisterSentinelNodesDefault
        : autoRegisterNodesDefault;
      setShowAddDialog(false);
      setFormData(emptyFormData);
      setTestResult(null);
      if (autoRegisterNodes !== null && autoRegisterNodes !== formDefault) {
        await fetchApi(`/connections/${id}/auto-register`, {
          method: 'PATCH',
          body: JSON.stringify({ enabled: autoRegisterNodes }),
        }).catch((err) => {
          alert(
            `Connection saved, but auto-registration could not be updated: ${
              err instanceof Error ? err.message : 'unknown error'
            }`,
          );
        });
      }
      await refreshConnections();
    } catch (err) {
      setTestResult({
        success: false,
        message: err instanceof Error ? err.message : 'Failed to save connection',
      });
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteConnection = async (id: string) => {
    const target = connections.find((c) => c.id === id);
    if (!target || !confirm(deleteConfirmation(target, connections))) return;

    try {
      await fetchApi(`/connections/${id}`, { method: 'DELETE' });
      await refreshConnections();
    } catch (err) {
      alert(err instanceof Error ? err.message : 'Failed to delete connection');
    }
  };

  const handleToggleAutoRegister = async (conn: Connection, enabled: boolean) => {
    if (!enabled && !confirm(disableConfirmation(conn, connections))) return;
    try {
      await fetchApi(`/connections/${conn.id}/auto-register`, {
        method: 'PATCH',
        body: JSON.stringify({ enabled }),
      });
      await refreshConnections();
    } catch (err) {
      alert(err instanceof Error ? err.message : 'Failed to update auto-registration');
    }
  };

  const handleSetMemoryLimit = async (conn: Connection, memoryLimitBytes: number | null) => {
    try {
      await fetchApi(`/connections/${conn.id}/memory-limit`, {
        method: 'PATCH',
        body: JSON.stringify({ memoryLimitBytes }),
      });
      await refreshConnections();
    } catch (err) {
      alert(err instanceof Error ? err.message : 'Failed to update the memory limit');
      throw err;
    }
  };

  const handleSetDefault = async (id: string) => {
    try {
      await fetchApi(`/connections/${id}/default`, { method: 'POST' });
      await refreshConnections();
      if (currentConnection?.id !== id) {
        setConnection(id);
      }
    } catch (err) {
      alert(err instanceof Error ? err.message : 'Failed to set default');
    }
  };

  const renderManageRow = (conn: Connection, depth: 0 | 1, nodeLabel?: string) => {
    const retired = isRetiredMember(conn);
    const unavailable = isUnavailableMember(conn);
    return (
      <div
        key={conn.id}
        data-testid={`manage-connection-${conn.id}`}
        className={`flex items-center justify-between p-3 border rounded-md ${
          depth === 1 ? 'ms-6' : ''
        } ${unavailable ? 'opacity-60' : ''} ${
          currentConnection?.id === conn.id ? 'border-primary bg-primary/5' : ''
        }`}
      >
        <div className="flex items-center gap-3 min-w-0">
          <span
            className={`w-2 h-2 rounded-full flex-shrink-0 ${conn.isConnected ? 'bg-green-500' : 'bg-destructive'}`}
          />
          <div className="min-w-0">
            <div className="font-medium truncate flex items-center" title={nodeLabel ? conn.name : undefined}>
              {nodeLabel ?? conn.name}
              <ConnectionTypeBadge connection={conn} />
              {conn.agentIdentity?.role ? <span className={BADGE}>{conn.agentIdentity.role}</span> : null}
            </div>
            <div className="text-xs text-muted-foreground">
              {conn.host}:{conn.port}
            </div>
            {retired && <div className="text-xs text-muted-foreground">{retiredLabel(conn)}</div>}
            {showsAutoRegisterToggle(conn) && (
              <label className="mt-1 flex items-center gap-2 text-xs text-muted-foreground">
                <input
                  type="checkbox"
                  checked={
                    conn.autoRegisterNodes ??
                    autoRegisterDefaultFor(conn, {
                      cluster: autoRegisterNodesDefault,
                      sentinel: autoRegisterSentinelNodesDefault,
                    })
                  }
                  onChange={(e) => handleToggleAutoRegister(conn, e.target.checked)}
                />
                {conn.capabilities?.isSentinel
                  ? 'Auto-register monitored nodes'
                  : 'Auto-register cluster nodes'}
                {conn.autoRegisterNodes === undefined ? ' (default)' : ''}
              </label>
            )}
            {!retired && conn.connectionType !== 'external' && conn.connectionType !== 'agent' && (
              <MemoryLimitSetting connection={conn} onSave={handleSetMemoryLimit} />
            )}
            {conn.connectionType === 'agent' && conn.inheritedMemoryLimit && (
              <MemoryLimitSetting connection={conn} />
            )}
          </div>
        </div>
        <div className="flex items-center gap-2 flex-shrink-0">
          {!unavailable && currentConnection?.id !== conn.id && (
            <button
              onClick={() => {
                setConnection(conn.id);
                setShowManageDialog(false);
              }}
              className="text-xs px-2 py-1 border rounded hover:bg-muted"
            >
              Select
            </button>
          )}
          {!retired && (
            <button
              onClick={() => handleSetDefault(conn.id)}
              className="text-xs px-2 py-1 border rounded hover:bg-muted"
              title="Set as default"
            >
              ★
            </button>
          )}
          <button
            onClick={() => handleDeleteConnection(conn.id)}
            className="text-xs px-2 py-1 border border-destructive/50 text-destructive rounded hover:bg-destructive/10"
          >
            Delete
          </button>
        </div>
      </div>
    );
  };

  if (loading) {
    return <div className="px-3 py-2 text-sm text-muted-foreground">Loading connections...</div>;
  }

  if (error) {
    return (
      <div className="px-3 py-2">
        <div className="text-sm text-destructive mb-2">{error}</div>
        <button
          onClick={() => {
            if (locked === true) {
              return;
            }
            setShowAddDialog(true);
          }}
          disabled={locked}
          className={`text-xs text-primary ${locked ? 'opacity-30 cursor-not-allowed' : 'hover:underline'}`}
        >
          + Add Connection
        </button>
      </div>
    );
  }

  return (
    <>
      <div className="px-3 py-2">
        <div className="flex items-center justify-between mb-1">
          <label className="text-xs text-muted-foreground">Connection</label>
          <div className="flex gap-1">
            <button
              onClick={() => !locked && setShowAddDialog(true)}
              disabled={locked}
              data-tooltip-id="license-tooltip"
              data-tooltip-content={
                locked ? (isDemo ? 'Not available in demo mode' : 'Admins only') : undefined
              }
              className={`w-7 h-7 flex items-center justify-center rounded-md text-base font-medium transition-colors ${
                locked
                  ? 'opacity-30 cursor-not-allowed text-primary'
                  : 'text-primary hover:bg-primary/10'
              }`}
              title={locked ? undefined : 'Add connection'}
            >
              +
            </button>
            {connections.length > 0 && (
              <button
                onClick={() => !locked && setShowManageDialog(true)}
                disabled={locked}
                data-tooltip-id="license-tooltip"
                data-tooltip-content={
                  locked ? (isDemo ? 'Not available in demo mode' : 'Admins only') : undefined
                }
                className={`w-7 h-7 flex items-center justify-center rounded-md text-base transition-colors ${
                  locked
                    ? 'opacity-30 cursor-not-allowed text-muted-foreground'
                    : 'text-muted-foreground hover:text-foreground hover:bg-muted'
                }`}
                title={locked ? undefined : 'Manage connections'}
              >
                ⚙
              </button>
            )}
          </div>
        </div>

        {connections.length === 0 ? (
          locked ? (
            <div className="px-2 py-1.5 text-sm text-muted-foreground">
              {isDemo ? 'Demo workspace' : 'No connections yet'}
            </div>
          ) : (
            <button
              onClick={() => setShowAddDialog(true)}
              className="w-full px-2 py-1.5 text-sm border border-dashed rounded-md hover:border-primary hover:text-primary transition-colors"
            >
              + Add your first connection
            </button>
          )
        ) : connections.length === 1 ? (
          <div className="flex items-center gap-2">
            <span
              className={`w-2 h-2 rounded-full flex-shrink-0 ${connections[0].isConnected ? 'bg-green-500' : 'bg-destructive'}`}
            />
            <div className="min-w-0">
              <span className="text-sm font-medium truncate block">{connections[0].name}</span>
              <span className="text-xs text-muted-foreground">
                {connections[0].host}:{connections[0].port}
                <ConnectionTypeBadge connection={connections[0]} />
              </span>
            </div>
          </div>
        ) : (
          <ConnectionSwitcher
            connections={connections}
            current={currentConnection}
            onSelect={(id) => setConnection(id)}
            discovered={discovered.instances}
            onRegister={registerDiscovered}
            onDismiss={dismissDiscovered}
            discoveredError={discovered.dismissError}
          />
        )}
        {connections.length <= 1 ? (
          <DiscoveredInstancesSection
            instances={discovered.instances}
            onRegister={registerDiscovered}
            onDismiss={dismissDiscovered}
            error={discovered.dismissError}
          />
        ) : null}
      </div>

      {/* Add Connection Dialog */}
      <Dialog
        open={showAddDialog}
        onOpenChange={(open) => {
          setShowAddDialog(open);
          if (!open) {
            setFormData(emptyFormData);
            setTestResult(null);
            setValkeyMaxmemory(null);
          }
        }}
      >
        <DialogContent
          className={
            addTab === 'valkey'
              ? 'sm:max-w-3xl max-h-[90vh] overflow-y-auto themed-scroll'
              : showAgentTab || addTab === 'otlp'
                ? 'sm:max-w-2xl max-h-[90vh] overflow-y-auto themed-scroll'
                : 'sm:max-w-md max-h-[90vh] overflow-y-auto themed-scroll'
          }
        >
          <DialogHeader>
            <DialogTitle>Add Connection</DialogTitle>
          </DialogHeader>

          <div className="flex border-b">
            <button
              onClick={() => setAddTab('direct')}
              className={`flex-1 whitespace-nowrap px-4 py-2 text-sm font-medium border-b-2 transition-colors ${
                addTab === 'direct'
                  ? 'border-primary text-primary'
                  : 'border-transparent text-muted-foreground hover:text-foreground'
              }`}
            >
              Direct Connection
            </button>
            <button
              onClick={() => setAddTab('otlp')}
              className={`flex-1 whitespace-nowrap px-4 py-2 text-sm font-medium border-b-2 transition-colors ${
                addTab === 'otlp'
                  ? 'border-primary text-primary'
                  : 'border-transparent text-muted-foreground hover:text-foreground'
              }`}
            >
              OTLP push
            </button>
            {showAgentTab && (
              <button
                onClick={() => setAddTab('agent')}
                className={`flex-1 whitespace-nowrap px-4 py-2 text-sm font-medium border-b-2 transition-colors ${
                  addTab === 'agent'
                    ? 'border-primary text-primary'
                    : 'border-transparent text-muted-foreground hover:text-foreground'
                }`}
              >
                Via Agent
              </button>
            )}
            {isCloudMode && (
              <button
                onClick={() => setAddTab('valkey')}
                className={`flex-1 whitespace-nowrap px-4 py-2 text-sm font-medium border-b-2 transition-colors ${
                  addTab === 'valkey'
                    ? 'border-primary text-primary'
                    : 'border-transparent text-muted-foreground hover:text-foreground'
                }`}
              >
                BetterDB Valkey instances
              </button>
            )}
          </div>

          {addTab === 'valkey' ? (
            <ValkeyInstancesTab
              connections={connections}
              initialMaxmemory={valkeyMaxmemory ?? undefined}
              onClose={() => {
                setShowAddDialog(false);
                setFormData(emptyFormData);
                setTestResult(null);
                setAddTab('direct');
                setValkeyMaxmemory(null);
              }}
              refreshConnections={refreshConnections}
            />
          ) : addTab === 'otlp' ? (
            <OtlpPushTab
              key={otlpPrefill ? `${otlpPrefill.host}:${otlpPrefill.port}` : 'blank'}
              isFirstConnection={connections.length === 0}
              initialName={otlpPrefill?.suggestedName}
              initialHost={otlpPrefill?.host}
              initialPort={otlpPrefill?.port}
              onCreated={async () => {
                await refreshConnections();
                await discovered.invalidate();
              }}
              onDone={() => {
                setShowAddDialog(false);
                setAddTab('direct');
              }}
            />
          ) : addTab === 'direct' ? (
            <>
              <div
                className="space-y-4 max-h-[60vh] overflow-y-auto themed-scroll bg-transparent pr-1 pb-1"
                tabIndex={0}
                role="region"
                aria-label="Direct connection form"
              >
                <div>
                  <label className="block text-sm font-medium mb-1">Name *</label>
                  <input
                    type="text"
                    value={formData.name}
                    onChange={(e) => handleInputChange('name', e.target.value)}
                    placeholder="Production Redis"
                    className="w-full px-3 py-2 border rounded-md bg-background focus:outline-none focus:ring-2 focus:ring-primary"
                  />
                </div>

                <div className="grid grid-cols-3 gap-3">
                  <div className="col-span-2">
                    <label className="block text-sm font-medium mb-1">Host *</label>
                    <input
                      type="text"
                      value={formData.host}
                      onChange={(e) => handleInputChange('host', e.target.value)}
                      onPaste={handleHostPaste}
                      placeholder={isCloudMode ? 'your-redis-host.example.com' : 'localhost'}
                      className={`w-full px-3 py-2 border rounded-md bg-background focus:outline-none focus:ring-2 focus:ring-primary ${
                        cloudLoopbackBlocked ? 'border-amber-500 focus:ring-amber-500' : ''
                      }`}
                    />
                    {cloudLoopbackBlocked && (
                      <div className="mt-1.5 text-xs text-amber-600 dark:text-amber-500 leading-snug space-y-1">
                        <p>
                          <strong>localhost won't work on the cloud.</strong> Please provide a
                          publicly accessible address.
                        </p>
                        <a
                          href="https://docs.betterdb.com/providers/"
                          target="_blank"
                          rel="noopener noreferrer"
                          className="block underline underline-offset-2 hover:text-amber-700 dark:hover:text-amber-400"
                        >
                          Provider setup guides →
                        </a>
                        <p>Want to monitor a local instance?</p>
                        <a
                          href="https://hub.docker.com/r/betterdb/monitor"
                          target="_blank"
                          rel="noopener noreferrer"
                          className="block underline underline-offset-2 hover:text-amber-700 dark:hover:text-amber-400"
                        >
                          Run BetterDB locally with Docker →
                        </a>
                      </div>
                    )}
                    {!cloudLoopbackBlocked && (
                      <p className="mt-1 text-[11px] text-muted-foreground">
                        Tip: paste a full URL like rediss://user:pass@host:6379 to fill every field.
                      </p>
                    )}
                  </div>
                  <div>
                    <label className="block text-sm font-medium mb-1">Port</label>
                    <input
                      type="number"
                      value={formData.port}
                      onChange={(e) => handleInputChange('port', parseInt(e.target.value) || 6379)}
                      className="w-full px-3 py-2 border rounded-md bg-background focus:outline-none focus:ring-2 focus:ring-primary"
                    />
                  </div>
                </div>

                <div>
                  <label className="block text-sm font-medium mb-1">Authentication</label>
                  <div className="flex gap-4 text-sm">
                    <label className="flex items-center gap-2 cursor-pointer">
                      <input
                        type="radio"
                        name="db-auth-mode"
                        checked={formData.authMode === 'password'}
                        onChange={() => handleAuthModeChange('password')}
                      />
                      <span>Username / password</span>
                    </label>
                    <label className="flex items-center gap-2 cursor-pointer">
                      <input
                        type="radio"
                        name="db-auth-mode"
                        checked={usesCertificateAuth}
                        onChange={() => handleAuthModeChange('certificate')}
                      />
                      <span>Client certificate (mTLS)</span>
                    </label>
                  </div>
                </div>

                {usesCertificateAuth ? (
                  <p className="text-xs text-muted-foreground">
                    No AUTH is sent. The server maps the client certificate below to an ACL user
                    (Valkey <code>tls-auth-clients-user</code>). Test the connection to see which
                    user it resolved to.
                  </p>
                ) : (
                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label className="block text-sm font-medium mb-1">Username</label>
                      <input
                        type="text"
                        value={formData.username}
                        onChange={(e) => handleInputChange('username', e.target.value)}
                        placeholder="default"
                        className="w-full px-3 py-2 border rounded-md bg-background focus:outline-none focus:ring-2 focus:ring-primary"
                      />
                    </div>
                    <div>
                      <label className="block text-sm font-medium mb-1">Password</label>
                      <input
                        type="password"
                        value={formData.password}
                        onChange={(e) => handleInputChange('password', e.target.value)}
                        className="w-full px-3 py-2 border rounded-md bg-background focus:outline-none focus:ring-2 focus:ring-primary"
                      />
                    </div>
                  </div>
                )}

                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block text-sm font-medium mb-1">Database Index</label>
                    <input
                      type="number"
                      value={formData.dbIndex}
                      onChange={(e) => handleInputChange('dbIndex', parseInt(e.target.value) || 0)}
                      min="0"
                      max="15"
                      className="w-full px-3 py-2 border rounded-md bg-background focus:outline-none focus:ring-2 focus:ring-primary"
                    />
                  </div>
                  <div className="flex items-end pb-2">
                    <label className="flex items-center gap-2 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={formData.tls}
                        disabled={usesCertificateAuth}
                        onChange={(e) => handleInputChange('tls', e.target.checked)}
                        className="rounded"
                      />
                      <span className="text-sm">Use TLS</span>
                    </label>
                  </div>
                </div>

                {formData.tls && (
                  <div className="border rounded-md px-3 py-3 space-y-3">
                    <div>
                      <span className="text-sm font-medium">TLS certificates</span>
                      <p className="text-xs text-muted-foreground mt-1">
                        Optional. Add a CA bundle when the server certificate is issued by a
                        private CA, and a client certificate + key when the server requires
                        mutual TLS. Leave empty for plain TLS against a public CA.
                      </p>
                    </div>

                    <div>
                      <label className="block text-xs font-medium mb-1">Material source</label>
                      <div className="flex gap-4 text-sm">
                        <label className="flex items-center gap-2 cursor-pointer">
                          <input
                            type="radio"
                            name="tls-source"
                            checked={formData.tlsCfg.source === 'inline'}
                            onChange={() => handleTlsChange('source', 'inline')}
                          />
                          <span>Paste PEM</span>
                        </label>
                        <label className="flex items-center gap-2 cursor-pointer">
                          <input
                            type="radio"
                            name="tls-source"
                            checked={formData.tlsCfg.source === 'file'}
                            onChange={() => handleTlsChange('source', 'file')}
                          />
                          <span>Server file paths</span>
                        </label>
                      </div>
                    </div>

                    {formData.tlsCfg.source === 'inline' ? (
                      <>
                        <div>
                          <label className="block text-xs font-medium mb-1">CA bundle (PEM, optional)</label>
                          <textarea
                            value={formData.tlsCfg.ca}
                            onChange={(e) => handleTlsChange('ca', e.target.value)}
                            rows={3}
                            placeholder="-----BEGIN CERTIFICATE-----"
                            className="w-full px-3 py-2 border rounded-md bg-background font-mono text-xs focus:outline-none focus:ring-2 focus:ring-primary"
                          />
                        </div>
                        <div>
                          <label className="block text-xs font-medium mb-1">
                            Client certificate (PEM{usesCertificateAuth ? ', required' : ', optional'})
                          </label>
                          <textarea
                            value={formData.tlsCfg.cert}
                            onChange={(e) => handleTlsChange('cert', e.target.value)}
                            rows={3}
                            placeholder="-----BEGIN CERTIFICATE-----"
                            className="w-full px-3 py-2 border rounded-md bg-background font-mono text-xs focus:outline-none focus:ring-2 focus:ring-primary"
                          />
                        </div>
                        <div>
                          <label className="block text-xs font-medium mb-1">
                            Client private key (PEM{usesCertificateAuth ? ', required' : ', optional'})
                          </label>
                          <textarea
                            value={formData.tlsCfg.key}
                            onChange={(e) => handleTlsChange('key', e.target.value)}
                            rows={3}
                            placeholder="-----BEGIN PRIVATE KEY-----"
                            className="w-full px-3 py-2 border rounded-md bg-background font-mono text-xs focus:outline-none focus:ring-2 focus:ring-primary"
                          />
                        </div>
                      </>
                    ) : (
                      <>
                        <div>
                          <label className="block text-xs font-medium mb-1">CA bundle path (optional)</label>
                          <input
                            type="text"
                            value={formData.tlsCfg.caPath}
                            onChange={(e) => handleTlsChange('caPath', e.target.value)}
                            placeholder="ca.pem"
                            className="w-full px-3 py-2 border rounded-md bg-background focus:outline-none focus:ring-2 focus:ring-primary"
                          />
                        </div>
                        <div className="grid grid-cols-2 gap-3">
                          <div>
                            <label className="block text-xs font-medium mb-1">Client certificate path</label>
                            <input
                              type="text"
                              value={formData.tlsCfg.certPath}
                              onChange={(e) => handleTlsChange('certPath', e.target.value)}
                              placeholder="client.crt"
                              className="w-full px-3 py-2 border rounded-md bg-background focus:outline-none focus:ring-2 focus:ring-primary"
                            />
                          </div>
                          <div>
                            <label className="block text-xs font-medium mb-1">Client key path</label>
                            <input
                              type="text"
                              value={formData.tlsCfg.keyPath}
                              onChange={(e) => handleTlsChange('keyPath', e.target.value)}
                              placeholder="client.key"
                              className="w-full px-3 py-2 border rounded-md bg-background focus:outline-none focus:ring-2 focus:ring-primary"
                            />
                          </div>
                        </div>
                        <p className="text-xs text-muted-foreground">
                          Resolved inside the server's <code>BETTERDB_TLS_CERT_DIR</code> directory.
                        </p>
                      </>
                    )}

                    <div>
                      <label className="block text-xs font-medium mb-1">Key passphrase (optional)</label>
                      <input
                        type="password"
                        value={formData.tlsCfg.passphrase}
                        onChange={(e) => handleTlsChange('passphrase', e.target.value)}
                        autoComplete="new-password"
                        className="w-full px-3 py-2 border rounded-md bg-background focus:outline-none focus:ring-2 focus:ring-primary"
                      />
                    </div>
                  </div>
                )}

                <div className="border rounded-md">
                  <label className="flex items-center gap-2 cursor-pointer px-3 py-2">
                    <input
                      type="checkbox"
                      checked={formData.ssh.enabled}
                      onChange={(e) => handleSshChange('enabled', e.target.checked)}
                      className="rounded"
                    />
                    <span className="text-sm font-medium">Connect via SSH tunnel</span>
                  </label>

                  {formData.ssh.enabled && (
                    <div className="px-3 pb-3 space-y-3 border-t pt-3">
                      <div className="grid grid-cols-2 gap-3">
                        <div className="col-span-2 sm:col-span-1">
                          <label className="block text-xs font-medium mb-1">SSH Host</label>
                          <input
                            type="text"
                            value={formData.ssh.host}
                            onChange={(e) => handleSshChange('host', e.target.value)}
                            placeholder="bastion.example.com"
                            className="w-full px-3 py-2 border rounded-md bg-background focus:outline-none focus:ring-2 focus:ring-primary"
                          />
                        </div>
                        <div>
                          <label className="block text-xs font-medium mb-1">SSH Port</label>
                          <input
                            type="number"
                            value={formData.ssh.port}
                            onChange={(e) =>
                              handleSshChange('port', parseInt(e.target.value) || 22)
                            }
                            min="1"
                            max="65535"
                            className="w-full px-3 py-2 border rounded-md bg-background focus:outline-none focus:ring-2 focus:ring-primary"
                          />
                        </div>
                      </div>

                      <div>
                        <label className="block text-xs font-medium mb-1">SSH Username</label>
                        <input
                          type="text"
                          value={formData.ssh.username}
                          onChange={(e) => handleSshChange('username', e.target.value)}
                          placeholder="ec2-user"
                          className="w-full px-3 py-2 border rounded-md bg-background focus:outline-none focus:ring-2 focus:ring-primary"
                        />
                      </div>

                      <div>
                        <label className="block text-xs font-medium mb-1">Authentication</label>
                        <div className="flex gap-4 text-sm">
                          <label className="flex items-center gap-2 cursor-pointer">
                            <input
                              type="radio"
                              name="ssh-auth"
                              checked={formData.ssh.authMethod === 'privateKey'}
                              onChange={() => handleSshChange('authMethod', 'privateKey')}
                            />
                            <span>Private key</span>
                          </label>
                          <label className="flex items-center gap-2 cursor-pointer">
                            <input
                              type="radio"
                              name="ssh-auth"
                              checked={formData.ssh.authMethod === 'password'}
                              onChange={() => handleSshChange('authMethod', 'password')}
                            />
                            <span>Password</span>
                          </label>
                        </div>
                      </div>

                      {formData.ssh.authMethod === 'password' ? (
                        <div>
                          <label className="block text-xs font-medium mb-1">SSH Password</label>
                          <input
                            type="password"
                            value={formData.ssh.password}
                            onChange={(e) => handleSshChange('password', e.target.value)}
                            autoComplete="new-password"
                            className="w-full px-3 py-2 border rounded-md bg-background focus:outline-none focus:ring-2 focus:ring-primary"
                          />
                        </div>
                      ) : (
                        <>
                          <div>
                            <label className="block text-xs font-medium mb-1">Key source</label>
                            <div className="flex gap-4 text-sm">
                              <label className="flex items-center gap-2 cursor-pointer">
                                <input
                                  type="radio"
                                  name="ssh-key-source"
                                  checked={formData.ssh.keySource === 'inline'}
                                  onChange={() => handleSshChange('keySource', 'inline')}
                                />
                                <span>Paste key</span>
                              </label>
                              <label className="flex items-center gap-2 cursor-pointer">
                                <input
                                  type="radio"
                                  name="ssh-key-source"
                                  checked={formData.ssh.keySource === 'file'}
                                  onChange={() => handleSshChange('keySource', 'file')}
                                />
                                <span>Server file path</span>
                              </label>
                            </div>
                          </div>

                          {formData.ssh.keySource === 'inline' ? (
                            <div>
                              <label className="block text-xs font-medium mb-1">
                                Private key (PEM)
                              </label>
                              <textarea
                                value={formData.ssh.privateKey}
                                onChange={(e) => handleSshChange('privateKey', e.target.value)}
                                rows={4}
                                placeholder="-----BEGIN OPENSSH PRIVATE KEY-----"
                                className="w-full px-3 py-2 border rounded-md bg-background font-mono text-xs focus:outline-none focus:ring-2 focus:ring-primary"
                              />
                            </div>
                          ) : (
                            <div>
                              <label className="block text-xs font-medium mb-1">
                                Server key path
                              </label>
                              <input
                                type="text"
                                value={formData.ssh.privateKeyPath}
                                onChange={(e) => handleSshChange('privateKeyPath', e.target.value)}
                                placeholder="id_ed25519"
                                className="w-full px-3 py-2 border rounded-md bg-background focus:outline-none focus:ring-2 focus:ring-primary"
                              />
                              <p className="text-xs text-muted-foreground mt-1">
                                Resolved inside the server's <code>BETTERDB_SSH_KEY_DIR</code>{' '}
                                directory.
                              </p>
                            </div>
                          )}

                          <div>
                            <label className="block text-xs font-medium mb-1">
                              Key passphrase (optional)
                            </label>
                            <input
                              type="password"
                              value={formData.ssh.passphrase}
                              onChange={(e) => handleSshChange('passphrase', e.target.value)}
                              autoComplete="new-password"
                              className="w-full px-3 py-2 border rounded-md bg-background focus:outline-none focus:ring-2 focus:ring-primary"
                            />
                          </div>
                        </>
                      )}

                      <div>
                        <label className="block text-xs font-medium mb-1">
                          Host key fingerprint (optional)
                        </label>
                        <input
                          type="text"
                          value={formData.ssh.hostKeyFingerprint}
                          onChange={(e) => handleSshChange('hostKeyFingerprint', e.target.value)}
                          placeholder="SHA256:..."
                          className="w-full px-3 py-2 border rounded-md bg-background font-mono text-xs focus:outline-none focus:ring-2 focus:ring-primary"
                        />
                        <p className="text-xs text-muted-foreground mt-1">
                          Pin the SSH server's key to prevent MITM. Get it with{' '}
                          <code>ssh-keyscan -t ed25519 host | ssh-keygen -lf -</code>. Left blank,
                          the server identity is not verified.
                        </p>
                      </div>
                    </div>
                  )}
                </div>

                {testResult && (
                  <div
                    className={`p-3 rounded-md text-sm ${testResult.success ? 'bg-green-500/10 text-green-500' : 'bg-destructive/10 text-destructive'}`}
                  >
                    {testResult.message}
                  </div>
                )}

                {testResult?.success && testResult.isSentinel && !usesCertificateAuth && (
                  <details className="border rounded-md">
                    <summary className="cursor-pointer px-3 py-2 text-sm font-medium">
                      Data node credentials
                    </summary>
                    <div className="px-3 pb-3 space-y-3 border-t pt-3">
                      <div>
                        <label className="block text-sm font-medium mb-1">Node username</label>
                        <input
                          type="text"
                          value={formData.nodeUsername}
                          disabled={formData.nodeNoUsername}
                          onChange={(e) => handleInputChange('nodeUsername', e.target.value)}
                          placeholder="default"
                          className="w-full px-3 py-2 border rounded-md bg-background focus:outline-none focus:ring-2 focus:ring-primary"
                        />
                        <label className="flex items-center gap-2 text-sm mt-2">
                          <input
                            type="checkbox"
                            checked={formData.nodeNoUsername}
                            onChange={(e) => handleInputChange('nodeNoUsername', e.target.checked)}
                          />
                          Connect to data nodes without a username
                        </label>
                      </div>
                      <div>
                        <label className="block text-sm font-medium mb-1">Node password</label>
                        <input
                          type="password"
                          value={formData.nodePassword}
                          onChange={(e) => handleInputChange('nodePassword', e.target.value)}
                          className="w-full px-3 py-2 border rounded-md bg-background focus:outline-none focus:ring-2 focus:ring-primary"
                        />
                      </div>
                    </div>
                  </details>
                )}

                {testResult?.success && (testResult.clusterEnabled || testResult.isSentinel) && (
                  <label className="flex items-center gap-2 text-sm">
                    <input
                      type="checkbox"
                      checked={
                        formData.autoRegisterNodes ??
                        (testResult.isSentinel ? autoRegisterSentinelNodesDefault : autoRegisterNodesDefault)
                      }
                      onChange={(e) =>
                        setFormData({ ...formData, autoRegisterNodes: e.target.checked })
                      }
                    />
                    {testResult.isSentinel
                      ? 'Auto-register monitored nodes'
                      : 'Auto-register cluster nodes'}
                  </label>
                )}
              </div>

              <div className="flex items-center justify-between pt-3 border-t bg-muted/30 -mx-4 -mb-4 px-4 py-3 rounded-b-xl">
                <button
                  onClick={handleTestConnection}
                  disabled={testing || !formData.host || cloudLoopbackBlocked}
                  className="px-4 py-2 text-sm border rounded-md hover:bg-muted disabled:opacity-50"
                >
                  {testing ? 'Testing...' : 'Test Connection'}
                </button>
                <div className="flex gap-2">
                  <button
                    onClick={() => {
                      setShowAddDialog(false);
                      setFormData(emptyFormData);
                      setTestResult(null);
                    }}
                    className="px-4 py-2 text-sm border rounded-md hover:bg-muted"
                  >
                    Cancel
                  </button>
                  <button
                    onClick={handleSaveConnection}
                    disabled={saving || !formData.name || !formData.host || cloudLoopbackBlocked}
                    className="px-4 py-2 text-sm bg-primary text-primary-foreground rounded-md hover:bg-primary/90 disabled:opacity-50"
                  >
                    {saving ? 'Saving...' : 'Save'}
                  </button>
                </div>
              </div>
            </>
          ) : (
            <AgentTab
              isCloud={isCloudMode === true}
              onClose={() => {
                setShowAddDialog(false);
                setFormData(emptyFormData);
                setTestResult(null);
                setAddTab('direct');
              }}
              onAgentConnected={refreshConnections}
            />
          )}
        </DialogContent>
      </Dialog>

      {/* Manage Connections Dialog */}
      <Dialog open={showManageDialog} onOpenChange={setShowManageDialog}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>Manage Connections</DialogTitle>
          </DialogHeader>

          <div className="space-y-2 max-h-96 overflow-y-auto">
            {groupByInstance(
              orderWithMembers(connections).map((entry) => ({ ...entry, agentIdentity: entry.connection.agentIdentity })),
            ).map((entry) =>
              entry.kind === 'single' ? (
                renderManageRow(entry.item.connection, entry.item.depth)
              ) : (
                <div
                  key={entry.key}
                  role="group"
                  aria-label={instanceGroupLabel(entry.identity)}
                  className="space-y-2"
                >
                  <div className="px-1 pt-1 text-sm font-medium">
                    {instanceGroupLabel(entry.identity)}
                    {spansClusters(connections) ? (
                      <span className="ms-1 text-xs font-normal text-muted-foreground">
                        {instanceClusterLabel(entry.identity, connections)}
                      </span>
                    ) : null}
                  </div>
                  {entry.members.map((member) =>
                    renderManageRow(member.connection, 1, instanceNodeName(member.agentIdentity!)),
                  )}
                </div>
              ),
            )}
          </div>

          <div className="flex items-center justify-between pt-3 border-t bg-muted/30 -mx-4 -mb-4 px-4 py-3 rounded-b-xl">
            <button
              onClick={() => {
                setShowManageDialog(false);
                setShowAddDialog(true);
              }}
              className="px-4 py-2 text-sm border rounded-md hover:bg-muted"
            >
              + Add Connection
            </button>
            <button
              onClick={() => setShowManageDialog(false)}
              className="px-4 py-2 text-sm bg-primary text-primary-foreground rounded-md hover:bg-primary/90"
            >
              Done
            </button>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}

// --- Agent Tab ---

function AgentTab({
  isCloud,
  onClose,
  onAgentConnected,
}: {
  isCloud: boolean;
  onClose: () => void;
  onAgentConnected: () => Promise<void>;
}) {
  const [view, setView] = useState<'docker' | 'openeverest'>('docker');
  const [tokens, setTokens] = useState<TokenListItem[]>([]);
  const [agents, setAgents] = useState<AgentConnectionInfo[]>([]);
  const [tokenName, setTokenName] = useState('');
  const [generatedToken, setGeneratedToken] = useState<GeneratedToken | null>(null);
  const [openEverestUrl, setOpenEverestUrl] = useState<string | null>(null);
  const [generating, setGenerating] = useState(false);
  const [loadingTokens, setLoadingTokens] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const prevAgentCount = useRef(0);

  useEffect(() => {
    loadData();
    const interval = setInterval(pollAgents, 5000);
    return () => clearInterval(interval);
  }, []);

  const loadData = async () => {
    setLoadingTokens(true);
    try {
      const [tokenList, agentList] = await Promise.all([
        agentTokensApi.list('agent'),
        agentTokensApi.getConnections(),
      ]);
      setTokens(tokenList);
      setAgents(agentList);
      prevAgentCount.current = agentList.length;
    } catch {
      setError('Failed to load agent tokens');
    } finally {
      setLoadingTokens(false);
    }
  };

  const pollAgents = async () => {
    try {
      const agentList = await agentTokensApi.getConnections();
      setAgents(agentList);
      if (agentList.length > 0 && agentList.length !== prevAgentCount.current) {
        await onAgentConnected();
      }
      prevAgentCount.current = agentList.length;
    } catch {
      // Silently fail polling
    }
  };

  const handleGenerate = async () => {
    if (!tokenName.trim()) return;
    setGenerating(true);
    setError(null);
    try {
      const result = await agentTokensApi.generate(tokenName.trim(), 'agent');
      setGeneratedToken(result);
      setTokenName('');
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to generate token');
    } finally {
      setGenerating(false);
    }
  };

  const handleRevoke = async (id: string) => {
    if (
      !confirm(
        'Are you sure you want to revoke this token? Connected agents using it will be disconnected.',
      )
    )
      return;
    try {
      await agentTokensApi.revoke(id);
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to revoke token');
    }
  };

  const finishTokenSetup = () => {
    setGeneratedToken(null);
    setOpenEverestUrl(null);
  };

  const copyToClipboard = (text: string) => {
    navigator.clipboard.writeText(text);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  const cloudHost = window.location.host;
  const pageIsHttps = window.location.protocol === 'https:';
  // The agent authenticates by sending BETTERDB_TOKEN in the WebSocket Authorization
  // header, so plain ws:// exposes the token to anyone on the network. Only use ws://
  // for loopback (local dev, where there is no network hop); every network-facing host
  // gets wss:// so the token is never emitted in cleartext. On a plain-HTTP non-loopback
  // instance that means the command uses wss:// and needs TLS terminated first — see the
  // warning shown below.
  const hostIsLoopback = isLocalhostHost(window.location.hostname.replace(/^\[|\]$/g, ''));
  const wsScheme = pageIsHttps || !hostIsLoopback ? 'wss' : 'ws';
  const insecureAgentHost = !pageIsHttps && !hostIsLoopback;

  const insecureWarning = insecureAgentHost && (
    <p className="text-xs border rounded-md border-amber-300 bg-amber-50 text-amber-800 p-2 mb-2">
      This instance is served over HTTP on a network-facing host. The agent sends its
      token over the connection, so the commands below use <span className="font-mono">wss://</span> and
      require HTTPS (terminate TLS at a reverse proxy) before the agent can connect — a
      plain <span className="font-mono">ws://</span> URL would transmit the token in cleartext.
    </p>
  );

  const viewButton = (value: 'docker' | 'openeverest', label: string) => (
    <button
      onClick={() => setView(value)}
      aria-pressed={view === value}
      className={`flex-1 px-3 py-1.5 text-xs font-medium rounded transition-colors ${
        view === value
          ? 'bg-background text-foreground shadow-sm'
          : 'text-muted-foreground hover:text-foreground'
      }`}
    >
      {label}
    </button>
  );

  return (
    <div className="space-y-4 max-h-[70vh] overflow-y-auto">
      <div className="flex gap-1 p-1 rounded-md bg-muted">
        {viewButton('docker', 'Docker / CLI')}
        {viewButton('openeverest', 'OpenEverest')}
      </div>

      {view === 'docker' ? (
        <>
          <p className="text-sm text-muted-foreground">
            Deploy an agent inside your VPC to monitor Valkey/Redis instances that aren't directly
            accessible. The agent connects outbound to BetterDB Cloud via WebSocket.
          </p>

          <p className="text-xs text-muted-foreground border rounded-md bg-muted p-2">
            <span className="font-medium text-foreground">Which token?</span> This{' '}
            <span className="font-medium text-foreground">Agent token</span> goes on the agent's run
            command below (the <span className="font-mono">-e BETTERDB_TOKEN=…</span> /{' '}
            <span className="font-mono">--token</span> argument). Claude Code needs a separate{' '}
            <span className="font-medium text-foreground">MCP token</span> (Settings → MCP Tokens),
            pasted into the <span className="font-mono">env</span> block of its MCP config. Both use the
            variable name <span className="font-mono">BETTERDB_TOKEN</span>, but the values are{' '}
            <span className="font-medium text-foreground">not interchangeable</span>.
          </p>
        </>
      ) : (
        <p className="text-sm text-muted-foreground">
          Connect the BetterDB plugin for OpenEverest. Issue a token here and run the Helm command
          it prints; every node of a Valkey instance you enable in OpenEverest then appears as its
          own connection.
        </p>
      )}

      {/* Connected Agents */}
      {agents.length > 0 && (
        <div>
          <h3 className="text-sm font-medium mb-2">Connected Agents</h3>
          <div className="space-y-2">
            {agents.map((agent) => (
              <div
                key={agent.id}
                className="flex items-center gap-2 p-2 border rounded-md bg-green-500/5"
              >
                <span className="w-2 h-2 rounded-full bg-green-500 flex-shrink-0" />
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-medium truncate">{agent.name}</div>
                  <div className="text-xs text-muted-foreground">
                    {agent.valkey.type} {agent.valkey.version}
                    {agent.valkey.cluster ? ' (cluster)' : ''}
                    {agent.valkey.tls ? ' TLS' : ''}
                  </div>
                </div>
                {agent.authMode === 'elasticache-iam' && (
                  <span
                    className="text-xs px-1.5 py-0.5 bg-indigo-500/10 text-indigo-600 rounded"
                    title="Agent uses AWS IAM authentication; credentials rotate automatically"
                  >
                    IAM
                  </span>
                )}
                <span className="text-xs px-1.5 py-0.5 bg-green-500/10 text-green-600 rounded">
                  Agent
                </span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Generate Token */}
      {!generatedToken && (
        <div>
          <h3 className="text-sm font-medium mb-2">Generate Agent Token</h3>
          <div className="flex gap-2">
            <input
              type="text"
              value={tokenName}
              onChange={(e) => setTokenName(e.target.value)}
              placeholder="Token name (e.g., production-vpc)"
              className="flex-1 px-3 py-2 border rounded-md bg-background text-sm focus:outline-none focus:ring-2 focus:ring-primary"
              onKeyDown={(e) => e.key === 'Enter' && handleGenerate()}
            />
            <button
              onClick={handleGenerate}
              disabled={generating || !tokenName.trim()}
              className="px-4 py-2 text-sm bg-primary text-primary-foreground rounded-md hover:bg-primary/90 disabled:opacity-50"
            >
              {generating ? 'Generating...' : 'Generate'}
            </button>
          </div>
          {view === 'openeverest' && (
            <p className="text-xs text-muted-foreground mt-1">
              The plugin derives each node's connection from this name. A new token under the same
              name keeps the nodes' history; a different name creates a new set of connections.
            </p>
          )}
        </div>
      )}

      {generatedToken && view === 'openeverest' && (
        <OpenEverestConnect
          token={generatedToken}
          agents={agents}
          url={
            openEverestUrl ??
            openEverestAgentUrl({ isCloud, wsScheme, host: cloudHost, hostIsLoopback })
          }
          onUrlChange={setOpenEverestUrl}
          isCloud={isCloud}
          hostIsLoopback={hostIsLoopback}
          warning={insecureWarning}
          onDone={finishTokenSetup}
        />
      )}

      {/* Show Generated Token */}
      {generatedToken && view === 'docker' && (
        <div className="border rounded-md p-3 bg-amber-500/5 border-amber-500/30">
          <div className="flex items-center justify-between mb-2">
            <h3 className="text-sm font-medium text-amber-600">
              Save this token - it won't be shown again
            </h3>
          </div>
          <div className="flex gap-2 mb-3">
            <code className="flex-1 text-xs bg-background p-2 rounded border font-mono break-all select-all">
              {generatedToken.token}
            </code>
            <button
              onClick={() => copyToClipboard(generatedToken.token)}
              className="px-3 py-1 text-xs border rounded hover:bg-muted flex-shrink-0"
            >
              {copied ? 'Copied!' : 'Copy'}
            </button>
          </div>

          {insecureWarning}

          <h4 className="text-xs font-medium mb-1">Run the agent with Docker:</h4>
          <pre className="text-xs bg-background p-2 rounded border overflow-x-auto">
            {`docker run -d \\
  --name betterdb-agent \\
  -e VALKEY_HOST=your-valkey-host \\
  -e VALKEY_PORT=6379 \\
  -e BETTERDB_CLOUD_URL=${wsScheme}://${cloudHost}/agent/ws \\
  -e BETTERDB_TOKEN=${generatedToken.token} \\
  betterdb/agent:latest`}
          </pre>

          <h4 className="text-xs font-medium mt-3 mb-1">Or run with npx:</h4>
          <pre className="text-xs bg-background p-2 rounded border overflow-x-auto">
            {`npx @betterdb/agent \\
  --valkey-host your-valkey-host \\
  --valkey-port 6379 \\
  --cloud-url ${wsScheme}://${cloudHost}/agent/ws \\
  --token ${generatedToken.token}`}
          </pre>

          <button
            onClick={finishTokenSetup}
            className="mt-3 text-xs text-primary hover:underline"
          >
            I've saved the token
          </button>
        </div>
      )}

      {/* Existing Tokens */}
      {!loadingTokens && tokens.length > 0 && (
        <div>
          <h3 className="text-sm font-medium mb-2">Existing Tokens</h3>
          <div className="space-y-1">
            {tokens.map((token) => {
              const isActive = !token.revokedAt && token.expiresAt > Date.now();
              return (
                <div
                  key={token.id}
                  className="flex items-center justify-between p-2 border rounded-md text-sm"
                >
                  <div className="min-w-0">
                    <div className="font-medium truncate">{token.name}</div>
                    <div className="text-xs text-muted-foreground">
                      Created {new Date(token.createdAt).toLocaleDateString()}
                      {` · Expires ${new Date(token.expiresAt).toLocaleDateString()}`}
                      {token.lastUsedAt &&
                        ` · Last used ${new Date(token.lastUsedAt).toLocaleDateString()}`}
                    </div>
                  </div>
                  <div className="flex items-center gap-2 flex-shrink-0">
                    {token.revokedAt ? (
                      <span className="text-xs px-1.5 py-0.5 bg-destructive/10 text-destructive rounded">
                        Revoked
                      </span>
                    ) : !isActive ? (
                      <span className="text-xs px-1.5 py-0.5 bg-yellow-500/10 text-yellow-600 rounded">
                        Expired
                      </span>
                    ) : (
                      <>
                        <span className="text-xs px-1.5 py-0.5 bg-green-500/10 text-green-600 rounded">
                          Active
                        </span>
                        <button
                          onClick={() => handleRevoke(token.id)}
                          className="text-xs px-2 py-1 border border-destructive/50 text-destructive rounded hover:bg-destructive/10"
                        >
                          Revoke
                        </button>
                      </>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {loadingTokens && <div className="text-sm text-muted-foreground">Loading tokens...</div>}

      {error && (
        <div className="p-3 rounded-md text-sm bg-destructive/10 text-destructive">{error}</div>
      )}

      <div className="flex justify-end pt-2 border-t">
        <button onClick={onClose} className="px-4 py-2 text-sm border rounded-md hover:bg-muted">
          Close
        </button>
      </div>
    </div>
  );
}

// --- BetterDB Valkey Instances Tab ---

const MAX_VALKEY_INSTANCES = 1;
const VALKEY_NAME_MAX_LENGTH = 25;
// Default name so the create form is one-click; also restored after a successful
// create so re-creating (e.g. after a delete) stays one-click.
const DEFAULT_VALKEY_NAME = 'my-cache';
const VALKEY_ACTIVE_STATUSES: DatabaseStatus[] = ['pending', 'provisioning', 'deleting'];

// The instance name becomes a Helm release name / k8s label downstream, so it
// must be a DNS-style label: lowercase alphanumerics and hyphens, starting with
// a letter and ending alphanumeric. A name with spaces (or other invalid chars)
// used to reach the API verbatim and 500 the provisioner — normalize it here so
// "my cache" becomes "my-cache": lowercase, collapse any run of invalid chars
// (spaces included) to a single hyphen, and trim leading/trailing hyphens.
function sanitizeValkeyName(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, VALKEY_NAME_MAX_LENGTH);
}

function ValkeyInstancesTab({
  connections,
  initialMaxmemory,
  onClose,
  refreshConnections,
}: {
  connections: Connection[];
  initialMaxmemory?: string;
  onClose: () => void;
  refreshConnections: () => Promise<void>;
}) {
  const [databases, setDatabases] = useState<Database[]>([]);
  const [loading, setLoading] = useState(true);
  const [isAdminOrOwner, setIsAdminOrOwner] = useState(false);
  const [name, setName] = useState(DEFAULT_VALKEY_NAME);
  const [maxmemory, setMaxmemory] = useState(initialMaxmemory ?? '768mb');
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [credentials, setCredentials] = useState<Record<string, DatabaseCredentials>>({});
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const atCapacity = databases.length >= MAX_VALKEY_INSTANCES;

  const loadData = async () => {
    try {
      const data = await databasesApi.list();
      setDatabases(data);
    } catch (err) {
      console.error('Failed to load databases:', err);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadData();
    workspaceApi
      .getMe()
      .then((me: CloudUser) => {
        setIsAdminOrOwner(me.role === 'admin' || me.role === 'owner' || me.isOwner === true);
      })
      .catch(() => {});
  }, []);

  // Poll while any instance is still settling.
  useEffect(() => {
    const settling = databases.some((db) => VALKEY_ACTIVE_STATUSES.includes(db.status));
    if (settling && !pollRef.current) {
      pollRef.current = setInterval(loadData, 4000);
    } else if (!settling && pollRef.current) {
      clearInterval(pollRef.current);
      pollRef.current = null;
    }
    return () => {
      if (pollRef.current) {
        clearInterval(pollRef.current);
        pollRef.current = null;
      }
    };
  }, [databases]);

  // Ready instances are mirrored into the connection list by useValkeyAutoLink
  // (mounted app-wide in AppLayout) so linking survives this dialog closing.

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanName = sanitizeValkeyName(name);
    if (!cleanName) {
      setError('Enter a name using letters, digits and hyphens.');
      return;
    }
    try {
      setCreating(true);
      setError(null);
      setSuccess(null);
      await databasesApi.create({
        name: cleanName,
        maxmemory: maxmemory.trim() || undefined,
      });
      setSuccess(`Creating instance '${cleanName}'`);
      // Reset to the default rather than empty so re-create (e.g. after deleting
      // this instance in the same session) stays one-click.
      setName(DEFAULT_VALKEY_NAME);
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create instance');
    } finally {
      setCreating(false);
    }
  };

  const handleDelete = async (db: Database) => {
    if (!confirm(`Delete instance '${db.name}'? This permanently destroys its data.`)) return;
    try {
      setError(null);
      await databasesApi.remove(db.id);
      setSuccess(`Deleting instance '${db.name}'`);
      setCredentials((prev) => {
        const next = { ...prev };
        delete next[db.id];
        return next;
      });
      // Remove the Monitor connection(s) that were auto-added for this instance
      // so they don't linger in the dropdown after the instance is gone.
      const orphans = connections.filter((c) => c.host === db.host && c.port === db.port);
      for (const c of orphans) {
        try {
          await fetchApi(`/connections/${c.id}`, { method: 'DELETE' });
        } catch (err) {
          console.error('Failed to remove linked connection:', err);
        }
      }
      if (orphans.length > 0) await refreshConnections();
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to delete instance');
    }
  };

  const handleToggleConnectionString = async (db: Database) => {
    if (credentials[db.id]) {
      setCredentials((prev) => {
        const next = { ...prev };
        delete next[db.id];
        return next;
      });
      return;
    }
    try {
      setError(null);
      const creds = await databasesApi.credentials(db.id);
      setCredentials((prev) => ({ ...prev, [db.id]: creds }));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load connection string');
    }
  };

  return (
    <div className="space-y-4 max-h-[70vh] overflow-y-auto">
      <p className="text-sm text-muted-foreground">
        Provision a managed Valkey instance with the Search module, reachable over TLS. Once ready,
        it's added to your connections automatically.
      </p>

      {error && (
        <div className="p-3 rounded-md bg-destructive/10 text-destructive text-sm">{error}</div>
      )}
      {success && (
        <div className="p-3 rounded-md bg-green-500/10 text-green-600 text-sm">{success}</div>
      )}

      {isAdminOrOwner && !atCapacity && (
        <form onSubmit={handleCreate} className="space-y-3 border rounded-md p-3">
          <div className="flex items-end gap-3 flex-wrap">
            <div className="flex-1 min-w-[180px]">
              <label className="block text-sm font-medium mb-1">Name</label>
              <input
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value.replace(/\s+/g, '-').toLowerCase())}
                placeholder="my-cache"
                required
                maxLength={VALKEY_NAME_MAX_LENGTH}
                pattern="[a-z][a-z0-9-]*[a-z0-9]"
                title="Lowercase letters, digits and hyphens; must start with a letter"
                className="w-full px-3 py-2 border rounded-md bg-background text-sm focus:outline-none focus:ring-2 focus:ring-primary"
              />
            </div>
            <div>
              <label className="block text-sm font-medium mb-1">Max memory</label>
              <select
                value={maxmemory}
                onChange={(e) => setMaxmemory(e.target.value)}
                className="px-3 py-2 border rounded-md bg-background text-sm focus:outline-none focus:ring-2 focus:ring-primary"
              >
                <option value="256mb">256mb</option>
                <option value="768mb">768mb</option>
                <option value="1gb">1gb</option>
                <option value="2gb">2gb</option>
              </select>
            </div>
            <button
              type="submit"
              disabled={creating || !name.trim()}
              className="px-4 py-2 text-sm bg-primary text-primary-foreground rounded-md hover:bg-primary/90 disabled:opacity-50"
            >
              {creating ? 'Creating...' : 'Create'}
            </button>
          </div>
          <p className="text-xs text-muted-foreground">
            The name becomes the public hostname, so it must be unique and at most{' '}
            {VALKEY_NAME_MAX_LENGTH} characters. One instance per workspace for now. Creating it
            restarts your workspace, which does not answer for a short time.
          </p>
        </form>
      )}

      {loading ? (
        <p className="text-sm text-muted-foreground">Loading...</p>
      ) : databases.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          No instances yet. {isAdminOrOwner ? 'Create one above to get started.' : ''}
        </p>
      ) : (
        databases.map((db) => (
          <div key={db.id} className="border rounded-md p-3 space-y-2">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <span className="font-medium">{db.name}</span>
                <span
                  className={`text-xs px-1.5 py-0.5 rounded ${
                    db.status === 'ready'
                      ? 'bg-green-500/10 text-green-600'
                      : db.status === 'error'
                        ? 'bg-destructive/10 text-destructive'
                        : 'bg-yellow-500/10 text-yellow-600'
                  }`}
                >
                  {db.status}
                </span>
              </div>
              {isAdminOrOwner && db.status !== 'deleting' && (
                <button
                  onClick={() => handleDelete(db)}
                  className="text-xs px-2 py-1 border border-destructive/50 text-destructive rounded hover:bg-destructive/10"
                >
                  Delete
                </button>
              )}
            </div>

            {db.statusMessage && db.status === 'error' && (
              <p className="text-sm text-destructive">{db.statusMessage}</p>
            )}

            {db.status === 'ready' && db.host ? (
              <div className="space-y-2">
                <dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-0.5 text-sm">
                  <dt className="text-muted-foreground">Host</dt>
                  <dd className="font-mono break-all">{db.host}</dd>
                  <dt className="text-muted-foreground">Port</dt>
                  <dd className="font-mono">{db.port}</dd>
                  <dt className="text-muted-foreground">Username</dt>
                  <dd className="font-mono">{db.username}</dd>
                  <dt className="text-muted-foreground">TLS</dt>
                  <dd className="font-mono">required</dd>
                </dl>

                {isAdminOrOwner && (
                  <button
                    onClick={() => handleToggleConnectionString(db)}
                    className="text-sm text-primary hover:text-primary/80"
                  >
                    {credentials[db.id] ? 'Hide connection string' : 'Show connection string'}
                  </button>
                )}

                {credentials[db.id] && (
                  <div className="space-y-2 rounded-md border bg-muted/40 p-3">
                    <div>
                      <div className="text-xs text-muted-foreground mb-1">Connection URL</div>
                      <code className="block break-all font-mono text-xs">
                        rediss://{credentials[db.id].username}:{credentials[db.id].password}@
                        {credentials[db.id].host}:{credentials[db.id].port}
                      </code>
                    </div>
                    <div>
                      <div className="text-xs text-muted-foreground mb-1">valkey-cli</div>
                      <code className="block break-all font-mono text-xs">
                        valkey-cli --tls --sni {credentials[db.id].host} -h{' '}
                        {credentials[db.id].host} -p {credentials[db.id].port} --user{' '}
                        {credentials[db.id].username} --pass {credentials[db.id].password}
                      </code>
                    </div>
                  </div>
                )}
              </div>
            ) : (
              <p className="text-sm text-muted-foreground">
                {db.status === 'deleting'
                  ? 'Tearing down...'
                  : db.status === 'error'
                    ? 'Provisioning failed.'
                    : 'Provisioning, this can take a couple of minutes...'}
              </p>
            )}
          </div>
        ))
      )}

      <div className="flex justify-end pt-2 border-t">
        <button onClick={onClose} className="px-4 py-2 text-sm border rounded-md hover:bg-muted">
          Close
        </button>
      </div>
    </div>
  );
}
