import { test } from 'node:test';
import assert from 'node:assert/strict';
import { httpErrorOf } from '../dist/http-error.js';

test('names the message of a Nest error before its status label', () => {
  const body = { statusCode: 404, error: 'Not Found', message: 'No placement action p9 on this cluster' };
  assert.deepEqual(httpErrorOf(404, JSON.stringify(body)), {
    message: 'No placement action p9 on this cluster',
    body,
  });
});

test('falls back to the error label, the raw text, then the status', () => {
  assert.equal(httpErrorOf(500, JSON.stringify({ error: 'Internal' })).message, 'Internal');
  assert.equal(httpErrorOf(502, 'Bad gateway').message, 'Bad gateway');
  assert.equal(httpErrorOf(503, '').message, 'Request failed with status 503');
});
