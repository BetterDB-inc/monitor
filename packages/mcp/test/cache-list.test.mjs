import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const SERVER = fileURLToPath(new URL('../dist/index.js', import.meta.url));

// A monitor whose cluster has a primary down: one cache's heartbeat and
// another's stats are on it.
function monitorWithOneShardDown() {
  return new Promise((resolve) => {
    const server = http
      .createServer((req, res) => {
        res.setHeader('content-type', 'application/json');
        if (req.method === 'GET' && req.url === '/api/mcp/instances') {
          res.end(JSON.stringify({ instances: [{ id: 'inst-1' }] }));
          return;
        }
        if (req.method === 'GET' && req.url === '/api/mcp/instance/inst-1/caches') {
          res.end(
            JSON.stringify({
              caches: [
                { name: 'faq', type: 'semantic_cache', prefix: 'faq', hit_rate: 0.7, total_ops: 10, status: 'unknown' },
                { name: 'support', type: 'agent_cache', prefix: 'support', status: 'live', stats_unread: 'connect ECONNREFUSED' },
                { name: 'fresh', type: 'agent_cache', prefix: 'fresh', hit_rate: 0, total_ops: 0, status: 'stale' },
              ],
            }),
          );
          return;
        }
        res.statusCode = 404;
        res.end(JSON.stringify({ statusCode: 404, message: `Cannot ${req.method} ${req.url}` }));
      })
      .listen(0, '127.0.0.1', () => resolve(server));
  });
}

test('cache_list shows an unreadable heartbeat as unknown, and unreadable stats with the reason', async () => {
  const server = await monitorWithOneShardDown();
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER],
    env: {
      PATH: process.env.PATH ?? '',
      BETTERDB_URL: `http://127.0.0.1:${server.address().port}`,
      BETTERDB_MCP_TELEMETRY: 'false',
    },
  });
  const client = new Client({ name: 'cache-list-test', version: '0.0.0' });
  try {
    // Inside the try: a server that fails to start must fail the test, not
    // leave the fake monitor open and the test hanging.
    await client.connect(transport);
    const result = await client.callTool({ name: 'cache_list', arguments: { instanceId: 'inst-1' } });
    assert.equal(
      result.content[0].text,
      [
        'faq (semantic_cache, unknown) — hit rate 70.0%, ops 10',
        'support (agent_cache, live) — stats could not be read (connect ECONNREFUSED)',
        // No traffic yet is a 0% hit rate, not stats that could not be read.
        'fresh (agent_cache, stale) — hit rate 0.0%, ops 0',
      ].join('\n'),
    );
    assert.notEqual(result.isError, true);
  } finally {
    await client.close().catch(() => undefined);
    server.close();
  }
});
