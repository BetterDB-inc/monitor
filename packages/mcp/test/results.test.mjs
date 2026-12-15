import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  ApiHttpError,
  apiErrorResult,
  isLicenseError,
  isMissingRoute,
  jsonResult,
  licenseErrorResult,
  notFoundResult,
  readToolDataResult,
  readToolErrorResult,
} from '../dist/results.js';

const DEV_404 = { statusCode: 404, message: 'Cannot GET /api/mcp/instance/a/cve', error: 'Not Found' };
const PROD_404 = { statusCode: 404, error: 'Not Found' };

describe('notFoundResult', () => {
  it('reports an old API when Nest answers Cannot GET (dev)', () => {
    const err = new ApiHttpError(DEV_404.message, 404, DEV_404);
    const result = notFoundResult(err, 'CVE inspection', false);
    assert.equal(result.isError, undefined);
    assert.equal(
      result.content[0].text,
      'CVE inspection is unavailable: this monitor build predates this tool — update the monitor to use it.',
    );
  });

  it('reports an old API for the production catch-all body with no message', () => {
    const err = new ApiHttpError('Not Found', 404, PROD_404);
    assert.equal(isMissingRoute(err), true);
    const result = notFoundResult(err, 'KV cache monitoring');
    assert.equal(result.isError, undefined);
    assert.ok(result.content[0].text.includes('requires BetterDB Pro'));
  });

  it('reports an old API for a non-JSON 404', () => {
    const err = new ApiHttpError('Request failed with status 404', 404);
    assert.equal(notFoundResult(err, 'Fleet summary', false).isError, undefined);
  });

  it('surfaces an unknown-instance 404 verbatim as an error', () => {
    const body = { statusCode: 404, message: "Connection 'nope' not found", error: 'Not Found' };
    const err = new ApiHttpError(body.message, 404, body);
    assert.equal(isMissingRoute(err), false);
    assert.deepEqual(notFoundResult(err, 'CVE inspection', false), {
      content: [{ type: 'text', text: "Connection 'nope' not found" }],
      isError: true,
    });
  });
});

describe('apiErrorResult', () => {
  it('surfaces the server message from the response body', () => {
    const body = { statusCode: 400, message: 'time range must not exceed 744 hours', error: 'Bad Request' };
    assert.deepEqual(apiErrorResult(new ApiHttpError(body.message, 400, body)), {
      content: [{ type: 'text', text: 'time range must not exceed 744 hours' }],
      isError: true,
    });
  });

  it('falls back to the error message when the body was unparseable', () => {
    assert.deepEqual(apiErrorResult(new ApiHttpError('Request failed with status 502', 502)), {
      content: [{ type: 'text', text: 'Request failed with status 502' }],
      isError: true,
    });
  });
});

describe('readToolErrorResult', () => {
  it('routes 404s through notFoundResult and other statuses through apiErrorResult', () => {
    assert.equal(readToolErrorResult(new ApiHttpError('Not Found', 404, PROD_404), 'X', true).isError, undefined);
    assert.equal(readToolErrorResult(new ApiHttpError('boom', 500), 'X', true).isError, true);
  });

  it('rethrows anything that is not an API error', () => {
    assert.throws(() => readToolErrorResult(new TypeError('net'), 'X', true), TypeError);
  });
});

describe('license (402) handling', () => {
  const payload = {
    __licenseError: true,
    requiredTier: 'Pro',
    currentTier: 'community',
    upgradeUrl: 'https://betterdb.com/pricing',
  };

  it('recognises the license marker and nothing else', () => {
    assert.equal(isLicenseError(payload), true);
    assert.equal(isLicenseError({ __licenseError: false }), false);
    assert.equal(isLicenseError(null), false);
    assert.equal(isLicenseError('Pro'), false);
  });

  it('builds the upgrade message', () => {
    assert.equal(
      licenseErrorResult(payload),
      'This feature requires a Pro license (current tier: community). Upgrade at https://betterdb.com/pricing',
    );
    assert.equal(readToolDataResult(payload).content[0].text, licenseErrorResult(payload));
  });
});

describe('jsonResult', () => {
  it('emits compact JSON that round-trips', () => {
    const data = { sampling: { originalPoints: 8640, returnedPoints: 150 }, points: [{ t: 1, v: [1, 2] }], note: 'a\nb' };
    const text = jsonResult(data).content[0].text;
    assert.doesNotMatch(text, /\n|: |, {2}/);
    assert.deepEqual(JSON.parse(text), data);
  });
});
