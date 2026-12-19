// Edits one directive in an operator's extraConfig: a multiline string of raw valkey.conf
// lines. Every other byte is kept as it is, so comments, order, blank lines, line endings and
// unrelated directives survive the edit. An edit that could be read two ways is refused.

export type ExtraConfigEdit =
  | {
      ok: true;
      text: string;
      change: 'added' | 'changed' | 'unchanged';
      // 1-based line the directive is on after the edit.
      line: number;
      // The value the last line setting the directive gave before; null when none did.
      previous: string | null;
      diff: string;
    }
  | { ok: false; reason: string };

// A value is one bare word of these characters. Nothing that valkey.conf reads as a quote, a
// comment, an escape or a line break can get through, so no value adds a second directive.
const SAFE_VALUE = /^[A-Za-z0-9._:+-]{1,64}$/;
const DIRECTIVE = /^[a-z0-9][a-z0-9-]{0,63}$/;

export function unsafeValueReason(value: string): string | null {
  if (!SAFE_VALUE.test(value)) {
    return 'The value must be one word of letters, digits and . _ : + - (at most 64 characters).';
  }
  return null;
}

interface ParsedLine {
  index: number;
  name: string;
  // The value as valkey.conf reads it; null when the line is not one word or one quoted string.
  value: string | null;
  quote: '' | '"' | "'";
  // Everything before the value: indentation, the directive as written and the gap after it.
  head: string;
  // Whitespace after the value, kept on edit.
  tail: string;
  cr: boolean;
}

function parseLine(raw: string, index: number): ParsedLine | null {
  const cr = raw.endsWith('\r');
  const line = cr ? raw.slice(0, -1) : raw;
  // Scanned rather than matched with one expression, which backtracks on long runs of spaces.
  let at = 0;
  while (at < line.length && /\s/.test(line[at])) at += 1;
  const wordStart = at;
  while (at < line.length && !/\s/.test(line[at])) at += 1;
  const word = line.slice(wordStart, at);
  if (word === '' || word.startsWith('#')) return null;
  const gapStart = at;
  while (at < line.length && /\s/.test(line[at])) at += 1;
  const indent = line.slice(0, wordStart);
  const gap = line.slice(gapStart, at);
  const rest = line.slice(at).trimEnd();
  const tail = line.slice(at + rest.length);
  const head = indent + word + gap;
  const parsed = { index, name: word.toLowerCase(), head, tail, cr };
  // The forms the operator applies live (hyperspike internal/resources/liveconfig.go liveLine).
  if (rest.length >= 2 && (rest[0] === '"' || rest[0] === "'") && rest.endsWith(rest[0])) {
    const inner = rest.slice(1, -1);
    if (/["'\\]/.test(inner)) return { ...parsed, value: null, quote: '' };
    return { ...parsed, value: inner, quote: rest[0] as '"' | "'" };
  }
  if (rest !== '' && !/\s/.test(rest) && !/["'\\]/.test(rest)) {
    return { ...parsed, value: rest, quote: '' };
  }
  return { ...parsed, value: null, quote: '' };
}

// Sets directive to value. aliases are other names the server knows the same setting by; a
// line using one of them is refused, since the result would depend on which line comes last.
export function setExtraConfigDirective(
  text: string,
  directive: string,
  value: string,
  aliases: readonly string[] = [],
): ExtraConfigEdit {
  const name = directive.toLowerCase();
  if (!DIRECTIVE.test(name)) return { ok: false, reason: `${directive} is not a directive name.` };
  const unsafe = unsafeValueReason(value);
  if (unsafe) return { ok: false, reason: unsafe };
  if (text.includes('\0')) return { ok: false, reason: 'extraConfig contains a NUL byte.' };
  const others = new Set(aliases.map((alias) => alias.toLowerCase()).filter((a) => a !== name));

  const lines = text.split('\n');
  const matches: ParsedLine[] = [];
  for (const [index, raw] of lines.entries()) {
    const parsed = parseLine(raw, index);
    if (!parsed) continue;
    if (others.has(parsed.name)) {
      return {
        ok: false,
        reason: `Line ${index + 1} sets ${parsed.name}, another name for ${name}. Edit extraConfig by hand.`,
      };
    }
    if (parsed.name !== name) continue;
    if (parsed.value === null) {
      return {
        ok: false,
        reason: `Line ${index + 1} sets ${name} in a form the operator does not apply live. Edit extraConfig by hand.`,
      };
    }
    matches.push(parsed);
  }

  const last = matches[matches.length - 1];
  if (last) {
    if (last.value === value) {
      return {
        ok: true,
        text,
        change: 'unchanged',
        line: last.index + 1,
        previous: last.value,
        diff: '',
      };
    }
    const next = [...lines];
    next[last.index] =
      last.head + last.quote + value + last.quote + last.tail + (last.cr ? '\r' : '');
    const edited = next.join('\n');
    return {
      ok: true,
      text: edited,
      change: 'changed',
      line: last.index + 1,
      previous: last.value,
      diff: lineDiff(text, edited),
    };
  }

  // Appended as the last line, with the file's own line ending.
  const crlf = text.includes('\r\n');
  const eol = crlf ? '\r\n' : '\n';
  const added = `${name} ${value}${eol}`;
  let edited: string;
  if (text === '') edited = added;
  else if (text.endsWith('\n')) edited = text + added;
  // A last line without its ending gets only the newline: a CR added to it would change that
  // line as the operator reads it, and a changed line it does not apply live restarts every pod.
  else edited = text + '\n' + added;
  const line = edited.split('\n').length - 1;
  return {
    ok: true,
    text: edited,
    change: 'added',
    line,
    previous: null,
    diff: lineDiff(text, edited),
  };
}

// The value the last line setting directive gives, as the operator reads it; null when none.
export function extraConfigValue(text: string, directive: string): string | null {
  const name = directive.toLowerCase();
  let found: string | null = null;
  for (const [index, raw] of text.split('\n').entries()) {
    const parsed = parseLine(raw, index);
    if (parsed?.name === name && parsed.value !== null) found = parsed.value;
  }
  return found;
}

// A unified diff of one hunk, with a line of context on each side. Line endings are not shown.
export function lineDiff(before: string, after: string): string {
  if (before === after) return '';
  // The empty piece after a final newline is not a line.
  const linesOf = (text: string) => {
    const lines = text.split('\n');
    if (lines[lines.length - 1] === '') lines.pop();
    return lines;
  };
  const a = linesOf(before);
  const b = linesOf(after);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA -= 1;
    endB -= 1;
  }
  const show = (line: string) => line.replace(/\r$/, '');
  const from = Math.max(0, start - 1);
  const after1 = endA < a.length ? 1 : 0;
  const countA = endA - from + after1;
  const countB = endB - from + after1;
  // An empty side starts at line 0, as unified diffs write it.
  const out = [
    `@@ -${countA === 0 ? 0 : from + 1},${countA} +${countB === 0 ? 0 : from + 1},${countB} @@`,
  ];
  for (let i = from; i < start; i += 1) out.push(` ${show(a[i])}`);
  for (let i = start; i < endA; i += 1) out.push(`-${show(a[i])}`);
  for (let i = start; i < endB; i += 1) out.push(`+${show(b[i])}`);
  if (after1) out.push(` ${show(a[endA])}`);
  return out.join('\n');
}
