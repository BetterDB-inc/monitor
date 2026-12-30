import { Injectable, CanActivate, ExecutionContext, NotFoundException } from '@nestjs/common';
import { FastifyRequest } from 'fastify';

// Methods that never change state; every other method is treated as a write.
const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

// The only writes the demo accepts. Paths are matched segment by segment after
// the `/api` prefix is removed; `:param` stands for exactly one segment and a
// trailing `**` for any number of further segments. None of these change what
// other demo visitors see.
const ALLOWED_DEMO_WRITES: ReadonlyArray<{ method: string; path: string }> = [
  // Frontend usage events (page views, connection switches); forwarded to product
  // analytics, nothing stored.
  { method: 'POST', path: '/telemetry/event' },
  // PostHog relay; forwards analytics batches upstream, nothing stored.
  { method: 'POST', path: '/ingest/**' },
  // Capture pre-flight in the start-capture dialog; reads INFO/ACL/health, starts nothing.
  { method: 'POST', path: '/monitor/sessions/preflight' },
  // Vector-search page: FT.SEARCH, FT.PROFILE and KNN queries sent as POST bodies; read-only.
  { method: 'POST', path: '/vector-search/indexes/:name/text-search' },
  { method: 'POST', path: '/vector-search/indexes/:name/profile' },
  { method: 'POST', path: '/vector-search/indexes/:name/search' },
  // Session explorer: parses one sampled key against an unsaved namespace; saves nothing.
  { method: 'POST', path: '/session-explorer/namespaces/preview' },
  // MCP memory recall by vector; read-only (reinforcement is off for this route).
  { method: 'POST', path: '/mcp/instance/:id/memory/:name/recall' },
];

// Path prefixes that 404 on demo for any method (read leaks)
const DENIED_READ_PREFIXES = ['/webhooks', '/settings'];

// Message for a refused write; hidden paths keep the default 404 body.
export const DEMO_WRITE_REFUSED_MESSAGE = 'Not available on the demo';

function toSegments(path: string): string[] {
  return path.split('/').filter((segment, index) => index > 0 || segment !== '');
}

/**
 * Splits the request path into decoded segments the way the router sees it:
 * the query string and fragment are dropped, the path is split on literal
 * slashes, and each segment is percent-decoded (so an encoded `/` stays inside
 * its segment, as it does for the router). Returns null when the encoding is
 * malformed.
 */
function decodedSegments(url: string): string[] | null {
  const rawPath = url.split(/[?#]/, 1)[0];
  try {
    return toSegments(rawPath).map((segment) => decodeURIComponent(segment));
  } catch {
    return null;
  }
}

function startsWithSegments(segments: string[], prefix: string[]): boolean {
  return prefix.length <= segments.length && prefix.every((part, i) => segments[i] === part);
}

function matchesPattern(segments: string[], pattern: string[]): boolean {
  const open = pattern[pattern.length - 1] === '**';
  const fixed = open ? pattern.slice(0, -1) : pattern;
  if (open ? segments.length < fixed.length : segments.length !== fixed.length) {
    return false;
  }
  return fixed.every((part, i) => part.startsWith(':') || segments[i] === part);
}

const READ_DENY = DENIED_READ_PREFIXES.map(toSegments);
const WRITE_ALLOW = ALLOWED_DEMO_WRITES.map(({ method, path }) => ({
  method,
  segments: toSegments(path),
}));

@Injectable()
export class DemoModeGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const demoHost = process.env.DEMO_HOSTNAME;
    if (!demoHost) return true;

    const req = context.switchToHttp().getRequest<FastifyRequest>();
    const host = req.headers.host || '';
    if (host !== demoHost) return true;

    const method = (req.method || 'GET').toUpperCase();
    const segments = decodedSegments(req.url || '');
    if (segments === null) {
      throw new NotFoundException();
    }
    const apiSegments = segments[0] === 'api' ? segments.slice(1) : segments;

    if (READ_DENY.some((prefix) => startsWithSegments(apiSegments, prefix))) {
      throw new NotFoundException();
    }

    if (
      !READ_METHODS.has(method) &&
      !WRITE_ALLOW.some(
        (allowed) => allowed.method === method && matchesPattern(apiSegments, allowed.segments),
      )
    ) {
      throw new NotFoundException(DEMO_WRITE_REFUSED_MESSAGE);
    }

    return true;
  }
}
