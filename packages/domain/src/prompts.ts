import type { PostAuthor, PostAuthorKind } from '@amadeus/contract';
import { Effect, Schema } from 'effect';
import type { MentionableTargets } from './mentions.ts';

export const MAX_PROMPT_BYTES = 4 * 1024 * 1024;

export class PromptBudgetError extends Schema.TaggedError<PromptBudgetError>()('PromptBudgetError', {
  actualBytes: Schema.Number,
  maxBytes: Schema.Number,
  message: Schema.String,
}) {}

export interface PromptPostData {
  readonly id: string;
  readonly sequence: number;
  readonly revision: number;
  readonly author: PostAuthor;
  readonly body: string;
  readonly replyToPostId?: string | undefined;
  readonly editedBy?: { readonly kind: PostAuthorKind; readonly name: string } | undefined;
}

export function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\r/g, '&#13;')
    .replace(/\n/g, '&#10;')
    .replace(/\t/g, '&#9;');
}

export function escapeXmlContent(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function escapePromptMetadata(value: string): string {
  return escapeXmlContent(value).replace(/[\r\n]+/g, ' ');
}

export function renderPostXml(post: PromptPostData): string {
  const attrs = [
    `id="${escapeXmlAttr(post.id)}"`,
    `sequence="${post.sequence}"`,
    `revision="${post.revision}"`,
    `author_kind="${escapeXmlAttr(post.author.kind)}"`,
    `author="${escapeXmlAttr(post.author.name)}"`,
  ];
  if (post.replyToPostId !== undefined) {
    attrs.push(`reply_to_post_id="${escapeXmlAttr(post.replyToPostId)}"`);
  }
  if (post.editedBy !== undefined) {
    attrs.push(`edited_by_kind="${escapeXmlAttr(post.editedBy.kind)}"`);
    attrs.push(`edited_by="${escapeXmlAttr(post.editedBy.name)}"`);
  }
  return `<post ${attrs.join(' ')}>\n${escapeXmlContent(post.body)}\n</post>`;
}

export function checkPromptBudgetSync(prompt: string, maxBytes: number = MAX_PROMPT_BYTES): void {
  const actualBytes = Buffer.byteLength(prompt, 'utf8');
  if (actualBytes > maxBytes) {
    throw new PromptBudgetError({
      actualBytes,
      maxBytes,
      message: `Rendered prompt size (${actualBytes} bytes) exceeds the ${maxBytes}-byte (4 MiB) budget`,
    });
  }
}

export const enforcePromptBudget = (
  prompt: string,
  maxBytes: number = MAX_PROMPT_BYTES,
): Effect.Effect<string, PromptBudgetError> => {
  const actualBytes = Buffer.byteLength(prompt, 'utf8');
  if (actualBytes > maxBytes) {
    return Effect.fail(
      new PromptBudgetError({
        actualBytes,
        maxBytes,
        message: `Rendered prompt size (${actualBytes} bytes) exceeds the ${maxBytes}-byte (4 MiB) budget`,
      }),
    );
  }
  return Effect.succeed(prompt);
};

function formatMentionTargetsHint(targets?: MentionableTargets): string {
  if (targets === undefined) {
    return 'Valid @mention targets: @你 (human user), @Christina, existing ThreadAgents in this Thread, or registered Worker Agents.';
  }
  const parts: Array<string> = ['@你 (human user)', '@Christina'];
  for (const ta of targets.threadAgents) {
    parts.push(`@${escapePromptMetadata(ta.name)} (ThreadAgent)`);
  }
  for (const ra of targets.registeredAgents) {
    parts.push(`@${escapePromptMetadata(ra.name)} (RegisteredAgent)`);
  }
  return `Valid @mention targets for this turn: ${parts.join(', ')}.`;
}

function formatSequenceRanges(sequences: ReadonlyArray<number>): string {
  if (sequences.length === 0) {
    return '';
  }
  const sorted = [...sequences].sort((a, b) => a - b);
  const ranges: Array<string> = [];
  let start = sorted[0]!;
  let prev = start;
  for (let i = 1; i < sorted.length; i += 1) {
    const curr = sorted[i]!;
    if (curr === prev + 1) {
      prev = curr;
      continue;
    }
    ranges.push(start === prev ? `${start}` : `${start}..${prev}`);
    start = curr;
    prev = curr;
  }
  ranges.push(start === prev ? `${start}` : `${start}..${prev}`);
  return ranges.join(', ');
}

export interface WorkerFirstTurnPromptInput {
  readonly projectName: string;
  readonly threadId: string;
  readonly threadTitle: string;
  readonly threadAgentName: string;
  readonly triggeringPost: PromptPostData;
  readonly contextPosts?: ReadonlyArray<PromptPostData> | undefined;
  readonly christinaNote?: string | undefined;
  readonly mentionableTargets?: MentionableTargets | undefined;
}

export function renderWorkerFirstTurnPrompt(
  input: WorkerFirstTurnPromptInput,
): Effect.Effect<string, PromptBudgetError> {
  const sections: Array<string> = [
    `You are "${escapePromptMetadata(input.threadAgentName)}", a Worker Agent collaborating in Amadeus.`,
    `Project: ${escapePromptMetadata(input.projectName)}`,
    `Thread: "${escapePromptMetadata(input.threadTitle)}" (id: ${escapePromptMetadata(input.threadId)})`,
    [
      'Instructions:',
      '- Your final text response will be published as a formal Post in this Thread.',
      '- Include at most ONE @mention in a post (use @你 to ask the human user a question, @Christina to coordinate with the Router, or another valid participant).',
      '- Use `amadeus read-thread` (or the `read_thread` tool if provided) to read additional Thread history if needed, or `amadeus post` (or the `post` tool if provided) to publish an intermediate Post during your work.',
      `- ${formatMentionTargetsHint(input.mentionableTargets)}`,
    ].join('\n'),
  ];

  if (input.christinaNote !== undefined && input.christinaNote.trim().length > 0) {
    sections.push(`Note from Christina:\n<note>\n${escapeXmlContent(input.christinaNote.trim())}\n</note>`);
  }

  if (input.contextPosts !== undefined && input.contextPosts.length > 0) {
    const renderedContext = input.contextPosts.map(renderPostXml).join('\n\n');
    sections.push(`Selected context posts from this Thread:\n${renderedContext}`);
  }

  sections.push(`Triggering post (initial published version):\n${renderPostXml(input.triggeringPost)}`);

  return enforcePromptBudget(sections.join('\n\n'));
}

export interface WorkerFollowUpTurnPromptInput {
  readonly projectName: string;
  readonly threadId: string;
  readonly threadTitle: string;
  readonly threadAgentName: string;
  readonly undeliveredPosts: ReadonlyArray<PromptPostData>;
  readonly triggeringPost: PromptPostData;
  readonly mentionableTargets?: MentionableTargets | undefined;
}

export interface RenderedWorkerFollowUpPrompt {
  readonly prompt: string;
  readonly deliveredUndeliveredPostIds: ReadonlyArray<string>;
  readonly omittedSequences: ReadonlyArray<number>;
}

function buildFollowUpPromptString(
  input: WorkerFollowUpTurnPromptInput,
  includedUndelivered: ReadonlyArray<PromptPostData>,
  omittedSequences: ReadonlyArray<number>,
): string {
  const sections: Array<string> = [
    `Continue your work as "${escapePromptMetadata(input.threadAgentName)}" in Thread "${escapePromptMetadata(input.threadTitle)}" (id: ${escapePromptMetadata(input.threadId)}, Project: ${escapePromptMetadata(input.projectName)}).`,
    [
      'Instructions:',
      '- Review any previously undelivered Thread posts below and respond to the triggering post.',
      '- Your final text response will be published as a formal Post in this Thread.',
      '- Include at most ONE @mention per post.',
      '- Use `amadeus read-thread` (or the `read_thread` tool if provided) to read additional Thread history if needed, or `amadeus post` (or the `post` tool if provided) to publish an intermediate Post during your work.',
      `- ${formatMentionTargetsHint(input.mentionableTargets)}`,
    ].join('\n'),
  ];

  if (omittedSequences.length > 0) {
    sections.push(
      `Note: ${omittedSequences.length} earlier undelivered post(s) (sequences: ${formatSequenceRanges(omittedSequences)}) were omitted to stay within the 4 MiB prompt budget. Use \`amadeus read-thread\` or \`read_thread\` with \`afterSequence\` to inspect them on demand.`,
    );
  }

  if (includedUndelivered.length > 0) {
    const renderedUndelivered = includedUndelivered.map(renderPostXml).join('\n\n');
    sections.push(`Previously undelivered posts in this Thread (latest versions):\n${renderedUndelivered}`);
  }

  sections.push(`Triggering post (initial published version):\n${renderPostXml(input.triggeringPost)}`);

  return sections.join('\n\n');
}

export function renderWorkerFollowUpTurnPromptWithBudget(
  input: WorkerFollowUpTurnPromptInput,
  maxBytes: number = MAX_PROMPT_BYTES,
): Effect.Effect<RenderedWorkerFollowUpPrompt, PromptBudgetError> {
  // Fast path: full prompt fits within budget.
  const fullPrompt = buildFollowUpPromptString(input, input.undeliveredPosts, []);
  if (Buffer.byteLength(fullPrompt, 'utf8') <= maxBytes) {
    return Effect.succeed({
      prompt: fullPrompt,
      deliveredUndeliveredPostIds: input.undeliveredPosts.map((p) => p.id),
      omittedSequences: [],
    });
  }

  // Graceful degradation: preserve the triggering post and as many of the most recent
  // undelivered posts as fit within maxBytes, explicitly noting omitted earlier sequences.
  const total = input.undeliveredPosts.length;
  for (let startIdx = 1; startIdx <= total; startIdx += 1) {
    const omitted = input.undeliveredPosts.slice(0, startIdx).map((p) => p.sequence);
    const included = input.undeliveredPosts.slice(startIdx);
    const candidate = buildFollowUpPromptString(input, included, omitted);
    if (Buffer.byteLength(candidate, 'utf8') <= maxBytes) {
      return Effect.succeed({
        prompt: candidate,
        deliveredUndeliveredPostIds: included.map((p) => p.id),
        omittedSequences: omitted,
      });
    }
  }

  // Even the triggering post alone (with all undelivered posts omitted) exceeds maxBytes.
  const minimalPrompt = buildFollowUpPromptString(
    input,
    [],
    input.undeliveredPosts.map((p) => p.sequence),
  );
  return Effect.fail(
    new PromptBudgetError({
      actualBytes: Buffer.byteLength(minimalPrompt, 'utf8'),
      maxBytes,
      message: `Rendered prompt size (${Buffer.byteLength(minimalPrompt, 'utf8')} bytes) exceeds the ${maxBytes}-byte (4 MiB) budget`,
    }),
  );
}

export function renderWorkerFollowUpTurnPrompt(
  input: WorkerFollowUpTurnPromptInput,
  maxBytes: number = MAX_PROMPT_BYTES,
): Effect.Effect<string, PromptBudgetError> {
  return renderWorkerFollowUpTurnPromptWithBudget(input, maxBytes).pipe(Effect.map((r) => r.prompt));
}

export interface WorkerCorrectionPromptInput {
  readonly threadAgentName: string;
  readonly validationError: string;
  readonly previousOutput: string;
  readonly mentionableTargets?: MentionableTargets | undefined;
}

export function renderWorkerCorrectionPrompt(
  input: WorkerCorrectionPromptInput,
): Effect.Effect<string, PromptBudgetError> {
  const sections: Array<string> = [
    `Your previous final reply as "${escapePromptMetadata(input.threadAgentName)}" could not be published because it failed validation.`,
    `Validation error:\n<validation_error>\n${escapeXmlContent(input.validationError)}\n</validation_error>`,
    formatMentionTargetsHint(input.mentionableTargets),
    `Previous rejected reply:\n<rejected_reply>\n${escapeXmlContent(input.previousOutput)}\n</rejected_reply>`,
    'Please provide a corrected final reply now so it can be published to the Thread. Mention at most one valid target (or none).',
  ];
  return enforcePromptBudget(sections.join('\n\n'));
}

export interface RouterTurnPromptInput {
  readonly projectId: string;
  readonly projectName: string;
  readonly threadId: string;
  readonly threadTitle: string;
  readonly triggeringPost: PromptPostData;
}

export function renderRouterTurnPrompt(input: RouterTurnPromptInput): Effect.Effect<string, PromptBudgetError> {
  const sections: Array<string> = [
    'You are Christina, the project Router Agent in Amadeus.',
    `Project: "${escapePromptMetadata(input.projectName)}" (id: ${escapePromptMetadata(input.projectId)})`,
    `Triggering Thread: "${escapePromptMetadata(input.threadTitle)}" (id: ${escapePromptMetadata(input.threadId)})`,
    [
      'Instructions:',
      '- Use your collaboration tools (`list_threads`, `read_thread`, `create_thread`, `update_thread`, `publish_post`, `edit_post`, `close_thread`, `reopen_thread`) to inspect and coordinate Threads in this project.',
      '- To close the triggering Thread together with your final reply, call `close_thread` with `finalBody` set to your final response.',
      '- Otherwise, your final text response will be published as Christina in the triggering Thread.',
    ].join('\n'),
    `Triggering post (initial published version):\n${renderPostXml(input.triggeringPost)}`,
  ];
  return enforcePromptBudget(sections.join('\n\n'));
}

export interface WorkerPreparationPromptInput {
  readonly projectId: string;
  readonly projectName: string;
  readonly threadId: string;
  readonly threadTitle: string;
  readonly registeredAgentName: string;
  readonly threadAgentName: string;
  readonly triggeringPost: PromptPostData;
}

export function renderWorkerPreparationPrompt(
  input: WorkerPreparationPromptInput,
): Effect.Effect<string, PromptBudgetError> {
  const sections: Array<string> = [
    'You are Christina, preparing the initial context for a newly assigned Worker Agent in Amadeus.',
    `Project: "${escapePromptMetadata(input.projectName)}" (id: ${escapePromptMetadata(input.projectId)})`,
    `Triggering Thread: "${escapePromptMetadata(input.threadTitle)}" (id: ${escapePromptMetadata(input.threadId)})`,
    `Assigned Worker: "${escapePromptMetadata(input.threadAgentName)}" (from RegisteredAgent "${escapePromptMetadata(input.registeredAgentName)}")`,
    [
      'Instructions:',
      '- The triggering post below is ALWAYS included automatically for the Worker.',
      '- Use `read_thread` if you need to inspect earlier discussion in this Thread.',
      '- Call `prepare_worker_context` with the relevant `{ postId, revision }` entries and an optional brief `note` (or an empty object `{}` if no extra context is needed).',
      '- Your final text response for this preparation turn is recorded internally and will NOT be published as a public Post in the Thread.',
    ].join('\n'),
    `Triggering post (initial published version):\n${renderPostXml(input.triggeringPost)}`,
  ];
  return enforcePromptBudget(sections.join('\n\n'));
}
