import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

const TOOL_TIMEOUT_MS = 20_000;

const POST_TOOL_USAGE = [
  'Usage: amadeus post [--request-id ID] [BODY...]',
  '',
  'Publish a Worker post during an active run.',
  'When BODY arguments are omitted, the post body is read from stdin (recommended for multiline Markdown).',
].join('\n');

const READ_THREAD_TOOL_USAGE = [
  'Usage: amadeus read-thread [--thread-id ID] [--after-sequence N]',
  '',
  'Read a project Thread snapshot during an active Worker run.',
  'Defaults to AMADEUS_THREAD_ID from the active run environment when --thread-id is omitted.',
].join('\n');

export interface ToolCommandIo {
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly stdin?: NodeJS.ReadableStream | undefined;
  readonly stdout?: NodeJS.WritableStream | undefined;
  readonly stderr?: NodeJS.WritableStream | undefined;
}

interface ParsedInvocationContext {
  readonly baseUrl: string;
  readonly token: string;
  readonly threadId?: string | undefined;
}

function isLoopbackHostname(rawHost: string): boolean {
  const host = rawHost.trim().toLowerCase();
  if (host === 'localhost' || host === '::1' || host === '[::1]') {
    return true;
  }
  const parts = host.split('.');
  if (parts.length !== 4) {
    return false;
  }
  for (let i = 0; i < 4; i += 1) {
    const part = parts[i] ?? '';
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

async function readStreamUtf8(stream: NodeJS.ReadableStream): Promise<string> {
  const chunks: Array<Buffer> = [];
  for await (const chunk of stream) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8');
}

function requireInvocationContext(env: NodeJS.ProcessEnv): ParsedInvocationContext {
  const invocationFile = env['AMADEUS_INVOCATION_FILE']?.trim();
  if (!invocationFile) {
    throw new Error('AMADEUS_INVOCATION_FILE is not set; this command must run inside an active Amadeus Worker run');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(invocationFile, 'utf8'));
  } catch (error) {
    throw new Error(
      `Failed to read AMADEUS_INVOCATION_FILE: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('AMADEUS_INVOCATION_FILE must contain a JSON object');
  }

  const record = parsed as Record<string, unknown>;
  const rawBaseUrl = typeof record['apiBaseUrl'] === 'string' ? record['apiBaseUrl'].trim() : '';
  const token = typeof record['credential'] === 'string' ? record['credential'].trim() : '';
  const threadId =
    typeof record['threadId'] === 'string' && record['threadId'].trim().length > 0
      ? record['threadId'].trim()
      : undefined;

  if (!rawBaseUrl) {
    throw new Error('AMADEUS_INVOCATION_FILE is missing apiBaseUrl');
  }
  let url: URL;
  try {
    url = new URL(rawBaseUrl);
  } catch {
    throw new Error('AMADEUS_INVOCATION_FILE contains an invalid apiBaseUrl');
  }
  if (url.protocol !== 'http:' || !isLoopbackHostname(url.hostname) || url.username || url.password) {
    throw new Error('AMADEUS_INVOCATION_FILE apiBaseUrl must be a loopback http:// endpoint');
  }
  if (!token) {
    throw new Error('AMADEUS_INVOCATION_FILE is missing credential');
  }

  return {
    baseUrl: rawBaseUrl.replace(/\/+$/, ''),
    token,
    ...(threadId !== undefined ? { threadId } : {}),
  };
}

function writeLine(stream: NodeJS.WritableStream, text: string): void {
  stream.write(text.endsWith('\n') ? text : `${text}\n`);
}

const CLI_FLAG_PATTERN = /^(?:--[A-Za-z][A-Za-z0-9-]*(?:=.*)?|-[A-Za-z])$/;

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
      if (bodyParts.length === 0) {
        if (arg === '--help' || arg === '-h') {
          writeLine(stdout, POST_TOOL_USAGE);
          return 0;
        } else if (arg === '--request-id') {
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
        } else if (CLI_FLAG_PATTERN.test(arg)) {
          throw new Error(`Unknown option for post: ${arg}`);
        } else {
          bodyParts.push(arg);
        }
      } else {
        bodyParts.push(arg);
      }
    }

    const { baseUrl, token } = requireInvocationContext(env);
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
      if (arg === '--help' || arg === '-h') {
        writeLine(stdout, READ_THREAD_TOOL_USAGE);
        return 0;
      } else if (arg === '--thread-id') {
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

    const invocation = requireInvocationContext(env);
    const effectiveThreadId = threadId || invocation.threadId;
    if (!effectiveThreadId || effectiveThreadId.length === 0) {
      throw new Error('Missing threadId: pass --thread-id ID or set AMADEUS_THREAD_ID');
    }

    const { baseUrl, token } = invocation;
    const params = new URLSearchParams({ threadId: effectiveThreadId });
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
