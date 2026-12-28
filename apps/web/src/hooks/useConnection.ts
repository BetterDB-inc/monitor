import { createContext, useContext, useState, useEffect, useCallback, useRef } from 'react';
import type { AgentIdentity, ConnectionManagedBy, DatabaseAuthMode, InheritedMemoryLimit, SshTunnelStatus, TlsConfigStatus, TopologyMembership } from '@betterdb/shared';
import { setCurrentConnectionId, fetchApi } from '../api/client';
import { isUnavailableMember } from '../utils/connectionType';
import { CONNECTION_PARAM } from '../lib/connectionParam';

export const CONNECTIONS_REFRESH_MS = 30_000;
export const CONNECTION_STORAGE_KEY = 'betterdb:connectionId';

function urlConnectionId(): string | null {
  return new URLSearchParams(window.location.search).get(CONNECTION_PARAM);
}

function storedConnectionId(): string | null {
  try {
    return window.localStorage.getItem(CONNECTION_STORAGE_KEY);
  } catch {
    return null;
  }
}

function rememberConnectionId(id: string): void {
  try {
    window.localStorage.setItem(CONNECTION_STORAGE_KEY, id);
  } catch (err) {
    console.debug('[connection] failed to remember the selected connection:', err);
  }
}

export interface Connection {
  id: string;
  name: string;
  host: string;
  port: number;
  isConnected: boolean;
  capabilities?: {
    dbType: 'valkey' | 'redis';
    version: string;
    clusterEnabled?: boolean;
    isSentinel?: boolean;
    isProxy?: boolean;
  };
  connectionType?: 'direct' | 'agent' | 'external';
  dialsDataNodes?: boolean;
  autoRegisterNodes?: boolean;
  membership?: TopologyMembership;
  agentIdentity?: AgentIdentity;
  nodeAvailabilityZones?: Record<string, string>;
  managedBy?: ConnectionManagedBy;
  /** The connection's own memory limit in bytes. */
  memoryLimitBytes?: number;
  /** The limit that applies while the connection has none of its own. */
  inheritedMemoryLimit?: InheritedMemoryLimit;
  /** Redacted tunnel summary; present when the connection is reached through SSH. */
  sshTunnel?: SshTunnelStatus;
  /** Redacted TLS material summary; present when a custom CA or client certificate is configured. */
  tlsConfig?: TlsConfigStatus;
  /** How the monitor authenticates; absent means password. */
  authMode?: DatabaseAuthMode;
  /** ACL user the server reports for the live connection (ACL WHOAMI). */
  authenticatedUser?: string;
}

export interface ConnectionContextValue {
  /** Current selected connection */
  currentConnection: Connection | null;
  /** All available connections */
  connections: Connection[];
  /** Whether connections are loading */
  loading: boolean;
  /** Error message if failed to load connections */
  error: string | null;
  /** Switch to a different connection */
  setConnection: (connectionId: string) => void;
  /** Refresh connections list */
  refreshConnections: () => Promise<void>;
  /** Whether there are no connections configured */
  hasNoConnections: boolean;
  autoRegisterNodesDefault?: boolean;
  autoRegisterSentinelNodesDefault?: boolean;
}

export const ConnectionContext = createContext<ConnectionContextValue | null>(null);

export function useConnection(): ConnectionContextValue {
  const context = useContext(ConnectionContext);
  if (!context) {
    throw new Error('useConnection must be used within a ConnectionProvider');
  }
  return context;
}

/**
 * Hook to create connection context state.
 * Use this in App.tsx to create the provider value.
 */
export function useConnectionState(): ConnectionContextValue {
  const [connections, setConnections] = useState<Connection[]>([]);
  const [currentConnection, setCurrentConnection] = useState<Connection | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [autoRegisterNodesDefault, setAutoRegisterNodesDefault] = useState(false);
  const [autoRegisterSentinelNodesDefault, setAutoRegisterSentinelNodesDefault] = useState(false);
  const initialLoadDone = useRef(false);
  const initialPickDone = useRef(false);
  const [requestedId] = useState(urlConnectionId);
  const selected = useRef<Connection | null>(null);
  selected.current = currentConnection;

  const fetchConnections = useCallback(async () => {
    try {
      if (!initialLoadDone.current) {
        setLoading(true);
      }
      setError(null);

      // Fetch connections from API using centralized client
      const responseData = await fetchApi<{
        connections: Connection[];
        currentId: string | null;
        autoRegisterNodesDefault?: boolean;
        autoRegisterSentinelNodesDefault?: boolean;
      }>('/connections');
      const data: Connection[] = responseData.connections || [];
      setConnections(data);
      setAutoRegisterNodesDefault(responseData.autoRegisterNodesDefault === true);
      setAutoRegisterSentinelNodesDefault(responseData.autoRegisterSentinelNodesDefault === true);

      const current = selected.current;
      const fresh = current === null ? undefined : data.find((c) => c.id === current.id);
      const justRetired =
        fresh !== undefined && current !== null && isUnavailableMember(fresh) && !isUnavailableMember(current);

      if (fresh !== undefined && !justRetired) {
        if (JSON.stringify(fresh) !== JSON.stringify(current)) {
          setCurrentConnection(fresh);
        }
      } else {
        const selectable = data.filter((c) => !isUnavailableMember(c));
        const preferred = initialPickDone.current
          ? undefined
          : [requestedId, storedConnectionId()]
              .map((id) => selectable.find((c) => c.id === id))
              .find((c) => c !== undefined);
        const defaultConnection =
          preferred ||
          (responseData.currentId && selectable.find((c) => c.id === responseData.currentId)) ||
          selectable.find((c) => c.isConnected) ||
          selectable[0] ||
          null;
        setCurrentConnection(defaultConnection);
        setCurrentConnectionId(defaultConnection?.id ?? null);
      }
      initialPickDone.current = true;
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to fetch connections');
      console.error('Failed to fetch connections:', err);
    } finally {
      setLoading(false);
      initialLoadDone.current = true;
    }
  }, [requestedId]);

  const setConnection = useCallback((connectionId: string) => {
    const connection = connections.find(c => c.id === connectionId);
    if (connection) {
      selected.current = connection;
      setCurrentConnection(connection);
      setCurrentConnectionId(connection.id);
      rememberConnectionId(connection.id);
      fetchApi('/telemetry/event', {
        method: 'POST',
        body: JSON.stringify({
          eventType: 'connection_switch',
          payload: {
            totalConnections: connections.length,
            dbType: connection.capabilities?.dbType ?? 'unknown',
            dbVersion: connection.capabilities?.version ?? 'unknown',
          },
        }),
      }).catch((err) => {
        console.debug('[telemetry] failed to capture connection_switch:', err);
      });
    }
  }, [connections]);

  // Sync currentConnectionId with API client whenever currentConnection changes
  useEffect(() => {
    setCurrentConnectionId(currentConnection?.id ?? null);
  }, [currentConnection?.id]);

  // Fetch connections on mount
  useEffect(() => {
    fetchConnections();
  }, []);

  const latestFetch = useRef(fetchConnections);
  useEffect(() => {
    latestFetch.current = fetchConnections;
  }, [fetchConnections]);

  const pollsConnections =
    autoRegisterNodesDefault ||
    autoRegisterSentinelNodesDefault ||
    connections.some(
      (c) => c.autoRegisterNodes === true || c.membership !== undefined || c.agentIdentity !== undefined,
    );

  useEffect(() => {
    if (!pollsConnections) {
      return;
    }
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') {
        void latestFetch.current();
      }
    }, CONNECTIONS_REFRESH_MS);
    return () => clearInterval(timer);
  }, [pollsConnections]);

  return {
    currentConnection,
    connections,
    loading,
    error,
    setConnection,
    refreshConnections: fetchConnections,
    hasNoConnections: !loading && connections.length === 0,
    autoRegisterNodesDefault,
    autoRegisterSentinelNodesDefault,
  };
}
