import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { AgentRole } from '@amadeus/contract';
import { Context, Effect, Layer } from 'effect';

export interface ToolTokenGrant {
  readonly token: string;
  readonly runId: string;
  readonly role: AgentRole;
  readonly projectId: string;
  readonly threadId: string;
  readonly sessionId: string;
  readonly threadAgentId?: string | undefined;
}

export type IssueToolTokenInput = Omit<ToolTokenGrant, 'token'>;

interface StoredGrant {
  readonly grant: ToolTokenGrant;
  readonly tokenBytes: Buffer;
}

function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

export class ToolTokenRegistry extends Context.Service<
  ToolTokenRegistry,
  {
    readonly issue: (grant: IssueToolTokenInput) => Effect.Effect<ToolTokenGrant>;
    readonly verify: (token: string) => Effect.Effect<ToolTokenGrant | undefined>;
    readonly revokeByRun: (runId: string) => Effect.Effect<void>;
  }
>()('@amadeus/execution/ToolTokenRegistry') {
  static readonly layer = Layer.effect(
    ToolTokenRegistry,
    Effect.sync(() => {
      const byTokenHash = new Map<string, StoredGrant>();
      const hashesByRun = new Map<string, Set<string>>();

      const issue = (input: IssueToolTokenInput): Effect.Effect<ToolTokenGrant> =>
        Effect.sync(() => {
          const token = randomBytes(32).toString('base64url');
          const tokenHash = hashToken(token);
          const grant: ToolTokenGrant = {
            token,
            runId: input.runId,
            role: input.role,
            projectId: input.projectId,
            threadId: input.threadId,
            sessionId: input.sessionId,
            ...(input.threadAgentId !== undefined ? { threadAgentId: input.threadAgentId } : {}),
          };
          byTokenHash.set(tokenHash, {
            grant,
            tokenBytes: Buffer.from(token, 'utf8'),
          });
          let runHashes = hashesByRun.get(input.runId);
          if (runHashes === undefined) {
            runHashes = new Set<string>();
            hashesByRun.set(input.runId, runHashes);
          }
          runHashes.add(tokenHash);
          return grant;
        });

      const verify = (token: string): Effect.Effect<ToolTokenGrant | undefined> =>
        Effect.sync(() => {
          if (token.length === 0) {
            return undefined;
          }
          const stored = byTokenHash.get(hashToken(token));
          if (stored === undefined) {
            return undefined;
          }
          const candidate = Buffer.from(token, 'utf8');
          if (candidate.length !== stored.tokenBytes.length) {
            return undefined;
          }
          return timingSafeEqual(candidate, stored.tokenBytes) ? stored.grant : undefined;
        });

      const revokeByRun = (runId: string): Effect.Effect<void> =>
        Effect.sync(() => {
          const runHashes = hashesByRun.get(runId);
          if (runHashes === undefined) {
            return;
          }
          for (const tokenHash of runHashes) {
            byTokenHash.delete(tokenHash);
          }
          hashesByRun.delete(runId);
        });

      return ToolTokenRegistry.of({
        issue,
        verify,
        revokeByRun,
      });
    }),
  );
}
