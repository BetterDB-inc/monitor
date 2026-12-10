import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { ThresholdsLink } from './ThresholdsLink';

const { state } = vi.hoisted(() => ({ state: { canMutate: true, licensed: true } }));

vi.mock('../../hooks/useCanMutate', () => ({ useCanMutate: () => state.canMutate }));
vi.mock('../../hooks/useLicense', () => ({
  useLicense: () => ({ tier: 'pro', license: null, hasFeature: () => state.licensed }),
}));

const spike = { baseline: 1.5, stdDev: 0.4, zScore: 6.2 };

function renderLink(
  metricType: string,
  onParentClick = vi.fn(),
  shape: { baseline: number; stdDev: number; zScore: number } = spike,
) {
  render(
    <MemoryRouter>
      <div onClick={onParentClick}>
        <ThresholdsLink event={{ metricType, ...shape }} />
      </div>
    </MemoryRouter>,
  );
  return onParentClick;
}

describe('ThresholdsLink', () => {
  beforeEach(() => {
    state.canMutate = true;
    state.licensed = true;
  });

  it('links an admin to the metric thresholds', () => {
    renderLink('connections');
    expect(screen.getByRole('link', { name: 'Thresholds' })).toHaveAttribute(
      'href',
      '/settings?section=anomaly&metric=connections',
    );
  });

  it('renders nothing for a metric without configurable thresholds', () => {
    renderLink('command_p99');
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
  });

  it('links a z-score cpu_utilization anomaly to its thresholds', () => {
    renderLink('cpu_utilization');
    expect(screen.getByRole('link', { name: 'Thresholds' })).toHaveAttribute(
      'href',
      '/settings?section=anomaly&metric=cpu_utilization',
    );
  });

  it('renders nothing for the control-plane saturation event', () => {
    renderLink('cpu_utilization', vi.fn(), { baseline: 0, stdDev: 0, zScore: 0 });
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
  });

  it('renders nothing for a non-admin', () => {
    state.canMutate = false;
    renderLink('connections');
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
  });

  it('renders nothing without the licence', () => {
    state.licensed = false;
    renderLink('connections');
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
  });

  it('does not toggle the surrounding row when clicked', () => {
    const onParentClick = renderLink('connections');
    fireEvent.click(screen.getByRole('link', { name: 'Thresholds' }));
    expect(onParentClick).not.toHaveBeenCalled();
  });
});
