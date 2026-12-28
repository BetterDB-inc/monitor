import * as https from 'https';
import { InClusterKubeClient, KUBE_MAX_SOCKETS } from '../operators/kube-client';

jest.mock('https', () => ({
  Agent: jest.fn(),
  request: jest.fn(() => ({ on: jest.fn(), write: jest.fn(), end: jest.fn() })),
}));

describe('InClusterKubeClient', () => {
  const env = { KUBERNETES_SERVICE_HOST: '10.96.0.1', KUBERNETES_SERVICE_PORT: '443' };
  const read = (path: string) => Buffer.from(path.endsWith('token') ? 'token' : 'ca');

  it('keeps a few connections to the API server open, however many calls wait', () => {
    const client = new InClusterKubeClient(env, read);

    for (let call = 0; call < 20; call++) void client.get(`/api/v1/pods?call=${call}`);

    expect(https.Agent).toHaveBeenCalledTimes(1);
    expect(https.Agent).toHaveBeenCalledWith(
      expect.objectContaining({ keepAlive: true, maxSockets: KUBE_MAX_SOCKETS }),
    );
    expect(KUBE_MAX_SOCKETS).toBeLessThanOrEqual(8);
    expect(https.request).toHaveBeenCalledTimes(20);
  });
});
