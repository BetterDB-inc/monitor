import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import { PrometheusService } from './prometheus.service';
import { VITALS_METRICS } from './export-profile';
import type { ConnectionRegistry } from '../connections/connection-registry.service';
import type { ConfigService } from '@nestjs/config';
import type { StoragePort } from '../common/interfaces/storage-port.interface';

export const REPO_ROOT = path.resolve(__dirname, '../../../..');
export const COLLECTOR_DIR = path.join(REPO_ROOT, 'deploy/observability/collector');
export const DASHBOARD_DIR = path.join(REPO_ROOT, 'deploy/observability/dashboards');

export function registeredMetricNames(): Set<string> {
  const connections = {
    getConfig: jest.fn().mockReturnValue({ host: '10.0.0.1', port: 6379 }),
    get: jest.fn(),
    list: jest.fn().mockReturnValue([]),
  } as unknown as ConnectionRegistry;
  const config = {
    get: jest.fn((_key: string, fallback?: unknown) => fallback),
  } as unknown as ConfigService;
  const service = new PrometheusService(
    {} as StoragePort,
    connections,
    config,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
  );
  return new Set(
    service['registry'].getMetricsAsArray().map((metric: { name: string }) => metric.name),
  );
}

export function metricNamesIn(expr: string): string[] {
  return [...expr.matchAll(/betterdb_[a-z0-9_]+/g)].map((match) => match[0]);
}

interface CollectorConfig {
  receivers: Record<string, unknown>;
  processors: Record<string, unknown>;
  exporters: Record<string, unknown>;
  service: {
    pipelines: Record<string, { receivers: string[]; processors: string[]; exporters: string[] }>;
  };
}

function loadCollector(file: string): CollectorConfig {
  return parseYaml(readFileSync(path.join(COLLECTOR_DIR, file), 'utf8')) as CollectorConfig;
}

describe('OTel Collector configs', () => {
  const files = ['otel-collector.yaml', 'otel-collector.fanout.yaml'];

  it.each(files)('%s accepts OTLP over grpc and http', (file) => {
    const config = loadCollector(file);
    const protocols = (config.receivers.otlp as { protocols: Record<string, { endpoint: string }> })
      .protocols;

    expect(protocols.grpc.endpoint).toBe('0.0.0.0:4317');
    expect(protocols.http.endpoint).toBe('0.0.0.0:4318');
  });

  it.each(files)('%s wires every pipeline component it declares', (file) => {
    const config = loadCollector(file);
    const pipeline = config.service.pipelines.metrics;

    for (const name of pipeline.receivers) {
      expect(Object.keys(config.receivers)).toContain(name);
    }
    for (const name of pipeline.processors) {
      expect(Object.keys(config.processors)).toContain(name);
    }
    for (const name of pipeline.exporters) {
      expect(Object.keys(config.exporters)).toContain(name);
    }
  });

  it.each(files)('%s uses every component it defines', (file) => {
    const config = loadCollector(file);
    const pipeline = config.service.pipelines.metrics;
    const used = new Set([...pipeline.receivers, ...pipeline.processors, ...pipeline.exporters]);

    for (const name of [
      ...Object.keys(config.receivers),
      ...Object.keys(config.processors),
      ...Object.keys(config.exporters),
    ]) {
      expect(used.has(name)).toBe(true);
    }
  });

  it('fans out to a second backend only in the fanout config', () => {
    expect(loadCollector('otel-collector.yaml').service.pipelines.metrics.exporters).toEqual([
      'prometheus',
      'debug',
    ]);
    expect(loadCollector('otel-collector.fanout.yaml').service.pipelines.metrics.exporters).toEqual(
      ['prometheus', 'otlphttp/secondary', 'debug'],
    );
  });
});

it('registers the metric families the dashboards are built on', () => {
  const names = registeredMetricNames();

  expect(names.has('betterdb_memory_used_bytes')).toBe(true);
  expect(names.has('betterdb_slowlog_pattern_count')).toBe(true);
  expect(names.has('betterdb_cluster_slot_keys')).toBe(true);
  expect(names.has('betterdb_anomaly_events_current')).toBe(true);
});

it('extracts metric names from a PromQL expression', () => {
  expect(
    metricNamesIn('rate(betterdb_keyspace_hits_total{connection=~"$connection"}[5m])'),
  ).toEqual(['betterdb_keyspace_hits_total']);
});

interface DashboardTarget {
  refId: string;
  expr: string;
  format?: string;
  datasource?: { type: string; uid: string };
}

interface DashboardPanel {
  id: number;
  type: string;
  title: string;
  targets?: DashboardTarget[];
  panels?: DashboardPanel[];
}

interface DashboardVariable {
  name: string;
  type: string;
  label?: string;
  query?: string | { query: string };
}

interface Dashboard {
  uid: string;
  title: string;
  schemaVersion: number;
  templating: { list: DashboardVariable[] };
  panels: DashboardPanel[];
}

function loadDashboard(file: string): Dashboard {
  return JSON.parse(readFileSync(path.join(DASHBOARD_DIR, file), 'utf8')) as Dashboard;
}

function allPanels(dashboard: Dashboard): DashboardPanel[] {
  return dashboard.panels.flatMap((panel) => [panel, ...(panel.panels ?? [])]);
}

describe('Grafana dashboard pack', () => {
  // Product dashboards: every panel is scoped to a monitored connection, so
  // they all carry the ds/job/connection contract. Monitor Internals is the
  // Monitor's own runtime telemetry (no connection dimension) and is checked
  // separately below.
  const files = [
    'betterdb-instance-vitals.json',
    'betterdb-query-patterns.json',
    'betterdb-cluster-slots.json',
    'betterdb-anomalies.json',
    'betterdb-persistence.json',
    'betterdb-keyspace.json',
    'betterdb-clients.json',
    'betterdb-security.json',
    'betterdb-vector.json',
  ];
  const internalsFile = 'betterdb-monitor-internals.json';

  it.each(files)('%s declares the shared contract', (file) => {
    const dashboard = loadDashboard(file);

    expect(dashboard.uid).toBe(file.replace('.json', ''));
    expect(dashboard.title.startsWith('BetterDB · ')).toBe(true);
    expect(dashboard.schemaVersion).toBeGreaterThanOrEqual(39);
  });

  it.each(files)('%s exposes a datasource variable first', (file) => {
    const [variable] = loadDashboard(file).templating.list;

    expect(variable.name).toBe('ds');
    expect(variable.type).toBe('datasource');
    expect(variable.query).toBe('prometheus');
  });

  it.each(files)('%s exposes a scrape job variable', (file) => {
    const variable = loadDashboard(file).templating.list.find((item) => item.name === 'job');

    expect(variable?.type).toBe('query');
    expect(variable?.query).toEqual({
      query: 'label_values(betterdb_memory_used_bytes, job)',
      refId: 'StandardVariableQuery',
    });
  });

  it.each(files)('%s exposes a connection variable', (file) => {
    const variable = loadDashboard(file).templating.list.find((item) => item.name === 'connection');

    expect(variable?.type).toBe('query');
    expect(variable?.query).toEqual({
      query: 'label_values(betterdb_memory_used_bytes{job=~"$job"}, connection)',
      refId: 'connection',
    });
  });

  it.each(files)('%s points every target at the datasource variable', (file) => {
    const targets = allPanels(loadDashboard(file)).flatMap((panel) => panel.targets ?? []);

    expect(targets.length).toBeGreaterThan(0);
    for (const target of targets) {
      expect(target.datasource).toEqual({ type: 'prometheus', uid: '${ds}' });
    }
  });

  it.each(files)('%s leaves no literal datasource uid behind', (file) => {
    expect(readFileSync(path.join(DASHBOARD_DIR, file), 'utf8')).not.toContain(
      'betterdb-prometheus',
    );
  });

  it.each(files)('%s only queries metrics the service registers', (file) => {
    const registered = registeredMetricNames();
    const used = allPanels(loadDashboard(file))
      .flatMap((panel) => panel.targets ?? [])
      .flatMap((target) => metricNamesIn(target.expr));

    expect(used.length).toBeGreaterThan(0);
    for (const name of used) {
      const base = name.replace(/_(bucket|sum)$/, '');
      expect(registered.has(name) || registered.has(base)).toBe(true);
    }
  });

  it.each(files)('%s filters every query by the connection variable', (file) => {
    const targets = allPanels(loadDashboard(file)).flatMap((panel) => panel.targets ?? []);

    for (const target of targets) {
      expect(target.expr).toContain('connection=~"$connection"');
    }
  });

  it.each(files)('%s filters every query by the scrape job variable', (file) => {
    const targets = allPanels(loadDashboard(file)).flatMap((panel) => panel.targets ?? []);

    for (const target of targets) {
      expect(target.expr).toContain('job=~"$job"');
    }
  });

  it.each(files)('%s pins every selector to both variables', (file) => {
    const targets = allPanels(loadDashboard(file)).flatMap((panel) => panel.targets ?? []);

    for (const target of targets) {
      const selectors = [...target.expr.matchAll(/betterdb_[a-z0-9_]+\{([^}]*)\}/g)];

      expect(selectors.length).toBeGreaterThan(0);
      for (const [, selector] of selectors) {
        expect(selector).toBe('job=~"$job",connection=~"$connection"');
      }
    }
  });

  it.each(files)('%s asks for table frames on every table panel', (file) => {
    const tables = allPanels(loadDashboard(file)).filter((panel) => panel.type === 'table');

    for (const panel of tables) {
      expect(panel.targets?.length).toBeGreaterThan(0);
      for (const target of panel.targets ?? []) {
        expect(target.format).toBe('table');
      }
    }
  });

  it('ships table panels for the table-frame rule to bite on', () => {
    const tables = files.flatMap((file) =>
      allPanels(loadDashboard(file)).filter((panel) => panel.type === 'table'),
    );

    expect(tables.length).toBeGreaterThan(0);
  });

  it('provisions every dashboard file in the directory', () => {
    const onDisk = readdirSync(DASHBOARD_DIR).filter((file) => file.endsWith('.json'));

    expect(onDisk.sort()).toEqual([...files, internalsFile].sort());
  });

  // Monitor Internals charts the Monitor process itself (Node.js runtime, poll
  // loop, OTLP export). Those series have no `connection` label, so it carries
  // only the ds/job contract — the connection-scoped rules above do not apply.
  describe('Monitor Internals dashboard', () => {
    it('declares the shared contract', () => {
      const dashboard = loadDashboard(internalsFile);

      expect(dashboard.uid).toBe(internalsFile.replace('.json', ''));
      expect(dashboard.title.startsWith('BetterDB · ')).toBe(true);
      expect(dashboard.schemaVersion).toBeGreaterThanOrEqual(39);
    });

    it('exposes a datasource variable first, then a scrape job variable', () => {
      const list = loadDashboard(internalsFile).templating.list;

      expect(list[0].name).toBe('ds');
      expect(list[0].type).toBe('datasource');
      expect(list.find((item) => item.name === 'job')?.type).toBe('query');
    });

    it('points every target at the datasource variable and filters by job', () => {
      const targets = allPanels(loadDashboard(internalsFile)).flatMap(
        (panel) => panel.targets ?? [],
      );

      expect(targets.length).toBeGreaterThan(0);
      for (const target of targets) {
        expect(target.datasource).toEqual({ type: 'prometheus', uid: '${ds}' });
        expect(target.expr).toContain('job=~"$job"');
      }
    });

    it('leaves no literal datasource uid behind', () => {
      expect(readFileSync(path.join(DASHBOARD_DIR, internalsFile), 'utf8')).not.toContain(
        'betterdb-prometheus',
      );
    });

    it('only queries metrics the service registers or collects by default', () => {
      const registered = registeredMetricNames();
      // Node.js runtime and process metrics come from prom-client's
      // collectDefaultMetrics (prefixed betterdb_), registered at startup rather
      // than in the service constructor this registry snapshot is built from.
      const isDefaultMetric = (name: string) =>
        name.startsWith('betterdb_nodejs_') || name.startsWith('betterdb_process_');
      const used = allPanels(loadDashboard(internalsFile))
        .flatMap((panel) => panel.targets ?? [])
        .flatMap((target) => metricNamesIn(target.expr));

      expect(used.length).toBeGreaterThan(0);
      for (const name of used) {
        const base = name.replace(/_(bucket|sum|count)$/, '');
        expect(registered.has(name) || registered.has(base) || isDefaultMetric(name)).toBe(true);
      }
    });

    it('asks for table frames on every table panel', () => {
      const tables = allPanels(loadDashboard(internalsFile)).filter(
        (panel) => panel.type === 'table',
      );

      for (const panel of tables) {
        for (const target of panel.targets ?? []) {
          expect(target.format).toBe('table');
        }
      }
    });
  });
});

describe('demo stack', () => {
  const DEMO_DIR = path.join(REPO_ROOT, 'deploy/observability/demo');

  interface ComposeFile {
    services: Record<
      string,
      { image: string; volumes?: string[]; ports?: string[]; environment?: string[] }
    >;
  }

  function loadCompose(): ComposeFile {
    return parseYaml(
      readFileSync(path.join(DEMO_DIR, 'docker-compose.yml'), 'utf8'),
    ) as ComposeFile;
  }

  it('runs the five services the demo needs', () => {
    expect(Object.keys(loadCompose().services).sort()).toEqual([
      'betterdb',
      'grafana',
      'otel-collector',
      'prometheus',
      'valkey',
    ]);
  });

  it('mounts the shipped collector config and dashboard pack', () => {
    const services = loadCompose().services;

    expect(services['otel-collector'].volumes).toContain(
      '../collector/otel-collector.yaml:/etc/otelcol-contrib/config.yaml:ro',
    );
    expect(services.grafana.volumes).toContain('../dashboards:/var/lib/grafana/dashboards:ro');
  });

  it('points the monitor at the collector', () => {
    expect(loadCompose().services.betterdb.environment).toContain(
      'OTEL_EXPORTER_OTLP_ENDPOINT=http://otel-collector:4318',
    );
  });

  it('provisions a default Prometheus datasource for the dashboards', () => {
    const datasource = parseYaml(
      readFileSync(path.join(DEMO_DIR, 'grafana/provisioning/datasources/prometheus.yaml'), 'utf8'),
    ) as { datasources: Array<{ uid: string; url: string; isDefault: boolean }> };

    expect(datasource.datasources[0].uid).toBe('betterdb-prometheus');
    expect(datasource.datasources[0].url).toBe('http://prometheus:9090');
    expect(datasource.datasources[0].isDefault).toBe(true);
  });

  it('scrapes both the monitor and the collector', () => {
    const prometheus = parseYaml(readFileSync(path.join(DEMO_DIR, 'prometheus.yml'), 'utf8')) as {
      scrape_configs: Array<{
        job_name: string;
        metrics_path?: string;
        static_configs: Array<{ targets: string[] }>;
      }>;
    };
    const jobs = Object.fromEntries(prometheus.scrape_configs.map((job) => [job.job_name, job]));

    expect(jobs.betterdb.metrics_path).toBe('/api/prometheus/metrics');
    expect(jobs.betterdb.static_configs[0].targets).toEqual(['betterdb:3001']);
    expect(jobs['otel-collector'].static_configs[0].targets).toEqual(['otel-collector:8889']);
  });
});

describe('Prometheus alert rules (docs/alertmanager-rules.yml)', () => {
  const RULES_FILE = path.join(REPO_ROOT, 'docs/alertmanager-rules.yml');
  const SEVERITIES = ['critical', 'warning', 'info'];

  interface AlertRule {
    alert: string;
    expr: string;
    for?: string;
    labels?: Record<string, string>;
    annotations?: Record<string, string>;
  }

  function loadRules(): AlertRule[] {
    const file = parseYaml(readFileSync(RULES_FILE, 'utf8')) as {
      groups: Array<{ name: string; rules: AlertRule[] }>;
    };
    return file.groups.flatMap((group) => group.rules);
  }

  function registeredLabels(): Map<string, string[]> {
    const connections = {
      getConfig: jest.fn().mockReturnValue({ host: '10.0.0.1', port: 6379 }),
      get: jest.fn(),
      list: jest.fn().mockReturnValue([]),
    } as unknown as ConnectionRegistry;
    const config = {
      get: jest.fn((_key: string, fallback?: unknown) => fallback),
    } as unknown as ConfigService;
    const service = new PrometheusService(
      {} as StoragePort,
      connections,
      config,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
    const metrics = service['registry'].getMetricsAsArray() as unknown as Array<{
      name: string;
      labelNames: string[];
    }>;
    return new Map(metrics.map((metric) => [metric.name, [...metric.labelNames]]));
  }

  /** Label names inside every `by (...)` clause of the expression. */
  function byClauses(expr: string): string[][] {
    return [...expr.matchAll(/\bby\s*\(([^)]*)\)/g)].map((match) =>
      match[1]
        .split(',')
        .map((label) => label.trim())
        .filter(Boolean),
    );
  }

  /** Label names inside every `without (...)` clause of the expression. */
  function withoutClauses(expr: string): string[][] {
    return [...expr.matchAll(/\bwithout\s*\(([^)]*)\)/g)].map((match) =>
      match[1]
        .split(',')
        .map((label) => label.trim())
        .filter(Boolean),
    );
  }

  function templatedLabels(rule: AlertRule): string[] {
    const text = Object.values(rule.annotations ?? {}).join('\n');
    return [...new Set([...text.matchAll(/\$labels\.([a-zA-Z_][a-zA-Z0-9_]*)/g)].map((m) => m[1]))];
  }

  const rules = loadRules();

  // Every guard below is only as strong as these two parsers. A pattern that
  // never matches (as a stray control byte in place of \b once did) would let
  // every rule pass, so pin what they extract.
  it('parses by() and without() clauses', () => {
    expect(byClauses('sum by (namespace, job, connection) (x)')).toEqual([
      ['namespace', 'job', 'connection'],
    ]);
    expect(byClauses('sum without (state) (x)')).toEqual([]);
    expect(withoutClauses('sum without (state) (x)')).toEqual([['state']]);
    expect(withoutClauses('sum without(state, node)(x)')).toEqual([['state', 'node']]);
    expect(withoutClauses('sum by (connection) (x)')).toEqual([]);
  });

  // Fleet-wide per monitor: thresholds count across connections, so these
  // aggregate by (namespace, job, instance) and name the monitor, not a
  // connection. instance is the scrape target, so monitor pods behind one
  // Service (one job) are not summed together.
  const FLEET_WIDE = ['BetterDBPersistentAnomalies', 'BetterDBUnresolvedCriticalAnomalies'];
  // Attached by Prometheus at scrape time, so no metric registers them.
  const SCRAPE_LABELS = ['job', 'namespace', 'instance'];

  it('declares each alert once', () => {
    const names = rules.map((rule) => rule.alert);
    expect(new Set(names).size).toBe(names.length);
  });

  it.each(rules.map((rule) => [rule.alert, rule] as const))(
    '%s has a severity, a summary and a description',
    (_name, rule) => {
      expect(SEVERITIES).toContain(rule.labels?.severity);
      expect(rule.annotations?.summary).toBeTruthy();
      expect(rule.annotations?.description).toBeTruthy();
    },
  );

  it.each(rules.map((rule) => [rule.alert, rule] as const))(
    '%s only queries metrics the service registers',
    (_name, rule) => {
      const labels = registeredLabels();
      const used = metricNamesIn(rule.expr);
      expect(used.length).toBeGreaterThan(0);
      for (const name of used) {
        expect(labels.has(name)).toBe(true);
      }
    },
  );

  // An annotation that templates a label the result does not carry renders
  // empty ("Critical anomaly detected on "). The scrape target's `instance`
  // label is the monitor itself, never the monitored instance, so every alert
  // names the instance through `connection` instead.
  it.each(rules.map((rule) => [rule.alert, rule] as const))(
    '%s only templates labels its result carries',
    (_name, rule) => {
      const labels = registeredLabels();
      const metrics = metricNamesIn(rule.expr);
      const aggregations = byClauses(rule.expr);
      const aggregatesWithoutBy =
        /\b(sum|min|max|avg|count)\s*\(/.test(rule.expr) && aggregations.length === 0;

      for (const label of templatedLabels(rule)) {
        expect(label).not.toBe('instance');
        expect(aggregatesWithoutBy).toBe(false);
        if (!SCRAPE_LABELS.includes(label)) {
          for (const metric of metrics) {
            expect(labels.get(metric)).toContain(label);
          }
        }
        for (const kept of aggregations) {
          expect(kept).toContain(label);
        }
      }
    },
  );

  it.each(rules.map((rule) => [rule.alert, rule] as const))(
    '%s names the monitored instance in its summary',
    (_name, rule) => {
      const label = FLEET_WIDE.includes(rule.alert) ? 'job' : 'connection';
      expect(rule.annotations?.summary).toContain(`{{ $labels.${label} }}`);
    },
  );

  // Relabeling aside, a label removed with without() is gone from the result,
  // so templating it renders empty.
  it.each(rules.map((rule) => [rule.alert, rule] as const))(
    '%s does not template a label it aggregates away with without()',
    (_name, rule) => {
      const dropped = withoutClauses(rule.expr).flat();
      for (const label of templatedLabels(rule)) {
        expect(dropped).not.toContain(label);
      }
    },
  );

  it('lists as fleet-wide exactly the rules whose by clause omits connection', () => {
    const omitting = rules
      .filter((rule) => byClauses(rule.expr).some((kept) => !kept.includes('connection')))
      .map((rule) => rule.alert)
      .sort();
    expect(omitting).toEqual([...FLEET_WIDE].sort());
  });

  // Keeping namespace and job stops two releases that watch the same
  // host:port from merging into one alert, and lets namespaced
  // AlertmanagerConfigs match (both labels are simply absent elsewhere).
  it('keeps namespace, job and connection through every aggregation', () => {
    for (const rule of rules) {
      const required = FLEET_WIDE.includes(rule.alert)
        ? ['namespace', 'job', 'instance']
        : ['namespace', 'job', 'connection'];
      for (const kept of byClauses(rule.expr)) {
        expect(kept).toEqual(expect.arrayContaining(required));
      }
    }
  });

  // These counters are created on their first inc(), so a new label set is
  // first scraped already at 1 and increase() alone reports 0 for it.
  const LAZY_COUNTERS = ['betterdb_anomaly_events_total', 'betterdb_correlated_groups_total'];

  it.each(
    rules
      .filter((rule) => LAZY_COUNTERS.some((name) => rule.expr.includes(`increase(${name}`)))
      .map((rule) => [rule.alert, rule] as const),
  )('%s also counts a counter series on its first appearance', (_name, rule) => {
    const windows = [...rule.expr.matchAll(/increase\([^[]+\[(\d+[smh])\]\)/g)].map((m) => m[1]);
    expect(windows.length).toBeGreaterThan(0);
    for (const window of windows) {
      expect(rule.expr).toContain(` offset ${window})`);
      expect(rule.expr).toContain(' unless ');
    }
  });

  it('guards every rule that takes increase() of a lazily created counter', () => {
    const lazyRules = rules.filter((rule) =>
      LAZY_COUNTERS.some((name) => rule.expr.includes(`increase(${name}`)),
    );
    expect(lazyRules.map((rule) => rule.alert).sort()).toEqual([
      'BetterDBAuthAnomaly',
      'BetterDBConnectionLeak',
      'BetterDBCriticalAnomaly',
      'BetterDBMemoryPressure',
      'BetterDBTrafficBurst',
      'BetterDBWarningSpike',
    ]);
  });

  it('ships availability alerts that work under the vitals export profile', () => {
    const availability = (
      parseYaml(readFileSync(RULES_FILE, 'utf8')) as {
        groups: Array<{ name: string; rules: AlertRule[] }>;
      }
    ).groups.find((group) => group.name === 'betterdb-availability-alerts');

    expect(availability?.rules.map((rule) => rule.alert)).toEqual([
      'BetterDBConnectionStale',
      'BetterDBMemoryNearLimit',
      'BetterDBReplicaLinkDown',
      'BetterDBClusterSlotsFailing',
    ]);
    for (const rule of availability?.rules ?? []) {
      for (const name of metricNamesIn(rule.expr)) {
        expect(VITALS_METRICS.has(name)).toBe(true);
      }
    }
  });
});
