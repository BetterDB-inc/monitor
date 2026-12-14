import { Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'crypto';
import Valkey from 'iovalkey';
import { nodeClientAuthOptions } from './execution/client-factory';
import type { MigrationAnalysisRequest, MigrationAnalysisResult, StartAnalysisResponse, DataTypeBreakdown, DataTypeCount, TtlDistribution, Incompatibility } from '@betterdb/shared';
import { ConnectionRegistry } from '../connections/connection-registry.service';
import type { AnalysisJob } from './analysis/analysis-job';
import { sampleKeyTypes } from './analysis/type-sampler';
import { sampleTtls } from './analysis/ttl-sampler';
import { detectHfe } from './analysis/hfe-detector';
import { collectCommandAnalysis, collectNodeCommandEntries } from './analysis/commandlog-analyzer';
import { buildInstanceMeta, checkCompatibility } from './analysis/compatibility-checker';
import {
<<<<<<< HEAD
  allDbsSourceSize,
  capacitySourceSize,
  db0Keyspace,
  pickOverlapSample,
  probeTargetCapacity,
  sourceDb0Share,
  sourceDbIndexes,
  sourceExpiringKeysFrom,
  sourceHasKeysOutsideDb0,
  type SourceSizing,
  type TtlSample,
} from './analysis/capacity-checker';
=======
  checkServerlessReadiness,
  clusterMastersWithOwnSlotMoves,
  countSlotOwningMasters,
  isElastiCacheServerlessHost,
  summarizeServerlessProbes,
} from './analysis/serverless-readiness';
import type { ServerlessClusterMaster } from './analysis/serverless-readiness';
import { InfoParser } from '../database/parsers/info.parser';
import type { ClusterNode } from '../common/types/metrics.types';
>>>>>>> origin/master
import {
  loadAnalysisVerdict,
  resolveVerdictDir,
  saveAnalysisVerdict,
} from './analysis/analysis-verdict-store';
import { probeSourceFunctions, aggregateFunctionPresence } from './fork-compat';
import { isScannableMaster, parseNodeAddress } from './function-presence';
import { connectWithin, NODE_CONNECT_OPTIONS, NODE_CONNECT_TIMEOUT_MS } from './node-connect';
import { assertLiveMigrationPair, assertTunnelSupport } from './live-connections';

@Injectable()
export class MigrationService {
  private readonly logger = new Logger(MigrationService.name);
  private jobs = new Map<string, AnalysisJob>();
  private readonly MAX_JOBS = 20;
  private readonly STUCK_JOB_TTL_MS = 2 * 60 * 60 * 1000; // 2 hours

  constructor(
    private readonly connectionRegistry: ConnectionRegistry,
  ) {}

  async startAnalysis(req: MigrationAnalysisRequest): Promise<StartAnalysisResponse> {
    // Verify both connections exist before creating job (get() throws NotFoundException if not found)
    this.connectionRegistry.get(req.sourceConnectionId);
    if (req.targetConnectionId !== undefined) {
      this.connectionRegistry.get(req.targetConnectionId);
    }
    assertLiveMigrationPair(this.connectionRegistry, req.sourceConnectionId, req.targetConnectionId);

    this.evictOldJobs();

    const id = randomUUID();
    const job: AnalysisJob = {
      id,
      status: 'pending',
      progress: 0,
      createdAt: Date.now(),
      result: { id, status: 'pending', progress: 0, createdAt: Date.now() },
      cancelled: false,
      nodeClients: [],
    };

    this.jobs.set(id, job);

    // Fire and forget — do not await
    this.runAnalysis(job, req).catch(err => {
      this.logger.error(`Analysis ${id} failed: ${err.message}`);
    });

    return { id, status: 'pending' };
  }

  getJob(id: string): MigrationAnalysisResult | undefined {
    const job = this.jobs.get(id);
    if (!job) return undefined;
    if (this.isJobStuck(job)) {
      this.logger.warn(`Analysis ${id} exceeded stuck-job TTL — cancelling`);
      this.cancelJob(id);
      // Return the job with its cancelled/failed status rather than 404
    }
    return {
      ...job.result,
      id: job.id,
      status: job.status,
      progress: job.progress,
      createdAt: job.createdAt,
      completedAt: job.completedAt,
      error: job.error ?? (job.status === 'cancelled' ? 'Analysis timed out' : undefined),
    } as MigrationAnalysisResult;
  }

  cancelJob(id: string): boolean {
    const job = this.jobs.get(id);
    if (!job) return false;
    job.cancelled = true;
    job.status = 'cancelled';
    // Immediately quit all temporary node clients
    for (const client of job.nodeClients) {
      client.quit().catch(() => {});
    }
    job.nodeClients = [];
    return true;
  }

  /** Latest completed analysis for the pair; falls back to the file store on memory miss. */
  findLatestCompletedAnalysis(
    sourceConnectionId: string,
    targetConnectionId: string,
  ): MigrationAnalysisResult | undefined {
    let latestId: string | undefined;
    let latestAt = -1;
    for (const [id, job] of this.jobs) {
      if (job.status !== 'completed') continue;
      if (
        job.result.sourceConnectionId !== sourceConnectionId ||
        job.result.targetConnectionId !== targetConnectionId
      ) {
        continue;
      }
      const at = job.completedAt ?? job.result.completedAt ?? job.createdAt;
      if (at > latestAt) {
        latestAt = at;
        latestId = id;
      }
    }
    if (latestId) return this.getJob(latestId);

    const verdict = loadAnalysisVerdict(
      resolveVerdictDir(),
      sourceConnectionId,
      targetConnectionId,
    );
    if (!verdict) return undefined;
    this.logger.log(
      `Serving analysis verdict from durable store: analysisId=${verdict.analysisId}`,
    );
    return {
      id: verdict.analysisId,
      status: 'completed',
      progress: 100,
      createdAt: verdict.createdAt,
      completedAt: verdict.completedAt,
      sourceConnectionId: verdict.sourceConnectionId,
      targetConnectionId: verdict.targetConnectionId,
      incompatibilities: verdict.incompatibilities,
      blockingCount: verdict.blockingCount,
      warningCount: verdict.warningCount,
    } as MigrationAnalysisResult;
  }

  private async runAnalysis(job: AnalysisJob, req: MigrationAnalysisRequest): Promise<void> {
    const scanSampleSize = req.scanSampleSize ?? 10_000;
    const tempClients: Valkey[] = [];

    try {
      job.status = 'running';
      job.progress = 5;

      // Step 1: Resolve source connection
      const adapter = this.connectionRegistry.get(req.sourceConnectionId);
      const config = this.connectionRegistry.getConfig(req.sourceConnectionId);
      const capabilities = adapter.getCapabilities();

      job.result.sourceConnectionId = req.sourceConnectionId;
      job.result.sourceConnectionName = config?.name;
      job.result.sourceDbType = capabilities.dbType;
      job.result.sourceDbVersion = capabilities.version;

      if (job.cancelled) return;
      job.progress = 10;

      // Step 2: Get source server info (keyspace for total key count, memory)
      const info = await adapter.getInfo(['keyspace', 'memory', 'cluster', 'server', 'persistence']) as Record<string, Record<string, string>>;
      const keyspaceSection = info.keyspace ?? {};
      const memorySection = info.memory ?? {};
      const clusterSection = info.cluster ?? {};

      // Parse total keys from keyspace section
      let totalKeys = 0;
      const databasesBeyondZero: string[] = [];
      for (const [key, val] of Object.entries(keyspaceSection)) {
        if (key.startsWith('db') && typeof val === 'string') {
          const match = val.match(/keys=(\d+)/);
          if (match) totalKeys += parseInt(match[1], 10);
          if (match && key !== 'db0' && parseInt(match[1], 10) > 0) databasesBeyondZero.push(key);
        }
      }
      job.result.totalKeys = totalKeys;

      // Parse used_memory
      const usedMemory = Number(memorySection['used_memory']) || 0;
      job.result.totalMemoryBytes = usedMemory;

      if (job.cancelled) return;
      job.progress = 12;

      // Step 2b: Read target info
      if (job.cancelled) return;

      const targetConnectionId = req.targetConnectionId;
      const target = targetConnectionId === undefined ? null : await this.readTarget(targetConnectionId);
      const checkServerless =
        req.targetProfile === 'elasticache_serverless' ||
        (targetConnectionId !== undefined && this.isServerlessTarget(targetConnectionId));

      if (target) {
        job.result.targetConnectionId = targetConnectionId;
        job.result.targetConnectionName = target.config?.name;
        job.result.targetDbType = target.capabilities.dbType;
        job.result.targetDbVersion = target.capabilities.version;
        const targetClusterSection = (target.info as Record<string, Record<string, string>>).cluster ?? {};
        job.result.targetIsCluster = String(targetClusterSection['cluster_enabled'] ?? '0') === '1';
        if (checkServerless) {
          job.result.targetProfile = 'elasticache_serverless';
        }
      } else {
        job.result.targetProfile = req.targetProfile;
      }

      if (job.cancelled) return;
      job.progress = 13;

      // Step 3: Cluster check (source)
      let isCluster = false;
      let clusterMasterCount = 0;
      let slotOwningMasterCount = 0;
      let clusterMasters: ServerlessClusterMaster[] | null = null;
      let clusterMasterNodes: ClusterNode[] = [];
      let masterUsedMemory = [usedMemory];
      let masterMemorySections: Array<Record<string, string> | null> = [memorySection];
      const scanClients: Valkey[] = [];
      const unreachableMasters: string[] = [];

      const clusterEnabled = String(clusterSection['cluster_enabled'] ?? '0');
      assertTunnelSupport(config, target?.config ?? null, {
        sourceIsCluster: clusterEnabled === '1',
        targetIsCluster: job.result.targetIsCluster,
      });
      if (clusterEnabled === '1') {
        isCluster = true;
        const nodes = await adapter.getClusterNodes();
        const masters = nodes.filter(n => n.flags.includes('master'));
        clusterMasterNodes = masters;
        clusterMasterCount = masters.length;
        slotOwningMasterCount = countSlotOwningMasters(nodes);
        clusterMasters = masters.map(m => ({
          slots: m.slots,
          migratingSlots: m.migratingSlots?.length ?? 0,
          importingSlots: m.importingSlots?.length ?? 0,
        }));

        for (const master of masters.filter(isScannableMaster)) {
          // Parse 'host:port@clusterport' (IPv6-aware) via the shared helper.
          const { host, port } = parseNodeAddress(master.address);
          if (!host || isNaN(port)) {
            unreachableMasters.push(master.address || master.id);
            continue;
          }

          // Resolving TLS material (file reads) can throw; that must mark this
          // master unreachable, not fail the whole analysis job.
          let client: Valkey;
          try {
            client = new Valkey({
              host,
              port,
              ...nodeClientAuthOptions(config ?? {}, host, master.hostname),
              ...NODE_CONNECT_OPTIONS,
              connectionName: 'BetterDB-Migration-Analysis',
            });
          } catch {
            unreachableMasters.push(`${host}:${port}`);
            continue;
          }
          tempClients.push(client);
          try {
            await connectWithin(client, NODE_CONNECT_TIMEOUT_MS);
          } catch {
            client.disconnect();
            unreachableMasters.push(`${host}:${port}`);
            continue;
          }
          job.nodeClients.push(client);
          scanClients.push(client);
        }
      } else {
        scanClients.push(adapter.getClient());
      }

      job.result.isCluster = isCluster;
      job.result.clusterMasterCount = clusterMasterCount;
      job.result.sampledPerNode = scanSampleSize;

      // For cluster mode the adapter connects to a single node, so the totalKeys and
      // totalMemoryBytes collected in step 2 reflect only one shard. Now that scanClients
      // covers every master, query each in parallel and overwrite with the real totals.
      if (isCluster && scanClients.length > 0) {
        const nodeStats = await Promise.all(scanClients.map(async (nodeClient) => {
          const [nodeKeys, nodeMemStr] = await Promise.all([
            nodeClient.dbsize() as Promise<number>,
            nodeClient.info('memory') as Promise<string>,
          ]);
          const memorySectionOfNode = readInfoSection(nodeMemStr, 'memory');
          return {
            keys: Number(nodeKeys) || 0,
            memory: Number(memorySectionOfNode?.['used_memory']) || 0,
            memorySection: memorySectionOfNode,
          };
        }));
        totalKeys = nodeStats.reduce((s, n) => s + n.keys, 0);
        job.result.totalKeys = totalKeys;
        job.result.totalMemoryBytes = nodeStats.reduce((s, n) => s + n.memory, 0);
        masterUsedMemory = nodeStats.map(n => n.memory);
        masterMemorySections = nodeStats.map(n => n.memorySection);
      }

      if (job.cancelled) return;
      job.progress = 15;

      // Step 4: Type sampling (SCAN + TYPE)
      const sampledKeys = await sampleKeyTypes(
        scanClients,
        scanSampleSize,
        (scanned) => {
          const progressRange = 50 - 15; // 15-50%
          const totalExpected = scanSampleSize * scanClients.length;
          const fraction = Math.min(scanned / totalExpected, 1);
          job.progress = Math.round(15 + fraction * progressRange);
        },
      );

      job.result.sampledKeys = sampledKeys.length;

      if (job.cancelled) return;
      job.progress = 50;

      // Step 5: Memory sampling (per-node to avoid cross-slot errors in cluster mode)
      const keysByClientIndex = new Map<number, typeof sampledKeys>();
      for (const sk of sampledKeys) {
        const group = keysByClientIndex.get(sk.clientIndex) ?? [];
        group.push(sk);
        keysByClientIndex.set(sk.clientIndex, group);
      }

      const memoryByType = new Map<string, { count: number; bytes: number }>();
      let memoryProcessed = 0;

      for (const [clientIndex, clientKeys] of keysByClientIndex) {
        const client = scanClients[clientIndex];
        for (let i = 0; i < clientKeys.length; i += 1000) {
          if (job.cancelled) return;
          const batch = clientKeys.slice(i, i + 1000);
          const pipeline = client.pipeline();
          for (const { rawKey } of batch) {
            pipeline.call('MEMORY', 'USAGE', rawKey, 'SAMPLES', '0');
          }
          const results = await pipeline.exec();
          if (results) {
            for (let j = 0; j < batch.length; j++) {
              const [err, mem] = results[j] ?? [];
              const bytes = err ? 0 : Number(mem) || 0;
              const t = batch[j].type;
              const entry = memoryByType.get(t) ?? { count: 0, bytes: 0 };
              entry.count++;
              entry.bytes += bytes;
              memoryByType.set(t, entry);
            }
          }
          memoryProcessed += batch.length;
          job.progress = Math.round(50 + (memoryProcessed / sampledKeys.length) * 15);
        }
      }

      // Build DataTypeBreakdown
      const knownTypes = new Set(['string', 'hash', 'list', 'set', 'zset', 'stream']);
      let otherCount = 0;
      let otherBytes = 0;

      for (const [typeName, data] of memoryByType) {
        if (!knownTypes.has(typeName)) {
          otherCount += data.count;
          otherBytes += data.bytes;
        }
      }

      const buildDtc = (typeName: string): DataTypeCount => {
        const data = memoryByType.get(typeName);
        if (!data) return { count: 0, sampledMemoryBytes: 0, estimatedTotalMemoryBytes: 0 };
        return {
          count: data.count,
          sampledMemoryBytes: data.bytes,
          estimatedTotalMemoryBytes: sampledKeys.length > 0
            ? Math.round((data.bytes / sampledKeys.length) * totalKeys)
            : 0,
        };
      };

      const breakdown: DataTypeBreakdown = {
        string: buildDtc('string'),
        hash: buildDtc('hash'),
        list: buildDtc('list'),
        set: buildDtc('set'),
        zset: buildDtc('zset'),
        stream: buildDtc('stream'),
        other: {
          count: otherCount,
          sampledMemoryBytes: otherBytes,
          estimatedTotalMemoryBytes: sampledKeys.length > 0
            ? Math.round((otherBytes / sampledKeys.length) * totalKeys)
            : 0,
        },
      };

      job.result.dataTypeBreakdown = breakdown;

      // Compute estimated total memory
      const totalSampledBytes = Array.from(memoryByType.values()).reduce((s, d) => s + d.bytes, 0);
      job.result.estimatedTotalMemoryBytes = sampledKeys.length > 0
        ? Math.round((totalSampledBytes / sampledKeys.length) * totalKeys)
        : 0;

      if (job.cancelled) return;
      job.progress = 65;

      // Step 6: TTL distribution (per-node)
      const mergedTtl: TtlDistribution = {
        noExpiry: 0, expiresWithin1h: 0, expiresWithin24h: 0,
        expiresWithin7d: 0, expiresAfter7d: 0, sampledKeyCount: sampledKeys.length,
      };
      for (const [clientIndex, clientKeys] of keysByClientIndex) {
        const nodeTtl = await sampleTtls(scanClients[clientIndex], clientKeys.map(k => k.rawKey));
        mergedTtl.noExpiry += nodeTtl.noExpiry;
        mergedTtl.expiresWithin1h += nodeTtl.expiresWithin1h;
        mergedTtl.expiresWithin24h += nodeTtl.expiresWithin24h;
        mergedTtl.expiresWithin7d += nodeTtl.expiresWithin7d;
        mergedTtl.expiresAfter7d += nodeTtl.expiresAfter7d;
      }
      job.result.ttlDistribution = mergedTtl;

      if (job.cancelled) return;
      job.progress = 75;

      // Step 7: HFE detection (per-node)
      if (capabilities.dbType === 'valkey') {
        const hashKeys = sampledKeys.filter(k => k.type === 'hash');
        const totalEstimatedHashKeys = totalKeys > 0 && sampledKeys.length > 0
          ? Math.round((hashKeys.length / sampledKeys.length) * totalKeys)
          : hashKeys.length;

        // Group hash keys by originating client
        const hashByClient = new Map<number, Buffer[]>();
        for (const hk of hashKeys) {
          const group = hashByClient.get(hk.clientIndex) ?? [];
          group.push(hk.rawKey);
          hashByClient.set(hk.clientIndex, group);
        }

        let hfeDetected = false;
        let hfeSupported = true;
        let hfeKeyCount = 0;
        let hfeOversizedHashesSkipped = 0;

        for (const [clientIndex, nodeHashKeys] of hashByClient) {
          // Each node's estimated share of total hash keys
          const nodeEstimatedTotal = hashKeys.length > 0
            ? Math.round((nodeHashKeys.length / hashKeys.length) * totalEstimatedHashKeys)
            : 0;
          const hfeResult = await detectHfe(scanClients[clientIndex], nodeHashKeys, nodeEstimatedTotal);
          if (!hfeResult.hfeSupported) hfeSupported = false;
          if (hfeResult.hfeDetected) hfeDetected = true;
          hfeKeyCount += hfeResult.hfeKeyCount;
          hfeOversizedHashesSkipped += hfeResult.hfeOversizedHashesSkipped;
        }

        job.result.hfeDetected = hfeDetected;
        job.result.hfeSupported = hfeSupported;
        job.result.hfeKeyCount = hfeKeyCount;
        job.result.hfeOversizedHashesSkipped = hfeOversizedHashesSkipped;
      } else {
        job.result.hfeSupported = false;
        job.result.hfeDetected = false;
      }

      if (job.cancelled) return;
      job.progress = 85;

      // Step 8: Command analysis
      const commandLog = await collectCommandAnalysis(adapter);
      job.result.commandAnalysis = commandLog.analysis;

      if (job.cancelled) return;
      job.progress = 90;

      // Step 9: Compatibility checking
      // Fetch source ACL users
      let sourceAclUsers: string[] = [];
      try {
        const sourceClient = adapter.getClient();
        const result = await sourceClient.call('ACL', 'USERS') as string[];
        sourceAclUsers = result ?? [];
      } catch { /* ignore - ACL not supported or no permission */ }

      // Detect whether the source holds server-side function libraries. The
      // "functions not migrated" warning only makes sense when there's something to
      // lose — a plain instance with none keeps its clean report. But a probe that
      // *throws* (ACL user without `function|list`, an unroutable cluster command)
      // must not be read as "no functions": we couldn't determine, and the executor
      // will still drop any libraries that exist, so we treat 'unknown' as
      // maybe-present and warn rather than silently green-light.
      //
      // FUNCTION LIST is node-local, so on a cluster we probe every master —
      // scanClients already holds one connection per master (or the seed when
      // standalone) — and aggregate, so a library on any master is not missed.
      // If cluster discovery produced no master clients, fall back to the seed so a
      // clean instance is still probed (and so this matches
      // probeSourceFunctionsClusterAware, which the executor uses) rather than
      // aggregating an empty list to 'unknown' and always warning.
      const functionProbeClients = scanClients.length > 0 ? scanClients : [adapter.getClient()];
      const functionPresences = await Promise.all(
        functionProbeClients.map((client) => probeSourceFunctions(client)),
      );
      const functionPresence = aggregateFunctionPresence(functionPresences);
      const sourceHasFunctions = functionPresence !== 'absent';

      const incompatibilities: Incompatibility[] = [];

      if (unreachableMasters.length > 0) {
        // With no master scanned at all the analysis has checked nothing, so it
        // must block rather than let the migration proceed on an empty pre-flight.
        const nothingScanned = scanClients.length === 0;
        incompatibilities.push({
          severity: nothingScanned ? 'blocking' : 'warning',
          category: 'cluster_topology',
          title: nothingScanned ? 'No source master reachable' : 'Source master unreachable',
          detail: nothingScanned
            ? `Could not connect to any source master (${unreachableMasters.join(', ')}). Check the connection's TLS material and credentials; nothing was analysed.`
            : `Could not connect to ${unreachableMasters.join(', ')}. Keys, memory and command history on ${unreachableMasters.length === 1 ? 'this master are' : 'these masters are'} missing from the analysis.`,
        });
      }

      if (target) {
        // Fetch RDB save config from both instances for reliable persistence detection
        let sourceRdbSaveConfig: string | undefined;
        let targetRdbSaveConfig: string | undefined;
        try {
          const sourceClient = adapter.getClient();
          const result = await sourceClient.call('CONFIG', 'GET', 'save') as string[];
          if (result && result.length >= 2) sourceRdbSaveConfig = result[1];
        } catch { /* ignore - CONFIG not permitted */ }
        try {
          const targetClient = target.adapter.getClient();
          const result = await targetClient.call('CONFIG', 'GET', 'save') as string[];
          if (result && result.length >= 2) targetRdbSaveConfig = result[1];
        } catch { /* ignore - CONFIG not permitted */ }

        // Build source meta (buildInstanceMeta expects a flat key-value object)
        const flatSourceInfo = flattenInfo(info);
        const sourceMeta = buildInstanceMeta(flatSourceInfo, capabilities, sourceAclUsers, sourceRdbSaveConfig);

        // Fetch source modules
        try {
          const sourceClient = adapter.getClient();
          const moduleResult = await sourceClient.call('MODULE', 'LIST') as unknown[];
          sourceMeta.modules = parseModuleList(moduleResult);
        } catch { /* ignore */ }

        // Build target meta
        const flatTargetInfo = flattenInfo(target.info);
        const targetMeta = buildInstanceMeta(flatTargetInfo, target.capabilities, target.aclUsers, targetRdbSaveConfig);

        // Fetch target modules
        try {
          const targetClient = target.adapter.getClient();
          const moduleResult = await targetClient.call('MODULE', 'LIST') as unknown[];
          targetMeta.modules = parseModuleList(moduleResult);
        } catch { /* ignore */ }

        incompatibilities.push(...checkCompatibility(sourceMeta, targetMeta, job.result.hfeDetected ?? false, sourceHasFunctions));
      }

      if (checkServerless && isCluster && clusterMasterNodes.length > 0) {
        const nodeOutputs = await Promise.all(scanClients.map((client) => {
          return Promise.resolve().then(() => client.call('CLUSTER', 'NODES')).catch(() => undefined);
        }));
        clusterMasters = clusterMastersWithOwnSlotMoves(clusterMasterNodes, nodeOutputs);
      }

      if (checkServerless) {
        const commandLogRead = isCluster && scanClients.length > 0
          ? await collectNodeCommandEntries(scanClients, capabilities.hasCommandLog)
          : {
            entries: commandLog.entries,
            unreadNodes: commandLog.analysis.sourceUsed === 'unavailable' ? 1 : 0,
          };
        const probes = await probeServerlessFacts(
          scanClients.length > 0 ? scanClients : [adapter.getClient()],
          masterMemorySections,
        );
        incompatibilities.push(...checkServerlessReadiness({
          dbType: capabilities.dbType,
          version: capabilities.version,
          isCluster,
          clusterMasterCount: slotOwningMasterCount,
          masterUsedMemory,
          sampledKeyBytes: sampledKeys.map(k => k.keyBytes),
          databasesBeyondZero,
          functionPresence,
          clusterMasters,
          commandEntries: commandLogRead.entries,
          unreadCommandLogNodes: commandLogRead.unreadNodes,
          ...probes,
        }));
      }

<<<<<<< HEAD
      const incompatibilities = checkCompatibility(sourceMeta, targetMeta, job.result.hfeDetected ?? false, sourceHasFunctions);

      // Capacity + key-overlap preflight. Best-effort: a target that cannot be
      // probed (ACL, unreachable master) adds an info item and never fails analysis.
      if (job.cancelled) return;
      if (targetConfig) {
        // INFO keyspace already read in step 2, as text.
        let keyspaceText = '';
        try {
          keyspaceText = Object.entries(keyspaceSection)
            .filter(([key, val]) => key.startsWith('db') && typeof val === 'string')
            .map(([key, val]) => `${key}:${val}`)
            .join('\n');
        } catch { /* no keyspace text: db0 share 1, TTL count from the sample */ }
        // Command mode copies db0, so size the source by db0's share of its keys.
        // (The RedisShake modes get their own all-db sizing below.)
        const sourceSize = capacitySourceSize({
          estimatedBytes: job.result.estimatedTotalMemoryBytes ?? 0,
          db0Share: sourceDb0Share(keyspaceText, isCluster),
          usedMemory: job.result.totalMemoryBytes ?? 0,
        });
        // TTL keys on the source. That INFO came from one node, so a zero on a
        // cluster source is unknown. db0 alone for command mode; every db for
        // the RedisShake modes when the source has keys outside db0.
        let sourceExpiringKeys: number | null = null;
        let allDbsExpiringKeys: number | null = null;
        try {
          const ttl = job.result.ttlDistribution;
          const ttlSample: TtlSample | null = ttl
            ? {
                sampled:
                  ttl.noExpiry +
                  ttl.expiresWithin1h +
                  ttl.expiresWithin24h +
                  ttl.expiresWithin7d +
                  ttl.expiresAfter7d,
                noExpiry: ttl.noExpiry,
              }
            : null;
          sourceExpiringKeys = sourceExpiringKeysFrom(db0Keyspace(keyspaceText), !isCluster, ttlSample);
          allDbsExpiringKeys = sourceExpiringKeysFrom(keyspaceText, !isCluster, ttlSample);
        } catch { /* unknown TTL count: the capacity check treats null as "not none" */ }
        // RedisShake's scan and sync readers copy every db, so a standalone source
        // with keys outside db0 gets a second, all-db sizing for those modes.
        let allDbsSource: SourceSizing | undefined;
        if (sourceHasKeysOutsideDb0(keyspaceText, isCluster)) {
          const size = allDbsSourceSize({
            datasetBytes: Number(memorySection['used_memory_dataset']) || 0,
            usedMemory: job.result.totalMemoryBytes ?? 0,
          });
          allDbsSource = { bytes: size.bytes, rough: size.rough, expiringKeys: allDbsExpiringKeys };
        }
        // The key sample and size estimate come from the source's selected db,
        // while command mode copies db0 and the target checks look at db0.
        const sourceDbIndex = config?.dbIndex ?? 0;
        if (!isCluster && sourceDbIndex !== 0) {
          incompatibilities.push({
            severity: 'info',
            category: 'capacity',
            title: 'Capacity and key-overlap checks did not run (source uses a non-default db)',
            detail: `The source connection selects db${sourceDbIndex}, so the key sample and size estimate come from db${sourceDbIndex}, while command mode copies db0 and the target checks look at db0. The results would not describe the migration, so they were skipped. Check target capacity manually, or point the source connection at db0 to get these checks.`,
          });
        } else {
          try {
            incompatibilities.push(...await probeTargetCapacity({
              targetConfig,
              targetIsCluster: job.result.targetIsCluster === true,
              sourceBytes: sourceSize.bytes,
              roughSourceSize: sourceSize.rough,
              sampledKeys: pickOverlapSample(sampledKeys),
              sourceExpiringKeys,
              allDbsSource,
              sourceDbs: sourceDbIndexes(keyspaceText, isCluster),
            }));
          } catch (err: unknown) {
            const message = err instanceof Error ? err.message : String(err);
            this.logger.warn(`Analysis ${job.id}: capacity preflight skipped: ${message}`);
            incompatibilities.push({
              severity: 'info',
              category: 'capacity',
              title: 'Capacity and key-overlap checks did not run',
              detail: `The target's memory and keys could not be read (${message}), so this analysis did not check whether the source fits or whether its keys already exist there. Allow INFO and EXISTS for the target user, or check target capacity manually before migrating.`,
            });
          }
        }
      }
=======
>>>>>>> origin/master
      job.result.incompatibilities = incompatibilities;
      job.result.blockingCount = incompatibilities.filter(i => i.severity === 'blocking').length;
      job.result.warningCount = incompatibilities.filter(i => i.severity === 'warning').length;

      if (job.cancelled) return;
      job.progress = 95;

      // Done
      job.progress = 100;
      job.status = 'completed';
      job.completedAt = Date.now();
      job.result.status = 'completed';
      job.result.completedAt = job.completedAt;

      try {
        if (job.result.sourceConnectionId && job.result.targetConnectionId) {
          saveAnalysisVerdict(resolveVerdictDir(), {
            analysisId: job.id,
            sourceConnectionId: job.result.sourceConnectionId,
            targetConnectionId: job.result.targetConnectionId,
            completedAt: job.completedAt,
            createdAt: job.createdAt,
            incompatibilities: job.result.incompatibilities ?? [],
            blockingCount: job.result.blockingCount ?? 0,
            warningCount: job.result.warningCount ?? 0,
          });
        }
      } catch { /* best-effort */ }

      this.logger.log(`Analysis ${job.id} completed: blocking=${job.result.blockingCount}, warnings=${job.result.warningCount}, sampledKeys=${sampledKeys.length}, totalKeys=${totalKeys}`);

    } catch (err: unknown) {
      if (!job.cancelled) {
        const message = err instanceof Error ? err.message : String(err);
        job.status = 'failed';
        job.error = message;
        job.result.status = 'failed';
        job.result.error = job.error;
        job.completedAt = Date.now();
        this.logger.error(`Analysis ${job.id} failed: ${job.error}`);
      }
    } finally {
      // Only quit temporary per-node clients, never the adapter's client
      await Promise.allSettled(tempClients.map(c => c.quit()));
      job.nodeClients = [];
    }
  }

  private async readTarget(targetConnectionId: string) {
    const adapter = this.connectionRegistry.get(targetConnectionId);
    const config = this.connectionRegistry.getConfig(targetConnectionId);
    const info = await adapter.getInfo(['server', 'keyspace', 'cluster', 'memory', 'persistence']);
    const capabilities = adapter.getCapabilities();

    let aclUsers: string[] = [];
    try {
      const result = await adapter.getClient().call('ACL', 'USERS') as string[];
      aclUsers = result ?? [];
    } catch { /* ignore - ACL not supported or no permission */ }

    return { adapter, config, info, capabilities, aclUsers };
  }

  private isServerlessTarget(targetConnectionId: string): boolean {
    const config = this.connectionRegistry.getConfig(targetConnectionId);
    return (
      isElastiCacheServerlessHost(config?.host ?? '') ||
      this.connectionRegistry.isServerlessAgentConnection(targetConnectionId)
    );
  }

  private evictOldJobs(): void {
    if (this.jobs.size < this.MAX_JOBS) return;

    // First: cancel and evict stuck running jobs
    for (const [id, job] of this.jobs) {
      if (this.isJobStuck(job)) {
        this.logger.warn(`Evicting stuck analysis ${id}`);
        this.cancelJob(id);
        this.jobs.delete(id);
      }
    }

    // Then: evict oldest completed/failed/cancelled
    if (this.jobs.size >= this.MAX_JOBS) {
      const terminal = Array.from(this.jobs.entries())
        .filter(([, j]) => j.status === 'completed' || j.status === 'failed' || j.status === 'cancelled')
        .sort((a, b) => a[1].createdAt - b[1].createdAt);

      for (const [id] of terminal) {
        if (this.jobs.size < this.MAX_JOBS) break;
        this.jobs.delete(id);
      }
    }
  }

  private isJobStuck(job: AnalysisJob): boolean {
    return job.status === 'running' && Date.now() - job.createdAt > this.STUCK_JOB_TTL_MS;
  }
}

async function probeServerlessFacts(
  clients: Valkey[],
  memorySections: Array<Record<string, string> | null>,
) {
  const probes = await Promise.all(clients.map(async (client, index) => {
    const [commandInfo, stats] = await Promise.all([
      Promise.resolve().then(() => client.call('COMMAND', 'INFO', 'PSYNC', 'REPLCONF')).catch(() => undefined),
      Promise.resolve().then(() => client.info('stats')).catch(() => undefined),
    ]);
    return { commandInfo, memory: memorySections[index] ?? null, stats: readInfoSection(stats, 'stats') };
  }));
  return summarizeServerlessProbes(probes);
}

function readInfoSection(raw: unknown, section: string): Record<string, string> | null {
  if (typeof raw !== 'string') return null;
  const parsed = InfoParser.parse(raw)[section];
  return parsed && typeof parsed === 'object' ? (parsed as Record<string, string>) : null;
}

/**
 * Flatten a nested INFO object (e.g. { keyspace: { db0: '...' }, memory: { used_memory: '...' } })
 * into a flat key-value map (e.g. { db0: '...', used_memory: '...' }).
 * The adapter's getInfo() returns section-grouped output; buildInstanceMeta expects flat keys.
 */
function flattenInfo(info: Record<string, unknown>): Record<string, unknown> {
  const flat: Record<string, unknown> = {};
  for (const [, value] of Object.entries(info)) {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      Object.assign(flat, value);
    }
  }
  return flat;
}

/**
 * Parse the result of MODULE LIST command.
 * The result is typically an array of arrays, where each inner element
 * contains name/value pairs like: [['name', 'modulename', 'ver', 1, ...], ...]
 * or in newer versions: [[name, modulename, ver, 1], ...]
 */
function parseModuleList(result: unknown[]): string[] {
  if (!Array.isArray(result)) return [];
  const modules: string[] = [];
  for (const entry of result) {
    if (Array.isArray(entry)) {
      // Find the 'name' key and take the next element as the value
      for (let i = 0; i < entry.length - 1; i++) {
        if (String(entry[i]).toLowerCase() === 'name') {
          modules.push(String(entry[i + 1]));
          break;
        }
      }
    }
  }
  return modules;
}
