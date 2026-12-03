import { createHash, randomUUID } from 'node:crypto';
import { BadRequestError, type AgentExecutionConfig, type PostAuthor } from '@amadeus/contract';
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
    taken.add(normalizeUnicodeNameKey(name));
  }
  const base = registeredName.trim().normalize('NFC');

  for (const codename of THREAD_AGENT_CODENAMES) {
    const candidate = `${base}-${codename}`;
    if (!taken.has(normalizeUnicodeNameKey(candidate))) {
      return candidate;
    }
  }

  let round = 2;
  while (true) {
    for (const codename of THREAD_AGENT_CODENAMES) {
      const candidate = `${base}-${codename}-${round}`;
      if (!taken.has(normalizeUnicodeNameKey(candidate))) {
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

const VALID_AGENT_NAME_PATTERN = /^[\p{L}\p{N}\p{M}_-]+(?:\.[\p{L}\p{N}\p{M}_-]+)*$/u;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;

export const MAX_POST_BODY_BYTES = 512 * 1024; // 512 KiB

export function validatePostBodySize(body: string): Effect.Effect<void, BadRequestError> {
  const byteLength = Buffer.byteLength(body, 'utf8');
  if (byteLength > MAX_POST_BODY_BYTES) {
    return Effect.fail(
      new BadRequestError({
        message: `Post body exceeds maximum size of ${MAX_POST_BODY_BYTES} bytes (got ${byteLength} bytes)`,
      }),
    );
  }
  return Effect.void;
}

export function isValidAgentName(name: string): boolean {
  return VALID_AGENT_NAME_PATTERN.test(name);
}

export function normalizeUnicodeNameKey(name: string): string {
  return name.trim().normalize('NFC').toLowerCase();
}

export function validateAndNormalizeTags(
  tags: ReadonlyArray<string> | undefined,
): Effect.Effect<Array<string>, BadRequestError> {
  if (tags === undefined) {
    return Effect.succeed([]);
  }
  const seen = new Set<string>();
  const result: Array<string> = [];
  for (const raw of tags) {
    if (CONTROL_CHAR_PATTERN.test(raw)) {
      return Effect.fail(new BadRequestError({ message: 'Thread tags cannot contain newlines or control characters' }));
    }
    const trimmed = raw.trim();
    if (trimmed.length === 0) {
      return Effect.fail(new BadRequestError({ message: 'Thread tags cannot be empty or whitespace-only' }));
    }
    if (seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    result.push(trimmed);
  }
  return Effect.succeed(result);
}

export function normalizeTags(tags: ReadonlyArray<string> | undefined): Array<string> {
  if (tags === undefined) {
    return [];
  }
  const seen = new Set<string>();
  const result: Array<string> = [];
  for (const raw of tags) {
    if (CONTROL_CHAR_PATTERN.test(raw)) {
      continue;
    }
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
