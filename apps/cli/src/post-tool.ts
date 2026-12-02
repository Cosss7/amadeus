import { randomUUID } from 'node:crypto';

const TOOL_TIMEOUT_MS = 5_000;

export interface ToolCommandIo {
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly stdin?: NodeJS.ReadableStream | undefined;
  readonly stdout?: NodeJS.WritableStream | undefined;
  readonly stderr?: NodeJS.WritableStream | undefined;
}

async function readStreamUtf8(stream: NodeJS.ReadableStream): Promise<string> {
  const chunks: Array<Buffer> = [];
  for await (const chunk of stream) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8');
}

function requireToolEnv(env: NodeJS.ProcessEnv): { readonly baseUrl: string; readonly token: string } {
  const baseUrl = env['AMADEUS_API_BASE_URL']?.trim();
  const token = env['AMADEUS_TOOL_TOKEN']?.trim();
  if (!baseUrl) {
    throw new Error('AMADEUS_API_BASE_URL is not set; this command must run inside an active Amadeus Worker run');
  }
  if (!token) {
    throw new Error('AMADEUS_TOOL_TOKEN is not set; this command must run inside an active Amadeus Worker run');
  }
  return { baseUrl: baseUrl.replace(/\/+$/, ''), token };
}

function writeLine(stream: NodeJS.WritableStream, text: string): void {
  stream.write(text.endsWith('\n') ? text : `${text}\n`);
}

export async function runPostTool(args: readonly string[], io: ToolCommandIo = {}): Promise<number> {
  const env = io.env ?? process.env;
  const stdin = io.stdin ?? process.stdin;
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;

  try {
    let requestId: string | undefined;
    const bodyParts: Array<string> = [];

    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i]!;
      if (arg === '--request-id') {
        const next = args[i + 1];
        if (!next || next.trim().length === 0) {
          throw new Error('--request-id requires a non-empty value');
        }
        requestId = next.trim();
        i += 1;
      } else if (arg.startsWith('--request-id=')) {
        const value = arg.slice('--request-id='.length).trim();
        if (value.length === 0) {
          throw new Error('--request-id requires a non-empty value');
        }
        requestId = value;
      } else if (arg === '--') {
        bodyParts.push(...args.slice(i + 1));
        break;
      } else if (arg.startsWith('-')) {
        throw new Error(`Unknown option for post: ${arg}`);
      } else {
        bodyParts.push(arg);
      }
    }

    const { baseUrl, token } = requireToolEnv(env);
    const body = bodyParts.length > 0 ? bodyParts.join(' ') : await readStreamUtf8(stdin);
    if (body.trim().length === 0) {
      throw new Error('Post body cannot be empty; pass body as arguments or via stdin');
    }

    const effectiveRequestId = requestId ?? randomUUID();

    const response = await fetch(`${baseUrl}/internal/tools/worker/post`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        requestId: effectiveRequestId,
        body,
      }),
      signal: AbortSignal.timeout(TOOL_TIMEOUT_MS),
    });

    const text = await response.text();
    if (!response.ok) {
      throw new Error(`worker/post failed with HTTP ${response.status}: ${text}`);
    }

    writeLine(stdout, text);
    return 0;
  } catch (error) {
    writeLine(stderr, `[amadeus post] ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

export async function runReadThreadTool(args: readonly string[], io: ToolCommandIo = {}): Promise<number> {
  const env = io.env ?? process.env;
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;

  try {
    let threadId = env['AMADEUS_THREAD_ID']?.trim();
    let afterSequence: number | undefined;
    const positional: Array<string> = [];

    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i]!;
      if (arg === '--thread-id') {
        const next = args[i + 1];
        if (!next || next.trim().length === 0) {
          throw new Error('--thread-id requires a non-empty value');
        }
        threadId = next.trim();
        i += 1;
      } else if (arg.startsWith('--thread-id=')) {
        const value = arg.slice('--thread-id='.length).trim();
        if (value.length === 0) {
          throw new Error('--thread-id requires a non-empty value');
        }
        threadId = value;
      } else if (arg === '--after-sequence') {
        const next = args[i + 1];
        const parsed = next !== undefined && /^(0|[1-9][0-9]*)$/.test(next.trim()) ? Number(next.trim()) : Number.NaN;
        if (!Number.isSafeInteger(parsed) || parsed < 0) {
          throw new Error('--after-sequence requires a safe non-negative integer');
        }
        afterSequence = parsed;
        i += 1;
      } else if (arg.startsWith('--after-sequence=')) {
        const value = arg.slice('--after-sequence='.length).trim();
        const parsed = /^(0|[1-9][0-9]*)$/.test(value) ? Number(value) : Number.NaN;
        if (!Number.isSafeInteger(parsed) || parsed < 0) {
          throw new Error('--after-sequence requires a safe non-negative integer');
        }
        afterSequence = parsed;
      } else if (arg.startsWith('-')) {
        throw new Error(`Unknown option for read-thread: ${arg}`);
      } else {
        positional.push(arg);
      }
    }

    if (positional.length === 1) {
      threadId = positional[0]!.trim();
    } else if (positional.length > 1) {
      throw new Error('Usage: amadeus read-thread [--thread-id ID] [--after-sequence N]');
    }

    if (!threadId || threadId.length === 0) {
      throw new Error('Missing threadId: pass --thread-id ID or set AMADEUS_THREAD_ID');
    }

    const { baseUrl, token } = requireToolEnv(env);
    const params = new URLSearchParams({ threadId });
    if (afterSequence !== undefined) {
      params.set('afterSequence', String(afterSequence));
    }

    const response = await fetch(`${baseUrl}/internal/tools/worker/read-thread?${params.toString()}`, {
      method: 'GET',
      headers: {
        authorization: `Bearer ${token}`,
      },
      signal: AbortSignal.timeout(TOOL_TIMEOUT_MS),
    });

    const text = await response.text();
    if (!response.ok) {
      throw new Error(`worker/read-thread failed with HTTP ${response.status}: ${text}`);
    }

    writeLine(stdout, text);
    return 0;
  } catch (error) {
    writeLine(stderr, `[amadeus read-thread] ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}
