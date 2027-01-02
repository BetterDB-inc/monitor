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

type Arg = string | number | Buffer;

/**
 * Commands as the raw client takes them, for a library that is handed a
 * client (the agent memory store). A command with a key goes to the primary
 * that owns it; an FT.* command has none and stays on the connection's own
 * node, where the search module answers for the cluster when its coordinator
 * is on.
 */
export interface KeyCommands {
  call(command: string, ...args: Arg[]): Promise<unknown>;
}

/** The single-key reads the cache services use, with the raw client's replies. */
export interface AiKeyClient {
  get(key: string): Promise<string | null>;
  hget(key: string, field: string): Promise<string | null>;
  hgetall(key: string): Promise<Record<string, string>>;
  lrange(key: string, start: number | string, stop: number | string): Promise<string[]>;
  zrange(key: string, ...args: Arg[]): Promise<string[]>;
  zrangebyscore(key: string, ...args: Arg[]): Promise<string[]>;
  exists(key: string): Promise<number>;
  ttl(key: string): Promise<number>;
}

/**
 * The writes an approved proposal applies, next to the reads. `del` takes
 * keys in any slots; `call` is for a search, on the connection's own node.
 */
export interface AiKeyWriter extends AiKeyClient {
  hset(key: string, field: string, value: string): Promise<number>;
  lpush(key: string, ...values: string[]): Promise<number>;
  ltrim(key: string, start: number, stop: number): Promise<string>;
  del(...keys: string[]): Promise<number>;
  call(command: string, ...args: Arg[]): Promise<unknown>;
}

/** One primary of the connection's cluster, for a read every primary answers for itself. */
export interface PrimaryCommands {
  address: string;
  call(command: string, ...args: Arg[]): Promise<unknown>;
}

// Commands a library may send that name no key, or more than one: sent to one
// node they would read or change only a part of the cluster. DEL and UNLINK
// are split by slot instead.
const NOT_ROUTED: ReadonlySet<string> = new Set([
  'MULTI',
  'EXEC',
  'DISCARD',
  'WATCH',
  'SCAN',
  'KEYS',
  'MGET',
  'MSET',
  'EVAL',
  'EVALSHA',
]);

function pairsToObject(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (Array.isArray(raw)) {
    for (let i = 0; i + 1 < raw.length; i += 2) out[String(raw[i])] = String(raw[i + 1]);
  } else if (raw !== null && typeof raw === 'object') {
    for (const [field, value] of Object.entries(raw)) out[field] = String(value);
  }
  return out;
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

// A redirect without a host (":6381", or "?:6381" where a hostname is
// preferred and none is set) names a port on the host of the node that sent it.
function onHostOf(sender: DiscoveredNode | undefined, address: string): string {
  const colon = address.lastIndexOf(':');
  const host = address.slice(0, colon);
  if (!sender || (host !== '' && host !== '?')) return address;
  const own = sender.address.split('@')[0];
  return `${own.slice(0, own.lastIndexOf(':'))}${address.slice(colon)}`;
}

type ClusterMember = DatabaseConnectionConfig & { membership: TopologyMembership };

const isClusterMember = (config: DatabaseConnectionConfig | null): config is ClusterMember =>
  config?.membership?.source === 'cluster' && config.membership.retiredAt === undefined;

// Capabilities are unknown until the connection has connected once: its own
// client reads then, and the read says why it fails.
function inClusterMode(client: DatabasePort): boolean {
  try {
    return client.getCapabilities().clusterEnabled === true;
  } catch {
    return false;
  }
}

// A node that does not answer has the topology read again at most this often
// for a connection: every read on it fails until its shard has failed over.
const TOPOLOGY_REREAD_INTERVAL_MS = 10_000;

// A reply of the server. A refused password is the cause of the error that the
// node's client could not be opened.
const isReply = (err: unknown): boolean =>
  err instanceof Error && (err.name === 'ReplyError' || isReply(err.cause));

/**
 * A read that failed on another node of the cluster than the connection's
 * own, with the message of what failed. `answered` is false when the node
 * gave no reply: nothing answers at its address, or the command timed out.
 */
export class NodeReadError extends Error {
  constructor(
    readonly address: string,
    readonly answered: boolean,
    cause: unknown,
  ) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
  }
}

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
  // When a node that did not answer last had each connection's topology read again.
  private readonly topologyRereadAt = new Map<string, number>();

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

  /**
   * The connection whose registry this one reads: the seed that registered
   * it, for a member reading the seed's database (also while the member reads
   * for itself), else itself.
   */
  registryOwner(connectionId: string | undefined): string | null {
    const id = connectionId ?? this.registry.getDefaultId();
    if (!id) return null;
    return this.sharedSeed(this.registry.getConfig(id))?.id ?? id;
  }

  /** The seed that reads the AI instances for this member, or null when it reads its own. */
  seedOf(connectionId: string | undefined): { connectionId: string; name: string } | null {
    const seed = this.readingSeed(connectionId);
    return seed ? { connectionId: seed.id, name: seed.name } : null;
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

  /** The database a connection reads (see databaseIn), 0 for one not known. */
  databaseOf(connectionId: string): number {
    const config = this.registry.getConfig(connectionId);
    return config ? this.databaseIn(config) : 0;
  }

  // The seed whose registry this member reads: the one that registered it,
  // when that seed is no member itself and both read the same database. An
  // auto-registered member reads database 0 while its seed may use another.
  private sharedSeed(config: DatabaseConnectionConfig | null): DatabaseConnectionConfig | null {
    if (!isClusterMember(config)) return null;
    const seed = this.registry.getConfig(config.membership.seedId);
    if (!seed || isClusterMember(seed)) return null;
    return this.databaseIn(seed) === this.databaseIn(config) ? seed : null;
  }

  // The database a connection reads: the one its client selected, which is 0
  // where the server refused the configured one, or the configured one
  // before it connected.
  private databaseIn(config: DatabaseConnectionConfig): number {
    try {
      return this.registry.get(config.id).getActiveDbIndex?.() ?? config.dbIndex ?? 0;
    } catch {
      return config.dbIndex ?? 0;
    }
  }

  /**
   * The reader for a connection's AI keys: the client itself outside cluster
   * mode, and on a connection whose nodes the monitor cannot dial (through an
   * agent), which reads only the keys of the node it is attached to.
   */
  readerFor(connectionId: string | undefined, client: DatabasePort): KeyReader {
    const id = connectionId ?? this.registry.getDefaultId() ?? undefined;
    if (!id || !inClusterMode(client) || !dialsDataNodes(this.registry.getConfig(id))) {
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
    this.topologyRereadAt.delete(connectionId);
  }

  // The connection's id when its keys are spread over primaries the monitor
  // can dial, and null when its own client reads them all.
  private routedId(connectionId: string | undefined, seed: DatabasePort): string | null {
    const id = connectionId ?? this.registry.getDefaultId();
    if (!id || !inClusterMode(seed)) return null;
    return dialsDataNodes(this.registry.getConfig(id)) ? id : null;
  }

  /** Whether the connection goes through an agent, which hands out no raw client. */
  throughAgent(connectionId?: string): boolean {
    return this.registry.getConfig(connectionId)?.host === 'agent';
  }

  /**
   * The connection's raw client for single-key reads: the client itself
   * outside cluster mode and through an agent, as readerFor().
   */
  clientFor(connectionId?: string): AiKeyClient {
    const seed = this.registry.get(connectionId);
    const id = this.routedId(connectionId, seed);
    if (!id) return seed.getClient() as unknown as AiKeyClient;
    return this.keyClient(id, seed);
  }

  /**
   * The connection's raw client for applying an approved proposal: the reads
   * of clientFor() and the writes, each on the primary that owns the key.
   */
  writerFor(connectionId?: string): AiKeyWriter {
    const seed = this.registry.get(connectionId);
    const id = this.routedId(connectionId, seed);
    if (!id) return seed.getClient() as unknown as AiKeyWriter;
    const call = (command: string, ...args: Arg[]) => this.route(id, seed, command, args);
    return {
      ...this.keyClient(id, seed),
      hset: (key, field, value) => call('HSET', key, field, value) as Promise<number>,
      lpush: (key, ...values) => call('LPUSH', key, ...values) as Promise<number>,
      ltrim: (key, start, stop) => call('LTRIM', key, start, stop) as Promise<string>,
      del: (...keys) => this.deleteBySlot(id, seed, 'DEL', keys),
      call: (command, ...args) => seed.getClient().call(command, ...args),
    };
  }

  private keyClient(id: string, seed: DatabasePort): AiKeyClient {
    const call = (command: string, ...args: Arg[]) => this.route(id, seed, command, args);
    return {
      get: (key) => call('GET', key) as Promise<string | null>,
      hget: (key, field) => call('HGET', key, field) as Promise<string | null>,
      hgetall: async (key) => pairsToObject(await call('HGETALL', key)),
      lrange: (key, start, stop) => call('LRANGE', key, start, stop) as Promise<string[]>,
      zrange: (key, ...args) => call('ZRANGE', key, ...args) as Promise<string[]>,
      zrangebyscore: (key, ...args) => call('ZRANGEBYSCORE', key, ...args) as Promise<string[]>,
      exists: (key) => call('EXISTS', key) as Promise<number>,
      ttl: (key) => call('TTL', key) as Promise<number>,
    };
  }

  /** The connection's raw client for a library that sends commands by name. */
  commandsFor(connectionId?: string): KeyCommands {
    const seed = this.registry.get(connectionId);
    const id = this.routedId(connectionId, seed);
    if (!id) return seed.getClient() as unknown as KeyCommands;
    return {
      call: async (command, ...args) => {
        const name = command.toUpperCase();
        if (name === 'FT.INFO' && args.length === 1 && valkeySearchInParts(seed)) {
          return withDocsSummed(await this.indexInfos(id, String(args[0])));
        }
        if (name.startsWith('FT.')) return seed.getClient().call(command, ...args);
        if ((name === 'DEL' || name === 'UNLINK') && args.length > 0) {
          return this.deleteBySlot(id, seed, name, args.map(String));
        }
        if (NOT_ROUTED.has(name) || args.length === 0) {
          throw new Error(`${name} is not sent to one node of a cluster`);
        }
        return this.route(id, seed, command, args);
      },
    };
  }

  /**
   * Every primary of the connection's cluster, for what each holds a part of
   * (a search index). The connection's own node alone outside cluster mode
   * and through an agent. Throws when the topology cannot be read: a sum
   * over the primaries that answered would read as the whole.
   */
  async primariesOf(connectionId?: string): Promise<PrimaryCommands[]> {
    const seed = this.registry.get(connectionId);
    const own = (address: string): PrimaryCommands => ({
      address,
      call: (command, ...args) => seed.getClient().call(command, ...args),
    });
    const id = this.routedId(connectionId, seed);
    if (!id) return [own('')];
    const nodes = await this.clusterDiscovery.discoverNodes(id);
    return nodes
      .filter((node) => node.role === 'master' && node.slots.length > 0)
      .map((node) =>
        node.flags.includes('myself')
          ? own(node.address.split('@')[0])
          : {
              address: node.address.split('@')[0],
              call: async (command: string, ...args: Arg[]) =>
                onNode(
                  await this.clusterDiscovery.getNodeConnection(node.id, id),
                  databaseOf(seed),
                  false,
                  command,
                  args,
                ),
            },
      );
  }

  /**
   * Every primary of the connection's cluster, ahead of a change that touches
   * each of them. The topology is read again for it, since the kept one can
   * miss a primary that was just added or promoted. Fails unless every one
   * answers, naming the first that does not, so the change is not made on some
   * and missed on the others.
   */
  async assertPrimariesAnswer(connectionId?: string): Promise<PrimaryCommands[]> {
    const id = this.routedId(connectionId, this.registry.get(connectionId));
    if (id) this.clusterDiscovery.forgetTopology(id);
    const primaries = await this.primariesOf(connectionId);
    for (const primary of primaries) {
      try {
        await primary.call('PING');
      } catch (err) {
        throw new Error(
          `Primary ${primary.address} of the cluster does not answer (${err instanceof Error ? err.message : err}), so nothing was changed`,
        );
      }
    }
    return primaries;
  }

  /**
   * Which slots each of these primaries owns, as each says of itself now,
   * ahead of and after a change that reads them in turn. The config epochs are
   * in it, so slots that moved away and back read as changed. `moving` is
   * whether one of them is migrating or importing a slot. Null outside cluster
   * mode and through an agent.
   */
  async slotOwnership(
    connectionId: string | undefined,
    primaries: PrimaryCommands[],
  ): Promise<{ owners: string; moving: boolean } | null> {
    if (!this.routedId(connectionId, this.registry.get(connectionId))) return null;
    const owned = await Promise.all(
      primaries.map(async (primary) => {
        const nodes = String(await primary.call('CLUSTER', 'NODES')).split('\n');
        // id address flags primary ping pong epoch link slots...
        const own =
          nodes.map((line) => line.split(' ')).find((f) => f[2]?.includes('myself')) ?? [];
        return [own[0], own[6], ...own.slice(8)].join(' ');
      }),
    );
    // A slot being moved is listed as [slot->-target] or [slot-<-source].
    return { owners: owned.join('\n'), moving: owned.some((slots) => slots.includes('[')) };
  }

  /**
   * Fails unless a search on this Valkey cluster is known to answer for all of
   * it: with the search module's coordinator off it answers for one node, and
   * a change made from it would cover a part of the cluster. FT.INFO ... CLUSTER
   * answers `mode cluster` only with the coordinator on. valkey-search 1.0 takes
   * the argument and answers as without it either way, so there it fails too:
   * nothing is lost, as it has no search by filter alone. ALLSHARDS: without it
   * the reply is the same when a node's search port does not answer, and a
   * search then leaves that node's keys out without an error. valkey-proxy
   * reads as one server, but sends a search to one node all the same.
   */
  async assertSearchCoversCluster(
    connectionId: string | undefined,
    indexName: string,
  ): Promise<void> {
    const seed = this.registry.get(connectionId);
    const { isProxy, dbType } = seed.getCapabilities();
    const inParts = this.routedId(connectionId, seed)
      ? valkeySearchInParts(seed)
      : isProxy === true && dbType === 'valkey';
    if (!inParts) return;
    let info: unknown;
    try {
      info = await seed.getClient().call('FT.INFO', indexName, 'CLUSTER', 'ALLSHARDS');
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // No such index is the search's own error to give.
      if (NO_SUCH_INDEX.test(message)) return;
      throw new Error(
        COORDINATOR_OFF.test(message)
          ? `The search coordinator is off on this cluster, so a search of ${indexName} answers for one node only`
          : `Could not check that a search of ${indexName} covers the cluster (${message})`,
      );
    }
    if (Array.isArray(info) && info[info.indexOf('mode') + 1] === 'cluster') return;
    throw new Error(
      `The search module of this cluster does not say whether its coordinator is on (valkey-search 1.0 does not), so a search of ${indexName} may answer for one node only`,
    );
  }

  // DEL or UNLINK of keys in any slots: one command for each slot, on the
  // primary that owns it. When one fails, the error says how many keys were
  // already deleted.
  private async deleteBySlot(
    connectionId: string,
    seed: DatabasePort,
    command: 'DEL' | 'UNLINK',
    keys: string[],
  ): Promise<number> {
    const bySlot = new Map<number, string[]>();
    for (const key of keys) {
      const slot = calculateSlot(key);
      bySlot.set(slot, [...(bySlot.get(slot) ?? []), key]);
    }
    let deleted = 0;
    for (const group of bySlot.values()) {
      try {
        deleted += Number(await this.route(connectionId, seed, command, group));
      } catch (err) {
        throw new Error(
          `${command} failed with ${deleted} of ${keys.length} keys already deleted: ${err instanceof Error ? err.message : err}`,
        );
      }
    }
    return deleted;
  }

  /**
   * FT.INFO of an index from every primary of a Valkey cluster that has it:
   * each answers for the keys in its own slots, and with the search
   * coordinator off only the nodes the index was created on have it. A
   * primary that fails otherwise fails the read, since the parts without it
   * would read as the whole; with the index on none, the error is theirs.
   */
  async indexInfos(connectionId: string | undefined, indexName: string): Promise<unknown[][]> {
    const found: unknown[][] = [];
    let missing: unknown;
    for (const primary of await this.primariesOf(connectionId)) {
      try {
        found.push((await primary.call('FT.INFO', indexName)) as unknown[]);
      } catch (err) {
        if (!NO_SUCH_INDEX.test(err instanceof Error ? err.message : String(err))) throw err;
        missing = err;
      }
    }
    if (found.length === 0) throw missing ?? new Error(`Index ${indexName} not found`);
    return found;
  }

  private async route(
    connectionId: string,
    seed: DatabasePort,
    command: string,
    args: Arg[],
  ): Promise<unknown> {
    const owner = await this.ownerOf(connectionId, calculateSlot(String(args[0])));
    try {
      return await this.callOn(connectionId, seed, owner, command, args);
    } catch (err) {
      const redirect = redirectOf(err);
      if (!redirect) throw this.failedOn(connectionId, owner, err, true);
      // MOVED: the slot has another owner than the topology read said, so
      // read it again. ASK: the slot is being moved and this one key is
      // already on the target, which answers it only after ASKING.
      if (redirect.kind === 'MOVED') this.clusterDiscovery.forgetTopology(connectionId);
      const target = await this.nodeAt(connectionId, redirect.address, owner);
      if (!target) throw err;
      try {
        if (redirect.kind === 'MOVED') {
          return await this.callOn(connectionId, seed, target, command, args);
        }
        return await this.callAsking(connectionId, seed, target, command, args);
      } catch (again) {
        // MOVED had the topology read again already.
        throw this.failedOn(connectionId, target, again, redirect.kind === 'ASK');
      }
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

  // `sender` is the node whose reply named the address; null for the seed's own.
  private async nodeAt(
    connectionId: string,
    address: string,
    sender: DiscoveredNode | null,
  ): Promise<DiscoveredNode | null> {
    try {
      const nodes = await this.clusterDiscovery.discoverNodes(connectionId);
      const from = sender ?? nodes.find((node) => node.flags.includes('myself'));
      const named = onHostOf(from, address);
      return nodes.find((node) => answersAt(node, named)) ?? null;
    } catch {
      return null;
    }
  }

  // What a failed read throws. On another node than the connection's own it
  // names that node, and when the node did not answer, its shard may have
  // failed over: the next read reads the topology again.
  private failedOn(
    connectionId: string,
    node: DiscoveredNode | null,
    err: unknown,
    reread: boolean,
  ): unknown {
    if (!node || node.flags.includes('myself') || redirectOf(err)) return err;
    const answered = isReply(err);
    const now = Date.now();
    const rereadAt = this.topologyRereadAt.get(connectionId) ?? -Infinity;
    if (!answered && reread && now - rereadAt >= TOPOLOGY_REREAD_INTERVAL_MS) {
      this.topologyRereadAt.set(connectionId, now);
      this.clusterDiscovery.forgetTopology(connectionId);
    }
    return new NodeReadError(node.address.split('@')[0], answered, err);
  }

  private async callOn(
    connectionId: string,
    seed: DatabasePort,
    node: DiscoveredNode | null,
    command: string,
    args: Arg[],
  ): Promise<unknown> {
    // The seed's own node is read on the seed's client, which is in its
    // configured database; the other nodes' clients are in database 0.
    if (!node || node.flags.includes('myself')) return seed.getClient().call(command, ...args);
    const client = await this.clusterDiscovery.getNodeConnection(node.id, connectionId);
    return onNode(client, databaseOf(seed), false, command, args);
  }

  private async callAsking(
    connectionId: string,
    seed: DatabasePort,
    node: DiscoveredNode,
    command: string,
    args: Arg[],
  ): Promise<unknown> {
    const own = node.flags.includes('myself');
    const client: Valkey = own
      ? seed.getClient()
      : await this.clusterDiscovery.getNodeConnection(node.id, connectionId);
    return onNode(client, own ? 0 : databaseOf(seed), true, command, args);
  }
}

// Not a bare `not found`: a node that left the topology is reported that way too.
const NO_SUCH_INDEX = /index .*not found|unknown index|no such index/i;
const COORDINATOR_OFF = /not valid in this configuration/i;

/**
 * Whether each primary holds a part of a search index: Valkey in cluster
 * mode. Redis answers for the cluster from any node.
 */
export function valkeySearchInParts(seed: DatabasePort): boolean {
  const { clusterEnabled, dbType } = seed.getCapabilities();
  return clusterEnabled === true && dbType === 'valkey';
}

// One FT.INFO reply for the parts: the first, with their documents summed.
function withDocsSummed(parts: unknown[][]): unknown[] {
  const docsOf = (info: unknown[]) => Number(info[info.indexOf('num_docs') + 1] ?? 0);
  const [first] = parts;
  const at = first.indexOf('num_docs');
  if (at < 0) return first;
  const summed = [...first];
  summed[at + 1] = parts.reduce((sum, info) => sum + docsOf(info), 0);
  return summed;
}

// The database each node client was seen to have, on the connection it has now.
const databaseSeen = new WeakMap<Valkey, number>();

// Fails unless the node has this database: `cluster-databases` can differ
// between nodes, and when a node restarts. In one transaction with the switch
// back: a user refused database 0 is refused the whole of it, and the client
// stays where it was.
async function assertHasDatabase(client: Valkey, database: number): Promise<void> {
  if (databaseSeen.get(client) === database) return;
  const replies =
    (await client
      .pipeline()
      .call('MULTI')
      .call('SELECT', database)
      .call('SELECT', 0)
      .call('EXEC')
      .exec()) ?? [];
  for (const [error] of replies) if (error) throw error;
  const selected = replies[replies.length - 1]?.[1];
  if (!Array.isArray(selected)) throw new Error(`SELECT ${database} got no reply`);
  for (const reply of selected) if (reply instanceof Error) throw reply;
  databaseSeen.set(client, database);
  client.once('close', () => databaseSeen.delete(client));
}

// The database the connection reads: the one its own client selected.
function databaseOf(seed: DatabasePort): number {
  return seed.getActiveDbIndex?.() ?? seed.getClient().options?.db ?? 0;
}

/**
 * One command on a node's client. `database` is the one to read when the
 * client is in database 0 (a pooled node client), and `asking` puts ASKING
 * ahead of it. Both go in one pipeline, so nothing else on this shared client
 * lands in between, and the database switch is inside MULTI/EXEC with the
 * switch back: the client is in database 0 again for its other users whatever
 * the command answers. A SELECT that fails inside EXEC does not stop the
 * command after it, which would then run in database 0, so assertHasDatabase()
 * comes first.
 */
async function onNode(
  client: Valkey,
  database: number,
  asking: boolean,
  command: string,
  args: Arg[],
): Promise<unknown> {
  if (!asking && database === 0) return client.call(command, ...args);
  if (database !== 0) await assertHasDatabase(client, database);
  let batch = client.pipeline();
  if (asking) batch = batch.call('ASKING');
  if (database !== 0) batch = batch.call('MULTI').call('SELECT', database);
  batch = batch.call(command, ...args);
  if (database !== 0) batch = batch.call('SELECT', 0).call('EXEC');
  const replies = (await batch.exec()) ?? [];
  // A redirect is answered when the command is queued, ahead of the EXECABORT it causes.
  for (const [error] of replies) if (error) throw error;
  const last = replies[replies.length - 1];
  if (!last) throw new Error(`${command} got no reply`);
  if (database === 0) return last[1];
  const [selected, reply] = last[1] as unknown[];
  if (selected instanceof Error) throw selected;
  if (reply instanceof Error) throw reply;
  return reply;
}
