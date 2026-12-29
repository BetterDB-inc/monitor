import type { DatabasePort } from '../common/interfaces/database-port.interface';
import { INDEX_NAME_RE, parseVectorIndexInfo } from '../database/parsers/vector-index.parser';
import { valkeySearchInParts, type AiKeyRouter } from './ai-key-router.service';

export interface AiIndexInfo {
  numDocs: number;
  memorySizeMb: number;
  indexingState: string;
}

/**
 * FT.INFO of an instance's index. In a Valkey cluster the index is in parts,
 * one on each primary: the counts are summed over them, and it is indexing
 * while any of them is. Outside cluster mode, and on Redis, which answers for
 * the cluster from any node, it is read once.
 */
export async function readAiIndex(
  keys: AiKeyRouter,
  connectionId: string | undefined,
  client: DatabasePort,
  indexName: string,
): Promise<AiIndexInfo> {
  if (!valkeySearchInParts(client)) return client.getVectorIndexInfo(indexName);
  if (!INDEX_NAME_RE.test(indexName)) throw new Error(`Invalid index name: ${indexName}`);
  const parts = (await keys.indexInfos(connectionId, indexName)).map((raw) =>
    parseVectorIndexInfo(indexName, raw),
  );
  return {
    numDocs: parts.reduce((sum, info) => sum + info.numDocs, 0),
    memorySizeMb: parts.reduce((sum, info) => sum + info.memorySizeMb, 0),
    indexingState: parts.some((info) => info.indexingState === 'indexing') ? 'indexing' : 'indexed',
  };
}
