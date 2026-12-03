import { describe, expect, it } from '@effect/vitest';
import { Effect, Result } from 'effect';
import {
  allocateThreadAgentName,
  LOCAL_USER_AUTHOR,
  LOCAL_USER_ID,
  LOCAL_USER_NAME,
  ROUTER_AGENT_ID,
  ROUTER_AGENT_NAME,
  ROUTER_AUTHOR,
} from './ids.ts';
import { parseWorkerMention, parseWorkerMentionSync, type MentionableTargets } from './mentions.ts';
import {
  MAX_PROMPT_BYTES,
  renderPostXml,
  renderRouterTurnPrompt,
  renderWorkerCorrectionPrompt,
  renderWorkerFirstTurnPrompt,
  renderWorkerFollowUpTurnPrompt,
  renderWorkerPreparationPrompt,
} from './prompts.ts';

describe('@amadeus/domain prompts & mentions', () => {
  const sampleTargets: MentionableTargets = {
    registeredAgents: [
      { id: 'agent-1', name: 'coder' },
      { id: 'agent-2', name: 'reviewer' },
    ],
    threadAgents: [
      { id: 'ta-1', name: 'coder-alpha' },
      { id: 'ta-2', name: 'reviewer-bravo' },
    ],
  };

  it('allocates deterministic unique ThreadAgent names', () => {
    const first = allocateThreadAgentName('coder', []);
    const second = allocateThreadAgentName('coder', [first]);
    const third = allocateThreadAgentName('coder', [first, second]);
    expect(first).toBe('coder-alpha');
    expect(second).toBe('coder-bravo');
    expect(third).toBe('coder-charlie');
  });

  it('escapes XML attributes and content and includes edited_by attributes when edited', () => {
    const xml = renderPostXml({
      id: 'post-1',
      sequence: 2,
      revision: 3,
      author: { kind: 'user', id: LOCAL_USER_ID, name: '你 & "Admin" <1>' },
      body: 'Check <div> & "quotes" > all',
      editedBy: { kind: 'agent', name: ROUTER_AGENT_NAME },
    });

    expect(xml).toContain('id="post-1"');
    expect(xml).toContain('sequence="2"');
    expect(xml).toContain('revision="3"');
    expect(xml).toContain('author_kind="user"');
    expect(xml).toContain('author="你 &amp; &quot;Admin&quot; &lt;1&gt;"');
    expect(xml).toContain('edited_by_kind="agent"');
    expect(xml).toContain('edited_by="Christina"');
    expect(xml).toContain('Check &lt;div&gt; &amp; "quotes" &gt; all');
  });

  it.effect('renders first-turn prompt with Christina note, selected context revisions, and triggering post', () =>
    Effect.gen(function* () {
      const prompt = yield* renderWorkerFirstTurnPrompt({
        projectName: 'Amadeus',
        threadId: 'thr-1',
        threadTitle: 'Auth refactor',
        threadAgentName: 'coder-alpha',
        christinaNote: 'Focus on token validation <strict>.',
        contextPosts: [
          {
            id: 'post-1',
            sequence: 1,
            revision: 2,
            author: LOCAL_USER_AUTHOR,
            body: 'Revised background spec',
            editedBy: { kind: 'agent', name: ROUTER_AGENT_NAME },
          },
        ],
        triggeringPost: {
          id: 'post-3',
          sequence: 3,
          revision: 1,
          author: LOCAL_USER_AUTHOR,
          body: 'Please implement @coder',
        },
        mentionableTargets: sampleTargets,
      });

      expect(prompt).toContain('Focus on token validation &lt;strict&gt;.');
      expect(prompt).toContain(
        '<post id="post-1" sequence="1" revision="2" author_kind="user" author="你" edited_by_kind="agent" edited_by="Christina">',
      );
      expect(prompt).toContain('Revised background spec');
      expect(prompt).toContain('<post id="post-3" sequence="3" revision="1" author_kind="user" author="你">');
      expect(prompt).toContain('Please implement @coder');
    }),
  );

  it.effect('renders follow-up prompt with undelivered earlier posts and initial triggering post', () =>
    Effect.gen(function* () {
      const prompt = yield* renderWorkerFollowUpTurnPrompt({
        projectName: 'Amadeus',
        threadId: 'thr-1',
        threadTitle: 'Auth refactor',
        threadAgentName: 'coder-alpha',
        undeliveredPosts: [
          {
            id: 'post-2',
            sequence: 2,
            revision: 1,
            author: ROUTER_AUTHOR,
            body: 'Earlier skipped context post',
          },
          {
            id: 'post-4',
            sequence: 4,
            revision: 2,
            author: LOCAL_USER_AUTHOR,
            body: 'Latest edited follow-up note',
            editedBy: { kind: 'agent', name: ROUTER_AGENT_NAME },
          },
        ],
        triggeringPost: {
          id: 'post-5',
          sequence: 5,
          revision: 1,
          author: LOCAL_USER_AUTHOR,
          body: 'Continue with step 2',
        },
      });

      const idx2 = prompt.indexOf('id="post-2"');
      const idx4 = prompt.indexOf('id="post-4"');
      const idx5 = prompt.indexOf('id="post-5"');
      expect(idx2).toBeGreaterThan(-1);
      expect(idx4).toBeGreaterThan(idx2);
      expect(idx5).toBeGreaterThan(idx4);
      expect(prompt).toContain('Earlier skipped context post');
      expect(prompt).toContain('Continue with step 2');
    }),
  );

  it.effect('renders correction, router, and worker_preparation prompts clearly', () =>
    Effect.gen(function* () {
      const correction = yield* renderWorkerCorrectionPrompt({
        threadAgentName: 'coder-alpha',
        validationError: 'Multiple distinct @mentions are not allowed',
        previousOutput: '@你 and @Christina please look',
        mentionableTargets: sampleTargets,
      });
      expect(correction).toContain('Multiple distinct @mentions are not allowed');
      expect(correction).toContain('@你 and @Christina please look');

      const routerPrompt = yield* renderRouterTurnPrompt({
        projectId: 'proj-1',
        projectName: 'Amadeus',
        threadId: 'thr-1',
        threadTitle: 'Release',
        triggeringPost: {
          id: 'post-1',
          sequence: 1,
          revision: 1,
          author: LOCAL_USER_AUTHOR,
          body: '@Christina please coordinate',
        },
      });
      expect(routerPrompt).toContain('close_thread');
      expect(routerPrompt).toContain('finalBody');

      const prepPrompt = yield* renderWorkerPreparationPrompt({
        projectId: 'proj-1',
        projectName: 'Amadeus',
        threadId: 'thr-1',
        threadTitle: 'Release',
        registeredAgentName: 'coder',
        threadAgentName: 'coder-alpha',
        triggeringPost: {
          id: 'post-2',
          sequence: 2,
          revision: 1,
          author: LOCAL_USER_AUTHOR,
          body: 'Assigning @coder',
        },
      });
      expect(prepPrompt).toContain('prepare_worker_context');
      expect(prepPrompt).toContain('coder-alpha');
    }),
  );

  it.effect('enforces the 4 MiB UTF-8 rendered prompt budget', () =>
    Effect.gen(function* () {
      const oversizedBody = 'a'.repeat(MAX_PROMPT_BYTES + 128);
      const res = yield* Effect.result(
        renderWorkerFirstTurnPrompt({
          projectName: 'Amadeus',
          threadId: 'thr-1',
          threadTitle: 'Big',
          threadAgentName: 'coder-alpha',
          triggeringPost: {
            id: 'post-1',
            sequence: 1,
            revision: 1,
            author: LOCAL_USER_AUTHOR,
            body: oversizedBody,
          },
        }),
      );
      expect(Result.isFailure(res)).toBe(true);
      if (Result.isFailure(res)) {
        expect(res.failure._tag).toBe('PromptBudgetError');
        expect(res.failure.maxBytes).toBe(MAX_PROMPT_BYTES);
        expect(res.failure.actualBytes).toBeGreaterThan(MAX_PROMPT_BYTES);
      }
    }),
  );

  it('parses human user, Christina, ThreadAgent, and RegisteredAgent mentions accurately', () => {
    const humanZh = parseWorkerMentionSync('@你 请确认这个改动', sampleTargets);
    expect(humanZh).toEqual({
      ok: true,
      value: {
        mention: { kind: 'user', id: LOCAL_USER_ID, name: LOCAL_USER_NAME },
        targetsHumanUser: true,
      },
    });

    const humanEn = parseWorkerMentionSync('Need your confirmation, @YOU!', sampleTargets);
    expect(humanEn).toEqual({
      ok: true,
      value: {
        mention: { kind: 'user', id: LOCAL_USER_ID, name: LOCAL_USER_NAME },
        targetsHumanUser: true,
      },
    });

    const christina = parseWorkerMentionSync('Handing off to @christina for triage.', sampleTargets);
    expect(christina).toEqual({
      ok: true,
      value: {
        mention: { kind: 'router_agent', id: ROUTER_AGENT_ID, name: ROUTER_AGENT_NAME },
        targetsHumanUser: false,
      },
    });

    const threadAgent = parseWorkerMentionSync('Please review @coder-alpha, thanks!', sampleTargets);
    expect(threadAgent).toEqual({
      ok: true,
      value: {
        mention: { kind: 'thread_agent', id: 'ta-1', name: 'coder-alpha' },
        targetsHumanUser: false,
      },
    });

    const registeredAgent = parseWorkerMentionSync('Asking @reviewer to inspect.', sampleTargets);
    expect(registeredAgent).toEqual({
      ok: true,
      value: {
        mention: { kind: 'registered_agent', id: 'agent-2', name: 'reviewer' },
        targetsHumanUser: false,
      },
    });

    // Repeating the same target is allowed.
    const repeated = parseWorkerMentionSync('@你 请看第一点；@you 也请看第二点', sampleTargets);
    expect(repeated).toEqual({
      ok: true,
      value: {
        mention: { kind: 'user', id: LOCAL_USER_ID, name: LOCAL_USER_NAME },
        targetsHumanUser: true,
      },
    });
  });

  it('ignores @ inside fenced code blocks, inline code spans, and email addresses', () => {
    const body = [
      'Contact alice@example.com or dev+ops@sub.domain.org.',
      'Inline code `@unknown` and ``@Christina @你`` are ignored.',
      '```ts',
      'const decorator = "@ghost";',
      '@coder @reviewer',
      '```',
      '~~~',
      '@another-fake',
      '~~~',
      'Actual mention: @reviewer-bravo.',
    ].join('\n');

    const parsed = parseWorkerMentionSync(body, sampleTargets);
    expect(parsed).toEqual({
      ok: true,
      value: {
        mention: { kind: 'thread_agent', id: 'ta-2', name: 'reviewer-bravo' },
        targetsHumanUser: false,
      },
    });
  });

  it('resolves CJK-adjacent @mentions while still ignoring email addresses', () => {
    const zhHuman = parseWorkerMentionSync('请@你确认一下这个改动（联系 foo@bar.com）', sampleTargets);
    expect(zhHuman).toEqual({
      ok: true,
      value: {
        mention: { kind: 'user', id: LOCAL_USER_ID, name: LOCAL_USER_NAME },
        targetsHumanUser: true,
      },
    });

    const zhChristina = parseWorkerMentionSync('交给@Christina处理即可', sampleTargets);
    expect(zhChristina).toEqual({
      ok: true,
      value: {
        mention: { kind: 'router_agent', id: ROUTER_AGENT_ID, name: ROUTER_AGENT_NAME },
        targetsHumanUser: false,
      },
    });

    const zhThreadAgent = parseWorkerMentionSync('麻烦@coder-alpha看一下日志', sampleTargets);
    expect(zhThreadAgent).toEqual({
      ok: true,
      value: {
        mention: { kind: 'thread_agent', id: 'ta-1', name: 'coder-alpha' },
        targetsHumanUser: false,
      },
    });
  });

  it.effect('rejects multiple distinct mentions, unknown mentions, and ambiguous mentions', () =>
    Effect.gen(function* () {
      const multi = yield* Effect.result(parseWorkerMention('@你 and @Christina please check', sampleTargets));
      expect(Result.isFailure(multi)).toBe(true);
      if (Result.isFailure(multi)) {
        expect(multi.failure._tag).toBe('MentionValidationError');
        expect(multi.failure.message).toContain('Multiple distinct @mentions');
      }

      const unknown = yield* Effect.result(parseWorkerMention('Paging @nonexistent-agent now', sampleTargets));
      expect(Result.isFailure(unknown)).toBe(true);
      if (Result.isFailure(unknown)) {
        expect(unknown.failure.message).toContain('@nonexistent-agent');
      }

      const ambiguousTargets: MentionableTargets = {
        registeredAgents: [
          { id: 'agent-a', name: 'Bot' },
          { id: 'agent-b', name: 'bot' },
        ],
        threadAgents: [],
      };
      const ambiguous = yield* Effect.result(parseWorkerMention('Hi @BOT!', ambiguousTargets));
      expect(Result.isFailure(ambiguous)).toBe(true);
      if (Result.isFailure(ambiguous)) {
        expect(ambiguous.failure.message).toContain('Ambiguous');
      }
    }),
  );
});
