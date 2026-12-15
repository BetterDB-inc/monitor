import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ hasAclLog: true }));

vi.mock('../hooks/useConnection', () => ({
  useConnection: () => ({
    currentConnection: { id: 'conn-1', capabilities: { dbType: 'valkey', version: '9.1.0', isProxy: true } },
  }),
}));

vi.mock('../hooks/useCapabilities', () => ({
  useCapabilities: () => ({ hasAclLog: state.hasAclLog }),
}));

vi.mock('../api/metrics', () => ({
  metricsApi: {
    getAuditStats: () => ({ entriesByUser: {}, entriesByReason: {}, totalEntries: 0, uniqueUsers: 0 }),
    getAuditEntries: () => [],
    getAuditFailedAuth: () => [],
  },
}));

vi.mock('../hooks/usePolling', () => ({
  usePolling: ({ fetcher }: { fetcher: () => unknown }) => ({ data: fetcher(), loading: false }),
}));

import { AuditTrail } from './AuditTrail';

const PROXY_TEXT = /valkey-proxy doesn't answer ACL LOG/;

describe('AuditTrail through valkey-proxy', () => {
  beforeEach(() => {
    state.hasAclLog = true;
  });

  it('says why in the unavailable message once ACL LOG has failed', () => {
    state.hasAclLog = false;
    render(
      <MemoryRouter>
        <AuditTrail />
      </MemoryRouter>,
    );
    expect(screen.getByText('Audit Trail Unavailable')).toBeTruthy();
    expect(screen.getAllByText(PROXY_TEXT)).toHaveLength(1);
    expect(screen.queryByText(/managed services/)).toBeNull();
  });

  it('says why above the page before ACL LOG has failed', () => {
    render(
      <MemoryRouter>
        <AuditTrail />
      </MemoryRouter>,
    );
    expect(screen.queryByText('Audit Trail Unavailable')).toBeNull();
    expect(screen.getAllByText(PROXY_TEXT)).toHaveLength(1);
  });
});
