import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { CommandLogTable } from './CommandLogTable';
import { SlowLogTable } from './SlowLogTable';

const NO_ENTRIES = { slow: [], 'large-request': [], 'large-reply': [] };
const HINT = "The server's log is empty right now. Entries stored earlier are under Worst offenders, or pick a time range.";

describe('empty log tables', () => {
  it('keeps the default text when no message is given', () => {
    render(<CommandLogTable entries={NO_ENTRIES} />);
    expect(screen.getByText('No command log entries')).toBeTruthy();
  });

  it('shows the given message for an empty command log', () => {
    render(<CommandLogTable entries={NO_ENTRIES} emptyMessage={HINT} />);
    expect(screen.getByText(HINT)).toBeTruthy();
    expect(screen.queryByText('No command log entries')).toBeNull();
  });

  it('shows the given message for an empty slow log', () => {
    render(<SlowLogTable entries={[]} emptyMessage={HINT} />);
    expect(screen.getByText(HINT)).toBeTruthy();
    expect(screen.queryByText('No slow log entries')).toBeNull();
  });

  it('shows entries, not the message, when the log has them', () => {
    render(
      <SlowLogTable
        entries={[{ id: 1, timestamp: 1_796_978_743, duration: 13_730, command: ['SORT', 'biglist'], clientAddress: '10.0.0.1:1', clientName: '' }]}
        emptyMessage={HINT}
      />,
    );
    expect(screen.getByText('13.73ms')).toBeTruthy();
    expect(screen.queryByText(HINT)).toBeNull();
  });
});
