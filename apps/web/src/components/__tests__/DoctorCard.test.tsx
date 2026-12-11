import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { DoctorCard } from '../DoctorCard';

describe('DoctorCard', () => {
  it('says no issues when the report is empty', () => {
    render(<DoctorCard title="Latency Doctor" report="" isLoading={false} />);
    expect(screen.getByText('No issues detected')).toBeTruthy();
  });

  it('shows the error instead of "No issues detected" when the request failed', () => {
    render(
      <DoctorCard title="Latency Doctor" report={undefined} isLoading={false} error={new Error('ERR unknown command')} />,
    );
    expect(screen.queryByText('No issues detected')).toBeNull();
    expect(screen.getByText("Couldn't get a report: ERR unknown command")).toBeTruthy();
  });
});
