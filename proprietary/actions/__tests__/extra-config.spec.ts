import {
  extraConfigValue,
  lineDiff,
  setExtraConfigDirective,
  unsafeValueReason,
} from '../operators/extra-config';
import removal from './fixtures/hyperspike/v054-after-removal.json';
import aliasInConfig from './fixtures/hyperspike/v054-alias-in-extraconfig.json';

const D = 'slowlog-max-len';

function edited(text: string, directive = D, value = '256', aliases: string[] = []) {
  const edit = setExtraConfigDirective(text, directive, value, aliases);
  if (!edit.ok) throw new Error(edit.reason);
  return edit;
}

describe('setExtraConfigDirective', () => {
  it('adds the first line to an empty extraConfig', () => {
    const edit = edited('');
    expect(edit.text).toBe('slowlog-max-len 256\n');
    expect(edit.change).toBe('added');
    expect(edit.previous).toBeNull();
    expect(edit.line).toBe(1);
  });

  it('appends after the last line and keeps everything before it byte for byte', () => {
    const text = '# tuned by ops\nmaxmemory 2gb\n\n   io-threads 4  \n';
    const edit = edited(text);
    expect(edit.text).toBe(`${text}slowlog-max-len 256\n`);
    expect(edit.text.startsWith(text)).toBe(true);
    expect(edit.line).toBe(5);
  });

  it('adds a newline first when the last line has none', () => {
    expect(edited('maxmemory 2gb').text).toBe('maxmemory 2gb\nslowlog-max-len 256\n');
  });

  it('keeps CRLF line endings', () => {
    expect(edited('maxmemory 2gb\r\n').text).toBe('maxmemory 2gb\r\nslowlog-max-len 256\r\n');
    expect(edited('a 1\r\nslowlog-max-len 128\r\nb 2\r\n').text).toBe(
      'a 1\r\nslowlog-max-len 256\r\nb 2\r\n',
    );
  });

  it('changes the value in place and keeps indentation, case, spacing and trailing space', () => {
    const text = '# keep\n  SlowLog-Max-Len\t128   \nhz 20\n';
    const edit = edited(text);
    expect(edit.text).toBe('# keep\n  SlowLog-Max-Len\t256   \nhz 20\n');
    expect(edit.change).toBe('changed');
    expect(edit.previous).toBe('128');
    expect(edit.line).toBe(2);
  });

  it('keeps the quote style of a quoted value', () => {
    expect(edited('slowlog-max-len "128"\n').text).toBe('slowlog-max-len "256"\n');
    expect(edited("slowlog-max-len '128'\n").text).toBe("slowlog-max-len '256'\n");
  });

  it('edits only the last of duplicate lines, which is the one that wins', () => {
    const text = 'slowlog-max-len 64\nhz 20\nslowlog-max-len 128\n';
    const edit = edited(text);
    expect(edit.text).toBe('slowlog-max-len 64\nhz 20\nslowlog-max-len 256\n');
    expect(edit.previous).toBe('128');
    expect(extraConfigValue(edit.text, D)).toBe('256');
  });

  it('reports no change when the line already has the value', () => {
    const edit = edited('slowlog-max-len 256\n');
    expect(edit.change).toBe('unchanged');
    expect(edit.diff).toBe('');
  });

  it('ignores commented-out lines', () => {
    const edit = edited('# slowlog-max-len 999\n');
    expect(edit.text).toBe('# slowlog-max-len 999\nslowlog-max-len 256\n');
    expect(edit.change).toBe('added');
  });

  it('does not match a directive that only starts with the same name', () => {
    expect(edited('slowlog-max-len-extra 1\n').change).toBe('added');
  });

  it.each([
    ['an alias of the directive', 'commandlog-slow-execution-max-len 300\n'],
    ['an alias in another case', 'CommandLog-Slow-Execution-Max-Len 300\n'],
  ])('refuses when a line sets %s', (_, text) => {
    const edit = setExtraConfigDirective(text, D, '256', ['commandlog-slow-execution-max-len']);
    expect(edit).toEqual({ ok: false, reason: expect.stringContaining('another name') });
  });

  it.each([
    ['two values', 'slowlog-max-len 128 256\n'],
    ['a trailing comment', 'slowlog-max-len 128 # tuned\n'],
    ['an escaped quote', 'slowlog-max-len "12\\"8"\n'],
    ['an unclosed quote', 'slowlog-max-len "128\n'],
    ['no value', 'slowlog-max-len\n'],
  ])('refuses a line with %s, which the operator does not apply live', (_, text) => {
    const edit = setExtraConfigDirective(text, D, '256');
    expect(edit).toEqual({ ok: false, reason: expect.stringContaining('not apply live') });
  });

  it.each([
    ['a newline', '256\nmaxmemory 1'],
    ['a carriage return', '256\rmaxmemory 1'],
    ['a space', '256 maxmemory'],
    ['a tab', '256\t1'],
    ['a double quote', '"256'],
    ['a single quote', "'"],
    ['a backslash', '25\\6'],
    ['a comment mark', '#256'],
    ['a NUL byte', '256\0'],
    ['nothing', ''],
    ['unicode line separator', '256 x'],
    ['too many characters', '9'.repeat(65)],
  ])('refuses a value with %s, so it can never add a second directive', (_, value) => {
    const edit = setExtraConfigDirective('hz 20\n', D, value);
    expect(edit.ok).toBe(false);
  });

  it('accepts negative and dotted values', () => {
    expect(edited('', 'list-max-listpack-size', '-2').text).toBe('list-max-listpack-size -2\n');
    expect(unsafeValueReason('0.5')).toBeNull();
  });

  it('refuses a directive name that is not one', () => {
    expect(setExtraConfigDirective('', 'slowlog max', '1').ok).toBe(false);
    expect(setExtraConfigDirective('', 'x\ny', '1').ok).toBe(false);
  });

  it('refuses extraConfig that contains a NUL byte', () => {
    expect(setExtraConfigDirective('hz 20\0\n', D, '1').ok).toBe(false);
  });

  it('edits the extraConfig of the Phase 1 CRs', () => {
    const fromRemoval = removal.spec.extraConfig;
    expect(edited(fromRemoval).text).toBe(`${fromRemoval}slowlog-max-len 256\n`);
    const withAlias = aliasInConfig.spec.extraConfig;
    expect(
      setExtraConfigDirective(withAlias, D, '256', ['commandlog-slow-execution-max-len']).ok,
    ).toBe(false);
  });
});

describe('setExtraConfigDirective on awkward text', () => {
  it('keeps the last line of a CRLF file as it is when it has no line ending', () => {
    const edit = setExtraConfigDirective(
      'tcp-backlog 1024\r\nmaxmemory-policy allkeys-lru',
      'slowlog-max-len',
      '256',
    );
    expect(edit.ok && edit.text).toBe(
      'tcp-backlog 1024\r\nmaxmemory-policy allkeys-lru\nslowlog-max-len 256\r\n',
    );
  });

  it('reads a long line with a CR in it quickly', () => {
    const line = `hz${' '.repeat(5000)}\r${' '.repeat(5000)}x`;
    const started = Date.now();
    setExtraConfigDirective(`${line}\n`, 'slowlog-max-len', '256');
    expect(Date.now() - started).toBeLessThan(200);
  });
});

describe('lineDiff', () => {
  it('shows an added line with the line before it', () => {
    expect(lineDiff('hz 20\n', 'hz 20\nslowlog-max-len 256\n')).toBe(
      '@@ -1,1 +1,2 @@\n hz 20\n+slowlog-max-len 256',
    );
  });

  it('shows a changed line with context on both sides', () => {
    expect(lineDiff('a 1\nb 2\nc 3\n', 'a 1\nb 9\nc 3\n')).toBe(
      '@@ -1,3 +1,3 @@\n a 1\n-b 2\n+b 9\n c 3',
    );
  });

  it('shows no empty line for the newline added after a last line without one', () => {
    expect(lineDiff('hz 20', 'hz 20\nslowlog-max-len 256\n')).toBe(
      '@@ -1,1 +1,2 @@\n hz 20\n+slowlog-max-len 256',
    );
  });

  it('shows the first line of an empty file', () => {
    expect(lineDiff('', 'hz 20\n')).toBe('@@ -1,0 +1,1 @@\n+hz 20');
  });
});
