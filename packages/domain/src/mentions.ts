import type { MentionView } from '@amadeus/contract';
import { Effect, Schema } from 'effect';
import { LOCAL_USER_ID, LOCAL_USER_NAME, normalizeUnicodeNameKey, ROUTER_AGENT_ID, ROUTER_AGENT_NAME } from './ids.ts';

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
  readonly aliasKey: string;
  readonly target: MentionView;
}

const PRECEDING_NON_MENTION_CHAR = /[A-Za-z0-9._%+\-/\\]/;
const MENTION_TOKEN_PATTERN = /^[\p{L}\p{N}\p{M}_-]+(?:\.[\p{L}\p{N}\p{M}_-]+)*/u;
const IGNORED_START_CHAR = /^[\s@.,!?;:()[\]{}<>"'`，。！？；：（）【】《》、—…~]/u;

function countBlockquoteDepth(prefix: string): number {
  let count = 0;
  for (let i = 0; i < prefix.length; i += 1) {
    if (prefix[i] === '>') {
      count += 1;
    }
  }
  return count;
}

/**
 * Replaces Markdown fenced code blocks (including indented/blockquoted fences),
 * inline code spans, and backslash-escaped `\@` sequences with spaces while
 * preserving line structure so `@mentions` inside code or escaped text are ignored.
 */
export function stripMarkdownCode(input: string): string {
  const lines = input.split('\n');
  const withoutFences: Array<string> = [];

  let activeFenceChar: '`' | '~' | null = null;
  let activeFenceLen = 0;
  let activeBlockquoteDepth = 0;

  for (const line of lines) {
    const trimmed = line.replace(/\r$/, '');
    const bqPrefixMatch = /^((?: {0,3}> ?)*)/.exec(trimmed);
    const bqPrefix = bqPrefixMatch?.[1] ?? '';
    const bqDepth = countBlockquoteDepth(bqPrefix);
    const bodyAfterBq = trimmed.slice(bqPrefix.length);

    if (activeFenceChar !== null && bqDepth < activeBlockquoteDepth) {
      // Leaving a blockquote closes any fenced code block opened inside it.
      activeFenceChar = null;
      activeFenceLen = 0;
      activeBlockquoteDepth = 0;
    }

    if (activeFenceChar === null) {
      const openMatch = /^[ \t]*(`{3,}|~{3,})(.*)$/.exec(bodyAfterBq);
      if (openMatch !== null) {
        const fence = openMatch[1]!;
        const rest = openMatch[2] ?? '';
        // Backtick info strings cannot contain backticks in CommonMark.
        if (fence[0] === '~' || !rest.includes('`')) {
          activeFenceChar = fence[0] as '`' | '~';
          activeFenceLen = fence.length;
          activeBlockquoteDepth = bqDepth;
          withoutFences.push('');
          continue;
        }
      }
      withoutFences.push(trimmed);
    } else {
      const closePattern = activeFenceChar === '`' ? /^[ \t]*(`{3,})[ \t]*$/ : /^[ \t]*(~{3,})[ \t]*$/;
      const closeMatch = closePattern.exec(bodyAfterBq);
      if (closeMatch !== null && closeMatch[1]!.length >= activeFenceLen) {
        activeFenceChar = null;
        activeFenceLen = 0;
        activeBlockquoteDepth = 0;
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
      // Terminate at blank-line paragraph boundaries (`\n[ \t]*\n`, CommonMark §6.1)
      // so an isolated backtick in an earlier paragraph never swallows later `@mentions`.
      let closePos = -1;
      let j = i + tickLen;
      while (j < text.length) {
        if (text[j] === '\n') {
          let k = j + 1;
          while (k < text.length && (text[k] === ' ' || text[k] === '\t')) {
            k += 1;
          }
          if (k < text.length && text[k] === '\n') {
            break;
          }
        }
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

    // Handle backslash-escaped `\@` outside code spans (odd count of backslashes escapes `@`).
    if (text[i] === '\\') {
      let slashLen = 0;
      while (i + slashLen < text.length && text[i + slashLen] === '\\') {
        slashLen += 1;
      }
      if (slashLen % 2 === 1 && text[i + slashLen] === '@') {
        result += '\\'.repeat(slashLen - 1) + '  ';
        i += slashLen + 1;
        continue;
      }
      result += '\\'.repeat(slashLen);
      i += slashLen;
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
    candidates.push({ alias, aliasKey: normalizeUnicodeNameKey(alias), target: humanTarget });
  }

  const routerTarget: MentionView = {
    kind: 'router_agent',
    id: ROUTER_AGENT_ID,
    name: ROUTER_AGENT_NAME,
  };
  candidates.push({
    alias: ROUTER_AGENT_NAME,
    aliasKey: normalizeUnicodeNameKey(ROUTER_AGENT_NAME),
    target: routerTarget,
  });

  for (const ta of targets.threadAgents) {
    const trimmed = ta.name.trim();
    if (trimmed.length > 0) {
      candidates.push({
        alias: trimmed,
        aliasKey: normalizeUnicodeNameKey(trimmed),
        target: { kind: 'thread_agent', id: ta.id, name: ta.name },
      });
    }
  }

  for (const ra of targets.registeredAgents) {
    const trimmed = ra.name.trim();
    if (trimmed.length > 0) {
      candidates.push({
        alias: trimmed,
        aliasKey: normalizeUnicodeNameKey(trimmed),
        target: { kind: 'registered_agent', id: ra.id, name: ra.name },
      });
    }
  }

  return candidates;
}

export function parseWorkerMentionSync(
  body: string,
  targets: MentionableTargets,
): { readonly ok: true; readonly value: ParsedWorkerMention } | { readonly ok: false; readonly message: string } {
  const stripped = stripMarkdownCode(body);
  const candidates = buildCandidates(targets);
  const foundMentions: Array<MentionView> = [];

  let i = 0;
  let lastMentionEnd = -1;
  while (i < stripped.length) {
    if (stripped[i] !== '@') {
      i += 1;
      continue;
    }

    // Ignore email-like tokens, mid-word `@`, or scoped package paths (`packages/@amadeus/contract`),
    // EXCEPT when this `@` immediately follows a previous mention (e.g. `@coder@Christina`).
    if (i > 0 && i !== lastMentionEnd && PRECEDING_NON_MENTION_CHAR.test(stripped[i - 1]!)) {
      i += 1;
      continue;
    }

    const afterAt = stripped.slice(i + 1);
    if (afterAt.length === 0 || IGNORED_START_CHAR.test(afterAt)) {
      i += 1;
      continue;
    }

    // Extract the complete Unicode mention token first so prefixes like `@你们` or `@gpt-4.1`
    // are never truncated into `@你` or `@gpt-4`.
    const tokenMatch = MENTION_TOKEN_PATTERN.exec(afterAt);
    if (tokenMatch === null) {
      i += 1;
      continue;
    }

    const token = tokenMatch[0];
    const tokenKey = normalizeUnicodeNameKey(token);
    const matchedCandidates = candidates.filter((candidate) => candidate.aliasKey === tokenKey);

    if (matchedCandidates.length === 0) {
      return {
        ok: false,
        message: `Unknown @mention target "@${token}". Use a valid participant name in this Thread, a registered Agent name, @Christina, or @你.`,
      };
    }

    // Prefer exact-case matches when present.
    const exactMatches = matchedCandidates.filter((c) => c.alias.normalize('NFC') === token.normalize('NFC'));
    const effectiveMatches = exactMatches.length > 0 ? exactMatches : matchedCandidates;

    const uniqueAtPos = new Map<string, MentionView>();
    for (const m of effectiveMatches) {
      uniqueAtPos.set(`${m.target.kind}:${m.target.id}`, m.target);
    }

    let resolved: MentionView | undefined;
    if (uniqueAtPos.size === 1) {
      resolved = [...uniqueAtPos.values()][0]!;
    } else {
      // If a ThreadAgent in this Thread shares a name with a global RegisteredAgent,
      // prefer the unique ThreadAgent participant so existing Thread sessions are not shadowed.
      const threadAgentMatches = [...uniqueAtPos.values()].filter((t) => t.kind === 'thread_agent');
      const nonRegisteredMatches = [...uniqueAtPos.values()].filter((t) => t.kind !== 'registered_agent');
      if (threadAgentMatches.length === 1 && nonRegisteredMatches.length === 1) {
        resolved = threadAgentMatches[0]!;
      } else {
        const names = [...uniqueAtPos.values()].map((t) => `${t.name} (${t.kind})`).join(', ');
        return {
          ok: false,
          message: `Ambiguous @mention "@${token}" matches multiple targets: ${names}.`,
        };
      }
    }

    foundMentions.push(resolved);
    lastMentionEnd = i + 1 + token.length;
    i = lastMentionEnd;
  }

  if (foundMentions.length === 0) {
    return { ok: true, value: { targetsHumanUser: false } };
  }

  if (foundMentions.length > 1) {
    const names = foundMentions.map((t) => `@${t.name}`).join(', ');
    return {
      ok: false,
      message: `Multiple @mentions are not allowed in a single post: ${names}. Mention at most one target.`,
    };
  }

  const mention = foundMentions[0]!;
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
