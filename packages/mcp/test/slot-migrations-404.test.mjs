import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const SERVER = fileURLToPath(new URL('../dist/index.js', import.meta.url));

// A monitor that predates /mcp/instance/:id/cluster/slot-migrations.
function olderMonitor() {
  return new Promise((resolve) => {
    const server = http
      .createServer((req, res) => {
        res.setHeader('content-type', 'application/json');
        if (req.method === 'GET' && req.url === '/api/mcp/instances') {
          res.end(JSON.stringify({ instances: [{ id: 'inst-1' }] }));
          return;
        }
        res.statusCode = 404;
        res.end(
          JSON.stringify({
            statusCode: 404,
            message: `Cannot ${req.method} ${req.url}`,
            error: 'Not Found',
          }),
        );
      })
      .listen(0, '127.0.0.1', () => resolve(server));
  });
}

async function callSlotMigrations(port, instanceId) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER],
    env: {
      PATH: process.env.PATH ?? '',
      BETTERDB_URL: `http://127.0.0.1:${port}`,
      BETTERDB_MCP_TELEMETRY: 'false',
    },
  });
  const client = new Client({ name: 'slot-migrations-404-test', version: '0.0.0' });
  await client.connect(transport);
  try {
    return await client.callTool({ name: 'get_slot_migrations', arguments: { instanceId } });
  } finally {
    await client.close();
  }
}

test('get_slot_migrations on a monitor without the route asks to update the monitor', async () => {
  const server = await olderMonitor();
  try {
    const result = await callSlotMigrations(server.address().port, 'inst-1');
    const text = result.content[0].text;
    assert.match(text, /update the monitor/);
    assert.doesNotMatch(text, /Pro/);
    assert.doesNotMatch(text, /not found/);
    assert.notEqual(result.isError, true);
  } finally {
    server.close();
  }
});

test('get_slot_migrations on an unknown instance says it was not found, as an error', async () => {
  const server = await olderMonitor();
  try {
    const result = await callSlotMigrations(server.address().port, 'ghost');
    assert.match(result.content[0].text, /Instance 'ghost' not found/);
    assert.equal(result.isError, true);
  } finally {
    server.close();
  }
});
