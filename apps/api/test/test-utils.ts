import { Test, TestingModule } from '@nestjs/testing';
import { NestFastifyApplication, FastifyAdapter } from '@nestjs/platform-fastify';
import { ValidationPipe } from '@nestjs/common';
import { AppModule } from '../src/app.module';
import request from 'supertest';
import { HealthResponse, DatabaseCapabilities } from '@betterdb/shared';

export { HealthResponse, DatabaseCapabilities };

/** Minimum delay for connection cleanup in concurrent tests */
const CONNECTION_CLEANUP_MS = 50;

/**
 * Creates and initializes a NestJS Fastify application for testing.
 */
export async function createTestApp(): Promise<NestFastifyApplication> {
  const moduleFixture: TestingModule = await Test.createTestingModule({
    imports: [AppModule],
  }).compile();

  const app = moduleFixture.createNestApplication<NestFastifyApplication>(
    new FastifyAdapter(),
  );

  // Enable validation pipes globally (same as main.ts)
  app.useGlobalPipes(new ValidationPipe({
    whitelist: true,
    forbidNonWhitelisted: true,
    transform: true,
  }));

  await app.init();
  await app.getHttpAdapter().getInstance().ready();

  return app;
}

/**
 * Helper function to check if the test database is Valkey.
 */
export function isValkeyDatabase(healthResponse: HealthResponse): boolean {
  return healthResponse.database.type === 'valkey';
}

/**
 * Helper function to check if the test database is Redis.
 */
export function isRedisDatabase(healthResponse: HealthResponse): boolean {
  return healthResponse.database.type === 'redis';
}

/**
 * Helper to get database capabilities from health response.
 */
export function getDatabaseCapabilities(healthResponse: HealthResponse): DatabaseCapabilities | null {
  return healthResponse.capabilities;
}

/**
 * Wait for concurrent HTTP connections to close.
 * Use after parallel requests with Connection: close header.
 */
export function waitForConnectionCleanup(): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, CONNECTION_CLEANUP_MS));
}

/**
 * Registers a connection to the test database through the API and returns its
 * id. Use it when an endpoint needs a connection the registry knows.
 * Remove it afterwards with deleteTestConnection.
 */
export async function createTestConnection(
  app: NestFastifyApplication,
  name: string,
): Promise<string> {
  const res = await request(app.getHttpServer())
    .post('/connections')
    .send({
      name,
      host: process.env.DB_HOST || 'localhost',
      port: Number(process.env.DB_PORT) || 6390,
      password: process.env.DB_PASSWORD || 'devpassword',
      ...(process.env.DB_USERNAME ? { username: process.env.DB_USERNAME } : {}),
    });
  if (res.status !== 200 && res.status !== 201) {
    throw new Error(`Could not create test connection ${name}: ${res.status} ${JSON.stringify(res.body)}`);
  }
  return res.body.id;
}

/**
 * Removes a connection created with createTestConnection.
 */
export async function deleteTestConnection(
  app: NestFastifyApplication,
  id: string | undefined,
): Promise<void> {
  if (!id) return;
  await request(app.getHttpServer()).delete(`/connections/${id}`);
}
