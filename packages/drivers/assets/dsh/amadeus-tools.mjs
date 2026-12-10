import { readFileSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';

export const inject = ['tools', 'agents'];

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

function registerTool(registry, tool, endpoint, credential) {
  registry.register({
    name: tool.name,
    description: tool.description,
    parameters: tool.inputSchema,
    output: {
      schema: { type: 'object' },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: (args, exec) => {
      if (args !== undefined && (args === null || typeof args !== 'object' || Array.isArray(args))) {
        throw new Error('invalid_argument: collaboration tool arguments must be an object');
      }
      const rawArgs = args ?? {};
      if (
        Object.prototype.hasOwnProperty.call(rawArgs, 'action') ||
        Object.prototype.hasOwnProperty.call(rawArgs, 'operationId')
      ) {
        throw new Error(
          'invalid_argument: collaboration tool arguments must not contain reserved fields (action, operationId)',
        );
      }
      const payload = { ...rawArgs, action: tool.name };
      if (tool.writes) {
        const operationId = exec?.callId;
        if (typeof operationId !== 'string' || !operationId.trim()) {
          throw new Error('invalid_argument: a tool call ID is required');
        }
        payload.operationId = operationId.trim();
      }
      return callCollaborationTool(endpoint, credential, payload, exec?.signal);
    },
  });
}

export function apply(ctx) {
  const invocationFile = process.env.AMADEUS_INVOCATION_FILE;
  if (!invocationFile) {
    throw new Error('The Amadeus collaboration tool plugin requires AMADEUS_INVOCATION_FILE');
  }
  const invocation = JSON.parse(readFileSync(invocationFile, 'utf8'));
  const endpoint = new URL(invocation.endpoint);
  if (
    endpoint.protocol !== 'http:' ||
    !isLoopbackHostname(endpoint.hostname) ||
    endpoint.username ||
    endpoint.password
  ) {
    throw new Error('The Amadeus collaboration tool requires a loopback HTTP executor endpoint');
  }
  if (typeof invocation.credential !== 'string' || !invocation.credential) {
    throw new Error('The Amadeus collaboration tool requires an activity credential');
  }
  if (!Array.isArray(invocation.tools)) {
    throw new Error('The Amadeus collaboration tool requires a tools declaration list');
  }
  const declaredTools = invocation.tools;

  ctx.on('agent/created', ({ agent }) => {
    for (const tool of declaredTools) {
      registerTool(agent.ctx.tools, tool, endpoint, invocation.credential);
    }
    const names = new Set(ctx.tools.schemas(agent).map((tool) => tool.name));
    if (declaredTools.some((tool) => !names.has(tool.name))) {
      throw new Error('The Amadeus collaboration tool configuration is invalid');
    }
  });
  writeFileSync(process.env.AMADEUS_TOOLS_READY_FILE, 'ready', { flag: 'wx', mode: 0o600 });
}

async function callCollaborationTool(endpoint, credential, input, cancellation) {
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
              if (length > 8 * 1024 * 1024) throw new Error('Collaboration tool response exceeds the size limit');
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
    throw new Error('The Amadeus collaboration tool did not return a valid response');
  }
  if (result.body?.failure?.message) {
    throw new Error(`${result.body.failure.code}: ${result.body.failure.message}`);
  }
  if (result.status < 200 || result.status >= 300) {
    if (typeof result.body?.message === 'string' && result.body.message.length > 0) {
      const code = typeof result.body.code === 'string' && result.body.code.length > 0 ? result.body.code : 'error';
      throw new Error(`${code}: ${result.body.message}`);
    }
    throw new Error('The Amadeus collaboration tool did not return a valid result');
  }
  if (!result.body || typeof result.body !== 'object' || Array.isArray(result.body)) {
    throw new Error('The Amadeus collaboration tool did not return a valid result');
  }
  return result.body;
}
