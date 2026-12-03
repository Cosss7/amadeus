import { Context, Effect, Queue } from 'effect';

export interface SchedulerConfigOptions {
  readonly workerPrepTimeoutMs: number;
  readonly maxPublishRetries: number;
  readonly pollIntervalMs: number;
}

export const DEFAULT_SCHEDULER_CONFIG: SchedulerConfigOptions = {
  workerPrepTimeoutMs: 120_000,
  maxPublishRetries: 2,
  pollIntervalMs: 250,
};

export const SchedulerConfig = Context.Reference<SchedulerConfigOptions>('@amadeus/domain/SchedulerConfig', {
  defaultValue: () => DEFAULT_SCHEDULER_CONFIG,
});

export interface SchedulerWakeupHandle {
  readonly notify: Effect.Effect<void>;
}

export const SchedulerWakeup = Context.Reference<SchedulerWakeupHandle>('@amadeus/domain/SchedulerWakeup', {
  defaultValue: () => ({ notify: Effect.void }),
});

export interface SchedulerSignal {
  readonly notify: Effect.Effect<void>;
  readonly awaitSignal: Effect.Effect<void>;
}

export const makeSchedulerSignal: Effect.Effect<SchedulerSignal> = Effect.gen(function* () {
  const queue = yield* Queue.sliding<void>(1);
  return {
    notify: Queue.offer(queue, undefined).pipe(Effect.asVoid),
    awaitSignal: Queue.take(queue).pipe(Effect.asVoid),
  };
});
