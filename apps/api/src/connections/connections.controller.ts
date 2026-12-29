import { Controller, Get, Post, Patch, Delete, Param, Body, Req, BadRequestException, ForbiddenException, HttpException, HttpStatus, HttpCode, Optional } from '@nestjs/common';
import { ApiTags, ApiOperation, ApiResponse, ApiParam } from '@nestjs/swagger';
import { CapabilityRetryVerdict, DiscoveredInstancesResponse, RuntimeCapabilities } from '@betterdb/shared';
import { Roles } from '../auth/guards/roles.decorator';
import type { RequestWithActor } from '../auth/guards/actor.guard';
import { READ_ONLY_MESSAGE } from '../auth/guards/mutation.guard';
import { DiscoveredInstancesStore } from '../external-metrics/discovered-instances.store';
import { ConnectionRegistry } from './connection-registry.service';
import {
  CAPABILITY_TEST_COMMAND,
  RuntimeCapabilityTracker,
} from './runtime-capability-tracker.service';
import {
  CreateConnectionDto,
  DismissDiscoveredDto,
  ConnectionListResponseDto,
  CurrentConnectionResponseDto,
  TestConnectionResponseDto,
  ConnectionIdResponseDto,
  SuccessResponseDto,
  SetAutoRegisterDto,
  SetNodeAvailabilityZonesDto,
  SetManagedByDto,
  SetMemoryLimitDto,
} from '../common/dto/connections.dto';
import { withTimeout } from '../common/utils/with-timeout';

const RUNTIME_CAPABILITY_KEYS = Object.keys(
  CAPABILITY_TEST_COMMAND,
) as ReadonlyArray<keyof RuntimeCapabilities>;

function isRuntimeCapabilityKey(value: string): value is keyof RuntimeCapabilities {
  return RUNTIME_CAPABILITY_KEYS.includes(value as keyof RuntimeCapabilities);
}

/**
 * Hard ceiling on a capability-probe call. iovalkey configures its own
 * `commandTimeout`, but adapters that lack one (or that get stuck before a
 * command is even queued — TLS hand-shaking on a dead server, etc.) would
 * otherwise pin the retry endpoint forever. On timeout the probe yields
 * `available: 'unknown'` and the prior capability state is preserved.
 */
const CAPABILITY_PROBE_TIMEOUT_MS = 5000;

@ApiTags('connections')
@Controller('connections')
export class ConnectionsController {
  // Per-(connection, capability) in-flight probe. The underlying iovalkey
  // `call` cannot be cancelled when our 5s ceiling fires, so we dedupe
  // repeated retry requests onto the same outstanding command instead of
  // stacking new ones on the server.
  private readonly inflightProbes = new Map<string, Promise<unknown>>();

  constructor(
    private readonly registry: ConnectionRegistry,
    private readonly capabilityTracker: RuntimeCapabilityTracker,
    @Optional() private readonly discovered?: DiscoveredInstancesStore,
  ) {}

  @Get()
  @ApiOperation({
    summary: 'List all database connections with status',
    description: 'Returns all registered connections including their current connection status and capabilities.',
  })
  @ApiResponse({ status: 200, description: 'Returns all connections with their status', type: ConnectionListResponseDto })
  list(): ConnectionListResponseDto {
    return {
      connections: this.registry.list({ includeRetired: true }),
      currentId: this.registry.getDefaultId(),
      autoRegisterNodesDefault: this.registry.getAutoRegisterNodesDefault(),
      autoRegisterSentinelNodesDefault: this.registry.getAutoRegisterSentinelNodesDefault(),
    };
  }

  @Get('current')
  @ApiOperation({
    summary: 'Get the current default connection ID',
    description: 'Returns the ID of the connection that will be used when no X-Connection-Id header is provided.',
  })
  @ApiResponse({ status: 200, description: 'Returns the current default connection ID', type: CurrentConnectionResponseDto })
  getCurrent(): CurrentConnectionResponseDto {
    return {
      id: this.registry.getDefaultId(),
    };
  }

  @Get('discovered')
  @Roles('admin')
  @ApiOperation({
    summary: 'List unregistered instances seen pushing OTLP metrics',
    description: 'In-memory list, reset on restart. Empty with enabled=false when OTLP_DISCOVER_INSTANCES is off.',
  })
  @ApiResponse({ status: 200, description: 'Discovered instances, most recently seen first' })
  listDiscovered(): DiscoveredInstancesResponse {
    if (!this.discovered?.enabled) return { enabled: false, instances: [] };
    return {
      enabled: true,
      instances: this.discovered
        .list(Date.now())
        .filter((instance) => this.registry.findIdByHostPort(instance.host, instance.port) === null),
    };
  }

  @Post('discovered/dismiss')
  @Roles('admin')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Hide a discovered instance for 24 hours' })
  @ApiResponse({ status: 204, description: 'Dismissed' })
  dismissDiscovered(@Body() dto: DismissDiscoveredDto): void {
    if (this.discovered && !this.discovered.dismiss(dto.host, dto.port, Date.now())) {
      throw new HttpException('Too many dismissed instances', HttpStatus.CONFLICT);
    }
  }

  @Post()
  @ApiOperation({
    summary: 'Create a new database connection',
    description: 'Creates and tests a new database connection. The connection is validated before being saved.',
  })
  @ApiResponse({ status: 201, description: 'Connection created successfully', type: ConnectionIdResponseDto })
  @ApiResponse({ status: 400, description: 'Invalid connection configuration or connection test failed' })
  async create(@Body() request: CreateConnectionDto): Promise<ConnectionIdResponseDto> {
    try {
      const id = await this.registry.addConnection(request);
      return { id };
    } catch (error) {
      throw new HttpException(
        error instanceof Error ? error.message : 'Failed to create connection',
        HttpStatus.BAD_REQUEST,
      );
    }
  }

  @Post('test')
  @ApiOperation({
    summary: 'Test a connection without saving',
    description: 'Tests connection parameters and returns capabilities without persisting the connection.',
  })
  @ApiResponse({ status: 200, description: 'Connection test result', type: TestConnectionResponseDto })
  async test(@Body() request: CreateConnectionDto): Promise<TestConnectionResponseDto> {
    return this.registry.testConnection(request);
  }

  @Post(':id/default')
  @ApiOperation({
    summary: 'Set a connection as the default',
    description: 'Sets the specified connection as the default. The default connection is used when no X-Connection-Id header is provided.',
  })
  @ApiParam({ name: 'id', description: 'Connection ID to set as default' })
  @ApiResponse({ status: 200, description: 'Default connection updated', type: SuccessResponseDto })
  @ApiResponse({ status: 404, description: 'Connection not found' })
  async setDefault(@Param('id') id: string): Promise<SuccessResponseDto> {
    try {
      await this.registry.setDefault(id);
      return { success: true };
    } catch (error) {
      if (error instanceof BadRequestException) throw error;
      throw new HttpException(
        error instanceof Error ? error.message : 'Failed to set default',
        HttpStatus.NOT_FOUND,
      );
    }
  }

  @Post(':id/reconnect')
  @ApiOperation({
    summary: 'Reconnect a failed connection',
    description: 'Attempts to reconnect a connection that has become disconnected.',
  })
  @ApiParam({ name: 'id', description: 'Connection ID to reconnect' })
  @ApiResponse({ status: 200, description: 'Connection reconnected successfully', type: SuccessResponseDto })
  @ApiResponse({ status: 400, description: 'Reconnection failed' })
  @ApiResponse({ status: 404, description: 'Connection not found' })
  async reconnect(@Param('id') id: string): Promise<SuccessResponseDto> {
    try {
      await this.registry.reconnect(id);
      return { success: true };
    } catch (error) {
      throw new HttpException(
        error instanceof Error ? error.message : 'Failed to reconnect',
        HttpStatus.BAD_REQUEST,
      );
    }
  }

  @Post(':id/capabilities/:capability/retry')
  @ApiOperation({
    summary: 'Force a synchronous probe of a runtime capability',
    description:
      'Runs the capability\'s test command against the live server and returns the verdict (`available: true` / `false` / `"unknown"`). On success the capability is re-enabled; on a definitive rejection it stays (or becomes) disabled with the fresh reason; on transient errors the previous state is preserved.',
  })
  @ApiParam({ name: 'id', description: 'Connection ID' })
  @ApiParam({
    name: 'capability',
    description: 'Runtime capability key (e.g. canSlowLog, canCommandLog, canLatency)',
  })
  @ApiResponse({ status: 200, description: 'Probe completed; see body for verdict' })
  @ApiResponse({ status: 400, description: 'Unknown capability key' })
  @ApiResponse({ status: 404, description: 'Connection not found' })
  async retryCapability(
    @Param('id') id: string,
    @Param('capability') capability: string,
  ): Promise<CapabilityRetryVerdict> {
    if (!isRuntimeCapabilityKey(capability)) {
      throw new HttpException(`Unknown capability: ${capability}`, HttpStatus.BAD_REQUEST);
    }
    const config = this.registry.getConfig(id);
    if (!config) {
      throw new HttpException(`Connection ${id} not found`, HttpStatus.NOT_FOUND);
    }
    const adapter = this.registry.get(id);
    const [command, ...args] = CAPABILITY_TEST_COMMAND[capability];
    const probeKey = `${id}:${capability}`;
    let probe = this.inflightProbes.get(probeKey);
    if (!probe) {
      probe = adapter.call(command, args).finally(() => {
        if (this.inflightProbes.get(probeKey) === probe) {
          this.inflightProbes.delete(probeKey);
        }
      });
      this.inflightProbes.set(probeKey, probe);
    }
    try {
      await withTimeout(probe, CAPABILITY_PROBE_TIMEOUT_MS, `Probe timed out after ${CAPABILITY_PROBE_TIMEOUT_MS}ms`);
      this.capabilityTracker.resetCapability(id, capability);
      return { available: true };
    } catch (error) {
      const wasBlocked = this.capabilityTracker.recordFailure(
        id,
        capability,
        error instanceof Error ? error : String(error),
      );
      const reason = error instanceof Error ? error.message : String(error);
      if (wasBlocked) {
        return { available: false, reason };
      }
      return { available: 'unknown', reason };
    }
  }

  @Patch(':id/auto-register')
  @ApiOperation({
    summary: 'Set cluster node auto-registration for a seed connection',
    description:
      'Enables, disables, or resets (null) auto-registration of CLUSTER NODES as child connections. Only valid on a seed connection.',
  })
  @ApiParam({ name: 'id', description: 'Seed connection ID' })
  @ApiResponse({ status: 200, description: 'Auto-registration updated', type: SuccessResponseDto })
  @ApiResponse({ status: 400, description: 'Not a seed connection' })
  async setAutoRegister(
    @Param('id') id: string,
    @Body() body: SetAutoRegisterDto,
  ): Promise<SuccessResponseDto> {
    try {
      await this.registry.setAutoRegister(id, body.enabled);
      return { success: true };
    } catch (error) {
      if (error instanceof HttpException) {
        throw error;
      }
      throw new HttpException(
        error instanceof Error ? error.message : 'Failed to update connection',
        HttpStatus.BAD_REQUEST,
      );
    }
  }

  @Patch(':id/availability-zones')
  @ApiOperation({
    summary: 'Set the node-to-availability-zone map of a connection',
    description:
      'Replaces the map of node address (host:port) to availability zone. It fills the zone of cluster nodes whose server reports none (before Valkey 9.1); a zone the server reports always wins. An empty map clears it. Set through a cluster member, the map is stored on its seed connection.',
  })
  @ApiParam({ name: 'id', description: 'Connection ID' })
  @ApiResponse({ status: 200, description: 'Availability zones updated', type: SuccessResponseDto })
  @ApiResponse({ status: 400, description: 'Invalid node address or zone' })
  @ApiResponse({ status: 404, description: 'Connection not found' })
  async setNodeAvailabilityZones(
    @Param('id') id: string,
    @Body() body: SetNodeAvailabilityZonesDto,
  ): Promise<SuccessResponseDto> {
    await this.registry.setNodeAvailabilityZones(id, body.zones);
    return { success: true };
  }

  @Patch(':id/managed-by')
  @Roles('admin')
  @ApiOperation({
    summary: 'Set the Kubernetes operator that runs a connection',
    description:
      'Names the hyperspike valkey-operator Valkey resource (namespace and name) that runs this connection, so BetterDB can read the config drift the operator reports on it. null clears it. Set through a cluster member, the setting is stored on its seed connection.',
  })
  @ApiParam({ name: 'id', description: 'Connection ID' })
  @ApiResponse({ status: 200, description: 'Managing operator updated', type: SuccessResponseDto })
  @ApiResponse({ status: 400, description: 'Invalid operator kind, namespace, name or refresh interval' })
  @ApiResponse({ status: 403, description: 'Not a workspace admin' })
  @ApiResponse({ status: 404, description: 'Connection not found' })
  async setManagedBy(
    @Param('id') id: string,
    @Body() body: SetManagedByDto,
    @Req() request: RequestWithActor,
  ): Promise<SuccessResponseDto> {
    // Checked here too: cloud mode has no MutationGuard, and this setting points BetterDB's
    // Kubernetes credentials at a resource. An install without sign-in has no actor.
    const actor = request?.actor ?? null;
    if (actor !== null && actor.role !== 'admin') throw new ForbiddenException(READ_ONLY_MESSAGE);
    await this.registry.setManagedBy(id, body.managedBy);
    return { success: true };
  }

  @Patch(':id/memory-limit')
  @ApiOperation({
    summary: "Set a connection's memory limit",
    description:
      "The memory the connection's node may use before it is killed, in bytes: its container limit, which the server does not report (INFO total_system_memory is the host's RAM). The fork memory check is judged against it. null clears it. A cluster or Sentinel member without one takes its seed's.",
  })
  @ApiParam({ name: 'id', description: 'Connection ID' })
  @ApiResponse({ status: 200, description: 'Memory limit updated', type: SuccessResponseDto })
  @ApiResponse({
    status: 400,
    description:
      'Not a whole number of bytes from 1 MiB up, or an agent connection, which stores none',
  })
  @ApiResponse({ status: 404, description: 'Connection not found' })
  async setMemoryLimit(
    @Param('id') id: string,
    @Body() body: SetMemoryLimitDto,
  ): Promise<SuccessResponseDto> {
    await this.registry.setMemoryLimit(id, body.memoryLimitBytes);
    return { success: true };
  }

  @Delete(':id')
  @ApiOperation({
    summary: 'Remove a database connection',
    description: 'Removes a connection. The connection from the environment cannot be removed while DB_HOST is set.',
  })
  @ApiParam({ name: 'id', description: 'Connection ID to remove' })
  @ApiResponse({ status: 200, description: 'Connection removed successfully', type: SuccessResponseDto })
  @ApiResponse({ status: 400, description: 'Cannot remove connection (e.g., the environment connection while DB_HOST is set)' })
  @ApiResponse({ status: 404, description: 'Connection not found' })
  async remove(@Param('id') id: string): Promise<SuccessResponseDto> {
    try {
      await this.registry.removeConnection(id);
      return { success: true };
    } catch (error) {
      throw new HttpException(
        error instanceof Error ? error.message : 'Failed to remove connection',
        HttpStatus.BAD_REQUEST,
      );
    }
  }
}
