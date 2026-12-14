import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within, act } from '@testing-library/react';

// Mock useConnection hook
const mockRefreshConnections = vi.fn().mockResolvedValue(undefined);
const mockSetConnection = vi.fn();

vi.mock('../hooks/useConnection', () => ({
  useConnection: () => ({
    currentConnection: null,
    connections: [],
    loading: false,
    error: null,
    setConnection: mockSetConnection,
    refreshConnections: mockRefreshConnections,
    hasNoConnections: true,
  }),
}));

// Mock fetchApi
vi.mock('../api/client', () => ({
  fetchApi: vi.fn(),
  setCurrentConnectionId: vi.fn(),
}));

// Mock cloud APIs used by the Valkey instances tab
vi.mock('../api/databases', () => ({
  databasesApi: {
    list: vi.fn().mockResolvedValue([]),
    create: vi.fn(),
    credentials: vi.fn(),
    remove: vi.fn(),
  },
}));

vi.mock('../api/workspace', () => ({
  workspaceApi: {
    getMe: vi.fn().mockResolvedValue({ role: 'owner' }),
  },
}));

// Mock shadcn UI components that use @/ imports
vi.mock('./ui/select', () => ({
  Select: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  SelectContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  SelectItem: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  SelectTrigger: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  SelectValue: () => <span>Select</span>,
}));

vi.mock('./ui/dialog', () => ({
  Dialog: ({ children, open }: { children: React.ReactNode; open: boolean }) => open ? <div role="dialog">{children}</div> : null,
  DialogContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogHeader: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children: React.ReactNode }) => <h2>{children}</h2>,
}));

const authState = vi.hoisted(() => ({ mode: 'disabled' as string }));

vi.mock('../contexts/AuthContext', () => ({
  useAuth: () => ({ mode: authState.mode, user: { role: 'admin' } }),
}));

vi.mock('../api/agent-tokens', () => ({
  agentTokensApi: {
    list: vi.fn().mockResolvedValue([]),
    getConnections: vi.fn().mockResolvedValue([]),
    generate: vi.fn(),
    revoke: vi.fn(),
  },
}));

vi.mock('../hooks/useDiscoveredInstances', () => ({
  useDiscoveredInstances: () => ({
    instances: [],
    dismiss: vi.fn(),
    invalidate: vi.fn(),
  }),
}));

import { ConnectionSelector } from './ConnectionSelector';
import { fetchApi } from '../api/client';
import { agentTokensApi } from '../api/agent-tokens';
import type { AgentConnectionInfo } from '@betterdb/shared';

describe('ConnectionSelector - Cancel button resets form state', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('opens add dialog when clicking "+ Add your first connection"', () => {
    render(<ConnectionSelector />);

    fireEvent.click(screen.getByText('+ Add your first connection'));

    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(screen.getByText('Add Connection')).toBeInTheDocument();
  });

  it('resets form data when Cancel is clicked after editing fields', () => {
    render(<ConnectionSelector />);

    // Open the dialog
    fireEvent.click(screen.getByText('+ Add your first connection'));
    expect(screen.getByRole('dialog')).toBeInTheDocument();

    // Fill in the Name field with custom data
    const nameInput = screen.getByPlaceholderText('Production Redis');
    fireEvent.change(nameInput, { target: { value: 'My Custom Connection' } });
    expect(nameInput).toHaveValue('My Custom Connection');

    // Fill in the Host field
    const hostInput = screen.getByPlaceholderText('localhost');
    fireEvent.change(hostInput, { target: { value: 'redis.example.com' } });
    expect(hostInput).toHaveValue('redis.example.com');

    // Click Cancel
    fireEvent.click(screen.getByText('Cancel'));

    // Dialog should be closed
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    // Reopen the dialog
    fireEvent.click(screen.getByText('+ Add your first connection'));

    // Fields should be reset to defaults
    expect(screen.getByPlaceholderText('Production Redis')).toHaveValue('');
    expect(screen.getByPlaceholderText('localhost')).toHaveValue('localhost');
  });

  it('clears test result when Cancel is clicked after a failed test', async () => {
    const mockFetchApi = vi.mocked(fetchApi);
    mockFetchApi.mockRejectedValueOnce(new Error('Connection refused'));

    render(<ConnectionSelector />);

    // Open dialog
    fireEvent.click(screen.getByText('+ Add your first connection'));

    // Trigger a test connection to create a testResult
    fireEvent.click(screen.getByText('Test Connection'));

    // Wait for the error message to appear
    await waitFor(() => {
      expect(screen.getByText('Connection refused')).toBeInTheDocument();
    });

    // Click Cancel
    fireEvent.click(screen.getByText('Cancel'));

    // Reopen dialog
    fireEvent.click(screen.getByText('+ Add your first connection'));

    // Error message should be gone
    expect(screen.queryByText('Connection refused')).not.toBeInTheDocument();
  });

  it('resets both form data and test result when Cancel is clicked', async () => {
    const mockFetchApi = vi.mocked(fetchApi);
    mockFetchApi.mockResolvedValueOnce({ success: true });

    render(<ConnectionSelector />);

    // Open dialog
    fireEvent.click(screen.getByText('+ Add your first connection'));

    // Fill in some data
    const nameInput = screen.getByPlaceholderText('Production Redis');
    fireEvent.change(nameInput, { target: { value: 'Test Server' } });

    // Run a successful test
    fireEvent.click(screen.getByText('Test Connection'));
    await waitFor(() => {
      expect(screen.getByText('Connection successful!')).toBeInTheDocument();
    });

    // Click Cancel
    fireEvent.click(screen.getByText('Cancel'));

    // Reopen dialog
    fireEvent.click(screen.getByText('+ Add your first connection'));

    // Both should be reset
    expect(screen.getByPlaceholderText('Production Redis')).toHaveValue('');
    expect(screen.queryByText('Connection successful!')).not.toBeInTheDocument();
  });
});

describe('ConnectionSelector - open-add-connection event prefill', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('opens the dialog with prefilled fields from the event detail', () => {
    render(<ConnectionSelector />);

    fireEvent(
      window,
      new CustomEvent('betterdb:open-add-connection', {
        detail: {
          prefill: {
            name: 'my-db.upstash.io',
            host: 'my-db.upstash.io',
            port: 6379,
            username: '',
            password: 'token',
            dbIndex: 0,
            tls: true,
          },
        },
      })
    );

    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(screen.getByPlaceholderText('Production Redis')).toHaveValue('my-db.upstash.io');
    expect(screen.getByPlaceholderText('localhost')).toHaveValue('my-db.upstash.io');
    expect(screen.getByLabelText('Use TLS', { exact: false })).toBeChecked();
  });

  it('opens the dialog with defaults when the event has no detail', () => {
    render(<ConnectionSelector />);

    fireEvent(window, new CustomEvent('betterdb:open-add-connection'));

    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(screen.getByPlaceholderText('localhost')).toHaveValue('localhost');
  });

  it('opens the Valkey instances tab with 1gb preselected in cloud mode', async () => {
    render(<ConnectionSelector isCloudMode />);

    fireEvent(
      window,
      new CustomEvent('betterdb:open-add-connection', {
        detail: { tab: 'valkey', valkeyMaxmemory: '1gb' },
      })
    );

    expect(screen.getByRole('dialog')).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getByDisplayValue('1gb')).toBeInTheDocument();
    });
  });

  it('ignores the tab detail outside cloud mode', () => {
    render(<ConnectionSelector />);

    fireEvent(
      window,
      new CustomEvent('betterdb:open-add-connection', { detail: { tab: 'valkey' } })
    );

    expect(screen.getByRole('dialog')).toBeInTheDocument();
    // Still the direct-connection form
    expect(screen.getByPlaceholderText('localhost')).toBeInTheDocument();
  });
});

describe('ConnectionSelector - add-connection tab bar', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('offers the OTLP push tab in every mode', () => {
    render(<ConnectionSelector />);

    fireEvent.click(screen.getByText('+ Add your first connection'));

    expect(screen.getByRole('button', { name: 'OTLP push' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Via Agent' })).toBeNull();
  });
});

describe('ConnectionSelector - connection URL paste into Host', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  function pasteIntoHost(hostInput: HTMLElement, text: string) {
    fireEvent.paste(hostInput, {
      clipboardData: { getData: () => text },
    });
  }

  it('expands a pasted rediss:// URL into all form fields', () => {
    render(<ConnectionSelector />);

    fireEvent.click(screen.getByText('+ Add your first connection'));

    const hostInput = screen.getByPlaceholderText('localhost');
    pasteIntoHost(hostInput, 'rediss://myuser:s3cret@my-db.upstash.io:6380/2');

    expect(hostInput).toHaveValue('my-db.upstash.io');
    expect(screen.getByPlaceholderText('Production Redis')).toHaveValue('my-db.upstash.io');
    expect(screen.getByPlaceholderText('default')).toHaveValue('myuser');
    expect(screen.getByLabelText('Use TLS', { exact: false })).toBeChecked();
  });

  it('keeps an existing name when expanding a pasted URL', () => {
    render(<ConnectionSelector />);

    fireEvent.click(screen.getByText('+ Add your first connection'));

    fireEvent.change(screen.getByPlaceholderText('Production Redis'), {
      target: { value: 'My Prod' },
    });
    pasteIntoHost(screen.getByPlaceholderText('localhost'), 'redis://host.example.com:7000');

    expect(screen.getByPlaceholderText('Production Redis')).toHaveValue('My Prod');
    expect(screen.getByPlaceholderText('localhost')).toHaveValue('host.example.com');
  });

  it('does not expand while a URL is being typed character by character', () => {
    render(<ConnectionSelector />);

    fireEvent.click(screen.getByText('+ Add your first connection'));

    const hostInput = screen.getByPlaceholderText('localhost');
    const partial = 'rediss://myuser';
    let typed = '';
    for (const char of partial) {
      typed += char;
      fireEvent.change(hostInput, { target: { value: typed } });
    }

    // The literal text stays in the host field; no fields get scattered.
    expect(hostInput).toHaveValue('rediss://myuser');
    expect(screen.getByPlaceholderText('default')).toHaveValue('');
    expect(screen.getByLabelText('Use TLS', { exact: false })).not.toBeChecked();
  });

  it('still strips plain https:// prefixes without expanding', () => {
    render(<ConnectionSelector />);

    fireEvent.click(screen.getByText('+ Add your first connection'));

    const hostInput = screen.getByPlaceholderText('localhost');
    fireEvent.change(hostInput, { target: { value: 'https://host.example.com/' } });

    expect(hostInput).toHaveValue('host.example.com');
  });
});

describe('ConnectionSelector - Connect OpenEverest', () => {
  const originalLocation = window.location;
  const issued = {
    token: 'oe-secret-token-123',
    id: 'tok-oe',
    name: 'openeverest-prod',
    type: 'agent' as const,
    expiresAt: Date.now() + 86_400_000,
  };

  function stubLocation(href: string) {
    const u = new URL(href);
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: {
        href: u.href,
        origin: u.origin,
        protocol: u.protocol,
        host: u.host,
        hostname: u.hostname,
        port: u.port,
        pathname: u.pathname,
        search: '',
        hash: '',
      },
    });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    authState.mode = 'disabled';
    vi.mocked(agentTokensApi.list).mockResolvedValue([]);
    vi.mocked(agentTokensApi.getConnections).mockResolvedValue([]);
    vi.mocked(agentTokensApi.generate).mockResolvedValue(issued);
  });

  afterEach(() => {
    Object.defineProperty(window, 'location', { configurable: true, value: originalLocation });
  });

  function openOpenEverest(props: { isCloudMode?: boolean } = {}) {
    render(<ConnectionSelector {...props} />);
    fireEvent.click(screen.getByText('+ Add your first connection'));
    fireEvent.click(screen.getByRole('button', { name: 'Via Agent' }));
    fireEvent.click(screen.getByRole('button', { name: 'OpenEverest' }));
  }

  async function issueToken() {
    fireEvent.change(screen.getByPlaceholderText('Token name (e.g., production-vpc)'), {
      target: { value: 'openeverest-prod' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Generate' }));
    await screen.findByTestId('openeverest-install-command');
  }

  function installCommand() {
    return screen.getByTestId('openeverest-install-command').textContent ?? '';
  }

  it('keeps the Docker / CLI view as the default', async () => {
    stubLocation('https://acme.app.betterdb.com/connections');
    render(<ConnectionSelector isCloudMode />);
    fireEvent.click(screen.getByText('+ Add your first connection'));
    fireEvent.click(screen.getByRole('button', { name: 'Via Agent' }));

    expect(screen.getByRole('button', { name: 'Docker / CLI' })).toBeInTheDocument();
    fireEvent.change(screen.getByPlaceholderText('Token name (e.g., production-vpc)'), {
      target: { value: 'vpc' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Generate' }));

    expect(await screen.findByText('Run the agent with Docker:')).toBeInTheDocument();
    expect(screen.queryByTestId('openeverest-install-command')).toBeNull();
  });

  it('explains that the token name keys the connections', () => {
    stubLocation('https://acme.app.betterdb.com/connections');
    openOpenEverest({ isCloudMode: true });

    expect(screen.getByText(/same name keeps/i)).toBeInTheDocument();
  });

  it('builds the Cloud URL and the helm install and upgrade commands', async () => {
    stubLocation('https://acme.app.betterdb.com/connections');
    openOpenEverest({ isCloudMode: true });
    await issueToken();

    expect(agentTokensApi.generate).toHaveBeenCalledWith('openeverest-prod', 'agent');
    expect(screen.getByLabelText('BetterDB agent URL')).toHaveValue(
      'wss://acme.app.betterdb.com/agent/ws',
    );
    expect(installCommand()).toContain(
      'helm install betterdb-openeverest oci://ghcr.io/betterdb-inc/charts/betterdb-openeverest',
    );
    expect(installCommand()).toContain('--namespace everest-system');
    expect(installCommand()).toContain("--set betterdb.url='wss://acme.app.betterdb.com/agent/ws'");
    expect(installCommand()).toContain('--set betterdb.token=oe-secret-token-123');
    const upgrade = screen.getByTestId('openeverest-upgrade-command').textContent ?? '';
    expect(upgrade).toContain('helm upgrade betterdb-openeverest');
    expect(upgrade).toContain('--reuse-values');
    expect(upgrade).toContain('--set betterdb.token=oe-secret-token-123');
    expect(screen.queryByText(/same cluster/i)).toBeNull();
    expect(screen.queryByText('Private CA?')).toBeNull();
  });

  it('builds a wss /api/agent/ws URL on a self-hosted HTTPS Monitor', async () => {
    authState.mode = 'self-hosted';
    stubLocation('https://monitor.example.com/connections');
    openOpenEverest();
    await issueToken();

    expect(screen.getByLabelText('BetterDB agent URL')).toHaveValue(
      'wss://monitor.example.com/api/agent/ws',
    );
    expect(installCommand()).toContain(
      "--set betterdb.url='wss://monitor.example.com/api/agent/ws'",
    );
    expect(screen.queryByText(/served over HTTP on a network-facing host/)).toBeNull();
    expect(
      screen.getByText(/ws:\/\/betterdb-monitor\.<namespace>\.svc:3001\/api\/agent\/ws/),
    ).toBeInTheDocument();
  });

  it('uses wss and warns on a self-hosted plain-HTTP network host', async () => {
    authState.mode = 'self-hosted';
    stubLocation('http://monitor.internal:3001/connections');
    openOpenEverest();
    await issueToken();

    expect(screen.getByLabelText('BetterDB agent URL')).toHaveValue(
      'wss://monitor.internal:3001/api/agent/ws',
    );
    expect(screen.getByText(/served over HTTP on a network-facing host/)).toBeInTheDocument();
  });

  it('asks for the cluster-reachable address on a loopback host', async () => {
    authState.mode = 'self-hosted';
    stubLocation('http://localhost:13001/connections');
    openOpenEverest();
    await issueToken();

    expect(screen.getByText(/cannot reach localhost/i)).toBeInTheDocument();
    const urlInput = screen.getByLabelText('BetterDB agent URL');
    expect(urlInput).toHaveValue('');
    expect(urlInput).toHaveAttribute(
      'placeholder',
      'ws://betterdb-monitor.<namespace>.svc:3001/api/agent/ws',
    );

    fireEvent.change(urlInput, {
      target: { value: 'ws://betterdb-monitor.betterdb.svc:3001/api/agent/ws' },
    });

    expect(installCommand()).toContain(
      "--set betterdb.url='ws://betterdb-monitor.betterdb.svc:3001/api/agent/ws'",
    );
  });

  it('lets the user edit the URL used in the command', async () => {
    authState.mode = 'self-hosted';
    stubLocation('https://monitor.example.com/connections');
    openOpenEverest();
    await issueToken();

    fireEvent.change(screen.getByLabelText('BetterDB agent URL'), {
      target: { value: 'wss://other.example.com/api/agent/ws' },
    });

    expect(installCommand()).toContain("--set betterdb.url='wss://other.example.com/api/agent/ws'");
  });

  it('passes the agent URL to helm as one shell-quoted argument', async () => {
    authState.mode = 'self-hosted';
    stubLocation('https://monitor.example.com/connections');
    openOpenEverest();
    await issueToken();
    const upgrade = () => screen.getByTestId('openeverest-upgrade-command').textContent ?? '';

    fireEvent.change(screen.getByLabelText('BetterDB agent URL'), {
      target: { value: 'wss://h/api/agent/ws?x=1&y=2' },
    });
    expect(installCommand()).toContain("--set betterdb.url='wss://h/api/agent/ws?x=1&y=2' \\");
    expect(upgrade()).toContain("--set betterdb.url='wss://h/api/agent/ws?x=1&y=2' \\");

    fireEvent.change(screen.getByLabelText('BetterDB agent URL'), {
      target: { value: "wss://h/it's" },
    });
    expect(installCommand()).toContain("--set betterdb.url='wss://h/it'\\''s' \\");
    expect(upgrade()).toContain("--set betterdb.url='wss://h/it'\\''s' \\");

    fireEvent.change(screen.getByLabelText('BetterDB agent URL'), {
      target: { value: 'wss://h/api/agent/ws?scope=a,b' },
    });
    expect(installCommand()).toContain("--set betterdb.url='wss://h/api/agent/ws?scope=a\\,b' \\");
    expect(upgrade()).toContain("--set betterdb.url='wss://h/api/agent/ws?scope=a\\,b' \\");

    fireEvent.change(screen.getByLabelText('BetterDB agent URL'), { target: { value: '' } });
    expect(installCommand()).toContain("--set betterdb.url='<agent URL>' \\");
    expect(installCommand()).toContain('--set betterdb.token=oe-secret-token-123');
  });

  it('labels the upgrade for inline values and explains the existingSecret update', async () => {
    stubLocation('https://acme.app.betterdb.com/connections');
    openOpenEverest({ isCloudMode: true });
    await issueToken();

    expect(screen.getByText(/installed with --set betterdb\.url/)).toBeInTheDocument();
    expect(screen.getByText(/betterdb\.existingSecret/)).toBeInTheDocument();
    expect(screen.getByText(/without a restart/)).toBeInTheDocument();
    const secret = screen.getByTestId('openeverest-secret-command').textContent ?? '';
    expect(secret).toBe(
      'kubectl patch secret <secret name> -n everest-system --type merge \\\n' +
        `  -p '{"stringData":{"url":"wss://acme.app.betterdb.com/agent/ws","token":"oe-secret-token-123"}}'`,
    );
    expect(secret).not.toContain('kubectl apply');
    expect(document.body.textContent).not.toMatch(/existingSecret=/);
  });

  describe('copy buttons', () => {
    const originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');

    afterEach(() => {
      if (originalClipboard) Object.defineProperty(navigator, 'clipboard', originalClipboard);
      else Reflect.deleteProperty(navigator, 'clipboard');
    });

    function installCopyButton() {
      const block = screen.getByTestId('openeverest-install-command').parentElement as HTMLElement;
      return within(block).getByRole('button');
    }

    it('shows Copied! only after the clipboard write resolves', async () => {
      let resolveWrite: () => void = () => undefined;
      const writeText = vi.fn(
        () =>
          new Promise<void>((resolve) => {
            resolveWrite = resolve;
          }),
      );
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText },
      });
      stubLocation('https://acme.app.betterdb.com/connections');
      openOpenEverest({ isCloudMode: true });
      await issueToken();

      fireEvent.click(installCopyButton());

      expect(writeText).toHaveBeenCalledWith(installCommand());
      expect(installCopyButton()).toHaveTextContent('Copy');
      expect(screen.queryByText('Copied!')).toBeNull();
      await act(async () => {
        resolveWrite();
      });
      expect(installCopyButton()).toHaveTextContent('Copied!');
    });

    it('reports a failed copy and keeps the command visible', async () => {
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText: vi.fn().mockRejectedValue(new Error('denied')) },
      });
      stubLocation('https://acme.app.betterdb.com/connections');
      openOpenEverest({ isCloudMode: true });
      await issueToken();

      fireEvent.click(installCopyButton());

      expect(await screen.findByText(/Copy failed/)).toBeInTheDocument();
      expect(screen.queryByText('Copied!')).toBeNull();
      expect(installCommand()).toContain('--set betterdb.token=oe-secret-token-123');
    });
  });

  it('keeps the edited URL across view switches until the token is saved', async () => {
    authState.mode = 'self-hosted';
    stubLocation('https://monitor.example.com/connections');
    openOpenEverest();
    await issueToken();

    fireEvent.change(screen.getByLabelText('BetterDB agent URL'), {
      target: { value: 'wss://other.example.com/api/agent/ws' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Docker / CLI' }));
    fireEvent.click(screen.getByRole('button', { name: 'OpenEverest' }));

    expect(screen.getByLabelText('BetterDB agent URL')).toHaveValue(
      'wss://other.example.com/api/agent/ws',
    );

    fireEvent.click(screen.getByRole('button', { name: "I've saved the token" }));
    await issueToken();

    expect(screen.getByLabelText('BetterDB agent URL')).toHaveValue(
      'wss://monitor.example.com/api/agent/ws',
    );
  });

  it('offers the private CA line as a collapsed hint on a self-hosted Monitor', async () => {
    authState.mode = 'self-hosted';
    stubLocation('https://monitor.example.com/connections');
    openOpenEverest();
    await issueToken();

    const hint = screen.getByText('Private CA?').closest('details');
    expect(hint).not.toBeNull();
    expect(hint).not.toHaveAttribute('open');
    expect(hint?.textContent).toContain('--set-file betterdb.ca=./internal-ca.pem');
    expect(installCommand()).not.toContain('betterdb.ca');
  });

  describe('polling', () => {
    beforeEach(() => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('waits for the plugin, then reports connected nodes by instance', async () => {
      stubLocation('https://acme.app.betterdb.com/connections');
      openOpenEverest({ isCloudMode: true });
      await issueToken();
      await waitFor(() => expect(agentTokensApi.getConnections).toHaveBeenCalledTimes(2));

      vi.mocked(agentTokensApi.getConnections).mockResolvedValue([
        oeNode('orders-0', 'databases', 'orders'),
        oeNode('orders-1', 'databases', 'orders'),
        oeNode('cache-0', 'staging', 'cache'),
        { ...oeNode('other-0', 'databases', 'other'), tokenId: 'tok-other' },
      ]);
      expect(screen.getByText(/Waiting for the plugin/)).toBeInTheDocument();
      expect(screen.queryByText(/nodes connected from/)).toBeNull();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(5000);
      });

      expect(
        screen.getByText(/3 nodes connected from databases\/orders, staging\/cache/),
      ).toBeInTheDocument();
    });
  });

  it('shows a waiting message until a node connects', async () => {
    stubLocation('https://acme.app.betterdb.com/connections');
    openOpenEverest({ isCloudMode: true });
    await issueToken();

    expect(screen.getByText(/Waiting for the plugin/)).toBeInTheDocument();
  });

  it('shows the token once and keeps it out of the URL and storage', async () => {
    stubLocation('https://acme.app.betterdb.com/connections');
    const setItem = vi.spyOn(Storage.prototype, 'setItem');
    const log = vi.spyOn(console, 'log');
    openOpenEverest({ isCloudMode: true });
    await issueToken();

    expect(window.location.href).not.toContain(issued.token);
    expect(setItem.mock.calls.flat().join(' ')).not.toContain(issued.token);
    expect(log.mock.calls.flat().join(' ')).not.toContain(issued.token);

    fireEvent.click(screen.getByRole('button', { name: "I've saved the token" }));

    expect(screen.queryByTestId('openeverest-install-command')).toBeNull();
    expect(document.body.textContent).not.toContain(issued.token);
  });
});

function oeNode(pod: string, namespace: string, instance: string): AgentConnectionInfo {
  return {
    id: `oe-${pod}`,
    tokenId: 'tok-oe',
    name: `${namespace}/${instance}/${pod}`,
    connectedAt: Date.now(),
    agentVersion: '1.0.0',
    valkey: { type: 'valkey', version: '9.0.0', tls: false, cluster: true },
    identity: {
      platform: 'openeverest',
      cluster: 'main',
      namespace,
      instance,
      node: pod,
      nodeName: pod,
    },
  };
}
