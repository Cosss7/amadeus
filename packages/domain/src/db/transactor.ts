import { Context, Effect, Layer } from 'effect';
import { SqlClient } from 'effect/sql';
import type { SqlError } from 'effect/sql';
import { isEmptyViewChange, mergeViewChanges, ViewChangeBus } from './view-changes.ts';
import type { ViewChangeInput } from './view-changes.ts';

interface ViewChangeCollector {
  readonly changes: Array<ViewChangeInput>;
}

const CurrentViewChangeCollector = Context.Reference<ViewChangeCollector | undefined>(
  '@amadeus/domain/db/CurrentViewChangeCollector',
  { defaultValue: () => undefined },
);

export interface TransactionContext {
  readonly sql: SqlClient.SqlClient;
  readonly notify: (change: ViewChangeInput) => Effect.Effect<void>;
}

export const recordViewChange = (change: ViewChangeInput): Effect.Effect<void> =>
  Effect.gen(function* () {
    const collector = yield* CurrentViewChangeCollector;
    if (collector !== undefined && !isEmptyViewChange(change)) {
      collector.changes.push(change);
    }
  });

export class AmadeusDb extends Context.Service<
  AmadeusDb,
  {
    readonly sql: SqlClient.SqlClient;
    readonly transact: <A, E, R>(
      body: (tx: TransactionContext) => Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E | SqlError.SqlError, R>;
  }
>()('@amadeus/domain/db/AmadeusDb') {
  static readonly layer = Layer.effect(
    AmadeusDb,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const bus = yield* ViewChangeBus;

      const transact = <A, E, R>(
        body: (tx: TransactionContext) => Effect.Effect<A, E, R>,
      ): Effect.Effect<A, E | SqlError.SqlError, R> =>
        Effect.gen(function* () {
          const parentCollector = yield* CurrentViewChangeCollector;
          const localCollector: ViewChangeCollector = { changes: [] };

          const tx: TransactionContext = {
            sql,
            notify: (change) =>
              Effect.sync(() => {
                if (!isEmptyViewChange(change)) {
                  localCollector.changes.push(change);
                }
              }),
          };

          if (parentCollector !== undefined) {
            const result = yield* sql.withTransaction(
              body(tx).pipe(Effect.provideService(CurrentViewChangeCollector, localCollector)),
            );
            if (localCollector.changes.length > 0) {
              parentCollector.changes.push(...localCollector.changes);
            }
            return result;
          }

          return yield* sql.withTransaction(
            Effect.gen(function* () {
              yield* sql.afterCommit(
                Effect.suspend(() =>
                  localCollector.changes.length > 0
                    ? bus.publish(mergeViewChanges(localCollector.changes))
                    : Effect.void,
                ),
              );
              return yield* body(tx).pipe(Effect.provideService(CurrentViewChangeCollector, localCollector));
            }),
          );
        });

      return AmadeusDb.of({
        sql,
        transact,
      });
    }),
  );
}
