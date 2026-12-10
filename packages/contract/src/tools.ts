import type { CollaborationToolInput } from './models.ts';

export type AgentRole = 'worker' | 'router';

export type CollaborationToolAction = CollaborationToolInput['action'];

export interface CollaborationToolDefinition {
  readonly name: CollaborationToolAction;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
  readonly writes: boolean;
}

function nonemptyTextSchema(description?: string): Record<string, unknown> {
  return {
    type: 'string',
    minLength: 1,
    ...(description !== undefined ? { description } : {}),
  };
}

function threadTagsSchema(): Record<string, unknown> {
  return {
    type: 'array',
    items: nonemptyTextSchema(),
    description: 'The replacement list of Thread tags.',
  };
}

function objectSchema(properties: Record<string, unknown>, required: readonly string[] = []): Record<string, unknown> {
  return {
    type: 'object',
    properties,
    additionalProperties: false,
    ...(required.length > 0 ? { required: [...required] } : {}),
  };
}

function mentionSchema(...kinds: readonly string[]): Record<string, unknown> {
  return objectSchema(
    {
      kind: { type: 'string', enum: [...kinds] },
      id: nonemptyTextSchema('The exact ID of the target Agent.'),
    },
    ['kind', 'id'],
  );
}

function workerContextProperties(): Record<string, unknown> {
  const postSchema = objectSchema(
    {
      postId: nonemptyTextSchema(),
      revision: { type: 'integer', minimum: 1 },
    },
    ['postId', 'revision'],
  );
  return {
    posts: {
      type: 'array',
      items: postSchema,
      description: 'Post IDs and revisions returned by read_thread.',
    },
    note: nonemptyTextSchema('A brief note from Christina for the Worker.'),
  };
}

function defineTool(
  name: CollaborationToolAction,
  description: string,
  writes: boolean,
  properties: Record<string, unknown> = {},
  required: readonly string[] = [],
): CollaborationToolDefinition {
  return {
    name,
    description,
    inputSchema: objectSchema(properties, required),
    writes,
  };
}

export const WORKER_COLLABORATION_TOOLS: readonly CollaborationToolDefinition[] = [
  defineTool(
    'publish_post',
    'Publish an intermediate Post to the current Thread. Include at most one @mention in body (such as @你 or @Christina).',
    true,
    {
      body: nonemptyTextSchema('The Post body to publish in the current Thread.'),
    },
    ['body'],
  ),
  defineTool(
    'read_thread',
    'Read a page of Posts and existing Workers in a Thread within the current project. Defaults to the current Thread when threadId is omitted. Pass nextAfterSequence as afterSequence to read the next page.',
    false,
    {
      threadId: nonemptyTextSchema('The Amadeus Thread ID. Defaults to the current Thread when omitted.'),
      afterSequence: { type: 'integer', minimum: 0 },
    },
  ),
];

export const ROUTER_COLLABORATION_TOOLS: readonly CollaborationToolDefinition[] = [
  defineTool('list_threads', 'List Threads and registered Worker Agents in the current project.', false),
  defineTool(
    'read_thread',
    'Read posts and their revisions and find existing Workers in a Thread. Use nextAfterSequence from the result to read the next page.',
    false,
    {
      threadId: nonemptyTextSchema('The Amadeus Thread ID.'),
      afterSequence: { type: 'integer', minimum: 0 },
    },
    ['threadId'],
  ),
  defineTool(
    'prepare_worker_context',
    'During preparation for a new Worker, submit relevant posts and a brief note. Use an empty object for no additions. The triggering Post is already included.',
    true,
    workerContextProperties(),
  ),
  defineTool(
    'create_thread',
    'Create a Thread with its first Post. A registered Agent mention assigns a new Worker.',
    true,
    {
      title: nonemptyTextSchema(),
      body: nonemptyTextSchema(),
      tags: threadTagsSchema(),
      mention: mentionSchema('registered_agent'),
      workerContext: objectSchema(workerContextProperties()),
    },
    ['title', 'body'],
  ),
  defineTool(
    'update_thread',
    "Change a Thread's title or replace its tags. Include at least one change.",
    true,
    {
      threadId: nonemptyTextSchema('The Amadeus Thread ID.'),
      title: nonemptyTextSchema(),
      tags: threadTagsSchema(),
    },
    ['threadId'],
  ),
  defineTool(
    'publish_post',
    'Publish a Post in any open Thread of this project. A registered Agent mention assigns a new Worker. An existing Thread Agent mention continues its session in the target Thread.',
    true,
    {
      threadId: nonemptyTextSchema('The Amadeus Thread ID.'),
      body: nonemptyTextSchema(),
      mention: mentionSchema('registered_agent', 'thread_agent'),
      workerContext: objectSchema(workerContextProperties()),
    },
    ['threadId', 'body'],
  ),
  defineTool(
    'edit_post',
    'Edit the body of a published Post. Its original author, history and mentions are preserved.',
    true,
    {
      threadId: nonemptyTextSchema('The Amadeus Thread ID.'),
      postId: nonemptyTextSchema('The Amadeus Post ID.'),
      body: nonemptyTextSchema(),
    },
    ['threadId', 'postId', 'body'],
  ),
  defineTool(
    'close_thread',
    'Close a Thread. To close the Thread that triggered this turn, pass your final reply as finalBody.',
    true,
    {
      threadId: nonemptyTextSchema('The Amadeus Thread ID.'),
      finalBody: nonemptyTextSchema(),
    },
    ['threadId'],
  ),
  defineTool(
    'reopen_thread',
    'Reopen a Thread so it can receive Posts again.',
    true,
    {
      threadId: nonemptyTextSchema('The Amadeus Thread ID.'),
    },
    ['threadId'],
  ),
];

export function getCollaborationToolsForRole(role: AgentRole): readonly CollaborationToolDefinition[] {
  return role === 'router' ? ROUTER_COLLABORATION_TOOLS : WORKER_COLLABORATION_TOOLS;
}
