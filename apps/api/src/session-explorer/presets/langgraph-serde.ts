import { fail, isRecord, parseJson } from './text';

/**
 * Reads values stored by the Python BetterDBSaver, which encodes them with LangGraph's
 * JsonPlusSerializer: msgpack, where Python objects are extension types holding
 * (module, class name, arguments, ...). Nothing is constructed; an object becomes its arguments.
 */

const ENVELOPE_VERSION = 2;
const MAX_DEPTH = 100;
const MESSAGE_MODULE = 'langchain_core.messages';

// JsonPlusSerializer's extension codes: 0-5 are objects, 7 wraps a channel value.
const LAST_OBJECT_EXT = 5;
const DELTA_SNAPSHOT_EXT = 7;

interface Encoded {
  type: string;
  data: string;
}

const isEncoded = (v: unknown): v is Encoded =>
  isRecord(v) && typeof v.type === 'string' && typeof v.data === 'string';

class MsgpackReader {
  private pos = 0;

  constructor(
    private readonly buf: Buffer,
    private readonly depth: number,
  ) {}

  readAll(): unknown {
    const value = this.read(this.depth);
    return this.pos === this.buf.length ? value : fail('Encoded value has trailing bytes');
  }

  private take(length: number): Buffer {
    const end = this.pos + length;
    if (end > this.buf.length) return fail('Encoded value ends early');
    const slice = this.buf.subarray(this.pos, end);
    this.pos = end;
    return slice;
  }

  private uint(size: number): number {
    return this.take(size).readUIntBE(0, size);
  }

  private read(depth: number): unknown {
    if (depth > MAX_DEPTH) return fail('Encoded value is nested too deeply');
    const tag = this.uint(1);
    if (tag <= 0x7f) return tag;
    if (tag <= 0x8f) return this.map(tag & 0x0f, depth);
    if (tag <= 0x9f) return this.array(tag & 0x0f, depth);
    if (tag <= 0xbf) return this.text(tag & 0x1f);
    if (tag >= 0xe0) return tag - 0x100;
    switch (tag) {
      case 0xc0:
        return null;
      case 0xc2:
        return false;
      case 0xc3:
        return true;
      case 0xc4:
      case 0xc5:
      case 0xc6:
        return this.bytes(this.uint(1 << (tag - 0xc4)));
      case 0xc7:
      case 0xc8:
      case 0xc9:
        return this.ext(this.uint(1 << (tag - 0xc7)), depth);
      case 0xca:
        return this.take(4).readFloatBE();
      case 0xcb:
        return this.take(8).readDoubleBE();
      case 0xcc:
      case 0xcd:
      case 0xce:
        return this.uint(1 << (tag - 0xcc));
      case 0xcf:
        return this.bigint(this.take(8).readBigUInt64BE());
      case 0xd0:
      case 0xd1:
      case 0xd2: {
        const size = 1 << (tag - 0xd0);
        return this.take(size).readIntBE(0, size);
      }
      case 0xd3:
        return this.bigint(this.take(8).readBigInt64BE());
      case 0xd4:
      case 0xd5:
      case 0xd6:
      case 0xd7:
      case 0xd8:
        return this.ext(1 << (tag - 0xd4), depth);
      case 0xd9:
      case 0xda:
      case 0xdb:
        return this.text(this.uint(1 << (tag - 0xd9)));
      case 0xdc:
      case 0xdd:
        return this.array(this.uint(tag === 0xdc ? 2 : 4), depth);
      case 0xde:
      case 0xdf:
        return this.map(this.uint(tag === 0xde ? 2 : 4), depth);
      default:
        return fail('Encoded value is not valid msgpack');
    }
  }

  private text(length: number): string {
    return this.take(length).toString('utf8');
  }

  private bytes(length: number): string {
    this.take(length);
    return `[${length} bytes]`;
  }

  /** A string when a JavaScript number would lose digits; the result has to survive JSON. */
  private bigint(value: bigint): number | string {
    const number = Number(value);
    return Number.isSafeInteger(number) ? number : value.toString();
  }

  // Lengths come from the data, so nothing is allocated up front.
  private array(length: number, depth: number): unknown[] {
    const items: unknown[] = [];
    for (let i = 0; i < length; i++) items.push(this.read(depth + 1));
    return items;
  }

  private map(length: number, depth: number): Record<string, unknown> {
    const entries: [string, unknown][] = [];
    for (let i = 0; i < length; i++) {
      const key = this.read(depth + 1);
      entries.push([typeof key === 'string' ? key : JSON.stringify(key), this.read(depth + 1)]);
    }
    return Object.fromEntries(entries);
  }

  private ext(length: number, depth: number): unknown {
    const code = this.uint(1);
    const data = this.take(length);
    if (code > LAST_OBJECT_EXT && code !== DELTA_SNAPSHOT_EXT) return `[extension type ${code}]`;
    const inner = new MsgpackReader(data, depth + 1).readAll();
    if (code === DELTA_SNAPSHOT_EXT) return inner;
    if (!Array.isArray(inner) || inner.length < 3) return fail('Malformed Python object');
    const [module, name, args] = inner;
    // The shape LangChain itself serializes messages to, which the preset already reads.
    return typeof module === 'string' && `${module}.`.startsWith(`${MESSAGE_MODULE}.`)
      ? { lc: 1, type: 'constructor', id: [...module.split('.'), name], kwargs: args }
      : args;
  }
}

function decode({ type, data }: Encoded): unknown {
  switch (type) {
    case 'null':
      return null;
    case 'msgpack':
      return new MsgpackReader(Buffer.from(data, 'base64'), 0).readAll();
    case 'json':
      return parseJson(Buffer.from(data, 'base64').toString('utf8'));
    default:
      return fail(`Value is encoded as ${type}, which cannot be shown`);
  }
}

/** The checkpoint inside a stored document, decoded when the Python saver encoded it. */
export const storedCheckpoint = (doc: Record<string, unknown>): unknown =>
  doc.v === ENVELOPE_VERSION && isEncoded(doc.checkpoint) ? decode(doc.checkpoint) : doc.checkpoint;

/** The value of a stored write, decoded when the Python saver encoded it. */
export const storedWrite = (doc: unknown): unknown =>
  isRecord(doc) &&
  doc.v === ENVELOPE_VERSION &&
  typeof doc.task_path === 'string' &&
  isEncoded(doc.value)
    ? decode(doc.value)
    : doc;
