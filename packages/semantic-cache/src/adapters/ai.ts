import type { LanguageModelMiddleware } from 'ai';
import { SemanticCache } from '../SemanticCache';

export interface SemanticCacheMiddlewareOptions {
  /** A pre-configured SemanticCache instance. */
  cache: SemanticCache;
  /**
   * Extract the prompt text from AI SDK messages. An empty string skips the cache.
   * Default: joins all user message content text parts, and skips the cache when the
   * conversation does not end with a user message, such as after a tool result.
   */
  extractPrompt?: (params: { prompt: Array<{ role: string; content: unknown }> }) => string;
  /**
   * Extract the response text from a finished AI SDK result.
   * Default: joins the text content parts.
   */
  extractResponse?: (result: { content: Array<{ type: string; text?: string }> }) => string;
}

function defaultExtractPrompt(params: {
  prompt: Array<{ role: string; content: unknown }>;
}): string {
  // After a tool result the last user text is still the question of the step before. Looking it
  // up would replace the model's answer to that result, and an answer stored under it would
  // keep the next caller from reaching the tool.
  if (params.prompt[params.prompt.length - 1]?.role !== 'user') {
    return '';
  }
  const parts: string[] = [];
  for (const msg of params.prompt) {
    if (msg.role === 'user' && Array.isArray(msg.content)) {
      for (const part of msg.content) {
        if (
          typeof part === 'object' &&
          part !== null &&
          'type' in part &&
          (part as { type: string }).type === 'text' &&
          'text' in part
        ) {
          parts.push((part as { text: string }).text);
        }
      }
    }
  }
  return parts.join('\n');
}

function defaultExtractResponse(result: {
  content: Array<{ type: string; text?: string }>;
}): string {
  return (result.content ?? [])
    .filter((part) => part.type === 'text')
    .map((part) => part.text ?? '')
    .join('');
}

/** Finish reasons of a reply that was cut off, blocked, or waits for a tool. */
const UNFINISHED_REASONS = new Set(['length', 'content-filter', 'tool-calls', 'error']);

/** What a cached reply can stand in for: it holds text, so a tool call or a file would be lost. */
const CACHEABLE_PARTS = new Set(['text', 'reasoning', 'source']);

function isFinishedAnswer(result: {
  content?: Array<{ type: string }>;
  // A string up to AI SDK 5, an object since 6.
  finishReason?: string | { unified?: string };
}): boolean {
  const reason =
    typeof result.finishReason === 'object' ? result.finishReason.unified : result.finishReason;
  return (
    !UNFINISHED_REASONS.has(reason ?? '') &&
    (result.content ?? []).every((part) => CACHEABLE_PARTS.has(part.type))
  );
}

/** The finish reason and usage of a hit, in the shape the model's specification version has. */
function cachedCompletion(specificationVersion: string | undefined) {
  // AI SDK 4 and 5 have v1 and v2 models. The shape below came with v3 and is the same in v4.
  if (!specificationVersion || specificationVersion === 'v1' || specificationVersion === 'v2') {
    return { finishReason: 'stop', usage: { inputTokens: 0, outputTokens: 0 } };
  }
  return {
    finishReason: { unified: 'stop', raw: undefined },
    usage: {
      inputTokens: { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 },
      outputTokens: { total: 0, text: 0, reasoning: 0 },
    },
  };
}

/**
 * Creates a LanguageModelMiddleware that adds semantic caching to any
 * AI SDK language model. Use with wrapLanguageModel() from the 'ai' package.
 *
 * @example
 * ```typescript
 * import { wrapLanguageModel } from 'ai';
 * import { openai } from '@ai-sdk/openai';
 * import { createSemanticCacheMiddleware } from '@betterdb/semantic-cache/ai';
 *
 * const model = wrapLanguageModel({
 *   model: openai('gpt-4o'),
 *   middleware: createSemanticCacheMiddleware({ cache }),
 * });
 * ```
 */
export function createSemanticCacheMiddleware(
  opts: SemanticCacheMiddlewareOptions,
): LanguageModelMiddleware {
  const { cache } = opts;
  const extractPrompt = opts.extractPrompt ?? defaultExtractPrompt;
  const extractResponse = opts.extractResponse ?? defaultExtractResponse;
  let initPromise: Promise<void> | null = null;

  async function ensureInitialized(): Promise<void> {
    if (!initPromise) {
      initPromise = cache.initialize().catch((err) => {
        initPromise = null; // allow retry on transient failure
        throw err;
      });
    }
    await initPromise;
  }

  return {
    specificationVersion: 'v3',

    wrapGenerate: async ({ doGenerate, params, model }) => {
      await ensureInitialized();

      const prompt = extractPrompt(params as unknown as { prompt: Array<{ role: string; content: unknown }> });
      if (prompt) {
        try {
          const cached = await cache.check(prompt);
          if (cached.hit && cached.response) {
            // Return a minimal generate result. Cast required because
            // LanguageModelV3GenerateResult is imported transitively via the
            // LanguageModelMiddleware type — we construct it inline to avoid
            // depending on @ai-sdk/provider directly.
            //
            // request is required to avoid "Cannot read properties of undefined"
            // in the SDK pipeline.
            return {
              content: [{ type: 'text', text: cached.response }],
              ...cachedCompletion(model.specificationVersion),
              request: { body: '' },
              warnings: [],
            } as unknown as Awaited<ReturnType<typeof doGenerate>>;
          }
        } catch {
          // Swallow check errors — caching should not break inference
        }
      }

      const result = await doGenerate();

      if (prompt && isFinishedAnswer(result as unknown as Parameters<typeof isFinishedAnswer>[0])) {
        const response = extractResponse(result as unknown as { content: Array<{ type: string; text?: string }> });
        if (response) {
          await cache.store(prompt, response).catch(() => {
            // Swallow store errors — caching should not break inference
          });
        }
      }

      return result;
    },

    // wrapStream is intentionally not implemented — semantic caching of
    // streaming responses is not supported in v0.1
  };
}
