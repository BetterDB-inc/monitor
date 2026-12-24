import * as fs from 'fs';
import * as path from 'path';
import type { CapturedKey } from '@betterdb/shared';
import { storedWrite } from '../presets/langgraph-serde';
import { getPreset, parseSessionKeys } from '../presets/registry';

const FIXTURE = path.join(
  __dirname,
  '../../../test/fixtures/session-explorer/python/agent-cache-py.json',
);
const { keys }: { keys: CapturedKey[] } = JSON.parse(fs.readFileSync(FIXTURE, 'utf8'));

const preset = getPreset('agent-cache', null, 'sxfix:acpy:session:*');
const isSubgraph = (key: string) => key.includes(':ns:');

const encode = (type: string, data: Buffer) => ({ type, data: data.toString('base64') });
const write = (type: string, data: Buffer) => ({
  v: 2,
  task_path: '',
  value: encode(type, data),
});
const msgpack = (...bytes: number[]) => storedWrite(write('msgpack', Buffer.from(bytes)));

const checkpointKey = (checkpoint: unknown): CapturedKey => ({
  key: 'sxfix:acpy:session:t1:__checkpoint_latest',
  type: 'string',
  pttl: -1,
  value: JSON.stringify({ v: 2, config: {}, checkpoint }),
});

describe('agent-cache preset on keys stored by the Python saver', () => {
  it('shows the conversation, including a message no checkpoint holds yet', () => {
    const messages = preset.mergeSession(parseSessionKeys(preset, keys));
    expect(messages).toEqual([
      { role: 'human', content: 'Времето в София?' },
      {
        role: 'ai',
        content: '',
        toolCalls: [{ name: 'get_weather', args: { city: 'Sofia' }, id: 'call_weather_1' }],
      },
      {
        role: 'tool',
        content: '18°C ☀️',
        toolResult: { name: 'get_weather', content: '18°C ☀️', callId: 'call_weather_1' },
      },
      { role: 'ai', content: 'Checking availability.' },
    ]);
  });

  it('shows the value a pending interrupt was raised with, once', () => {
    const views = parseSessionKeys(preset, keys);
    expect(preset.pendingInterrupts!(views)).toEqual([{ value: 'Confirm the booking?' }]);
  });

  it('parses every key', () => {
    expect(keys.map((k) => preset.parseKey(k)).filter((v) => !v.parsed)).toEqual([]);
  });

  it('keeps subgraph fields in their thread and out of the selection', () => {
    const names = keys.map((k) => k.key);
    expect(names.filter(isSubgraph).length).toBeGreaterThan(0);
    expect(new Set(names.map((key) => preset.sessionIdOf(key)))).toEqual(new Set(['user:42']));
    expect(preset.selectKeys!(names).filter(isSubgraph)).toEqual([]);
  });

  it('reads the JSON encoding of the first LangGraph versions with typed serialization', () => {
    const message = {
      lc: 1,
      type: 'constructor',
      id: ['langchain', 'schema', 'messages', 'AIMessage'],
      kwargs: { content: 'hi', type: 'ai', tool_calls: [] },
    };
    const doc = Buffer.from(JSON.stringify({ channel_values: { messages: [message] } }));
    expect(preset.parseKey(checkpointKey(encode('json', doc)))).toMatchObject({
      parsed: true,
      messages: [{ role: 'ai', content: 'hi' }],
    });
  });

  it.each([
    [
      'a pickled value',
      encode('pickle', Buffer.from([0x80])),
      'Value is encoded as pickle, which cannot be shown',
    ],
    ['a cut-off value', encode('msgpack', Buffer.from([0x92, 0x01])), 'Encoded value ends early'],
    [
      'a huge declared length',
      encode('msgpack', Buffer.from([0xdd, 0xff, 0xff, 0xff, 0xff])),
      'Encoded value ends early',
    ],
    [
      'deep nesting',
      encode('msgpack', Buffer.alloc(100_000, 0x91)),
      'Encoded value is nested too deeply',
    ],
    [
      'trailing bytes',
      encode('msgpack', Buffer.from([0x01, 0x02])),
      'Encoded value has trailing bytes',
    ],
    [
      'an unassigned tag',
      encode('msgpack', Buffer.from([0xc1])),
      'Encoded value is not valid msgpack',
    ],
  ])('shows %s as unreadable', (_name, checkpoint, reason) => {
    expect(preset.parseKey(checkpointKey(checkpoint))).toMatchObject({ parsed: false, reason });
  });
});

describe('storedWrite', () => {
  it('leaves values that are not in the envelope alone', () => {
    for (const plain of ['text', null, [1], { v: 2 }, { v: 2, value: { type: 'a', data: 'b' } }]) {
      expect(storedWrite(plain)).toBe(plain);
    }
  });

  it('decodes scalars', () => {
    expect(storedWrite(write('null', Buffer.alloc(0)))).toBeNull();
    expect(msgpack(0x7f)).toBe(127);
    expect(msgpack(0xff)).toBe(-1);
    expect(msgpack(0xc3)).toBe(true);
    expect(msgpack(0xcd, 0x01, 0x00)).toBe(256);
    expect(msgpack(0xd1, 0xff, 0x00)).toBe(-256);
    expect(msgpack(0xce, 0xff, 0xff, 0xff, 0xff)).toBe(4294967295);
    expect(msgpack(0xcb, 0x3f, 0xf8, 0, 0, 0, 0, 0, 0)).toBe(1.5);
    expect(msgpack(0xc4, 2, 1, 2)).toBe('[2 bytes]');
  });

  it('keeps every digit of a 64-bit integer', () => {
    expect(msgpack(0xcf, 0, 0, 0, 1, 0, 0, 0, 0)).toBe(4294967296);
    expect(msgpack(0xcf, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff)).toBe(
      '18446744073709551615',
    );
    expect(msgpack(0xd3, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff)).toBe(-1);
  });

  it('decodes a map with keys that are not strings', () => {
    expect(msgpack(0x82, 0x01, 0xa1, 0x61, 0xa1, 0x62, 0xc0)).toEqual({ '1': 'a', b: null });
  });
});
