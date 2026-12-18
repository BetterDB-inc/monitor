import { INestApplication, Logger, RequestMethod, ValidationPipe } from '@nestjs/common';
import { isCloudMode } from './common/utils/cloud-mode';
import { requireCloudAuth } from './common/utils/cloud-auth-loader';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { AppModule } from './app.module';
import { join } from 'path';
import { readFileSync } from 'fs';
import fastifyStatic from '@fastify/static';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { validateEnv } from './config/env.schema';
import { resolveBootstrapOwner } from './auth/bootstrap-owner';
import { fastifyAdapterOptions } from './config/fastify-options';
import { categorizeError } from './common/utils/error-categorizer';
import { CliGateway } from './cli/cli.gateway';
import { TailGateway } from './monitor/tail.gateway';
import { createUpgradeRouter } from './common/websocket/upgrade-router';
import { resolveWorkspaceConfig } from './auth/workspace-config';
import { resolveAgentGateway } from './agent/resolve-agent-gateway';
import { registerOtlpBodyParsing } from './ai-observability/otlp-body-parsing';
import { SLOT_STATS_FAILED_NODES_HEADER } from './metrics/metrics.service';

async function bootstrap(): Promise<void> {
  // Validate environment variables before anything else
  validateEnv();
  // Read the AUTH_BOOTSTRAP_*_FILE secrets now, so a missing file fails here
  // rather than halfway through building the app. The seeder reads them again.
  try {
    resolveBootstrapOwner(process.env);
  } catch (error) {
    console.error(`\n❌ ${error instanceof Error ? error.message : error}\n`);
    process.exit(1);
  }

  if (process.env.BETTERDB_UNSAFE_CLI === 'true') {
    new Logger('CLI').warn(
      'Unsafe CLI mode enabled. All Valkey commands are permitted via the CLI. ' +
        'Do not expose this instance publicly.',
    );
  }

  if (process.env.BETTERDB_SLOT_MIGRATION === 'true') {
    new Logger('SlotMigration').warn(
      'Slot rebalance execution enabled. Admins can start CLUSTER MIGRATESLOTS ' +
        'on Valkey 9.0+ clusters from the Anomalies page.',
    );
  }

  const isProduction = process.env.NODE_ENV === 'production';

  const fastifyAdapter = new FastifyAdapter(fastifyAdapterOptions(process.env));

  // Compute publicPath once to avoid divergence between SPA fallback and static file serving
  const publicPath = isProduction
    ? process.env.BETTERDB_STATIC_DIR || join(__dirname, '..', '..', '..', '..', 'public')
    : null;

  // In production, register SPA fallback at Fastify level BEFORE NestJS routes
  // This gives it lowest priority - NestJS routes (including /api/*) will match first
  if (isProduction && publicPath) {
    const indexPath = join(publicPath, 'index.html');
    const indexHtml = readFileSync(indexPath, 'utf-8');
    const STATIC_EXTENSIONS =
      /\.(js|css|png|jpg|jpeg|gif|svg|ico|woff|woff2|ttf|eot|map|json|xml|txt)$/i;

    const fastifyInstance = fastifyAdapter.getInstance();

    // Register catch-all route with wildcard - has lowest priority
    // Don't register HEAD - let Fastify auto-handle it for healthchecks
    fastifyInstance.route({
      method: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
      url: '/*',
      handler: (request, reply) => {
        const urlPath = request.url.split('?')[0];

        // API routes return JSON 404 (though they should match NestJS routes first)
        if (urlPath.startsWith('/api/')) {
          reply.code(404).send({ statusCode: 404, error: 'Not Found' });
          return;
        }

        // Static files return 404
        if (STATIC_EXTENSIONS.test(urlPath)) {
          reply.code(404).send({ statusCode: 404, error: 'Not Found' });
          return;
        }

        // Only serve SPA HTML for GET requests
        if (request.method !== 'GET') {
          reply.code(404).send({ statusCode: 404, error: 'Not Found' });
          return;
        }

        // Serve index.html for SPA client-side routes
        reply.type('text/html').send(indexHtml);
      },
    });
  }

  // Type assertion required due to NestJS/Fastify adapter version mismatch during transition
  // abortOnError:false makes Nest rethrow provider-lookup failures instead of running the
  // default ExceptionsZone teardown (process.exit(1)). That lets the AgentGateway resolution
  // below survive via its try/catch even in the edge case where the agent module fails to
  // load in workspace-enabled mode (it logs a warning and keeps booting, so the provider is
  // absent) rather than crash-looping the whole app.
  const app = (await (NestFactory.create as Function)(
    AppModule,
    fastifyAdapter,
    { abortOnError: false },
  )) as NestFastifyApplication;

  // Register cloud auth middleware at Fastify level BEFORE any other middleware
  // This ensures it runs before static file serving
  if (isCloudMode()) {
    const { CloudAuthMiddleware } = requireCloudAuth(() =>
      require('../../../proprietary/cloud-auth/cloud-auth.middleware'),
    );
    const middleware = new CloudAuthMiddleware();
    app.use((req: any, res: any, next: () => void) => middleware.use(req, res, next));
    console.log('[CloudAuth] Middleware registered at Fastify level');
  }

  // Register startup error handlers — report fatal errors within the first 60s
  let licenseService: { sendStartupError(msg: string, cat: string): Promise<void> } | null = null;
  try {
    const { LicenseService } = require('../../../proprietary/licenses/license.service');
    licenseService = app.get(LicenseService);
  } catch {
    // LicenseService not available — skip startup error reporting
  }

  const reportStartupErrorAndExit = async (error: Error) => {
    console.error(error);
    if (process.uptime() <= 60 && licenseService) {
      const category = categorizeError(error);
      try {
        await licenseService.sendStartupError(error.message, category);
      } catch {
        // Best-effort
      }
    }
    process.exit(1);
  };

  process.on('uncaughtException', (error: Error) => {
    reportStartupErrorAndExit(error);
  });

  process.on('unhandledRejection', (reason: unknown) => {
    const error = reason instanceof Error ? reason : new Error(String(reason));
    reportStartupErrorAndExit(error);
  });

  // Enable validation pipes globally
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );

  registerOtlpBodyParsing(app.getHttpAdapter().getInstance());

  if (isProduction && publicPath) {
    // Set global prefix for API routes
    // SPA fallback is registered at Fastify level before NestJS, so no exclusion needed
    app.setGlobalPrefix('api', {
      exclude: [
        { path: 'ingest/*splat', method: RequestMethod.ALL },
        // OTLP-standard trace ingestion path (see OtelIngestController).
        { path: 'v1/traces', method: RequestMethod.POST },
        { path: 'v1/external/metrics', method: RequestMethod.POST },
      ],
    });

    // Serve static files from public directory (publicPath computed above)
    const fastifyInstance = app.getHttpAdapter().getInstance();
    await fastifyInstance.register(fastifyStatic, {
      root: publicPath,
      prefix: '/',
      wildcard: false,
      decorateReply: false,
    });
  } else {
    // Development mode - enable CORS for any localhost port
    app.enableCors({
      origin: (origin, callback) => {
        // Allow requests with no origin (like mobile apps or curl)
        if (!origin) return callback(null, true);
        // Allow any localhost origin
        if (origin.match(/^http:\/\/localhost:\d+$/)) {
          return callback(null, true);
        }
        callback(new Error('Not allowed by CORS'), false);
      },
      methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
      exposedHeaders: [SLOT_STATS_FAILED_NODES_HEADER],
      credentials: true,
    });
  }

  // Setup Swagger documentation
  const config = new DocumentBuilder()
    .setTitle('BetterDB Monitor API')
    .setDescription('Valkey/Redis monitoring and observability API')
    .setVersion('0.1.1')
    .addTag('metrics', 'Valkey/Redis metrics and diagnostics')
    .addTag('audit', 'ACL audit trail and security events')
    .addTag('client-analytics', 'Client connection history and analytics')
    .addTag('prometheus', 'Prometheus metrics endpoint')
    .addTag('health', 'Health check endpoint')
    .build();

  const document = SwaggerModule.createDocument(app as unknown as INestApplication, config);
  SwaggerModule.setup('docs', app as unknown as INestApplication, document);

  // Register unified WebSocket upgrade handler for CLI, agent, and monitor tail connections
  {
    const cliGateway = app.get(CliGateway);
    const tailGateway = app.get(TailGateway);
    const httpServer = app.getHttpServer();

    // Resolve the agent WebSocket gateway only when a module actually provides it
    // (see resolveAgentGateway for why the lookup is guarded). The require stays
    // here so its relative path resolves against main.js at runtime.
    const workspaceConfig = resolveWorkspaceConfig(process.env);
    const agentGateway = resolveAgentGateway(app, workspaceConfig.mode, () =>
      require('../../../proprietary/agent/agent-gateway'),
    );

    httpServer.on(
      'upgrade',
      createUpgradeRouter({
        cli: cliGateway,
        tail: tailGateway,
        agent: agentGateway,
        trustedOrigins: workspaceConfig.trustedOrigins,
      }),
    );

    new Logger('CLI').log('WebSocket upgrade handler registered');
  }

  // Node runs as PID 1 in the container and ignores SIGTERM unless a handler
  // is installed, so without this every stop waited out the grace period and
  // was killed before the storage pool and pollers could close.
  app.enableShutdownHooks();

  const port = process.env.PORT || 3001;
  await app.listen(port, '0.0.0.0');
  console.log(`API server running on http://localhost:${port}`);
  if (isProduction) {
    console.log('Serving frontend from /public');
  }
  console.log(`API documentation available at http://localhost:${port}/docs`);

  // Report startup connection errors to telemetry (best-effort, non-blocking)
  if (licenseService) {
    try {
      const { ConnectionRegistry } = require('./connections/connection-registry.service');
      const registry = app.get(ConnectionRegistry);
      const connectionErrors = registry.getStartupConnectionErrors();
      for (const connErr of connectionErrors) {
        const category = categorizeError(new Error(connErr.error));
        console.error(
          `[Startup Error] ${category}: ${connErr.name} (${connErr.host}:${connErr.port}) — ${connErr.error}`,
        );
        licenseService
          .sendStartupError(
            `${connErr.name} (${connErr.host}:${connErr.port}): ${connErr.error}`,
            category,
          )
          .catch(() => {
            /* best-effort */
          });
      }
    } catch {
      // ConnectionRegistry not available — skip
    }
  }

  // Show GitHub star request
  console.log('');
  console.log('─────────────────────────────────────────────────');
  console.log('');
  console.log('★ If you find BetterDB Monitor useful, please consider');
  console.log('  giving us a star on GitHub:');
  console.log('');
  console.log('  https://github.com/BetterDB-Inc/monitor');
  console.log('');
}

// With abortOnError:false a startup failure rejects instead of Nest calling
// process.exit(1) itself; catch it so container logs show a readable error.
bootstrap().catch((err) => {
  console.error(err);
  process.exit(1);
});
