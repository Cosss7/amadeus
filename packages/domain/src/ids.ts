import { createHash, randomUUID } from 'node:crypto';
import type { AgentExecutionConfig, PostAuthor } from '@amadeus/contract';
import { DateTime, Effect } from 'effect';

export const LOCAL_USER_ID = 'local-user' as const;
export const LOCAL_USER_NAME = '你' as const;

export const LOCAL_USER_AUTHOR: PostAuthor = {
  kind: 'user',
  id: LOCAL_USER_ID,
  name: LOCAL_USER_NAME,
};

export const ROUTER_AGENT_ID = 'router-christina' as const;
export const ROUTER_AGENT_NAME = 'Christina' as const;

export const ROUTER_AUTHOR: PostAuthor = {
  kind: 'agent',
  id: ROUTER_AGENT_ID,
  name: ROUTER_AGENT_NAME,
};

export const newProjectId = (): string => `proj-${randomUUID()}`;
export const newDirectoryBindingId = (): string => `dir-${randomUUID()}`;
export const newAgentId = (): string => `agent-${randomUUID()}`;
export const newThreadId = (): string => `thr-${randomUUID()}`;
export const newPostId = (): string => `post-${randomUUID()}`;
export const newThreadAgentId = (): string => `ta-${randomUUID()}`;
export const newSessionId = (): string => `sess-${randomUUID()}`;
export const newWorkspaceId = (): string => `ws-${randomUUID()}`;
export const newCommandId = (): string => `cmd-${randomUUID()}`;
export const newWorkId = (): string => `work-${randomUUID()}`;
export const newRunId = (): string => `run-${randomUUID()}`;

const THREAD_AGENT_CODENAMES = [
  'alpha',
  'bravo',
  'charlie',
  'delta',
  'echo',
  'foxtrot',
  'golf',
  'hotel',
  'india',
  'juliet',
  'kilo',
  'lima',
  'mike',
  'november',
  'oscar',
  'papa',
  'quebec',
  'romeo',
  'sierra',
  'tango',
  'uniform',
  'victor',
  'whiskey',
  'xray',
  'yankee',
  'zulu',
] as const;

export function allocateThreadAgentName(registeredName: string, existingNames: Iterable<string>): string {
  const taken = new Set<string>();
  for (const name of existingNames) {
    taken.add(name.trim().toLowerCase());
  }
  const base = registeredName.trim();

  for (const codename of THREAD_AGENT_CODENAMES) {
    const candidate = `${base}-${codename}`;
    if (!taken.has(candidate.toLowerCase())) {
      return candidate;
    }
  }

  let round = 2;
  while (true) {
    for (const codename of THREAD_AGENT_CODENAMES) {
      const candidate = `${base}-${codename}-${round}`;
      if (!taken.has(candidate.toLowerCase())) {
        return candidate;
      }
    }
    round += 1;
  }
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? 'null' : canonicalJson(item))).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort();
  const entries = keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`);
  return `{${entries.join(',')}}`;
}

export function fingerprintPayload(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value), 'utf8').digest('hex');
}

export function normalizeExecutionConfig(config: AgentExecutionConfig): AgentExecutionConfig {
  const profile = config.options?.profile?.trim();
  const reasoningEffort = config.options?.reasoningEffort?.trim();
  const options =
    (profile !== undefined && profile.length > 0) || (reasoningEffort !== undefined && reasoningEffort.length > 0)
      ? {
          ...(profile !== undefined && profile.length > 0 ? { profile } : {}),
          ...(reasoningEffort !== undefined && reasoningEffort.length > 0 ? { reasoningEffort } : {}),
        }
      : undefined;
  const model = config.model?.trim();

  return {
    driverId: config.driverId.trim(),
    ...(model !== undefined && model.length > 0 ? { model } : {}),
    ...(options !== undefined ? { options } : {}),
  };
}

export function isSameExecutionConfig(
  a: AgentExecutionConfig | undefined,
  b: AgentExecutionConfig | undefined,
): boolean {
  if (a === undefined && b === undefined) {
    return true;
  }
  if (a === undefined || b === undefined) {
    return false;
  }
  return canonicalJson(normalizeExecutionConfig(a)) === canonicalJson(normalizeExecutionConfig(b));
}

export function normalizeTags(tags: ReadonlyArray<string> | undefined): Array<string> {
  if (tags === undefined) {
    return [];
  }
  const seen = new Set<string>();
  const result: Array<string> = [];
  for (const raw of tags) {
    const trimmed = raw.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

export function extractPostExcerpt(body: string, maxLength = 160): string {
  const collapsed = body.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= maxLength) {
    return collapsed;
  }
  return `${collapsed.slice(0, Math.max(1, maxLength - 1)).trimEnd()}…`;
}

export const nowIso: Effect.Effect<string> = Effect.map(DateTime.now, DateTime.formatIso);
