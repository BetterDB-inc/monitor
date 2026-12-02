#!/usr/bin/env node

import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const workflowDir = join(repoRoot, '.github/workflows');

const TRIGGER = /(?<![\w-])(["']?)pull_request\1\s*:/g;
const FILTER = /(?<![\w-])(["']?)branches(-ignore)?\1\s*:/;

function withoutComment(line) {
  let quote = null;
  for (let at = 0; at < line.length; at++) {
    const char = line[at];
    if (quote === '"' && char === '\\') at++;
    else if (quote && char === quote) quote = null;
    else if (!quote && (char === '"' || char === "'")) quote = char;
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
    } else if (char === '"' || char === "'") {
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

function branchFilters(file) {
  const text = withoutComments(readFileSync(join(workflowDir, file), 'utf8'));
  const lines = text.split('\n');
  const found = [];
  for (const match of text.matchAll(TRIGGER)) {
    const start = match.index;
    const lineIndex = text.slice(0, start).split('\n').length - 1;
    const lineStart = text.lastIndexOf('\n', start - 1) + 1;
    const afterColon = start + match[0].length;
    const lineEnd = text.indexOf('\n', afterColon);
    const rest = text.slice(afterColon, lineEnd === -1 ? text.length : lineEnd).trim();
    const value = rest.startsWith('{')
      ? flowValue(text, text.indexOf('{', afterColon))
      : rest === ''
        ? blockValue(lines, lineIndex, start - lineStart)
        : rest;
    if (FILTER.test(value)) found.push(lineIndex + 1);
  }
  return found;
}

const problems = readdirSync(workflowDir)
  .filter((file) => /\.ya?ml$/.test(file))
  .flatMap((file) =>
    branchFilters(file).map(
      (line) =>
        `.github/workflows/${file}:${line}: pull_request is limited to some base branches, so stacked PRs skip this workflow`,
    ),
  );

if (problems.length > 0) {
  for (const problem of problems) console.error(problem);
  process.exit(1);
}
console.log('No pull_request trigger is limited to some base branches');
