import type { StoredBulkDeleteAudit } from '@app/common/interfaces/storage-port.interface';
import { bulkDeleteOutcomeOf } from '../sources/bulk-delete-outcome.mapper';

const NOW = Date.UTC(2026, 11, 1, 12, 0);

function audit(overrides: Partial<StoredBulkDeleteAudit> = {}): StoredBulkDeleteAudit {
  return {
    id: 'b1',
    connectionId: 'c1',
    timestamp: NOW - 60_000,
    completedAt: NOW - 30_000,
    status: 'completed',
    match: 'session:*',
    type: null,
    scope: 'cluster',
    matched: 12_000,
    deleted: 11_500,
    batches: 12,
    nodes: 3,
    truncated: false,
    skippedNodes: [],
    error: null,
    sourceHost: null,
    sourcePort: null,
    ...overrides,
  };
}

describe('bulkDeleteOutcomeOf', () => {
  it('maps every field of a completed run', () => {
    expect(bulkDeleteOutcomeOf(audit())).toEqual({
      id: 'bulk_delete:b1',
      source: 'bulk_delete',
      sourceId: 'b1',
      connectionId: 'c1',
      kind: 'bulk_delete',
      title: 'Deleted keys matching session:*',
      detail: 'Deleted 11,500 of 12,000 matched keys.',
      trigger: 'manual',
      actor: null,
      startedAt: NOW - 60_000,
      endedAt: NOW - 30_000,
      verifiedAt: null,
      verdict: 'not_measured',
      metric: {
        label: 'Keys deleted',
        unit: 'keys',
        before: 12_000,
        projected: null,
        measured: 11_500,
        lowerIsBetter: false,
      },
      revertedBySourceId: null,
      link: '/bulk-delete',
    });
  });

  it('is pending while it runs', () => {
    expect(bulkDeleteOutcomeOf(audit({ status: 'running', completedAt: null }))).toMatchObject({
      verdict: 'pending',
      endedAt: null,
    });
  });

  it('fails a failed run with its error', () => {
    expect(bulkDeleteOutcomeOf(audit({ status: 'failed', error: 'Node down' }))).toMatchObject({
      verdict: 'failed',
      detail: 'Node down',
    });
  });

  it('fails a cancelled run and says how many keys went', () => {
    expect(bulkDeleteOutcomeOf(audit({ status: 'cancelled', deleted: 1_234 }))).toMatchObject({
      verdict: 'failed',
      detail: 'Cancelled after deleting 1,234 keys.',
    });
  });

  it('names skipped nodes in the detail', () => {
    expect(bulkDeleteOutcomeOf(audit({ skippedNodes: ['n1', 'n2'] })).detail).toBe(
      'Deleted 11,500 of 12,000 matched keys. Skipped 2 unreachable node(s).',
    );
  });

  it('truncates a long match to 80 characters', () => {
    const match = 'k'.repeat(120);
    expect(bulkDeleteOutcomeOf(audit({ match })).title).toBe(
      `Deleted keys matching ${'k'.repeat(80)}…`,
    );
  });

  it('keeps a match of exactly 80 characters', () => {
    const match = 'k'.repeat(80);
    expect(bulkDeleteOutcomeOf(audit({ match })).title).toBe(`Deleted keys matching ${match}`);
  });
});
