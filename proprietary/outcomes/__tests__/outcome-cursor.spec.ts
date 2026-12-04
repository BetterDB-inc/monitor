import {
  compareOutcomes,
  decodeOutcomeCursor,
  encodeOutcomeCursor,
  OutcomeParamsError,
} from '../outcome-cursor';

const encode = (value: unknown) =>
  Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');

describe('outcome cursor', () => {
  it('round trips a position', () => {
    const cursor = encodeOutcomeCursor({ startedAt: 1_764_590_400_000, id: 'placement:a/1' });
    expect(decodeOutcomeCursor(cursor)).toEqual({
      startedAt: 1_764_590_400_000,
      id: 'placement:a/1',
    });
  });

  it.each([
    ['not base64', 'not base64!'],
    ['not JSON', Buffer.from('{oops', 'utf8').toString('base64url')],
    ['an object', encode({ startedAt: 1, id: 'a' })],
    ['one element', encode([1])],
    ['three elements', encode([1, 'a', 2])],
    ['a string time', encode(['1', 'a'])],
    ['an empty id', encode([1, ''])],
    ['a number id', encode([1, 2])],
    ['a non-finite time', Buffer.from('[1e999,"a"]', 'utf8').toString('base64url')],
    ['a null time', encode([null, 'a'])],
    ['empty input', ''],
  ])('rejects %s', (_name, cursor) => {
    expect(() => decodeOutcomeCursor(cursor)).toThrow(OutcomeParamsError);
  });

  it('orders newest first, then by id', () => {
    const records = [
      { startedAt: 1, id: 'b' },
      { startedAt: 2, id: 'z' },
      { startedAt: 1, id: 'a' },
    ];
    expect(records.sort(compareOutcomes)).toEqual([
      { startedAt: 2, id: 'z' },
      { startedAt: 1, id: 'a' },
      { startedAt: 1, id: 'b' },
    ]);
  });
});
