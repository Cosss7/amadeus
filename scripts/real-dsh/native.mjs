import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { effectiveDriverConfiguration } from './config.mjs';

export function nativeText(record) {
  const blocks = record.type === 'user/message' ? record.data?.content : record.data?.message?.content;
  return (blocks ?? [])
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('');
}

export function samePath(actual, expected) {
  const normalize = (value) => (process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value));
  return typeof actual === 'string' && typeof expected === 'string' && normalize(actual) === normalize(expected);
}

export function readNativeHistory(home, nativeId) {
  assert.equal(path.basename(nativeId), nativeId, 'native identity must be a path component');
  const directory = path.join(home, 'sessions');
  const candidates = readdirSync(directory, { recursive: true }).filter(
    (name) => name.endsWith('.jsonl') && path.basename(path.dirname(name)) === nativeId,
  );
  assert.equal(candidates.length, 1, 'expected one history file for this acceptance native session');
  // Only this run's session is read; other histories and credential files stay untouched.
  const records = readFileSync(path.join(directory, candidates[0]), 'utf8')
    .trim()
    .split('\n')
    .map((line, index) => {
      try {
        return JSON.parse(line);
      } catch {
        throw new Error(`Invalid native history JSON on line ${index + 1}`);
      }
    });
  assert.equal(records[0].id, nativeId, 'history header must match the real native handle');
  return records;
}

export function nativeSpan(records, run) {
  const inputs = records.flatMap((record, index) =>
    record.type === 'user/message' && record.data?.source?.kind === 'user' ? [{ record, index }] : [],
  );
  const matching = inputs.filter(({ record }) => nativeText(record) === run.dispatch.input);
  assert.equal(matching.length, 1, 'one native input must exactly equal the frozen Dispatch input');
  const start = matching[0].index;
  const end = inputs.find(({ index }) => index > start)?.index ?? records.length;
  return records.slice(start, end);
}

export function verifyNativeRun(records, run, post, provider) {
  const span = nativeSpan(records, run);
  const router = run.dispatch.config.role === 'router';
  if (router) {
    assert.ok(samePath(records[0].cwd, run.dispatch.config.cwd), 'Router cwd must match its dispatch');
    assert.equal(run.finalPostId, undefined, 'context preparation has no final Post');
  } else {
    const context = run.dispatch.input.match(/<execution_context>\n(.+)\n<\/execution_context>/)?.[1];
    assert.ok(context, 'Worker prompt must include execution context');
    const frozen = JSON.parse(context);
    assert.ok(samePath(records[0].cwd, frozen.workingDirectory), 'native cwd must be the Thread worktree');
  }
  const header = span.find((record) => record.type === 'request/header')?.data?.header?.config;
  assert.ok(header, 'native request configuration must be observable');
  assert.equal(header.provider, provider);
  assert.equal(header.model, run.dispatch.config.model);
  const effective = effectiveDriverConfiguration(run.dispatch.config);
  if (effective.options.reasoningEffort !== undefined)
    assert.equal(header.reasoningEffort, effective.options.reasoningEffort);
  if (run.result?.state === 'completed') {
    const assistant = span.filter((record) => record.type === 'assistant/message').at(-1);
    if (!router || run.result.output) {
      assert.ok(assistant, 'completed native work must have a final assistant message');
      assert.equal(nativeText(assistant), run.result.output, 'native final text must exactly match Result.Output');
    }
    if (!router) {
      assert.equal(post?.body, run.result.output, 'the final Post must retain the raw final text');
      assert.equal(post?.author.id, run.dispatch.execution.agentId);
    }
    assert.equal(span.filter((record) => record.type === 'turn/end').at(-1)?.data?.reason?.kind, 'completed');
  }
  return span;
}

export function verifyNativeInputs(records, runs) {
  const actual = records.filter((record) => record.type === 'user/message' && record.data?.source?.kind === 'user');
  assert.equal(actual.length, runs.length, 'native history must not contain an unaccounted acceptance input');
  for (const run of runs) nativeSpan(records, run);
  return actual.length;
}

export function calls(span) {
  return span.filter((record) => record.type === 'tool/call');
}

export function callArguments(record) {
  return JSON.stringify(record.data?.arguments ?? {});
}

export function verifyPostingFeedback(span, operations, rejectedBody) {
  const invalid = operations.find((operation) =>
    rejectedBody === undefined
      ? operation.result.failure?.code === 'invalid_argument'
      : operation.request.body === rejectedBody,
  );
  assert.equal(invalid?.result.failure?.code, 'invalid_argument');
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
      record.data?.message?.toolCallId === rejectedCall.data.callId,
  );
  assert.ok(
    resultIndex > rejectedIndex && resultIndex < correctedIndex,
    'the CLI error must return before the model calls its correction',
  );
  assert.match(nativeText(span[resultIndex]), /invalid_argument/);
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
