import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { useState } from 'react';
import { render, screen, fireEvent, within } from '@testing-library/react';
import type { Connection } from '../../hooks/useConnection';
import { ConnectionSwitcher } from './ConnectionSwitcher';
import { ConnectionSwitcherOpenContext } from './switcher-open-context';

function connection(over: Partial<Connection> & { id: string }): Connection {
  return {
    name: `conn-${over.id}`,
    host: 'localhost',
    port: 6379,
    isConnected: true,
    ...over,
  } as Connection;
}

const CONNECTIONS: Connection[] = [
  connection({ id: 'a', name: 'production-eu', host: '10.0.0.1', port: 6379 }),
  connection({ id: 'b', name: 'staging', host: '10.0.0.2', port: 6380, isConnected: false }),
  connection({ id: 'c', name: 'local-dev', host: 'localhost', port: 6381 }),
];

const onSelect = vi.fn();

function open(connections: Connection[] = CONNECTIONS, current = CONNECTIONS[0]) {
  render(<ConnectionSwitcher connections={connections} current={current} onSelect={onSelect} />);
  fireEvent.click(screen.getByRole('combobox'));
}

function optionNames(): string[] {
  return screen.getAllByRole('option').map((el) => el.textContent ?? '');
}

describe('ConnectionSwitcher', () => {
  const originalScrollIntoView = Element.prototype.scrollIntoView;

  beforeEach(() => {
    onSelect.mockClear();
  });

  afterEach(() => {
    // Restored rather than left installed: this is a prototype method, so a
    // stub leaks into every later test sharing the worker.
    Element.prototype.scrollIntoView = originalScrollIntoView;
  });

  it('opens when a shortcut requests it through the shared context', () => {
    function Harness() {
      const [open, setOpen] = useState(false);
      return (
        <ConnectionSwitcherOpenContext.Provider value={{ open, setOpen }}>
          <button onClick={() => setOpen(true)}>request</button>
          <ConnectionSwitcher
            connections={CONNECTIONS}
            current={CONNECTIONS[0]}
            onSelect={onSelect}
          />
        </ConnectionSwitcherOpenContext.Provider>
      );
    }

    render(<Harness />);
    expect(screen.queryByRole('option')).toBeNull();

    fireEvent.click(screen.getByText('request'));

    expect(optionNames()).toHaveLength(3);
  });

  it('honours a request that was made before it mounted', () => {
    // Mod+K has to reveal the sidebar first, and on mobile that sidebar is a
    // Sheet whose contents do not exist while closed — so the request always
    // predates this component. Holding it above the switcher is what stops the
    // shortcut being a no-op there.
    render(
      <ConnectionSwitcherOpenContext.Provider value={{ open: true, setOpen: () => {} }}>
        <ConnectionSwitcher
          connections={CONNECTIONS}
          current={CONNECTIONS[0]}
          onSelect={onSelect}
        />
      </ConnectionSwitcherOpenContext.Provider>,
    );

    expect(optionNames()).toHaveLength(3);
  });

  it('shows the current connection on the trigger without opening', () => {
    render(
      <ConnectionSwitcher connections={CONNECTIONS} current={CONNECTIONS[0]} onSelect={onSelect} />,
    );

    expect(screen.getByRole('combobox')).toHaveTextContent('production-eu');
    expect(screen.queryByRole('option')).toBeNull();
  });

  it('lists every connection when opened', () => {
    open();

    expect(optionNames()).toHaveLength(3);
  });

  it('filters by name', () => {
    open();

    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'stag' } });

    expect(optionNames().join()).toContain('staging');
    expect(optionNames()).toHaveLength(1);
  });

  it('filters by host and port, not just name', () => {
    // An operator who remembers the port but not the label is the case a
    // scrolling dropdown handles worst.
    open();

    fireEvent.change(screen.getByRole('searchbox'), { target: { value: '6381' } });

    expect(optionNames().join()).toContain('local-dev');
    expect(optionNames()).toHaveLength(1);
  });

  it('matches case-insensitively', () => {
    open();

    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'PRODUCTION' } });

    expect(optionNames()).toHaveLength(1);
  });

  it('selects a filtered result by its id, not its position', () => {
    open();
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'local' } });

    fireEvent.click(screen.getAllByRole('option')[0]);

    expect(onSelect).toHaveBeenCalledWith('c');
  });

  it('distinguishes no matches from no connections', () => {
    open();
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'nothing-matches' } });

    expect(screen.getByText(/no connections match/i)).toBeInTheDocument();
    expect(screen.queryByRole('option')).toBeNull();
  });

  it('marks the current connection', () => {
    open();

    const selected = screen.getAllByRole('option', { selected: true });
    expect(selected).toHaveLength(1);
    expect(selected[0]).toHaveTextContent('production-eu');
  });

  it('moves through filtered results with the arrow keys and selects with Enter', () => {
    open();
    const search = screen.getByRole('searchbox');

    fireEvent.keyDown(search, { key: 'ArrowDown' });
    fireEvent.keyDown(search, { key: 'Enter' });

    expect(onSelect).toHaveBeenCalledWith('b');
  });

  it('keeps arrow navigation inside the filtered set', () => {
    // Navigating the unfiltered list while a filter is showing would select
    // something the operator cannot see.
    open();
    const search = screen.getByRole('searchbox');
    fireEvent.change(search, { target: { value: 'local' } });

    fireEvent.keyDown(search, { key: 'ArrowDown' });
    fireEvent.keyDown(search, { key: 'ArrowDown' });
    fireEvent.keyDown(search, { key: 'Enter' });

    expect(onSelect).toHaveBeenCalledWith('c');
  });

  it('does not select anything on Enter when nothing matches', () => {
    open();
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'zzz' } });

    fireEvent.keyDown(screen.getByRole('searchbox'), { key: 'Enter' });

    expect(onSelect).not.toHaveBeenCalled();
  });

  it('starts from the first row again after close and reopen', () => {
    // Closing cleared the query but kept the highlight, so reopening and
    // pressing Enter selected a row the operator never highlighted.
    render(
      <ConnectionSwitcher connections={CONNECTIONS} current={CONNECTIONS[0]} onSelect={onSelect} />,
    );
    fireEvent.click(screen.getByRole('combobox'));
    fireEvent.keyDown(screen.getByRole('searchbox'), { key: 'ArrowDown' });
    fireEvent.keyDown(screen.getByRole('searchbox'), { key: 'Escape' });

    fireEvent.click(screen.getByRole('combobox'));
    fireEvent.keyDown(screen.getByRole('searchbox'), { key: 'Enter' });

    expect(onSelect).toHaveBeenCalledWith('a');
  });

  it('does not drive the highlight negative when nothing matches', () => {
    open();
    const search = screen.getByRole('searchbox');
    fireEvent.change(search, { target: { value: 'zzz' } });
    fireEvent.keyDown(search, { key: 'ArrowDown' });

    // Clearing the filter must land back on a real row, not an index of -1.
    fireEvent.change(search, { target: { value: '' } });
    fireEvent.keyDown(search, { key: 'Enter' });

    expect(onSelect).toHaveBeenCalledWith('a');
  });

  it('scrolls the highlighted row into view when navigating by keyboard', () => {
    // The list is height-capped and scrollable, which is the whole point for a
    // long connection list — a highlight that never scrolls is unusable.
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;
    open();
    // Opening scrolls too, so the assertion has to isolate the navigation.
    scrollIntoView.mockClear();

    fireEvent.keyDown(screen.getByRole('searchbox'), { key: 'ArrowDown' });

    expect(scrollIntoView).toHaveBeenCalled();
  });

  it('does not let the row under a stationary cursor steal the keyboard highlight', () => {
    // Arrow keys scroll the list, so the browser fires mouseenter on whatever
    // row slides under the motionless pointer. Honouring that yanks the
    // highlight away from where the keyboard is.
    open();
    const search = screen.getByRole('searchbox');

    fireEvent.keyDown(search, { key: 'ArrowDown' });
    fireEvent.mouseEnter(screen.getAllByRole('option')[2]);
    fireEvent.keyDown(search, { key: 'Enter' });

    expect(onSelect).toHaveBeenCalledWith('b');
  });

  it('follows the mouse again once it actually moves', () => {
    open();
    const search = screen.getByRole('searchbox');
    fireEvent.keyDown(search, { key: 'ArrowDown' });

    // Real movement produces a stream of events at changing coordinates; a
    // single event cannot be told apart from one a scroll emitted.
    const listbox = screen.getByRole('listbox');
    fireEvent.mouseMove(listbox, { clientX: 10, clientY: 10 });
    fireEvent.mouseMove(listbox, { clientX: 24, clientY: 31 });
    fireEvent.mouseEnter(screen.getAllByRole('option')[2]);
    fireEvent.keyDown(search, { key: 'Enter' });

    expect(onSelect).toHaveBeenCalledWith('c');
  });

  it('points assistive technology at the highlighted option, not the current one', () => {
    // aria-selected marks the connection in use; it says nothing about where
    // the keyboard is, so arrow navigation is invisible to a screen reader.
    open();
    fireEvent.keyDown(screen.getByRole('searchbox'), { key: 'ArrowDown' });

    const active = screen.getByRole('searchbox').getAttribute('aria-activedescendant');
    expect(active).toBeTruthy();
    expect(screen.getAllByRole('option')[1].id).toBe(active);
  });

  it('keeps Enter working when the connection list shrinks while open', () => {
    // refreshConnections can land at any moment; an activeIndex left pointing
    // past the end makes Enter silently do nothing.
    const { rerender } = render(
      <ConnectionSwitcher connections={CONNECTIONS} current={CONNECTIONS[0]} onSelect={onSelect} />,
    );
    fireEvent.click(screen.getByRole('combobox'));
    const search = screen.getByRole('searchbox');
    fireEvent.keyDown(search, { key: 'ArrowDown' });
    fireEvent.keyDown(search, { key: 'ArrowDown' });

    rerender(
      <ConnectionSwitcher
        connections={[CONNECTIONS[0]]}
        current={CONNECTIONS[0]}
        onSelect={onSelect}
      />,
    );
    fireEvent.keyDown(screen.getByRole('searchbox'), { key: 'Enter' });

    expect(onSelect).toHaveBeenCalledWith('a');
  });

  it('re-scrolls when filtering changes which rows are on screen', () => {
    // Filtering while the highlight stays at index 0 changes neither the index
    // nor the open state, so a stale scroll offset can leave the active row
    // out of view on a list the user had already scrolled.
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;
    open();
    scrollIntoView.mockClear();

    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'local' } });

    expect(scrollIntoView).toHaveBeenCalled();
  });

  it('ignores a mousemove that did not actually move', () => {
    // Scrolling under a stationary cursor can emit mousemove without the
    // pointer going anywhere. Treating that as mouse intent hands the
    // highlight back and undoes the keyboard guard.
    open();
    const search = screen.getByRole('searchbox');
    fireEvent.keyDown(search, { key: 'ArrowDown' });

    const listbox = screen.getByRole('listbox');
    fireEvent.mouseMove(listbox, { clientX: 10, clientY: 10 });
    fireEvent.mouseMove(listbox, { clientX: 10, clientY: 10 });
    fireEvent.mouseEnter(screen.getAllByRole('option')[2]);
    fireEvent.keyDown(search, { key: 'Enter' });

    expect(onSelect).toHaveBeenCalledWith('b');
  });

  it('moves the highlight on the first ArrowUp after the list shrinks', () => {
    // ArrowUp decremented the raw index while the visible highlight follows
    // the clamped one, so after a shrink several presses did nothing.
    const { rerender } = render(
      <ConnectionSwitcher connections={CONNECTIONS} current={CONNECTIONS[0]} onSelect={onSelect} />,
    );
    fireEvent.click(screen.getByRole('combobox'));
    const search = screen.getByRole('searchbox');
    fireEvent.keyDown(search, { key: 'ArrowDown' });
    fireEvent.keyDown(search, { key: 'ArrowDown' });

    rerender(
      <ConnectionSwitcher
        connections={CONNECTIONS.slice(0, 2)}
        current={CONNECTIONS[0]}
        onSelect={onSelect}
      />,
    );
    fireEvent.keyDown(screen.getByRole('searchbox'), { key: 'ArrowUp' });
    fireEvent.keyDown(screen.getByRole('searchbox'), { key: 'Enter' });

    expect(onSelect).toHaveBeenCalledWith('a');
  });

  it('shows connection health per row', () => {
    open();

    expect(screen.getByTestId('conn-status-b')).toHaveAttribute('data-connected', 'false');
    expect(screen.getByTestId('conn-status-a')).toHaveAttribute('data-connected', 'true');
  });

  it('marks an OTLP-pushed connection but not a direct one', () => {
    open([...CONNECTIONS, connection({ id: 'd', name: 'pushed', connectionType: 'external' })]);

    const pushedOption = screen.getByRole('option', { name: /pushed/ });
    expect(pushedOption).toHaveTextContent('OTLP');
    const directOption = screen.getByRole('option', { name: /production-eu/ });
    expect(directOption).not.toHaveTextContent('OTLP');
  });

  it('keeps the OTLP badge out of the truncated host text', () => {
    open([
      ...CONNECTIONS,
      connection({
        id: 'd',
        name: 'pushed',
        host: 'a-very-long-hostname.internal.example.com',
        connectionType: 'external',
      }),
    ]);

    const host = screen.getByText('a-very-long-hostname.internal.example.com:6379');
    expect(host).toHaveClass('truncate');
    expect(host).not.toContainElement(screen.getAllByText('OTLP')[0]);
  });

  it('marks an OTLP-pushed connection on the closed trigger', () => {
    const pushed = connection({ id: 'd', name: 'pushed', connectionType: 'external' });
    render(
      <ConnectionSwitcher
        connections={[...CONNECTIONS, pushed]}
        current={pushed}
        onSelect={onSelect}
      />,
    );

    expect(screen.getByRole('combobox')).toHaveTextContent('OTLP');
  });

  it('does not mark a direct connection on the closed trigger', () => {
    render(
      <ConnectionSwitcher connections={CONNECTIONS} current={CONNECTIONS[0]} onSelect={onSelect} />,
    );

    expect(screen.getByRole('combobox')).not.toHaveTextContent('OTLP');
  });

  it('shows discovered instances outside the option list and closes on register', () => {
    const onRegister = vi.fn();
    const discovered = [
      { host: 'd', port: 1, suggestedName: 'disc', firstSeenAt: 0, lastSeenAt: Date.now(), droppedPoints: 1 },
    ];
    render(
      <ConnectionSwitcher
        connections={CONNECTIONS}
        current={CONNECTIONS[0]}
        onSelect={onSelect}
        discovered={discovered}
        onRegister={onRegister}
        onDismiss={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole('combobox'));
    fireEvent.click(screen.getByRole('button', { name: /discovered via OTLP/ }));
    expect(screen.getAllByRole('option')).toHaveLength(CONNECTIONS.length);
    fireEvent.click(screen.getByRole('button', { name: 'Register disc' }));
    expect(onRegister).toHaveBeenCalledWith(discovered[0]);
  });
});

describe('ConnectionSwitcher cluster grouping', () => {
  const seed = connection({ id: 's', name: 'prod', host: '10.0.0.1', port: 7001 });
  const kids = [
    connection({
      id: 'k2',
      name: 'prod · 10.0.0.2:7002',
      host: '10.0.0.2',
      port: 7002,
      membership: { seedId: 's', nodeId: 'n2', origin: 'auto', source: 'cluster' },
    }),
    connection({
      id: 'k3',
      name: 'prod · 10.0.0.3:7003',
      host: '10.0.0.3',
      port: 7003,
      isConnected: false,
      membership: { seedId: 's', nodeId: 'n3', origin: 'auto', source: 'cluster', retiredAt: Date.now() - 3_600_000 },
    }),
  ];

  it('collapses children under their seed with a count', () => {
    open([seed, ...kids], seed);
    expect(screen.getAllByRole('option')).toHaveLength(1);
    expect(screen.getByRole('button', { name: /2 nodes/i })).toBeInTheDocument();
  });

  it('expands to show children, retired last and labelled', () => {
    open([seed, ...kids], seed);
    fireEvent.click(screen.getByRole('button', { name: /2 nodes/i }));
    const names = optionNames();
    expect(names).toHaveLength(3);
    expect(names[1]).toContain('Auto');
    expect(names[2]).toContain('left cluster');
  });

  it('shows matching children when searching without expanding', () => {
    open([seed, ...kids], seed);
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: '7002' } });
    expect(optionNames()).toEqual([expect.stringContaining('10.0.0.2:7002')]);
  });

  it('does not select a retired child by click or Enter', () => {
    onSelect.mockClear();
    open([seed, ...kids], seed);
    fireEvent.click(screen.getByRole('button', { name: /2 nodes/i }));
    const retired = screen.getAllByRole('option')[2];
    expect(retired).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(retired);
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: '7003' } });
    fireEvent.keyDown(screen.getByRole('searchbox'), { key: 'Enter' });
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('still selects an adopted child that left the cluster', () => {
    onSelect.mockClear();
    const adopted = connection({
      id: 'k4',
      name: 'manual-7004',
      host: '10.0.0.4',
      port: 7004,
      membership: { seedId: 's', nodeId: 'n4', origin: 'adopted', source: 'cluster', retiredAt: Date.now() - 3_600_000 },
    });
    open([seed, adopted], seed);
    fireEvent.click(screen.getByRole('button', { name: /1 node/i }));
    const option = screen.getAllByRole('option')[1];
    expect(option).not.toHaveAttribute('aria-disabled');
    expect(option.textContent).toContain('left cluster');
    fireEvent.click(option);
    expect(onSelect).toHaveBeenCalledWith('k4');
  });

  it('shows the siblings of the current child expanded', () => {
    open([seed, ...kids], kids[0]);
    expect(screen.getAllByRole('option')).toHaveLength(3);
  });
});

describe('ConnectionSwitcher sentinel grouping', () => {
  const sentinelSeed = connection({
    id: 's',
    name: 'sentinel',
    host: '10.0.1.1',
    port: 26379,
    capabilities: { dbType: 'valkey', version: '8', isSentinel: true },
  });
  const sentinelKids = [
    connection({
      id: 'r1',
      name: 'sentinel · b replica',
      host: '10.0.1.3',
      port: 6379,
      membership: { seedId: 's', nodeId: 'r1', origin: 'auto', source: 'sentinel', group: 'b', role: 'replica' },
    }),
    connection({
      id: 'p1',
      name: 'sentinel · b primary',
      host: '10.0.1.2',
      port: 6379,
      membership: { seedId: 's', nodeId: 'p1', origin: 'auto', source: 'sentinel', group: 'b', role: 'primary' },
    }),
    connection({
      id: 'p2',
      name: 'sentinel · a primary',
      host: '10.0.1.4',
      port: 6379,
      membership: { seedId: 's', nodeId: 'p2', origin: 'auto', source: 'sentinel', group: 'a', role: 'primary' },
    }),
    connection({
      id: 'gone',
      name: 'sentinel · retired',
      host: '10.0.1.5',
      port: 6379,
      isConnected: false,
      membership: {
        seedId: 's',
        nodeId: 'gone',
        origin: 'auto',
        source: 'sentinel',
        group: 'a',
        role: 'replica',
        retiredAt: Date.now() - 3_600_000,
      },
    }),
  ];

  it('renders children grouped by group heading with primary first, retired trailing', () => {
    open([sentinelSeed, ...sentinelKids], sentinelSeed);
    fireEvent.click(screen.getByRole('button', { name: /4 nodes/i }));
    const names = optionNames();
    expect(names).toHaveLength(5);
    expect(names[1]).toContain('a primary');
    expect(names[2]).toContain('b primary');
    expect(names[3]).toContain('b replica');
    expect(names[4]).toContain('left group');
  });

  it('shows a primary badge on the primary member', () => {
    open([sentinelSeed, ...sentinelKids], sentinelSeed);
    fireEvent.click(screen.getByRole('button', { name: /4 nodes/i }));
    const primaryOption = screen.getByRole('option', { name: /b primary/ });
    expect(primaryOption).toHaveTextContent('primary');
  });

  it('keeps the retired sentinel member non-selectable', () => {
    onSelect.mockClear();
    open([sentinelSeed, ...sentinelKids], sentinelSeed);
    fireEvent.click(screen.getByRole('button', { name: /4 nodes/i }));
    const retired = screen.getAllByRole('option')[4];
    expect(retired).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(retired);
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('still shows a non-sentinel child of a sentinel seed', () => {
    const claimed = connection({
      id: 'c1',
      name: 'sentinel · claimed',
      host: '10.0.1.9',
      port: 6379,
      membership: { seedId: 's', nodeId: 'c1', origin: 'adopted', source: 'cluster' },
    });
    open([sentinelSeed, ...sentinelKids, claimed], sentinelSeed);
    fireEvent.click(screen.getByRole('button', { name: /5 nodes/i }));
    const names = optionNames();
    expect(names.some((name) => name.includes('claimed'))).toBe(true);
  });
});

describe('ConnectionSwitcher OpenEverest instance grouping', () => {
  const plain = connection({ id: 'plain', name: 'plain-agent', host: 'agent', port: 0, connectionType: 'agent' });

  function node(
    instance: string,
    shard: number,
    replica: number,
    role: 'primary' | 'replica' | undefined,
    over: Partial<NonNullable<Connection['agentIdentity']>> = {},
  ): Connection {
    const pod = `valkey-${instance}-${shard}-${replica}-0`;
    return connection({
      id: `${instance}-${shard}-${replica}${over.cluster ?? ''}${over.namespace ?? ''}`,
      name: `${over.namespace ?? 'databases'}/${instance}/${pod}`,
      host: 'agent',
      port: 0,
      connectionType: 'agent',
      agentIdentity: {
        platform: 'openeverest',
        cluster: 'main',
        namespace: 'databases',
        instance,
        node: `${instance}${shard}${replica}`,
        nodeName: pod,
        ...(role ? { role } : {}),
        ...over,
      },
    });
  }

  const orders = [
    node('orders', 2, 1, 'replica'),
    node('orders', 0, 0, 'primary'),
    node('orders', 1, 1, 'replica'),
    node('orders', 0, 1, 'replica'),
    node('orders', 2, 0, 'primary'),
    node('orders', 1, 0, 'primary'),
  ];
  const sessions = [node('sessions', 0, 0, 'primary'), node('sessions', 0, 1, 'replica')];

  beforeEach(() => {
    onSelect.mockClear();
  });

  function group(name: string): HTMLElement {
    return screen.getByRole('group', { name });
  }

  it('collapses an instance under one namespace/instance header with its node count', () => {
    open([plain, ...orders], plain);
    expect(screen.getAllByRole('group')).toHaveLength(1);
    expect(within(group('databases/orders')).getByRole('button', { name: /6 nodes/i })).toHaveAttribute(
      'aria-expanded',
      'false',
    );
    expect(optionNames()).toEqual([expect.stringContaining('plain-agent')]);
  });

  it('counts a single-pod instance in the singular', () => {
    open([plain, node('cache', 0, 0, 'primary')], plain);
    expect(within(group('databases/cache')).getByRole('button', { name: '1 node' })).toHaveTextContent(/^1 node$/);
  });

  it('expands to the nodes in pod-name order, each showing its pod name and role', () => {
    open([plain, ...orders], plain);
    fireEvent.click(within(group('databases/orders')).getByRole('button', { name: /6 nodes/i }));
    const options = within(group('databases/orders')).getAllByRole('option');
    expect(options.map((o) => o.textContent)).toEqual([
      expect.stringMatching(/^valkey-orders-0-0-0.*primary/),
      expect.stringMatching(/^valkey-orders-0-1-0.*replica/),
      expect.stringMatching(/^valkey-orders-1-0-0.*primary/),
      expect.stringMatching(/^valkey-orders-1-1-0.*replica/),
      expect.stringMatching(/^valkey-orders-2-0-0.*primary/),
      expect.stringMatching(/^valkey-orders-2-1-0.*replica/),
    ]);
    fireEvent.click(options[2]);
    expect(onSelect).toHaveBeenCalledWith('orders-1-0');
  });

  it('keeps two instances in two groups, never mixing their nodes', () => {
    open([orders[0], sessions[0], ...orders.slice(1), sessions[1]], plain);
    for (const name of ['databases/orders', 'databases/sessions']) {
      fireEvent.click(within(group(name)).getByRole('button', { name: /nodes/i }));
    }
    expect(within(group('databases/orders')).getAllByRole('option')).toHaveLength(6);
    expect(
      within(group('databases/orders'))
        .getAllByRole('option')
        .every((o) => o.textContent?.startsWith('valkey-orders-')),
    ).toBe(true);
    expect(within(group('databases/sessions')).getAllByRole('option').map((o) => o.textContent)).toEqual([
      expect.stringMatching(/^valkey-sessions-0-0-0/),
      expect.stringMatching(/^valkey-sessions-0-1-0/),
    ]);
  });

  it('splits same-named instances from different namespaces', () => {
    open([...orders.slice(0, 2), node('orders', 0, 0, 'primary', { namespace: 'staging' })], plain);
    expect(screen.getAllByRole('group').map((g) => g.getAttribute('aria-label'))).toEqual([
      'databases/orders',
      'staging/orders',
    ]);
  });

  it('names the cluster next to the header only when connections span more than one cluster', () => {
    open([...orders, ...sessions], plain);
    expect(within(group('databases/orders')).queryByText('main')).toBeNull();
  });

  it('names the cluster when two clusters hold an instance of the same name', () => {
    open([orders[0], node('orders', 0, 0, 'primary', { cluster: 'east' })], plain);
    const groups = screen.getAllByRole('group');
    expect(groups).toHaveLength(2);
    expect(within(groups[0]).getByText('main')).toBeInTheDocument();
    expect(within(groups[1]).getByText('east')).toBeInTheDocument();
  });

  it('tells two clusters both named main apart by a short cluster id', () => {
    open(
      [
        node('orders', 0, 0, 'primary', { clusterId: '9336879f-70a0-49ff-8b7d-c52428770aa1', node: 'x1' }),
        { ...node('orders', 0, 0, 'primary', { clusterId: '1c0ffee0-1111-2222-3333-444455556666', node: 'x2' }), id: 'other-main' },
      ],
      plain,
    );
    const groups = screen.getAllByRole('group', { name: 'databases/orders' });
    expect(groups).toHaveLength(2);
    expect(within(groups[0]).getByText('main (9336879f)')).toBeInTheDocument();
    expect(within(groups[1]).getByText('main (1c0ffee0)')).toBeInTheDocument();
  });

  it('finds a node of a collapsed group by its full name and selects it with Enter', () => {
    open([plain, ...orders], plain);
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'databases/orders/valkey-orders-1-1' } });
    const options = within(group('databases/orders')).getAllByRole('option');
    expect(options.map((o) => o.textContent)).toEqual([expect.stringMatching(/^valkey-orders-1-1-0/)]);
    fireEvent.keyDown(screen.getByRole('searchbox'), { key: 'Enter' });
    expect(onSelect).toHaveBeenCalledWith('orders-1-1');
  });

  it('opens the group of the current connection', () => {
    open([plain, ...orders], orders[3]);
    expect(within(group('databases/orders')).getAllByRole('option')).toHaveLength(6);
  });

  it('offers no collapse toggle on the group held open by the current connection', () => {
    open([plain, ...orders], orders[3]);
    const header = within(group('databases/orders'));
    expect(header.queryByRole('button', { name: /6 nodes/i })).toBeNull();
    expect(header.getByText('6 nodes')).toBeInTheDocument();
    expect(header.getAllByRole('option')).toHaveLength(6);
  });

  it('keeps the user\'s last expand or collapse after the current connection leaves the group', () => {
    const view = render(<ConnectionSwitcher connections={[plain, ...orders]} current={plain} onSelect={onSelect} />);
    fireEvent.click(screen.getByRole('combobox'));
    fireEvent.click(within(group('databases/orders')).getByRole('button', { name: /6 nodes/i }));
    expect(within(group('databases/orders')).getAllByRole('option')).toHaveLength(6);

    view.rerender(<ConnectionSwitcher connections={[plain, ...orders]} current={orders[0]} onSelect={onSelect} />);
    expect(within(group('databases/orders')).queryByRole('button', { name: /6 nodes/i })).toBeNull();
    view.rerender(<ConnectionSwitcher connections={[plain, ...orders]} current={plain} onSelect={onSelect} />);
    const toggle = within(group('databases/orders')).getByRole('button', { name: /6 nodes/i });
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(within(group('databases/orders')).getAllByRole('option')).toHaveLength(6);

    fireEvent.click(toggle);
    view.rerender(<ConnectionSwitcher connections={[plain, ...orders]} current={orders[0]} onSelect={onSelect} />);
    view.rerender(<ConnectionSwitcher connections={[plain, ...orders]} current={plain} onSelect={onSelect} />);
    expect(within(group('databases/orders')).queryAllByRole('option')).toHaveLength(0);
  });

  it('leaves out the role badge when the agent did not send a role', () => {
    open([node('orders', 0, 0, undefined)], plain);
    fireEvent.click(within(group('databases/orders')).getByRole('button', { name: '1 node' }));
    const [option] = within(group('databases/orders')).getAllByRole('option');
    expect(option.textContent).not.toMatch(/primary|replica/);
  });

  it('renders agent connections without an identity as before', () => {
    open([plain, ...CONNECTIONS], plain);
    expect(screen.queryAllByRole('group')).toHaveLength(0);
    expect(optionNames()[0]).toContain('plain-agent');
  });
});
