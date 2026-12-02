import { ProcessSupervisor } from '@amadeus/execution';
import { describe, expect, it } from '@effect/vitest';
import { Deferred, Effect } from 'effect';
import { JsonRpcError, JsonRpcServerRequestError, makeStdioJsonRpcClient } from './json-rpc.ts';

function spawnNodeScript(script: string) {
  return Effect.gen(function* () {
    const supervisor = yield* ProcessSupervisor;
    return yield* supervisor.spawn({
      command: process.execPath,
      args: ['-e', script],
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'pipe',
    });
  });
}

describe('@amadeus/drivers StdioJsonRpcClient', () => {
  it.live('handles bidirectional requests, ordered notifications, and server-initiated requests', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const script = `
          const rl = require('node:readline').createInterface({ input: process.stdin });
          let serverReqId = 'srv-1';
          rl.on('line', (line) => {
            const msg = JSON.parse(line);
            if (msg.method === 'ping') {
              process.stdout.write(JSON.stringify({ method: 'event/first', params: { seq: 1 } }) + '\\n');
              process.stdout.write(JSON.stringify({ method: 'event/second', params: { seq: 2 } }) + '\\n');
              process.stdout.write(JSON.stringify({ id: msg.id, result: { pong: msg.params.value, hadJsonRpc: msg.jsonrpc === '2.0' } }) + '\\n');
              return;
            }
            if (msg.method === 'trigger_server_calls') {
              process.stdout.write(JSON.stringify({ id: 'srv-ok', method: 'host/echo', params: { text: 'hello' } }) + '\\n');
              process.stdout.write(JSON.stringify({ id: 'srv-err', method: 'host/fail', params: {} }) + '\\n');
              process.stdout.write(JSON.stringify({ id: 'srv-unknown', method: 'host/missing', params: {} }) + '\\n');
              return;
            }
            if (msg.id === 'srv-ok' || msg.id === 'srv-err' || msg.id === 'srv-unknown') {
              if (!global.__replies) global.__replies = {};
              global.__replies[msg.id] = msg;
              if (Object.keys(global.__replies).length === 3) {
                process.stdout.write(JSON.stringify({ method: 'server_replies_collected', params: global.__replies }) + '\\n');
              }
            }
          });
        `;

        const proc = yield* spawnNodeScript(script);
        const events: Array<string> = [];
        const repliesDeferred = yield* Deferred.make<Record<string, unknown>>();

        const client = yield* makeStdioJsonRpcClient(proc, {
          includeJsonRpcVersion: true,
          onNotification: (method, params) =>
            Effect.gen(function* () {
              events.push(method);
              if (method === 'server_replies_collected') {
                yield* Deferred.succeed(repliesDeferred, params as Record<string, unknown>);
              }
            }),
          onServerRequest: (method, params) => {
            if (method === 'host/echo') {
              return Effect.succeed({ echoed: (params as { text: string }).text });
            }
            if (method === 'host/fail') {
              return Effect.fail(new JsonRpcServerRequestError({ code: -32001, message: 'custom server error' }));
            }
            return Effect.fail(new JsonRpcServerRequestError({ code: -32601, message: 'not supported' }));
          },
        });

        const pingResult = yield* client.request('ping', { value: 42 }, 5_000);
        expect(pingResult).toEqual({ pong: 42, hadJsonRpc: true });
        // Strict FIFO ordering guarantees both notifications arrived before request resolved.
        expect(events).toEqual(['event/first', 'event/second']);

        yield* client.notify('trigger_server_calls');
        const collected = yield* Deferred.await(repliesDeferred);
        expect((collected['srv-ok'] as { result: unknown }).result).toEqual({ echoed: 'hello' });
        expect((collected['srv-err'] as { error: { code: number; message: string } }).error).toEqual({
          code: -32001,
          message: 'custom server error',
        });
        expect((collected['srv-unknown'] as { error: { code: number } }).error.code).toBe(-32601);
      }),
    ).pipe(Effect.provide(ProcessSupervisor.layer)),
  );

  it.live('fails with timeout error when server does not respond in time', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const proc = yield* spawnNodeScript(`setInterval(() => {}, 1000);`);
        const client = yield* makeStdioJsonRpcClient(proc);
        const err = yield* Effect.flip(client.request('never/replies', {}, 80));
        expect(err).toBeInstanceOf(JsonRpcError);
        expect(err.code).toBe('timeout');
        expect(err.method).toBe('never/replies');
      }),
    ).pipe(Effect.provide(ProcessSupervisor.layer)),
  );

  it.live('attributes process crash errors with stderr tail and resolves closed', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const script = `
          const rl = require('node:readline').createInterface({ input: process.stdin });
          rl.on('line', () => {
            process.stderr.write('fatal boom from child\\n');
            process.exit(2);
          });
        `;
        const proc = yield* spawnNodeScript(script);
        const client = yield* makeStdioJsonRpcClient(proc);
        const err = yield* Effect.flip(client.request('crash/now', {}, 5_000));
        expect(err).toBeInstanceOf(JsonRpcError);
        expect(err.code).toBe('closed');
        expect(err.message).toContain('fatal boom from child');
        yield* client.closed;
      }),
    ).pipe(Effect.provide(ProcessSupervisor.layer)),
  );

  it.live('supports ignoreMalformedLines toggle cleanly', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const script = `
          const rl = require('node:readline').createInterface({ input: process.stdin });
          rl.on('line', (line) => {
            const msg = JSON.parse(line);
            process.stdout.write('non-json log line\\n');
            process.stdout.write(JSON.stringify({ id: msg.id, result: { ok: true } }) + '\\n');
          });
        `;

        // Tolerant mode (dsh)
        const proc1 = yield* spawnNodeScript(script);
        const tolerant = yield* makeStdioJsonRpcClient(proc1, { ignoreMalformedLines: true });
        expect(yield* tolerant.request('check', {}, 5_000)).toEqual({ ok: true });

        // Strict mode (codex)
        const proc2 = yield* spawnNodeScript(script);
        const strict = yield* makeStdioJsonRpcClient(proc2, {
          includeJsonRpcVersion: false,
          ignoreMalformedLines: false,
        });
        const err = yield* Effect.flip(strict.request('check', {}, 5_000));
        expect(err.code).toBe('protocol_error');
      }),
    ).pipe(Effect.provide(ProcessSupervisor.layer)),
  );

  it.live('enforces maxLineBytes, decodes chunked multi-byte UTF-8, and survives onNotification defects', () =>
    Effect.scoped(
      Effect.gen(function* () {
        // 1. maxLineBytes -> line_too_long
        const bigScript = `
          const rl = require('node:readline').createInterface({ input: process.stdin });
          rl.on('line', (line) => {
            const msg = JSON.parse(line);
            process.stdout.write(JSON.stringify({ id: msg.id, result: 'x'.repeat(2048) }) + '\\n');
          });
        `;
        const proc1 = yield* spawnNodeScript(bigScript);
        const bounded = yield* makeStdioJsonRpcClient(proc1, { maxLineBytes: 256 });
        const tooLongErr = yield* Effect.flip(bounded.request('big', {}, 5_000));
        expect(tooLongErr.code).toBe('line_too_long');

        // 2. Multi-byte UTF-8 split right in the middle of a character across chunks + defecting onNotification
        const utf8Script = `
          const rl = require('node:readline').createInterface({ input: process.stdin });
          rl.on('line', (line) => {
            const msg = JSON.parse(line);
            const note = Buffer.from(JSON.stringify({ method: 'boom/note', params: {} }) + '\\n', 'utf8');
            const reply = Buffer.from(JSON.stringify({ id: msg.id, result: { text: '你好🚀世界' } }) + '\\n', 'utf8');
            const combined = Buffer.concat([note, reply]);
            // Write byte-by-byte / tiny slices to split multi-byte UTF-8 sequences across chunks!
            const cut = note.length + reply.indexOf(Buffer.from('🚀', 'utf8')) + 2;
            process.stdout.write(combined.subarray(0, cut));
            setTimeout(() => process.stdout.write(combined.subarray(cut)), 15);
          });
        `;
        const proc2 = yield* spawnNodeScript(utf8Script);
        const client2 = yield* makeStdioJsonRpcClient(proc2, {
          onNotification: () => Effect.die(new Error('unexpected notification defect')),
        });
        const res = yield* client2.request('utf8', {}, 5_000);
        expect(res).toEqual({ text: '你好🚀世界' });
      }),
    ).pipe(Effect.provide(ProcessSupervisor.layer)),
  );
});
