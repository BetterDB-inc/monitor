import type { AiKeyRouter } from '../ai-key-router.service';

interface OwnClientRegistry {
  get(connectionId?: string): { getClient(): unknown };
}

/** The router as outside cluster mode: every key is on the connection's own client. */
export function ownClientKeys(
  registry: OwnClientRegistry = { get: () => ({ getClient: () => ({}) }) },
): AiKeyRouter {
  const own = (connectionId?: string) => registry.get(connectionId).getClient();
  return {
    clientFor: own,
    commandsFor: own,
    writerFor: own,
    assertPrimariesAnswer: async () => [],
    assertSearchCoversCluster: async () => undefined,
    throughAgent: () => false,
  } as unknown as AiKeyRouter;
}
