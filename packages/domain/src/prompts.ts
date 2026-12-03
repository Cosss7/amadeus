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

export function renderPostXml(post: PromptPostData): string {
  const attrs = [
    `id="${escapeXmlAttr(post.id)}"`,
    `sequence="${post.sequence}"`,
    `revision="${post.revision}"`,
    `author_kind="${escapeXmlAttr(post.author.kind)}"`,
    `author="${escapeXmlAttr(post.author.name)}"`,
  ];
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
    parts.push(`@${ta.name} (ThreadAgent)`);
  }
  for (const ra of targets.registeredAgents) {
    parts.push(`@${ra.name} (RegisteredAgent)`);
  }
  return `Valid @mention targets for this turn: ${parts.join(', ')}.`;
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
    `You are "${input.threadAgentName}", a Worker Agent collaborating in Amadeus.`,
    `Project: ${input.projectName}`,
    `Thread: "${input.threadTitle}" (id: ${input.threadId})`,
    [
      'Instructions:',
      '- Your final text response will be published as a formal Post in this Thread.',
      '- Include at most ONE distinct @mention in a post (use @你 to ask the human user a question, @Christina to coordinate with the Router, or another valid participant).',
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

export function renderWorkerFollowUpTurnPrompt(
  input: WorkerFollowUpTurnPromptInput,
): Effect.Effect<string, PromptBudgetError> {
  const sections: Array<string> = [
    `Continue your work as "${input.threadAgentName}" in Thread "${input.threadTitle}" (id: ${input.threadId}, Project: ${input.projectName}).`,
    [
      'Instructions:',
      '- Review any previously undelivered Thread posts below and respond to the triggering post.',
      '- Your final text response will be published as a formal Post in this Thread.',
      '- Include at most ONE distinct @mention per post.',
      '- Use `amadeus read-thread` (or the `read_thread` tool if provided) to read additional Thread history if needed, or `amadeus post` (or the `post` tool if provided) to publish an intermediate Post during your work.',
      `- ${formatMentionTargetsHint(input.mentionableTargets)}`,
    ].join('\n'),
  ];

  if (input.undeliveredPosts.length > 0) {
    const renderedUndelivered = input.undeliveredPosts.map(renderPostXml).join('\n\n');
    sections.push(`Previously undelivered posts in this Thread (latest versions):\n${renderedUndelivered}`);
  }

  sections.push(`Triggering post (initial published version):\n${renderPostXml(input.triggeringPost)}`);

  return enforcePromptBudget(sections.join('\n\n'));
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
    `Your previous final reply as "${input.threadAgentName}" could not be published because it failed validation.`,
    `Validation error:\n${input.validationError}`,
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
    `Project: "${input.projectName}" (id: ${input.projectId})`,
    `Triggering Thread: "${input.threadTitle}" (id: ${input.threadId})`,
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
    `Project: "${input.projectName}" (id: ${input.projectId})`,
    `Triggering Thread: "${input.threadTitle}" (id: ${input.threadId})`,
    `Assigned Worker: "${input.threadAgentName}" (from RegisteredAgent "${input.registeredAgentName}")`,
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
