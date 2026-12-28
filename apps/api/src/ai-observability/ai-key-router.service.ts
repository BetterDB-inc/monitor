import { Injectable, Logger } from '@nestjs/common';
import type Valkey from 'iovalkey';
import calculateSlot from 'cluster-key-slot';
import type { DatabaseConnectionConfig, TopologyMembership } from '@betterdb/shared';
import { ConnectionRegistry } from '../connections/connection-registry.service';
import { dialsDataNodes } from '../connections/data-node-reach';
import { ClusterDiscoveryService, DiscoveredNode } from '../cluster/cluster-discovery.service';
import type { DatabasePort } from '../common/interfaces/database-port.interface';

/** Reads one key: `args[0]` is the key the command is routed by. */
export interface KeyReader {
  call(command: string, args: string[]): Promise<unknown>;
}

const REDIRECT = /^(MOVED|ASK) \d+ (\S+)/;

/** The redirect a reply error carries, or null when it is another error. */
export function redirectOf(err: unknown): { kind: 'MOVED' | 'ASK'; address: string } | null {
  const match = REDIRECT.exec(err instanceof Error ? err.message : String(err));
  return match ? { kind: match[1] as 'MOVED' | 'ASK', address: match[2] } : null;
}

const ownsSlot = (node: DiscoveredNode, slot: number) =>
  node.role === 'master' && node.slots.some(([start, end]) => slot >= start && slot <= end);

// "host:port@busport": the client address is what a redirect names. A cluster
// that announces hostnames redirects to the hostname instead.
function answersAt(node: DiscoveredNode, address: string): boolean {
  const client = node.address.split('@')[0];
  if (client === address) return true;
  const port = client.slice(client.lastIndexOf(':') + 1);
  return node.hostname !== undefined && `${node.hostname}:${port}` === address;
}

type ClusterMember = DatabaseConnectionConfig & { membership: TopologyMembership };

const isClusterMember = (config: DatabaseConnectionConfig | null): config is ClusterMember =>
  config?.membership?.source === 'cluster' && config.membership.retiredAt === undefined;

/**
 * The AI registry, heartbeat and stats keys of one cluster hash to different
 * slots, so they live on different primaries, while a connection's client is
 * attached to one node. This sends each read to the primary that owns the
 * key's slot, over the node clients ClusterDiscoveryService already pools for
 * the connection.
 */
@Injectable()
export class AiKeyRouter {
  private readonly logger = new Logger(AiKeyRouter.name);
  // One reader per connection, so callers can tell a client they have seen
  // before; rebuilt when the registry hands out another client for it.
  private readonly readers = new Map<string, { client: DatabasePort; reader: KeyReader }>();

  constructor(
    private readonly registry: ConnectionRegistry,
    private readonly clusterDiscovery: ClusterDiscoveryService,
  ) {}

  /**
   * Whether the cluster seed this connection was registered from reads the AI
   * instances instead of it. Every member reaches the same registry, so each
   * polling it would store every sample once per node.
   */
  ownedBySeed(connectionId: string | undefined): boolean {
    return this.readingSeed(connectionId) !== null;
  }

  // The seed that reads the AI instances for this member, or null when the
  // connection reads its own: it is no member, or a retired one, or its seed
  // is not connected, so it is not polled. A seed that is a member too (two
  // connections that adopted each other) reads for no one: each would leave
  // the keys to the other.
  private readingSeed(connectionId: string | undefined): DatabaseConnectionConfig | null {
    const config = this.registry.getConfig(connectionId);
    if (!isClusterMember(config)) return null;
    const seed = this.registry.getConfig(config.membership.seedId);
    if (!seed || isClusterMember(seed)) return null;
    try {
      return this.registry.get(seed.id).isConnected() ? seed : null;
    } catch {
      return null;
    }
  }

  /**
   * The reader for a connection's AI keys: the client itself outside cluster
   * mode, and on a connection whose nodes the monitor cannot dial (through an
   * agent), which reads only the keys of the node it is attached to.
   */
  readerFor(connectionId: string | undefined, client: DatabasePort): KeyReader {
    const id = connectionId ?? this.registry.getDefaultId() ?? undefined;
    if (
      !id ||
      !client.getCapabilities().clusterEnabled ||
      !dialsDataNodes(this.registry.getConfig(id))
    ) {
      return client;
    }
    const known = this.readers.get(id);
    if (known?.client === client) return known.reader;
    const reader: KeyReader = { call: (command, args) => this.route(id, client, command, args) };
    this.readers.set(id, { client, reader });
    return reader;
  }

  forget(connectionId: string): void {
    this.readers.delete(connectionId);
  }

  private async route(
    connectionId: string,
    seed: DatabasePort,
    command: string,
    args: string[],
  ): Promise<unknown> {
    const owner = await this.ownerOf(connectionId, calculateSlot(args[0]));
    try {
      return await this.callOn(connectionId, seed, owner, command, args);
    } catch (err) {
      const redirect = redirectOf(err);
      if (!redirect) throw err;
      // MOVED: the slot has another owner than the topology read said, so
      // read it again. ASK: the slot is being moved and this one key is
      // already on the target, which answers it only after ASKING.
      if (redirect.kind === 'MOVED') this.clusterDiscovery.forgetTopology(connectionId);
      const target = await this.nodeAt(connectionId, redirect.address);
      if (!target) throw err;
      if (redirect.kind === 'MOVED') {
        return this.callOn(connectionId, seed, target, command, args);
      }
      return this.callAsking(connectionId, seed, target, command, args);
    }
  }

  // Null when the topology could not be read or no primary covers the slot:
  // the seed's own node answers then, with a redirect if it is not the owner.
  private async ownerOf(connectionId: string, slot: number): Promise<DiscoveredNode | null> {
    try {
      const nodes = await this.clusterDiscovery.discoverNodes(connectionId);
      return nodes.find((node) => ownsSlot(node, slot)) ?? null;
    } catch (err) {
      this.logger.debug(
        `Cluster topology of ${connectionId} could not be read: ${err instanceof Error ? err.message : err}`,
      );
      return null;
    }
  }

  private async nodeAt(connectionId: string, address: string): Promise<DiscoveredNode | null> {
    try {
      const nodes = await this.clusterDiscovery.discoverNodes(connectionId);
      return nodes.find((node) => answersAt(node, address)) ?? null;
    } catch {
      return null;
    }
  }

  private async callOn(
    connectionId: string,
    seed: DatabasePort,
    node: DiscoveredNode | null,
    command: string,
    args: string[],
  ): Promise<unknown> {
    // The seed's own node is read on the seed's client, which keeps its
    // configured database; the other nodes' clients use database 0.
    if (!node || node.flags.includes('myself')) return seed.call(command, args);
    const client = await this.clusterDiscovery.getNodeConnection(node.id, connectionId);
    return client.call(command, ...args);
  }

  private async callAsking(
    connectionId: string,
    seed: DatabasePort,
    node: DiscoveredNode,
    command: string,
    args: string[],
  ): Promise<unknown> {
    const client: Valkey = node.flags.includes('myself')
      ? seed.getClient()
      : await this.clusterDiscovery.getNodeConnection(node.id, connectionId);
    // One pipeline, so nothing else on this shared client lands between
    // ASKING and the command it covers.
    const replies = await client
      .pipeline()
      .call('ASKING')
      .call(command, ...args)
      .exec();
    const [error, reply] = replies?.[1] ?? [new Error('ASKING pipeline returned no reply'), null];
    if (error) throw error;
    return reply;
  }
}
