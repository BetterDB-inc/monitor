import type { ExecutionJob } from '../execution/execution-job';
import type { HashFieldTtlContext } from '../execution/hash-field-ttl';

// The worker's notices must survive a run that ends early. migrateKey is mocked to
// record what a forced run to a target without HFE records, then the run is cut short.
jest.mock('../execution/type-handlers', () => ({
  migrateKey: jest.fn(async (_s: unknown, _t: unknown, key: string, type: string, opts: { hashFieldTtl: HashFieldTtlContext }) => {
    opts.hashFieldTtl.fieldTtlsDropped += 2;
    return { key, type, ok: true };
  }),
}));

const source = {
  connect: jest.fn().mockResolvedValue(undefined),
  dbsize: jest.fn().mockResolvedValue(10),
  scan: jest.fn(),
  pipeline: jest.fn(() => {
    const p: { type: jest.Mock; exec: jest.Mock } = {
      type: jest.fn((): unknown => p),
      exec: jest.fn().mockResolvedValue([[null, 'hash']]),
    };
    return p;
  }),
  quit: jest.fn().mockResolvedValue('OK'),
  disconnect: jest.fn(),
};
const target = {
  connect: jest.fn().mockResolvedValue(undefined),
  quit: jest.fn().mockResolvedValue('OK'),
  disconnect: jest.fn(),
};

jest.mock('../execution/client-factory', () => ({
  createClient: jest.fn(() => source),
  createTargetClient: jest.fn(() => target),
  attachTlsRefresh: jest.fn(),
  nodeClientAuthOptions: jest.fn(() => ({})),
}));

import { runCommandMigration } from '../execution/command-migration-worker';

function newJob(): ExecutionJob {
  return { status: 'running', logs: [], notices: [], keysTransferred: 0, keysSkipped: 0, totalKeys: 0, progress: 0 } as unknown as ExecutionJob;
}

const opts = (job: ExecutionJob) => ({
  sourceConfig: { host: 'src', port: 6379 } as never,
  targetConfig: { host: 'tgt', port: 6379 } as never,
  sourceIsCluster: false,
  targetIsCluster: false,
  job,
  maxLogLines: 100,
  dropFieldTtls: true,
});

describe('command-migration-worker / hash field TTL notices on early exit', () => {
  beforeEach(() => source.scan.mockReset());

  it('records the dropped field TTLs when a later SCAN fails', async () => {
    source.scan
      .mockResolvedValueOnce(['5', ['h:1']])
      .mockRejectedValueOnce(new Error('connection lost'));
    const job = newJob();

    await expect(runCommandMigration(opts(job))).rejects.toThrow('connection lost');

    expect(job.notices).toEqual([expect.stringContaining('dropped on 2 field(s)')]);
  });

  it('records the dropped field TTLs when the run is cancelled', async () => {
    const job = newJob();
    source.scan.mockImplementationOnce(async () => {
      return ['5', ['h:1']];
    }).mockImplementationOnce(async () => {
      (job as { status: string }).status = 'cancelled';
      return ['5', []];
    });

    await runCommandMigration(opts(job));

    expect(job.notices).toEqual([expect.stringContaining('dropped on 2 field(s)')]);
  });
});
