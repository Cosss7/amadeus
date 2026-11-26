import { readFileSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';

export const inject = ['tools', 'agents'];

export function apply(ctx) {
  const endpoint = new URL(process.env.AMADEUS_THREAD_TOOL_ENDPOINT);
  if (endpoint.protocol !== 'http:' || endpoint.hostname !== '127.0.0.1' || endpoint.username || endpoint.password) {
    throw new Error('The Amadeus Thread tool requires a local Runtime endpoint');
  }
  const invocation = JSON.parse(readFileSync(process.env.AMADEUS_INVOCATION_FILE, 'utf8'));
  if (typeof invocation.credential !== 'string' || !invocation.credential) {
    throw new Error('The Amadeus Thread tool requires an activity credential');
  }
  ctx.on('agent/created', ({ agent }) => {
    agent.ctx.tools.restrict({ allow: [] });
    agent.ctx.tools.register({
      name: 'read_thread',
      description: 'Read a page of posts in an Amadeus Thread. Pass nextAfterSequence as afterSequence to continue.',
      parameters: {
        type: 'object',
        properties: {
          threadId: { type: 'string', description: 'The Amadeus Thread ID.' },
          afterSequence: { type: 'integer', minimum: 0 },
        },
        required: ['threadId'],
        additionalProperties: false,
      },
      output: {
        schema: { type: 'object' },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      execute: (args, exec) => {
        if (typeof args?.threadId !== 'string' || !args.threadId.trim()) {
          throw new Error('A Thread ID is required');
        }
        return callThreadTool(
          endpoint,
          invocation.credential,
          {
            action: 'read_thread',
            threadId: args.threadId,
            params: args.afterSequence === undefined ? undefined : { afterSequence: args.afterSequence },
          },
          exec.signal,
        );
      },
    });
    const names = ctx.tools.schemas(agent).map((tool) => tool.name);
    if (names.length !== 1 || names[0] !== 'read_thread') {
      throw new Error('The Christina tool configuration is invalid');
    }
  });
  writeFileSync(process.env.AMADEUS_ROUTER_READY_FILE, 'ready', { flag: 'wx', mode: 0o600 });
}

async function callThreadTool(endpoint, credential, input, cancellation) {
  const signal = AbortSignal.any([cancellation, AbortSignal.timeout(20_000)]);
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
  if (
    result.status < 200 ||
    result.status >= 300 ||
    !result.body ||
    typeof result.body !== 'object' ||
    Array.isArray(result.body)
  ) {
    throw new Error('The Amadeus Thread tool did not return a Thread');
  }
  return result.body;
}
