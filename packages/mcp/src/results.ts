// Pure helpers that turn API responses and errors into MCP tool results.
// Kept free of server start-up so they can be unit tested on their own.

export type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };

export class ApiHttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly body?: unknown,
  ) {
    super(message);
  }
}

export function isLicenseError(
  data: unknown,
): data is { __licenseError: true; requiredTier: string; currentTier: string; upgradeUrl: string } {
  return data != null && typeof data === 'object' && (data as any).__licenseError === true;
}

export function licenseErrorResult(data: {
  requiredTier: string;
  currentTier: string;
  upgradeUrl: string;
}): string {
  return `This feature requires a ${data.requiredTier} license (current tier: ${data.currentTier}). Upgrade at ${data.upgradeUrl}`;
}

export function unavailableResult(
  featureLabel: string,
  requiresPro = true,
): {
  content: Array<{ type: 'text'; text: string }>;
} {
  const reason =
    requiresPro === true
      ? 'this monitor build does not include it (requires BetterDB Pro) or predates this tool — check license tier and monitor version.'
      : 'this monitor build predates this tool — update the monitor to use it.';
  return {
    content: [
      {
        type: 'text' as const,
        text: `${featureLabel} is unavailable: ${reason}`,
      },
    ],
  };
}

export function instanceNotFoundResult(instanceId: string): {
  content: Array<{ type: 'text'; text: string }>;
  isError: true;
} {
  return {
    content: [
      {
        type: 'text' as const,
        text: `Instance '${instanceId}' not found. Use list_instances to see available instances.`,
      },
    ],
    isError: true,
  };
}

/** Compact JSON: agents pay for every token, and indentation is pure overhead. */
export function jsonResult(data: unknown): ToolResult {
  return { content: [{ type: 'text' as const, text: JSON.stringify(data) }] };
}

export function textResult(text: string): ToolResult {
  return { content: [{ type: 'text' as const, text }] };
}

const MISSING_ROUTE_RE = /^Cannot (GET|POST|PUT|PATCH|DELETE) /;

/** The `message` of a JSON error body, when the server sent one. */
function bodyMessage(err: ApiHttpError): string | undefined {
  const body = err.body;
  if (body === null || typeof body !== 'object') {
    return undefined;
  }
  const message = (body as { message?: unknown }).message;
  if (typeof message === 'string' && message.trim() !== '') {
    return message;
  }
  if (Array.isArray(message) && message.length > 0) {
    return message.map(String).join('; ');
  }
  return undefined;
}

/**
 * True when a 404 means the route itself does not exist on this monitor: Nest's
 * dev-mode `Cannot GET …` body, the production catch-all
 * (`{ statusCode: 404, error: 'Not Found' }` with no message), or a non-JSON body.
 * A 404 that carries a message (unknown instance, session on another instance)
 * is a real answer from an existing route.
 */
export function isMissingRoute(err: ApiHttpError): boolean {
  if (err.status !== 404) {
    return false;
  }
  const message = bodyMessage(err);
  return message === undefined || MISSING_ROUTE_RE.test(message);
}

/** 404 from a missing route = this monitor build lacks the feature; any other 404 is surfaced verbatim. */
export function notFoundResult(err: ApiHttpError, featureLabel: string, requiresPro = true): ToolResult {
  if (isMissingRoute(err)) {
    return unavailableResult(featureLabel, requiresPro);
  }
  return { content: [{ type: 'text' as const, text: bodyMessage(err) ?? err.message }], isError: true };
}

/** Non-404 API errors: surface the server's message (e.g. "time range must not exceed 744 hours") instead of the HTTP status text. */
export function apiErrorResult(err: ApiHttpError): ToolResult {
  return { content: [{ type: 'text' as const, text: bodyMessage(err) ?? err.message }], isError: true };
}

/** Map an error from a read-only tool's API call to a tool result, or rethrow it. */
export function readToolErrorResult(err: unknown, featureLabel: string, requiresPro: boolean): ToolResult {
  if (err instanceof ApiHttpError && err.status === 404) {
    return notFoundResult(err, featureLabel, requiresPro);
  }
  if (err instanceof ApiHttpError) {
    return apiErrorResult(err);
  }
  throw err;
}

/** Turn a successful read-only API response into a tool result (402 marker → upgrade text). */
export function readToolDataResult(data: unknown): ToolResult {
  if (isLicenseError(data)) {
    return textResult(licenseErrorResult(data));
  }
  return jsonResult(data);
}
