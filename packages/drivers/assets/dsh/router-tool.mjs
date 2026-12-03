import { readFileSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';

export const inject = ['tools', 'agents'];

const threadIdSchema = { type: 'string', minLength: 1, description: 'The Amadeus Thread ID.' };
const textSchema = { type: 'string', minLength: 1 };
const tagsSchema = { type: 'array', items: textSchema, description: 'The replacement list of Thread tags.' };
const workerContextProperties = {
  posts: {
    type: 'array',
    description: 'Relevant posts in the Thread being assigned. Use the Post ID and revision returned by read_thread.',
    items: {
      type: 'object',
      properties: {
        postId: { type: 'string', minLength: 1 },
        revision: { type: 'integer', minimum: 1 },
      },
      required: ['postId', 'revision'],
      additionalProperties: false,
    },
  },
  note: { ...textSchema, description: 'A brief note from Christina for the Worker.' },
};
const workerContextSchema = {
  type: 'object',
  description: 'Optional context for a new Worker assigned through a RegisteredAgent mention.',
  properties: workerContextProperties,
  additionalProperties: false,
};

function mentionSchema(kinds) {
  return {
    type: 'object',
    properties: {
      kind: { type: 'string', enum: kinds },
      id: { type: 'string', minLength: 1, description: 'The exact ID of the target Agent.' },
    },
    required: ['kind', 'id'],
    additionalProperties: false,
  };
}

const tools = [
  {
    name: 'list_threads',
    description: 'List Threads in the current project and find RegisteredAgent IDs in registeredAgents.',
  },
  {
    name: 'read_thread',
    description:
      'Read a page of posts including their revision numbers and find existing Worker IDs in threadAgents. Pass nextAfterSequence as afterSequence to continue.',
    scoped: true,
    properties: { afterSequence: { type: 'integer', minimum: 0 } },
  },
  {
    name: 'prepare_worker_context',
    description:
      'During Worker context preparation, submit additional posts from the triggering Thread, a brief note, both, or an empty object for no additions. The triggering Post is already included.',
    write: true,
    properties: workerContextProperties,
  },
  {
    name: 'create_thread',
    description: 'Create a Thread and its first Post. A RegisteredAgent mention creates a new Worker for this Thread.',
    write: true,
    properties: {
      title: textSchema,
      body: textSchema,
      tags: tagsSchema,
      mention: mentionSchema(['registered_agent']),
      workerContext: workerContextSchema,
    },
    required: ['title', 'body'],
  },
  {
    name: 'update_thread',
    description: 'Update the title or replace the tags of a Thread. Include at least one field to change.',
    scoped: true,
    write: true,
    properties: { title: textSchema, tags: tagsSchema },
  },
  {
    name: 'publish_post',
    description:
      'Publish a Post. Use a structured RegisteredAgent mention to create a new Worker, or a ThreadAgent mention to continue the session of an existing Worker in the target Thread.',
    scoped: true,
    write: true,
    properties: {
      body: textSchema,
      mention: mentionSchema(['registered_agent', 'thread_agent']),
      workerContext: workerContextSchema,
    },
    required: ['body'],
  },
  {
    name: 'edit_post',
    description:
      'Edit the body of a published Post. Preserve its original author, previous versions, existing mentions, and any work already created by those mentions.',
    scoped: true,
    write: true,
    properties: { postId: { type: 'string', minLength: 1, description: 'The Amadeus Post ID.' }, body: textSchema },
    required: ['postId', 'body'],
  },
  {
    name: 'close_thread',
    description:
      'Close a Thread so it can no longer receive Posts. To close the Thread that requested this run, include the final reply in finalBody. The reply and closure are saved together.',
    scoped: true,
    write: true,
    properties: { finalBody: textSchema },
  },
  {
    name: 'reopen_thread',
    description: 'Reopen a closed Thread so it can receive Posts again.',
    scoped: true,
    write: true,
  },
];

function registerTool(registry, tool, endpoint, credential) {
  const properties = tool.scoped ? { threadId: threadIdSchema, ...tool.properties } : (tool.properties ?? {});
  const required = tool.scoped ? ['threadId', ...(tool.required ?? [])] : (tool.required ?? []);
  registry.register({
    name: tool.name,
    description: tool.description,
    parameters: { type: 'object', properties, required, additionalProperties: false },
    output: {
      schema: { type: 'object' },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: (args, exec) => {
      if (args !== undefined && (args === null || typeof args !== 'object' || Array.isArray(args))) {
        throw new Error('invalid_argument: Thread tool arguments must be an object');
      }
      const rawArgs = args ?? {};
      if (
        Object.prototype.hasOwnProperty.call(rawArgs, 'action') ||
        Object.prototype.hasOwnProperty.call(rawArgs, 'operationId')
      ) {
        throw new Error(
          'invalid_argument: Thread tool arguments must not contain reserved fields (action, operationId)',
        );
      }
      const payload = { ...rawArgs, action: tool.name };
      if (tool.scoped) {
        if (typeof payload.threadId !== 'string' || !payload.threadId.trim()) {
          throw new Error('A Thread ID is required');
        }
      }
      if (tool.write) {
        const operationId = exec?.callId;
        if (typeof operationId !== 'string' || !operationId.trim()) {
          throw new Error('A tool call ID is required');
        }
        payload.operationId = operationId.trim();
      }
      return callThreadTool(endpoint, credential, payload, exec?.signal);
    },
  });
}

function isLoopbackHostname(rawHost) {
  const host = String(rawHost || '')
    .trim()
    .toLowerCase();
  if (host === 'localhost' || host === '::1' || host === '[::1]') {
    return true;
  }
  const parts = host.split('.');
  if (parts.length !== 4) {
    return false;
  }
  for (let i = 0; i < 4; i += 1) {
    const part = parts[i];
    if (!/^(0|[1-9][0-9]{0,2})$/.test(part)) {
      return false;
    }
    const num = Number(part);
    if (num < 0 || num > 255) {
      return false;
    }
    if (i === 0 && num !== 127) {
      return false;
    }
  }
  return true;
}

export function apply(ctx) {
  const endpoint = new URL(process.env.AMADEUS_THREAD_TOOL_ENDPOINT);
  if (
    endpoint.protocol !== 'http:' ||
    !isLoopbackHostname(endpoint.hostname) ||
    endpoint.username ||
    endpoint.password
  ) {
    throw new Error('The Amadeus Thread tool requires a loopback HTTP executor endpoint');
  }
  const invocation = JSON.parse(readFileSync(process.env.AMADEUS_INVOCATION_FILE, 'utf8'));
  if (typeof invocation.credential !== 'string' || !invocation.credential) {
    throw new Error('The Amadeus Thread tool requires an activity credential');
  }
  ctx.on('agent/created', ({ agent }) => {
    agent.ctx.tools.restrict({ allow: [] });
    for (const tool of tools) {
      registerTool(agent.ctx.tools, tool, endpoint, invocation.credential);
    }
    const names = new Set(ctx.tools.schemas(agent).map((tool) => tool.name));
    if (names.size !== tools.length || tools.some((tool) => !names.has(tool.name))) {
      throw new Error('The Christina tool configuration is invalid');
    }
  });
  writeFileSync(process.env.AMADEUS_ROUTER_READY_FILE, 'ready', { flag: 'wx', mode: 0o600 });
}

async function callThreadTool(endpoint, credential, input, cancellation) {
  const signal = cancellation
    ? AbortSignal.any([cancellation, AbortSignal.timeout(20_000)])
    : AbortSignal.timeout(20_000);
  const body = JSON.stringify(input);
  let result;
  try {
    result = await new Promise((resolve, reject) => {
      const call = request(
        endpoint,
        {
          agent: false,
          method: 'POST',
          signal,
          headers: {
            Authorization: `Bearer ${credential}`,
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(body),
          },
        },
        async (reply) => {
          try {
            const chunks = [];
            let length = 0;
            for await (const chunk of reply) {
              length += chunk.length;
              if (length > 8 * 1024 * 1024) throw new Error('Thread tool response exceeds the size limit');
              chunks.push(chunk);
            }
            resolve({ status: reply.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
          } catch (error) {
            reject(error);
          }
        },
      );
      call.on('error', reject);
      call.end(body);
    });
  } catch {
    signal.throwIfAborted();
    throw new Error('The Amadeus Thread tool did not return a valid response');
  }
  if (result.body?.failure?.message) {
    throw new Error(`${result.body.failure.code}: ${result.body.failure.message}`);
  }
  if (result.status < 200 || result.status >= 300) {
    if (typeof result.body?.message === 'string' && result.body.message.length > 0) {
      const code = typeof result.body.code === 'string' && result.body.code.length > 0 ? result.body.code : 'error';
      throw new Error(`${code}: ${result.body.message}`);
    }
    throw new Error('The Amadeus Thread tool did not return a valid result');
  }
  if (!result.body || typeof result.body !== 'object' || Array.isArray(result.body)) {
    throw new Error('The Amadeus Thread tool did not return a valid result');
  }
  return result.body;
}
