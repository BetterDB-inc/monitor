#!/usr/bin/env node

import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const workflowDir = join(repoRoot, '.github/workflows');

const TRIGGER = /(?<![\w-])(["']?)pull_request\1\s*:/g;
const FILTER = /(?<![\w-])(["']?)branches(-ignore)?\1\s*:/g;
const NODE_PROPERTY = /^(?:&\S+|!\S*)(?:\s+|$)/;
const unquote = (item) => item.trim().replace(/^(["'])(.*)\1$/, '$2');

function opensQuote(text, at) {
  if (text[at] !== '"' && text[at] !== "'") return false;
  let before = at - 1;
  while (before >= 0 && (text[before] === ' ' || text[before] === '\t')) before--;
  return before < 0 || '\n[{,:-?'.includes(text[before]);
}

function withoutComment(line) {
  let quote = null;
  for (let at = 0; at < line.length; at++) {
    const char = line[at];
    if (quote === '"' && char === '\\') at++;
    else if (quote && char === quote) quote = null;
    else if (!quote && opensQuote(line, at)) quote = char;
    else if (!quote && char === '#' && (at === 0 || /\s/.test(line[at - 1]))) return line.slice(0, at);
  }
  return line;
}

const withoutComments = (text) => text.split('\n').map(withoutComment).join('\n');

function flowValue(text, open) {
  let depth = 0;
  let quote = null;
  for (let at = open; at < text.length; at++) {
    const char = text[at];
    if (quote === '"' && char === '\\') {
      at++;
    } else if (quote) {
      if (char === quote && quote === "'" && text[at + 1] === "'") at++;
      else if (char === quote) quote = null;
    } else if (opensQuote(text, at)) {
      quote = char;
    } else if (char === '{') {
      depth++;
    } else if (char === '}' && --depth === 0) {
      return text.slice(open, at + 1);
    }
  }
  return text.slice(open);
}

function blockValue(lines, lineIndex, column) {
  const body = [];
  for (let next = lineIndex + 1; next < lines.length; next++) {
    const line = lines[next];
    if (line.trim() === '') continue;
    if (line.length - line.trimStart().length <= column) break;
    body.push(line);
  }
  return body.join('\n');
}

function stripProperties(value) {
  let rest = value;
  while (NODE_PROPERTY.test(rest)) rest = rest.replace(NODE_PROPERTY, '');
  return rest;
}

function listItems(value, from) {
  const [first, ...more] = value.slice(from).split('\n');
  const inline = stripProperties(first.trim());
  if (inline.startsWith('[')) {
    return inline.slice(1, inline.indexOf(']')).split(',').map(unquote).filter(Boolean);
  }
  if (inline !== '') return [unquote(inline.split(/[,}]/)[0])];
  const items = [];
  for (const line of more) {
    if (line.trim() === '') continue;
    if (!line.trim().startsWith('-')) break;
    items.push(unquote(line.trim().slice(1)));
  }
  return items;
}

function triggerValue(text, lines, start, matchLength) {
  const lineIndex = text.slice(0, start).split('\n').length - 1;
  const lineStart = text.lastIndexOf('\n', start - 1) + 1;
  const afterColon = start + matchLength;
  const lineEnd = text.indexOf('\n', afterColon);
  const rest = stripProperties(text.slice(afterColon, lineEnd === -1 ? text.length : lineEnd).trim());
  if (rest.startsWith('{')) return { lineIndex, value: flowValue(text, text.indexOf('{', afterColon)) };
  if (rest === '') return { lineIndex, value: blockValue(lines, lineIndex, start - lineStart) };
  return { lineIndex, value: '' };
}

function branchFilters(file) {
  const text = withoutComments(readFileSync(join(workflowDir, file), 'utf8'));
  const lines = text.split('\n');
  const found = [];
  for (const match of text.matchAll(TRIGGER)) {
    const { lineIndex, value } = triggerValue(text, lines, match.index, match[0].length);
    for (const filter of value.matchAll(FILTER)) {
      if (filter[2]) {
        found.push({ line: lineIndex + 1, problem: 'pull_request skips PRs into some base branches' });
        continue;
      }
      const items = listItems(value, filter.index + filter[0].length);
      if (items.includes('**') && !items.some((item) => item.startsWith('!'))) continue;
      found.push({ line: lineIndex + 1, problem: 'pull_request is limited to some base branches' });
    }
  }
  return found;
}

const problems = readdirSync(workflowDir)
  .filter((file) => /\.ya?ml$/.test(file))
  .flatMap((file) =>
    branchFilters(file).map(
      ({ line, problem }) => `.github/workflows/${file}:${line}: ${problem}, so stacked PRs can skip this workflow`,
    ),
  );

if (problems.length > 0) {
  for (const problem of problems) console.error(problem);
  process.exit(1);
}
console.log('No pull_request trigger is limited to some base branches');
