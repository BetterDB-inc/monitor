import configuration from './configuration';

const VARS = ['DB_USERNAME', 'DB_PASSWORD', 'DB_NODE_USERNAME', 'DB_NODE_PASSWORD'];

describe('data-node credentials from env', () => {
  const original: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const v of VARS) {
      original[v] = process.env[v];
      delete process.env[v];
    }
    process.env.DB_USERNAME = 'app';
    process.env.DB_PASSWORD = 's3cret';
  });

  afterEach(() => {
    for (const v of VARS) {
      if (original[v] === undefined) delete process.env[v];
      else process.env[v] = original[v];
    }
  });

  const node = () => {
    const { nodeUsername, nodePassword } = configuration().database;
    return { nodeUsername, nodePassword };
  };

  it('leaves both unset when neither is set', () => {
    expect(node()).toEqual({ nodeUsername: undefined, nodePassword: undefined });
  });

  it('takes the username from DB_USERNAME when only the password is set', () => {
    process.env.DB_NODE_PASSWORD = 'node-pw';
    expect(node()).toEqual({ nodeUsername: 'app', nodePassword: 'node-pw' });
  });

  it('never takes the password from DB_PASSWORD: the Sentinel password stays off the data nodes', () => {
    process.env.DB_NODE_USERNAME = 'monitor';
    expect(node()).toEqual({ nodeUsername: 'monitor', nodePassword: undefined });
  });

  it('keeps an empty value as set', () => {
    process.env.DB_NODE_USERNAME = '';
    process.env.DB_NODE_PASSWORD = '';
    expect(node()).toEqual({ nodeUsername: '', nodePassword: '' });
  });
});
