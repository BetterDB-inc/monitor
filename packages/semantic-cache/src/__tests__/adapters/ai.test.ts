import { generateText, jsonSchema, stepCountIs, tool, wrapLanguageModel } from 'ai';
import { MockLanguageModelV3 } from 'ai/test';
import { beforeEach, describe, expect, it } from 'vitest';
import type { SemanticCache } from '../../SemanticCache';
import { createSemanticCacheMiddleware } from '../../adapters/ai';

type Reply = Awaited<ReturnType<MockLanguageModelV3['doGenerate']>>;
type Reason = Reply['finishReason']['unified'];

const reply = (reason: Reason, ...content: Reply['content']): Reply => ({
  content,
  finishReason: { unified: reason, raw: reason },
  usage: {
    inputTokens: { total: 7, noCache: 7, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 3, text: 3, reasoning: 0 },
  },
  warnings: [],
});
const text = (value: string) => ({ type: 'text' as const, text: value });

const QUESTION = 'What is the weather in Sofia?';
const tools = {
  weather: tool({
    inputSchema: jsonSchema<{ city: string }>({ type: 'object' }),
    execute: async () => '18C',
  }),
};

describe('createSemanticCacheMiddleware with the AI SDK', () => {
  let entries: Map<string, string>;
  let cache: SemanticCache;

  beforeEach(() => {
    entries = new Map();
    cache = {
      initialize: async () => {},
      check: async (prompt: string) => {
        const response = entries.get(prompt);
        return response === undefined ? { hit: false } : { hit: true, response };
      },
      store: async (prompt: string, response: string) => {
        entries.set(prompt, response);
        return 'key';
      },
    } as unknown as SemanticCache;
  });

  const cachedModel = (...replies: Reply[]) => {
    const queue = [...replies];
    const model = new MockLanguageModelV3({ doGenerate: async () => queue.shift()! });
    const wrapped = wrapLanguageModel({
      model,
      middleware: createSemanticCacheMiddleware({ cache }),
    });
    return { model, wrapped };
  };

  it('answers from the tool result when the model announces the call first', async () => {
    const run = [
      reply('tool-calls', text('Let me check the weather.'), {
        type: 'tool-call',
        toolCallId: 'call-1',
        toolName: 'weather',
        input: '{"city":"Sofia"}',
      }),
      reply('stop', text('It is 18C in Sofia.')),
    ];
    const { model, wrapped } = cachedModel(...run, ...run);

    for (let i = 0; i < 2; i++) {
      const result = await generateText({
        model: wrapped,
        tools,
        stopWhen: stepCountIs(5),
        prompt: QUESTION,
      });
      expect(result.text).toBe('It is 18C in Sofia.');
      expect(result.steps.flatMap((step) => step.toolCalls)).toHaveLength(1);
    }
    expect(model.doGenerateCalls).toHaveLength(4);
    expect(entries.size).toBe(0);
  });

  it.each<Reason>(['length', 'content-filter', 'error'])(
    'does not store a reply that ended with %s',
    async (reason) => {
      const { wrapped } = cachedModel(reply(reason, text('Never mix bleach with')));
      await generateText({ model: wrapped, prompt: 'Cleaning tips?' });
      expect(entries.size).toBe(0);
    },
  );

  it('does not store a reply whose tool call the provider ran itself', async () => {
    const { wrapped } = cachedModel(
      reply(
        'stop',
        text('I will search for that.'),
        {
          type: 'tool-call',
          toolCallId: 'search-1',
          toolName: 'web_search',
          input: '{}',
          providerExecuted: true,
        },
        text('It opened in 1889.'),
      ),
    );
    await generateText({ model: wrapped, prompt: 'When did the Eiffel Tower open?' });
    expect(entries.size).toBe(0);
  });

  it('serves a finished answer whole, as a completed reply without usage', async () => {
    const { model, wrapped } = cachedModel(reply('stop', text('Paris, '), text('since 508.')));
    const first = await generateText({ model: wrapped, prompt: 'Capital of France?' });
    const second = await generateText({ model: wrapped, prompt: 'Capital of France?' });

    expect(model.doGenerateCalls).toHaveLength(1);
    expect(second.text).toBe(first.text);
    expect(second.text).toBe('Paris, since 508.');
    expect(second.finishReason).toBe('stop');
    expect(second.usage).toMatchObject({ inputTokens: 0, outputTokens: 0, totalTokens: 0 });
  });

  // The installed SDK only passes v3 models, so the other versions call the middleware directly.
  it.each([
    ['v2', 'stop', 0],
    ['v3', { unified: 'stop' }, { total: 0 }],
    ['v4', { unified: 'stop' }, { total: 0 }],
  ])('gives a hit the result shape of a %s model', async (version, finishReason, tokens) => {
    entries.set('Capital of France?', 'Paris');
    const { wrapGenerate } = createSemanticCacheMiddleware({ cache });
    const result = await wrapGenerate!({
      model: { specificationVersion: version },
      params: {
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Capital of France?' }] }],
      },
      doGenerate: async () => {
        throw new Error('a hit must not call the model');
      },
    } as unknown as Parameters<NonNullable<typeof wrapGenerate>>[0]);
    expect(result).toMatchObject({
      finishReason,
      usage: { inputTokens: tokens, outputTokens: tokens },
    });
  });
});
