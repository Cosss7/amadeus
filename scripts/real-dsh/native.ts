import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { effectiveDriverConfiguration } from './config.ts';

export interface NativeContentBlock {
  readonly type?: string | undefined;
  readonly text?: string | undefined;
}

export interface NativeHistoryRecord {
  readonly id?: string | undefined;
  readonly cwd?: string | undefined;
  readonly type?: string | undefined;
  readonly data?:
    | {
        readonly source?: { readonly kind?: string | undefined } | undefined;
        readonly content?: readonly NativeContentBlock[] | undefined;
        readonly message?:
          | {
              readonly toolCallId?: string | undefined;
              readonly content?: readonly NativeContentBlock[] | undefined;
            }
          | undefined;
        readonly header?:
          | {
              readonly config?:
                | {
                    readonly provider?: string | undefined;
                    readonly model?: string | undefined;
                    readonly reasoningEffort?: string | undefined;
                    readonly [key: string]: unknown;
                  }
                | undefined;
            }
          | undefined;
        readonly reason?: { readonly kind?: string | undefined } | undefined;
        readonly callId?: string | undefined;
        readonly arguments?: Record<string, unknown> | undefined;
      }
    | undefined;
}

export interface VerifiableRun {
  readonly id: string;
  readonly status: string;
  readonly role: 'worker' | 'router';
  readonly cwd?: string | undefined;
  readonly threadAgentId?: string | undefined;
  readonly publishedPostId?: string | undefined;
  readonly terminalOutput?: string | undefined;
  readonly config: {
    readonly model?: string | undefined;
    readonly options?: { readonly reasoningEffort?: string | undefined } | undefined;
  };
}

export interface VerifiablePost {
  readonly id: string;
  readonly body: string;
  readonly authorId: string;
}

export interface VerifiablePostOperation {
  readonly requestId: string;
  readonly response: {
    readonly post?: { readonly id: string; readonly body: string } | undefined;
    readonly error?: { readonly code?: string | undefined } | undefined;
    readonly code?: string | undefined;
  };
}

export function nativeText(record: NativeHistoryRecord): string {
  const blocks = record.type === 'user/message' ? record.data?.content : record.data?.message?.content;
  return (blocks ?? [])
    .filter((block) => block.type === 'text')
    .map((block) => block.text ?? '')
    .join('');
}

export function samePath(actual: unknown, expected: unknown): boolean {
  const normalize = (value: string) =>
    process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value);
  return typeof actual === 'string' && typeof expected === 'string' && normalize(actual) === normalize(expected);
}

export function readNativeHistory(
  sessionsParentOrHome: string,
  nativeId: string,
  directSessionsDir = false,
): NativeHistoryRecord[] {
  assert.equal(path.basename(nativeId), nativeId, 'native identity must be a path component');
  const directory = directSessionsDir ? sessionsParentOrHome : path.join(sessionsParentOrHome, 'sessions');
  const entries = readdirSync(directory, { recursive: true }) as string[];
  const candidates = entries.filter(
    (name) => name.endsWith('.jsonl') && path.basename(path.dirname(name)) === nativeId,
  );
  assert.equal(candidates.length, 1, 'expected one history file for this acceptance native session');
  // Only this run's session is read; other histories and credential files stay untouched.
  const records = readFileSync(path.join(directory, candidates[0]!), 'utf8')
    .trim()
    .split('\n')
    .map((line, index) => {
      try {
        return JSON.parse(line) as NativeHistoryRecord;
      } catch {
        throw new Error(`Invalid native history JSON on line ${index + 1}`);
      }
    });
  assert.equal(records[0]?.id, nativeId, 'history header must match the real native handle');
  return records;
}

export function userMessageSpans(records: readonly NativeHistoryRecord[]): NativeHistoryRecord[][] {
  const indices: number[] = [];
  records.forEach((record, index) => {
    if (record.type === 'user/message' && record.data?.source?.kind === 'user') {
      indices.push(index);
    }
  });
  return indices.map((start, pos) => {
    const end = indices[pos + 1] ?? records.length;
    return records.slice(start, end);
  });
}

export function verifyNativeInputs(records: readonly NativeHistoryRecord[], runs: readonly VerifiableRun[]): number {
  const spans = userMessageSpans(records);
  assert.equal(spans.length, runs.length, 'native history must not contain an unaccounted acceptance input');
  return spans.length;
}

export function verifyNativeRun(
  records: readonly NativeHistoryRecord[],
  span: readonly NativeHistoryRecord[],
  run: VerifiableRun,
  post: VerifiablePost | undefined,
  provider: string,
): readonly NativeHistoryRecord[] {
  if (run.cwd !== undefined) {
    assert.ok(samePath(records[0]?.cwd, run.cwd), 'native cwd must match the run workspace/project directory');
  }
  if (run.role === 'router') {
    assert.equal(run.publishedPostId, undefined, 'context preparation has no final Post');
  }

  const header = span.find((record) => record.type === 'request/header')?.data?.header?.config;
  assert.ok(header, 'native request configuration must be observable');
  assert.equal(header.provider, provider);
  assert.equal(header.model, run.config.model);
  const effective = effectiveDriverConfiguration(run.config);
  if (effective.options.reasoningEffort !== undefined) {
    assert.equal(header.reasoningEffort, effective.options.reasoningEffort);
  }

  if (run.status === 'completed') {
    const assistant = span.filter((record) => record.type === 'assistant/message').at(-1);
    if (run.role !== 'router' || run.terminalOutput) {
      assert.ok(assistant, 'completed native work must have a final assistant message');
      assert.equal(nativeText(assistant), run.terminalOutput, 'native final text must exactly match terminal_output');
    }
    if (run.role !== 'router') {
      assert.equal(post?.body, run.terminalOutput, 'the final Post must retain the raw final text');
      if (run.threadAgentId !== undefined) {
        assert.equal(post?.authorId, run.threadAgentId);
      }
    }
    assert.equal(span.filter((record) => record.type === 'turn/end').at(-1)?.data?.reason?.kind, 'completed');
  }
  return span;
}

export function calls(span: readonly NativeHistoryRecord[]): NativeHistoryRecord[] {
  return span.filter((record) => record.type === 'tool/call');
}

export function callArguments(record: NativeHistoryRecord): string {
  return JSON.stringify(record.data?.arguments ?? {});
}

export function verifyPostingFeedback(
  span: readonly NativeHistoryRecord[],
  operations: readonly VerifiablePostOperation[],
): void {
  const succeededIds = new Set(operations.map((operation) => operation.requestId));
  assert.equal(succeededIds.has('invalid-op'), false, 'rejected invalid-op must not persist in agent_post_operations');
  for (const id of ['progress-op', 'corrected-op', 'question-op']) {
    const op = operations.find((operation) => operation.requestId === id);
    assert.ok(op?.response.post?.id, `${id} must be persisted with a published post in agent_post_operations`);
  }
  const rejectedCall = span.find(
    (record) => record.type === 'tool/call' && callArguments(record).includes('invalid-op'),
  );
  const correctedCall = span.find(
    (record) => record.type === 'tool/call' && callArguments(record).includes('corrected-op'),
  );
  assert.ok(rejectedCall && correctedCall, 'separate original CLI calls must be recorded by the native driver');
  const rejectedIndex = span.indexOf(rejectedCall);
  const correctedIndex = span.indexOf(correctedCall);
  const resultIndex = span.findIndex(
    (record, index) =>
      index > rejectedIndex &&
      record.type === 'tool/result' &&
      record.data?.message?.toolCallId === rejectedCall.data?.callId,
  );
  assert.ok(
    resultIndex > rejectedIndex && resultIndex < correctedIndex,
    'the CLI error must return before the model calls its correction',
  );
  assert.match(nativeText(span[resultIndex]!), /invalid_argument/);
  assert.ok(
    span.slice(resultIndex + 1, correctedIndex).some((record) => record.type === 'assistant/message'),
    'the model must respond after seeing the CLI error, before calling its correction',
  );
  for (const id of ['progress-op', 'invalid-op', 'corrected-op', 'question-op']) {
    assert.equal(
      calls(span).filter((record) => callArguments(record).includes(id)).length,
      1,
      `${id} must be one actual native CLI call`,
    );
  }
}
