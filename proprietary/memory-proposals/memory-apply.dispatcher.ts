import { Injectable } from '@nestjs/common';
import { MemoryStore } from '@betterdb/agent-memory';
import type { StoredMemoryProposal } from '@betterdb/shared';
import { AiKeyRouter, type KeyCommands } from '@app/ai-observability/ai-key-router.service';
import { APPLY_DISPATCH_TIMEOUT_MS, MemoryApplyTimeoutError } from './apply-timing';

export interface ApplyOutcome {
  actualAffected: number;
  durationMs: number;
  details: Record<string, unknown>;
}

@Injectable()
export class MemoryApplyDispatcher {
  private timeoutMs = APPLY_DISPATCH_TIMEOUT_MS;

  constructor(private readonly keys: AiKeyRouter) {}

  configureForTesting(options: { timeoutMs?: number }): void {
    if (options.timeoutMs !== undefined) {
      this.timeoutMs = options.timeoutMs;
    }
  }

  async dispatch(proposal: StoredMemoryProposal): Promise<ApplyOutcome> {
    // Bounded so a dispatch always terminates before the stale sweep could
    // consider it dead. The forget itself cannot be cancelled, so a timeout
    // abandons it and records a failure rather than claiming a clean result.
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(new MemoryApplyTimeoutError(proposal.id, this.timeoutMs));
      }, this.timeoutMs);
    });
    try {
      return await Promise.race([this.run(proposal), deadline]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async run(proposal: StoredMemoryProposal): Promise<ApplyOutcome> {
    const start = Date.now();
    // On a cluster each key's command goes to the primary that owns it.
    const client = this.keys.commandsFor(proposal.connection_id);
    const payload = proposal.proposal_payload;

    if (payload.target_kind === 'id') {
      const store = new MemoryStore({ client, name: proposal.store_name });
      const removed = await store.forget(payload.memory_id);
      return {
        actualAffected: removed ? 1 : 0,
        durationMs: Date.now() - start,
        details: { target_kind: 'id', memory_id: payload.memory_id, removed },
      };
    }

    // The memories are on every primary of a cluster: none is forgotten
    // unless each answers and the search finds the memories of all of them.
    await this.keys.assertPrimariesAnswer(proposal.connection_id);
    await this.keys.assertSearchCoversCluster(
      proposal.connection_id,
      `${proposal.store_name}:mem:idx`,
    );
    const counted = countingDeletes(client);
    const store = new MemoryStore({ client: counted.client, name: proposal.store_name });
    let removed: number;
    try {
      removed = await store.forgetByScope({ ...(payload.scope ?? {}), tags: payload.tags });
    } catch (err) {
      if (counted.deleted() === 0) throw err;
      throw new Error(
        `${err instanceof Error ? err.message : err} (${counted.deleted()} memories deleted before it)`,
      );
    }
    return {
      actualAffected: removed,
      durationMs: Date.now() - start,
      details: {
        target_kind: 'scope',
        scope: payload.scope ?? {},
        tags: payload.tags ?? [],
        removed,
      },
    };
  }
}

// The store deletes in batches and throws away its count when one fails.
function countingDeletes(client: KeyCommands): { client: KeyCommands; deleted: () => number } {
  let deleted = 0;
  return {
    client: {
      call: async (command, ...args) => {
        const reply = await client.call(command, ...args);
        if (command.toUpperCase() === 'DEL') deleted += Number(reply);
        return reply;
      },
    },
    deleted: () => deleted,
  };
}
