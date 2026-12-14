import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpStatus,
  Inject,
  NotFoundException,
  Param,
  Post,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import { FastifyReply } from 'fastify';
import { ClusterNodeState, Feature, StoredCaptureTrigger, StoredScheduledCapture } from '@betterdb/shared';
import { LicenseGuard } from '@proprietary/licenses';
import { RequiresFeature } from '@proprietary/licenses/requires-feature.decorator';
import { AllowMembers } from '../auth/guards/roles.decorator';
import { ClusterDiscoveryService } from '../cluster/cluster-discovery.service';
import { withHealthy } from '../cluster/node-health-response';
import { LiveConnectionGuard } from '../external-metrics/live-connection.guard';
import { StoragePort, StoredCaptureSession } from '../common/interfaces/storage-port.interface';
import { CaptureScheduler } from './capture-scheduler';
import { CaptureTriggerRegistry } from './capture-trigger-registry';
import {
  BaselineWindow,
  CrossReferenceEngine,
  CrossReferenceResult,
} from './cross-reference.engine';
import { HealthGateResult } from './health-gate';
import { HealthGateService } from './health-gate.service';
import {
  CSV_HEADER,
  MonitorLineFilters,
  lineToCsvRow,
  matchesFilters,
  parseMonitorLine,
} from './monitor-line.parser';
import { MonitorCaptureService } from './monitor-capture.service';
import { MonitorSupportProbe, MonitorSupportResult } from './monitor-support-probe';
import { PreflightResult, PreflightService } from './preflight.service';

const VALID_BASELINES = new Set<BaselineWindow>(['6h', '24h', '7d', 'same-hour-last-week']);

interface PreflightRequestBody {
  connectionId?: string;
  durationMs?: number;
}

interface StartSessionRequestBody {
  connectionId?: string;
  durationMs?: number;
  byteCap?: number;
  lineCap?: number;
  requestedBy?: string;
  targetNodeId?: string;
  fanOut?: boolean;
}

interface CreateTriggerRequestBody {
  connectionId?: string;
  metricType?: string;
  anomalyType?: string;
  expiresAt?: number;
  createdBy?: string;
}

interface CreateScheduleRequestBody {
  connectionId?: string;
  intervalSeconds?: number;
  cronExpression?: string;
  durationMs?: number;
  createdBy?: string;
}

export interface MonitorNodeDescriptor {
  id: string;
  address: string;
  role: 'master' | 'replica';
  state: ClusterNodeState;
  healthy: boolean;
}

export interface MonitorNodesResponse {
  isCluster: boolean;
  nodes: MonitorNodeDescriptor[];
}

@Controller('monitor')
export class MonitorController {
  constructor(
    private readonly captureService: MonitorCaptureService,
    private readonly healthGateService: HealthGateService,
    private readonly preflightService: PreflightService,
    private readonly crossReferenceEngine: CrossReferenceEngine,
    private readonly clusterDiscovery: ClusterDiscoveryService,
    private readonly triggerRegistry: CaptureTriggerRegistry,
    private readonly captureScheduler: CaptureScheduler,
    private readonly monitorSupportProbe: MonitorSupportProbe,
    @Inject('STORAGE_CLIENT')
    private readonly storage: StoragePort,
  ) {}

  @Get('_diag/health-gate')
  async evaluateHealthGate(
    @Query('connectionId') connectionId?: string,
  ): Promise<HealthGateResult> {
    if (!connectionId) {
      throw new BadRequestException('connectionId query parameter is required');
    }
    return this.healthGateService.evaluateAdvisory(connectionId);
  }

  /**
   * Lazy MONITOR-support probe. Called by the web app when the user opens the
   * Monitor page so the support banner is ready by the time they consider
   * starting a session. The probe is idempotent — the first call does the real
   * work (running `COMMAND INFO MONITOR` and, if inconclusive, a brief live
   * `MONITOR`); subsequent calls return the cached verdict instantly.
   */
  @Get('connections/:connectionId/monitor-support')
  @UseGuards(LiveConnectionGuard)
  async getMonitorSupport(
    @Param('connectionId') connectionId: string,
  ): Promise<MonitorSupportResult> {
    return this.monitorSupportProbe.probe(connectionId);
  }

  @AllowMembers()
  @Post('sessions/preflight')
  @UseGuards(LiveConnectionGuard)
  async preflight(@Body() body: PreflightRequestBody): Promise<PreflightResult> {
    if (!body?.connectionId) {
      throw new BadRequestException('connectionId is required in the request body');
    }
    return this.preflightService.run({
      connectionId: body.connectionId,
      durationMs: body.durationMs,
    });
  }

  @Get('sessions')
  listSessions(
    @Query('connectionId') connectionId?: string,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
  ): Promise<StoredCaptureSession[]> {
    if (!connectionId) {
      throw new BadRequestException('connectionId query parameter is required');
    }
    return this.captureService.listSessions({
      connectionId,
      limit: parsePositiveInt(limit, 100, 1000),
      offset: parsePositiveInt(offset, 0, Number.MAX_SAFE_INTEGER),
    });
  }

  @Post('sessions')
  @UseGuards(LiveConnectionGuard)
  async startSession(@Body() body: StartSessionRequestBody): Promise<StoredCaptureSession> {
    if (!body?.connectionId) {
      throw new BadRequestException('connectionId is required in the request body');
    }
    return this.captureService.startSession({
      connectionId: body.connectionId,
      durationMs: body.durationMs,
      byteCap: body.byteCap,
      lineCap: body.lineCap,
      requestedBy: body.requestedBy,
      targetNodeId: body.targetNodeId,
      fanOut: body.fanOut,
    });
  }

  @Get('connections/:connectionId/nodes')
  @UseGuards(LiveConnectionGuard)
  async listConnectionNodes(@Param('connectionId') connectionId: string): Promise<MonitorNodesResponse> {
    try {
      const nodes = await this.clusterDiscovery.discoverNodes(connectionId);
      if (nodes.length === 0) {
        return { isCluster: false, nodes: [] };
      }
      return {
        isCluster: true,
        nodes: nodes.map((n) => withHealthy({ id: n.id, address: n.address, role: n.role, state: n.state })),
      };
    } catch {
      // Single-instance connections throw when asked for cluster nodes. That's
      // the signal we use to report "not a cluster" rather than a 500.
      return { isCluster: false, nodes: [] };
    }
  }

  @Get('sessions/:id')
  async getSession(@Param('id') id: string): Promise<StoredCaptureSession> {
    const session = await this.captureService.getSession(id);
    if (!session) {
      throw new NotFoundException(`Session ${id} not found`);
    }
    return session;
  }

  /**
   * Stop a session. Returns 202 with `stopPending: true` when MONITOR is still
   * opening: the stop is recorded and applied as soon as the open completes.
   */
  @Delete('sessions/:id')
  async stopSession(
    @Param('id') id: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<StoredCaptureSession | (StoredCaptureSession & { stopPending: true })> {
    const { session, stopPending } = await this.captureService.stopSession(id);
    if (!session) {
      throw new NotFoundException(`Session ${id} not found`);
    }
    if (stopPending) {
      reply.status(HttpStatus.ACCEPTED);
      return { ...session, stopPending: true };
    }
    return session;
  }

  @Get('sessions/:id/cross-reference')
  async crossReference(
    @Param('id') id: string,
    @Query('baseline') baseline?: string,
  ): Promise<CrossReferenceResult> {
    const window = (baseline ?? '24h') as BaselineWindow;
    if (!VALID_BASELINES.has(window)) {
      throw new BadRequestException(
        `baseline must be one of 6h, 24h, 7d, same-hour-last-week (got "${baseline}")`,
      );
    }
    // Liveness is evaluated before the row is read: a capture that finalizes in
    // between then reads as ended, never as interrupted.
    const sessionLive = this.captureService.isSessionLive(id);
    const session = await this.captureService.getSession(id);
    if (!session) {
      throw new NotFoundException(`Session ${id} not found`);
    }
    return this.crossReferenceEngine.compute({
      sessionId: id,
      baseline: window,
      session,
      sessionLive,
    });
  }

  @Get('sessions/:id/diff')
  @UseGuards(LicenseGuard)
  @RequiresFeature(Feature.MONITOR_CAPTURE_DIFF)
  async sessionDiff(
    @Param('id') id: string,
    @Query('vs') vs?: string,
  ): Promise<CrossReferenceResult> {
    if (!vs) {
      throw new BadRequestException('vs query parameter is required');
    }
    if (vs === id) {
      throw new BadRequestException('Cannot diff a capture against itself');
    }
    const sessionLive = this.captureService.isSessionLive(id);
    const baselineLive = this.captureService.isSessionLive(vs);
    const [session, baselineSession] = await Promise.all([
      this.captureService.getSession(id),
      this.captureService.getSession(vs),
    ]);
    if (!session) {
      throw new NotFoundException(`Session ${id} not found`);
    }
    if (!baselineSession) {
      throw new NotFoundException(`Baseline session ${vs} not found`);
    }
    return this.crossReferenceEngine.computeCaptureDiff(id, vs, {
      session,
      baselineSession,
      sessionLive,
      baselineLive,
    });
  }

  @Get('sessions/:id/export')
  async exportSession(
    @Param('id') id: string,
    @Query('format') format: string | undefined,
    @Query('command') command: string | undefined,
    @Query('client') client: string | undefined,
    @Query('key') key: string | undefined,
    @Query('afterTs') afterTsRaw: string | undefined,
    @Query('beforeTs') beforeTsRaw: string | undefined,
    @Res({ passthrough: false }) reply: FastifyReply,
  ): Promise<void> {
    const session = await this.captureService.getSession(id);
    if (!session) {
      throw new NotFoundException(`Session ${id} not found`);
    }

    const fmt = format === 'csv' ? 'csv' : 'json';
    const filters: MonitorLineFilters = {
      command: trimmedOrUndefined(command),
      client: trimmedOrUndefined(client),
      key: cappedKeyFilter(key),
      afterTs: afterTsRaw ? parseInt(afterTsRaw, 10) : undefined,
      beforeTs: beforeTsRaw ? parseInt(beforeTsRaw, 10) : undefined,
    };

    const chunks = await this.storage.getCaptureChunks(id);
    const filename = `monitor-session-${id}.${fmt}`;

    reply
      .status(200)
      .header('content-type', fmt === 'csv' ? 'text/csv; charset=utf-8' : 'application/json')
      .header('content-disposition', `attachment; filename="${filename}"`);

    if (fmt === 'csv') {
      const out: string[] = [CSV_HEADER];
      for (const chunk of chunks) {
        const text = chunk.bytes.toString('utf-8');
        for (const raw of text.split('\n')) {
          if (!raw) continue;
          const parsed = parseMonitorLine(raw);
          if (!parsed || !matchesFilters(parsed, filters)) continue;
          out.push(lineToCsvRow(parsed));
        }
      }
      reply.send(out.join('\n') + '\n');
      return;
    }

    const rows: unknown[] = [];
    for (const chunk of chunks) {
      const text = chunk.bytes.toString('utf-8');
      for (const raw of text.split('\n')) {
        if (!raw) continue;
        const parsed = parseMonitorLine(raw);
        if (!parsed || !matchesFilters(parsed, filters)) continue;
        rows.push({
          ts: parsed.ts,
          tsRaw: parsed.tsRaw,
          db: parsed.db,
          addr: parsed.addr,
          cmd: parsed.cmd,
          args: parsed.args,
          key: parsed.key,
        });
      }
    }
    reply.send({ sessionId: id, count: rows.length, lines: rows });
  }

  @Get('triggers')
  @UseGuards(LicenseGuard)
  @RequiresFeature(Feature.MONITOR_ANOMALY_TRIGGER)
  listTriggers(
    @Query('connectionId') connectionId?: string,
    @Query('status') status?: string,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
  ): Promise<StoredCaptureTrigger[]> {
    return this.triggerRegistry.listTriggers({
      connectionId,
      status: status as StoredCaptureTrigger['status'] | undefined,
      limit: parsePositiveInt(limit, 100, 1000),
      offset: parsePositiveInt(offset, 0, Number.MAX_SAFE_INTEGER),
    });
  }

  @Post('triggers')
  @UseGuards(LicenseGuard, LiveConnectionGuard)
  @RequiresFeature(Feature.MONITOR_ANOMALY_TRIGGER)
  async createTrigger(@Body() body: CreateTriggerRequestBody): Promise<StoredCaptureTrigger> {
    if (!body?.connectionId) {
      throw new BadRequestException('connectionId is required');
    }
    if (!body.metricType) {
      throw new BadRequestException('metricType is required');
    }
    if (!body.anomalyType) {
      throw new BadRequestException('anomalyType is required');
    }
    void this.monitorSupportProbe.probe(body.connectionId).catch(() => {
      // Fire-and-forget: probe is informational and never gates trigger creation.
    });
    return this.triggerRegistry.createTrigger({
      connectionId: body.connectionId,
      metricType: body.metricType,
      anomalyType: body.anomalyType,
      expiresAt: body.expiresAt,
      createdBy: body.createdBy,
    });
  }

  @Delete('triggers/:id')
  @UseGuards(LicenseGuard)
  @RequiresFeature(Feature.MONITOR_ANOMALY_TRIGGER)
  async cancelTrigger(@Param('id') id: string): Promise<{ cancelled: boolean }> {
    const ok = await this.triggerRegistry.cancelTrigger(id);
    if (!ok) {
      throw new NotFoundException(`Trigger ${id} not found or not cancellable`);
    }
    return { cancelled: true };
  }

  @Get('schedules')
  @UseGuards(LicenseGuard)
  @RequiresFeature(Feature.MONITOR_SCHEDULED_CAPTURES)
  listSchedules(
    @Query('connectionId') connectionId?: string,
    @Query('status') status?: string,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
  ): Promise<StoredScheduledCapture[]> {
    return this.captureScheduler.listSchedules({
      connectionId,
      status: status as StoredScheduledCapture['status'] | undefined,
      limit: parsePositiveInt(limit, 100, 1000),
      offset: parsePositiveInt(offset, 0, Number.MAX_SAFE_INTEGER),
    });
  }

  @Post('schedules')
  @UseGuards(LicenseGuard, LiveConnectionGuard)
  @RequiresFeature(Feature.MONITOR_SCHEDULED_CAPTURES)
  async createSchedule(@Body() body: CreateScheduleRequestBody): Promise<StoredScheduledCapture> {
    if (!body?.connectionId) {
      throw new BadRequestException('connectionId is required');
    }
    if (body.intervalSeconds === undefined && !body.cronExpression) {
      throw new BadRequestException('Either intervalSeconds or cronExpression is required');
    }
    if (body.durationMs === undefined) {
      throw new BadRequestException('durationMs is required');
    }
    return this.captureScheduler.createSchedule({
      connectionId: body.connectionId,
      intervalSeconds: body.intervalSeconds,
      cronExpression: body.cronExpression,
      durationMs: body.durationMs,
      createdBy: body.createdBy,
    });
  }

  @Delete('schedules/:id')
  @UseGuards(LicenseGuard)
  @RequiresFeature(Feature.MONITOR_SCHEDULED_CAPTURES)
  async deleteSchedule(@Param('id') id: string): Promise<{ deleted: boolean }> {
    const ok = await this.captureScheduler.deleteSchedule(id);
    if (!ok) {
      throw new NotFoundException(`Schedule ${id} not found`);
    }
    return { deleted: true };
  }
}

function parsePositiveInt(raw: string | undefined, fallback: number, max: number): number {
  if (!raw) {
    return fallback;
  }
  const parsed = parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return fallback;
  }
  return Math.min(parsed, max);
}

/** Trim whitespace and treat empty strings as "no filter". */
function trimmedOrUndefined(raw: string | undefined): string | undefined {
  if (!raw) {
    return undefined;
  }
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Key-glob filters become regular expressions in the parser. Cap the input
 * length so a long pattern packed with `*` wildcards cannot drive
 * catastrophic backtracking against equally long captured keys.
 */
const MAX_KEY_FILTER_LENGTH = 128;

function cappedKeyFilter(raw: string | undefined): string | undefined {
  const trimmed = trimmedOrUndefined(raw);
  if (!trimmed) {
    return undefined;
  }
  if (trimmed.length > MAX_KEY_FILTER_LENGTH) {
    throw new BadRequestException(
      `key filter must be ${MAX_KEY_FILTER_LENGTH} characters or fewer`,
    );
  }
  return trimmed;
}
