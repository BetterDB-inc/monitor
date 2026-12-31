export const ESCAPED_THREAD_MARKER = '@';

export function encodeThreadId(threadId: string): string {
  return threadId.replace(/%/g, '%25').replace(/:/g, '%3A');
}

export function threadUsesEscapedSegment(threadId: string): boolean {
  return threadId.includes(':') || threadId.includes('%');
}

export function threadIdSegment(threadId: string): string {
  if (!threadUsesEscapedSegment(threadId)) {
    return threadId;
  }
  return `${ESCAPED_THREAD_MARKER}${encodeThreadId(threadId)}`;
}

export function isCanonicalEscapedThreadSegment(segment: string): boolean {
  if (!segment.startsWith(ESCAPED_THREAD_MARKER)) {
    return false;
  }
  return segment.slice(ESCAPED_THREAD_MARKER.length).includes('%');
}

export function decodeEscapedThreadSegment(segment: string): string | null {
  if (!isCanonicalEscapedThreadSegment(segment)) {
    return segment.startsWith(ESCAPED_THREAD_MARKER) ? null : segment;
  }
  try {
    return decodeURIComponent(segment.slice(ESCAPED_THREAD_MARKER.length));
  } catch {
    return null;
  }
}

export function legacyThreadPrefix(name: string, threadId: string): string {
  return `${name}:session:${threadId}:`;
}

export function sessionPrefixForThread(name: string, threadId: string): string {
  return `${name}:session:${threadIdSegment(threadId)}:`;
}

const SESSION_MARKER = ':session:';

function nestedChildSegmentsFromEncodedKeys(
  keys: string[],
  name: string,
  parentThreadId: string,
): Set<string> {
  const children = new Set<string>();
  const parentPrefix = `${parentThreadId}:`;
  const sessionAt = `${name}${SESSION_MARKER}${ESCAPED_THREAD_MARKER}`;

  for (const key of keys) {
    const at = key.indexOf(sessionAt);
    if (at < 0) continue;
    const rest = key.slice(at + sessionAt.length);
    const colon = rest.indexOf(':');
    if (colon < 0) continue;
    const segment = `${ESCAPED_THREAD_MARKER}${rest.slice(0, colon)}`;
    const decoded = decodeEscapedThreadSegment(segment);
    if (decoded === null || !decoded.startsWith(parentPrefix)) continue;
    const remainder = decoded.slice(parentPrefix.length);
    if (remainder.length === 0) continue;
    const childEnd = remainder.indexOf(':');
    children.add(childEnd < 0 ? remainder : remainder.slice(0, childEnd));
  }
  return children;
}

function nestedChildSegmentsFromPlainReservedTails(
  keys: string[],
  name: string,
  parentThreadId: string,
): Set<string> {
  const children = new Set<string>();
  const plainPrefix = `${name}:session:${parentThreadId}:`;

  for (const key of keys) {
    if (!key.startsWith(plainPrefix)) continue;
    const tail = key.slice(plainPrefix.length);
    const colon = tail.indexOf(':');
    if (colon < 0) continue;
    const child = tail.slice(0, colon);
    const childThreadId = `${parentThreadId}:${child}`;
    if (!threadUsesEscapedSegment(childThreadId)) continue;
    const rest = tail.slice(colon + 1);
    if (
      rest.startsWith('checkpoint:') ||
      rest.startsWith('writes:') ||
      rest === '__checkpoint_latest'
    ) {
      children.add(child);
    }
  }
  return children;
}

export function nestedLegacyChildSegmentsInBatch(
  keys: string[],
  name: string,
  parentThreadId: string,
): Set<string> {
  if (threadUsesEscapedSegment(parentThreadId)) {
    return new Set();
  }
  const children = nestedChildSegmentsFromEncodedKeys(keys, name, parentThreadId);
  for (const child of nestedChildSegmentsFromPlainReservedTails(keys, name, parentThreadId)) {
    children.add(child);
  }
  return children;
}

export function isDirectLegacyFieldKey(
  key: string,
  name: string,
  threadId: string,
  nestedChildren: ReadonlySet<string>,
): boolean {
  const prefix = `${name}:session:${threadId}:`;
  if (!key.startsWith(prefix)) {
    return false;
  }
  const tail = key.slice(prefix.length);
  if (!tail.includes(':')) {
    return true;
  }
  if (tail.startsWith('checkpoint:') || tail.startsWith('writes:') || tail === '__checkpoint_latest') {
    return true;
  }
  const colon = tail.indexOf(':');
  if (colon >= 0 && nestedChildren.has(tail.slice(0, colon))) {
    return false;
  }
  return true;
}

export function keyBelongsToThread(
  key: string,
  name: string,
  threadId: string,
  nestedChildren: ReadonlySet<string>,
): boolean {
  const escapedPrefix = sessionPrefixForThread(name, threadId);
  if (key.startsWith(escapedPrefix)) {
    if (threadUsesEscapedSegment(threadId)) {
      return true;
    }
    return isDirectLegacyFieldKey(key, name, threadId, nestedChildren);
  }
  if (threadUsesEscapedSegment(threadId) && key.startsWith(legacyThreadPrefix(name, threadId))) {
    return true;
  }
  if (!threadUsesEscapedSegment(threadId) && isDirectLegacyFieldKey(key, name, threadId, nestedChildren)) {
    return true;
  }
  return false;
}

export function fieldScanPrefixes(
  name: string,
  threadId: string,
  fieldPrefix: string,
): string[] {
  const prefixes = [`${name}:session:${threadIdSegment(threadId)}:${fieldPrefix}`];
  if (threadUsesEscapedSegment(threadId)) {
    prefixes.push(`${name}:session:${threadId}:${fieldPrefix}`);
  }
  return prefixes;
}

export function fieldFromSessionKey(
  key: string,
  name: string,
  threadId: string,
  nestedChildren: ReadonlySet<string>,
): string | null {
  const escapedPrefix = sessionPrefixForThread(name, threadId);
  if (key.startsWith(escapedPrefix)) {
    return key.slice(escapedPrefix.length);
  }
  const legacyPrefix = legacyThreadPrefix(name, threadId);
  if (key.startsWith(legacyPrefix)) {
    return key.slice(legacyPrefix.length);
  }
  const plainPrefix = `${name}:session:${threadId}:`;
  if (key.startsWith(plainPrefix) && isDirectLegacyFieldKey(key, name, threadId, nestedChildren)) {
    return key.slice(plainPrefix.length);
  }
  return null;
}

export function scanPatternsForThread(
  name: string,
  threadId: string,
  escapeGlob: (value: string) => string,
): string[] {
  const escapedPattern = `${escapeGlob(name)}:session:${escapeGlob(threadIdSegment(threadId))}:*`;
  if (threadUsesEscapedSegment(threadId)) {
    return [escapedPattern, `${escapeGlob(name)}:session:${escapeGlob(threadId)}:*`];
  }
  return [escapedPattern];
}