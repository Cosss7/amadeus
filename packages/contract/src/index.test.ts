import { describe, expect, it } from '@effect/vitest';
import { Context, Effect, Layer, Schema } from 'effect';
import { contractPackage } from './index.ts';

class SmokeContractError extends Schema.TaggedError<SmokeContractError>()('SmokeContractError', {
  reason: Schema.String,
}) {}

class SmokeGreeter extends Context.Service<
  SmokeGreeter,
  {
    readonly greet: (name: string) => Effect.Effect<string, SmokeContractError>;
  }
>()('@amadeus/contract/SmokeGreeter') {}

const SmokeGreeterLive = Layer.succeed(
  SmokeGreeter,
  SmokeGreeter.of({
    greet: (name) =>
      name.trim().length > 0
        ? Effect.succeed(`hello ${name} from ${contractPackage}`)
        : Effect.fail(new SmokeContractError({ reason: 'empty name' })),
  }),
);

describe('@amadeus/contract Effect v4 smoke test', () => {
  it.effect('resolves Context.Service via Layer in Effect.gen', () =>
    Effect.gen(function* () {
      const greeter = yield* SmokeGreeter;
      const greeting = yield* greeter.greet('amadeus');
      expect(greeting).toBe('hello amadeus from @amadeus/contract');
    }).pipe(Effect.provide(SmokeGreeterLive)),
  );

  it.effect('supports Schema.TaggedError with Effect.catchTag', () =>
    Effect.gen(function* () {
      const greeter = yield* SmokeGreeter;
      const recovered = yield* greeter
        .greet('   ')
        .pipe(Effect.catchTag('SmokeContractError', (error) => Effect.succeed(`caught:${error.reason}`)));
      expect(recovered).toBe('caught:empty name');
    }).pipe(Effect.provide(SmokeGreeterLive)),
  );
});
