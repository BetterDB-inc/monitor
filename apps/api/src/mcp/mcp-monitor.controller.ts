import {
  BadRequestException,
  Controller,
  Get,
  Logger,
  NotFoundException,
  Param,
  Query,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { CaptureSessionStatus, StoredCaptureSession } from '@betterdb/shared';
import { AgentTokenGuard } from '../common/guards/agent-token.guard';
import { BaselineWindow, CrossReferenceEngine, CrossReferenceResult, NewShape } from '../monitor/cross-reference.engine';
import { ConnectionRegistry } from '../connections/connection-registry.service';
import { MonitorCaptureService } from '../monitor/monitor-capture.service';
import { ValidateInstanceIdPipe, mapMcpError, safeLimit } from './mcp-helpers';

const SESSION_ID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const BASELINE_WINDOWS: ReadonlySet<string> = new Set(['6h', '24h', '7d', 'same-hour-last-week']);
const SESSION_STATUSES: ReadonlySet<string> = new Set(['running', 'completed', 'truncated', 'failed', 'skipped']);
const DEFAULT_SESSION_LIMIT = 20;
const MAX_SESSION_LIMIT = 100;
/** New command shapes returned to agents, most frequent first (same budget as the hot-key top-K). */
export const MCP_NEW_SHAPES_TOP_N = 50;
/** EVAL shapes embed the whole Lua body; keep this many characters of it. */
export const MCP_SCRIPT_SHAPE_MAX_CHARS = 120;

export type McpCrossReferenceResult = CrossReferenceResult & { newShapesOmitted: number };

function truncateScript(value: string | null): string | null {
  if (value === null || value.length <= MCP_SCRIPT_SHAPE_MAX_CHARS) {
    return value;
  }
  return `${value.slice(0, MCP_SCRIPT_SHAPE_MAX_CHARS)}… (${value.length} chars)`;
}

/** Top N new shapes by count (the engine sorts them), with script bodies truncated. */
export function boundNewShapes(shapes: readonly NewShape[]): { newShapes: NewShape[]; newShapesOmitted: number } {
  const kept = shapes.slice(0, MCP_NEW_SHAPES_TOP_N).map((shape) => {
    if (shape.scriptSha === null) {
      return shape;
    }
    const scriptSha = truncateScript(shape.scriptSha);
    return { ...shape, scriptSha, shape: `${shape.cmd}:${scriptSha}` };
  });
  return { newShapes: kept, newShapesOmitted: shapes.length - kept.length };
}

/** Compact, token-friendly projection of a capture session row for agents. */
export interface McpCaptureSessionSummary {
  id: string;
  status: CaptureSessionStatus;
  source: StoredCaptureSession['source'];
  startedAt: number;
  endedAt: number | null;
  durationMs: number | null;
  lineCount: number;
  byteCount: number;
  terminationReason: string | null;
  targetNode: string | null;
  fanOutNodeCount: number;
  triggerId: string | null;
  scheduleId: string | null;
  requestedBy: string | null;
}

export function toCaptureSessionSummary(session: StoredCaptureSession): McpCaptureSessionSummary {
  return {
    id: session.id,
    status: session.status,
    source: session.source,
    startedAt: session.startedAt,
    endedAt: session.endedAt ?? null,
    durationMs: session.endedAt === undefined ? null : session.endedAt - session.startedAt,
    lineCount: session.lineCount,
    byteCount: session.byteCount,
    terminationReason: session.terminationReason ?? null,
    targetNode: session.targetNode ?? null,
    fanOutNodeCount: session.nodeSegments?.length ?? 0,
    triggerId: session.triggerId ?? null,
    scheduleId: session.scheduleId ?? null,
    requestedBy: session.requestedBy ?? null,
  };
}

/**
 * Read-only MCP access to MONITOR capture sessions. Unlike the REST routes,
 * every lookup is scoped to the instance in the path: a session id from
 * another instance returns 404, so an agent holding one instance id cannot read
 * another instance's capture.
 */
@Controller('mcp')
@UseGuards(AgentTokenGuard)
export class McpMonitorController {
  private readonly logger = new Logger(McpMonitorController.name);

  constructor(
    private readonly registry: ConnectionRegistry,
    private readonly captureService: MonitorCaptureService,
    private readonly crossReferenceEngine: CrossReferenceEngine,
  ) {}

  @Get('instance/:id/monitor/sessions')
  async listCaptureSessions(
    @Param('id', ValidateInstanceIdPipe) id: string,
    @Query('limit') limit?: string,
    @Query('status') status?: string,
  ): Promise<{ sessions: McpCaptureSessionSummary[] }> {
    const hasStatus = status !== undefined && status !== '';
    if (hasStatus === true && SESSION_STATUSES.has(status) === false) {
      throw new BadRequestException(
        'status must be one of running, completed, truncated, failed, skipped',
      );
    }
    try {
      this.registry.get(id);
      const sessions = await this.captureService.listSessions({
        connectionId: id,
        status: hasStatus === true ? (status as CaptureSessionStatus) : undefined,
        limit: safeLimit(limit, DEFAULT_SESSION_LIMIT, MAX_SESSION_LIMIT),
      });
      return { sessions: sessions.map(toCaptureSessionSummary) };
    } catch (error) {
      throw mapMcpError(this.logger, error, 'Failed to list capture sessions');
    }
  }

  /**
   * Reads every capture chunk and up to 100k slowlog rows, so it gets the
   * tighter default limit. newShapes is capped to the top
   * {@link MCP_NEW_SHAPES_TOP_N} by count, and script bodies are truncated.
   */
  @Get('instance/:id/monitor/sessions/:sessionId/cross-reference')
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  async getCaptureCrossReference(
    @Param('id', ValidateInstanceIdPipe) id: string,
    @Param('sessionId') sessionId: string,
    @Query('baseline') baseline?: string,
  ): Promise<McpCrossReferenceResult> {
    if (SESSION_ID_RE.test(sessionId) === false) {
      throw new BadRequestException('Invalid capture session ID');
    }
    const window = baseline === undefined || baseline === '' ? '24h' : baseline;
    if (BASELINE_WINDOWS.has(window) === false) {
      throw new BadRequestException('baseline must be one of 6h, 24h, 7d, same-hour-last-week');
    }
    try {
      this.registry.get(id);
      const session = await this.captureService.getSession(sessionId);
      if (session === null || session.connectionId !== id) {
        throw new NotFoundException(`Capture session ${sessionId} not found on instance ${id}`);
      }
      const result = await this.crossReferenceEngine.compute({
        sessionId,
        baseline: window as BaselineWindow,
        session,
      });
      return { ...result, ...boundNewShapes(result.newShapes) };
    } catch (error) {
      throw mapMcpError(this.logger, error, 'Failed to compute capture cross-reference');
    }
  }
}
