import type { MentionView } from '@amadeus/contract';
import { Effect, Schema } from 'effect';
import { LOCAL_USER_ID, LOCAL_USER_NAME, ROUTER_AGENT_ID, ROUTER_AGENT_NAME } from './ids.ts';

export interface MentionableTargetItem {
  readonly id: string;
  readonly name: string;
}

export interface MentionableTargets {
  readonly registeredAgents: ReadonlyArray<MentionableTargetItem>;
  readonly threadAgents: ReadonlyArray<MentionableTargetItem>;
}

export interface ParsedWorkerMention {
  readonly mention?: MentionView | undefined;
  readonly targetsHumanUser: boolean;
}

export class MentionValidationError extends Schema.TaggedError<MentionValidationError>()('MentionValidationError', {
  message: Schema.String,
}) {}

interface MentionCandidate {
  readonly alias: string;
  readonly aliasLower: string;
  readonly target: MentionView;
}

const PRECEDING_EMAIL_OR_WORD_CHAR = /[A-Za-z0-9._%+-]/;
const ASCII_IDENT_CONTINUE = /[A-Za-z0-9_-]/;
const RAW_TOKEN_PATTERN = /^[^\s@.,!?;:()[\]{}<>"'`，。！？；：（）【】《》、—…~]+/u;
const IGNORED_START_CHAR = /^[\s@.,!?;:()[\]{}<>"'`，。！？；：（）【】《》、—…~]/u;

/**
 * Replaces Markdown fenced code blocks and inline code spans with spaces while
 * preserving line structure so `@mentions` inside code are ignored.
 */
export function stripMarkdownCode(input: string): string {
  const lines = input.split('\n');
  const withoutFences: Array<string> = [];

  let activeFenceChar: '`' | '~' | null = null;
  let activeFenceLen = 0;

  for (const line of lines) {
    const trimmed = line.replace(/\r$/, '');
    if (activeFenceChar === null) {
      const openMatch = /^ {0,3}(`{3,}|~{3,})/.exec(trimmed);
      if (openMatch !== null) {
        const fence = openMatch[1]!;
        // Backtick info strings cannot contain backticks in CommonMark.
        const rest = trimmed.slice(openMatch[0].length);
        if (fence[0] === '~' || !rest.includes('`')) {
          activeFenceChar = fence[0] as '`' | '~';
          activeFenceLen = fence.length;
          withoutFences.push('');
          continue;
        }
      }
      withoutFences.push(trimmed);
    } else {
      const closePattern = activeFenceChar === '`' ? /^ {0,3}(`{3,})[ \t]*$/ : /^ {0,3}(~{3,})[ \t]*$/;
      const closeMatch = closePattern.exec(trimmed);
      if (closeMatch !== null && closeMatch[1]!.length >= activeFenceLen) {
        activeFenceChar = null;
        activeFenceLen = 0;
      }
      withoutFences.push('');
    }
  }

  const text = withoutFences.join('\n');
  let result = '';
  let i = 0;

  while (i < text.length) {
    if (text[i] === '`') {
      let tickLen = 0;
      while (i + tickLen < text.length && text[i + tickLen] === '`') {
        tickLen += 1;
      }

      // Search for matching closing backtick run of exact length `tickLen`.
      let closePos = -1;
      let j = i + tickLen;
      while (j < text.length) {
        if (text[j] === '`') {
          let runLen = 0;
          while (j + runLen < text.length && text[j + runLen] === '`') {
            runLen += 1;
          }
          if (runLen === tickLen) {
            closePos = j + runLen;
            break;
          }
          j += runLen;
          continue;
        }
        j += 1;
      }

      if (closePos !== -1) {
        result += ' '.repeat(closePos - i);
        i = closePos;
        continue;
      }

      result += '`'.repeat(tickLen);
      i += tickLen;
      continue;
    }

    result += text[i];
    i += 1;
  }

  return result;
}

function buildCandidates(targets: MentionableTargets): ReadonlyArray<MentionCandidate> {
  const candidates: Array<MentionCandidate> = [];

  const humanTarget: MentionView = {
    kind: 'user',
    id: LOCAL_USER_ID,
    name: LOCAL_USER_NAME,
  };
  for (const alias of [LOCAL_USER_NAME, 'you', LOCAL_USER_ID]) {
    candidates.push({ alias, aliasLower: alias.toLowerCase(), target: humanTarget });
  }

  const routerTarget: MentionView = {
    kind: 'router_agent',
    id: ROUTER_AGENT_ID,
    name: ROUTER_AGENT_NAME,
  };
  candidates.push({
    alias: ROUTER_AGENT_NAME,
    aliasLower: ROUTER_AGENT_NAME.toLowerCase(),
    target: routerTarget,
  });

  for (const ta of targets.threadAgents) {
    const trimmed = ta.name.trim();
    if (trimmed.length > 0) {
      candidates.push({
        alias: trimmed,
        aliasLower: trimmed.toLowerCase(),
        target: { kind: 'thread_agent', id: ta.id, name: ta.name },
      });
    }
  }

  for (const ra of targets.registeredAgents) {
    const trimmed = ra.name.trim();
    if (trimmed.length > 0) {
      candidates.push({
        alias: trimmed,
        aliasLower: trimmed.toLowerCase(),
        target: { kind: 'registered_agent', id: ra.id, name: ra.name },
      });
    }
  }

  return candidates;
}

function isValidMatchBoundary(text: string, endOffset: number): boolean {
  if (endOffset >= text.length) {
    return true;
  }
  const nextChar = text[endOffset]!;
  return !ASCII_IDENT_CONTINUE.test(nextChar);
}

export function parseWorkerMentionSync(
  body: string,
  targets: MentionableTargets,
): { readonly ok: true; readonly value: ParsedWorkerMention } | { readonly ok: false; readonly message: string } {
  const stripped = stripMarkdownCode(body);
  const candidates = buildCandidates(targets);
  const distinctTargets = new Map<string, MentionView>();

  let i = 0;
  while (i < stripped.length) {
    if (stripped[i] !== '@') {
      i += 1;
      continue;
    }

    // Ignore email-like tokens or mid-word `@` symbols (e.g. `foo@bar.com`).
    if (i > 0 && PRECEDING_EMAIL_OR_WORD_CHAR.test(stripped[i - 1]!)) {
      i += 1;
      continue;
    }

    const afterAt = stripped.slice(i + 1);
    if (afterAt.length === 0 || IGNORED_START_CHAR.test(afterAt)) {
      i += 1;
      continue;
    }

    const afterAtLower = afterAt.toLowerCase();

    // Find longest matching candidate(s) with valid boundary.
    let bestLen = 0;
    const matchedCandidates: Array<MentionCandidate> = [];

    for (const candidate of candidates) {
      const len = candidate.alias.length;
      if (len < bestLen || len > afterAt.length) {
        continue;
      }
      if (!afterAtLower.startsWith(candidate.aliasLower)) {
        continue;
      }
      if (!isValidMatchBoundary(stripped, i + 1 + len)) {
        continue;
      }
      if (len > bestLen) {
        bestLen = len;
        matchedCandidates.length = 0;
        matchedCandidates.push(candidate);
      } else {
        matchedCandidates.push(candidate);
      }
    }

    if (matchedCandidates.length === 0) {
      const tokenMatch = RAW_TOKEN_PATTERN.exec(afterAt);
      const token = tokenMatch !== null ? tokenMatch[0] : afterAt.slice(0, 32);
      return {
        ok: false,
        message: `Unknown @mention target "@${token}". Use a valid participant name in this Thread, a registered Agent name, @Christina, or @你.`,
      };
    }

    // Prefer exact-case matches if any exist at the longest length.
    const rawSlice = afterAt.slice(0, bestLen);
    const exactMatches = matchedCandidates.filter((c) => c.alias === rawSlice);
    const effectiveMatches = exactMatches.length > 0 ? exactMatches : matchedCandidates;

    const uniqueAtPos = new Map<string, MentionView>();
    for (const m of effectiveMatches) {
      uniqueAtPos.set(`${m.target.kind}:${m.target.id}`, m.target);
    }

    if (uniqueAtPos.size > 1) {
      const names = [...uniqueAtPos.values()].map((t) => `${t.name} (${t.kind})`).join(', ');
      return {
        ok: false,
        message: `Ambiguous @mention "@${rawSlice}" matches multiple targets: ${names}.`,
      };
    }

    const resolved = [...uniqueAtPos.values()][0]!;
    distinctTargets.set(`${resolved.kind}:${resolved.id}`, resolved);
    i += 1 + bestLen;
  }

  if (distinctTargets.size === 0) {
    return { ok: true, value: { targetsHumanUser: false } };
  }

  if (distinctTargets.size > 1) {
    const names = [...distinctTargets.values()].map((t) => `@${t.name}`).join(', ');
    return {
      ok: false,
      message: `Multiple distinct @mentions are not allowed in a single post: ${names}. Mention at most one target.`,
    };
  }

  const mention = [...distinctTargets.values()][0]!;
  return {
    ok: true,
    value: {
      mention,
      targetsHumanUser: mention.kind === 'user',
    },
  };
}

export const parseWorkerMention = (
  body: string,
  targets: MentionableTargets,
): Effect.Effect<ParsedWorkerMention, MentionValidationError> => {
  const result = parseWorkerMentionSync(body, targets);
  return result.ok
    ? Effect.succeed(result.value)
    : Effect.fail(new MentionValidationError({ message: result.message }));
};
