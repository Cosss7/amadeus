import type { ViewChangeEvent } from '@amadeus/contract';
import { Context, Effect, Layer, PubSub, Stream } from 'effect';
import type { Scope } from 'effect';

export interface ViewChangeInput {
  readonly directory?: boolean | undefined;
  readonly threads?: boolean | undefined;
  readonly threadIds?: ReadonlyArray<string> | undefined;
}

export const EMPTY_VIEW_CHANGE: ViewChangeEvent = {
  directory: false,
  threads: false,
  threadIds: [],
};

export function normalizeViewChange(change: ViewChangeInput): ViewChangeEvent {
  const threadIdSet = new Set<string>();
  if (change.threadIds !== undefined) {
    for (const id of change.threadIds) {
      if (id.length > 0) {
        threadIdSet.add(id);
      }
    }
  }
  return {
    directory: change.directory === true,
    threads: change.threads === true,
    threadIds: Array.from(threadIdSet),
  };
}

export function isEmptyViewChange(change: ViewChangeInput): boolean {
  if (change.directory === true || change.threads === true) {
    return false;
  }
  if (change.threadIds !== undefined) {
    for (const id of change.threadIds) {
      if (id.length > 0) {
        return false;
      }
    }
  }
  return true;
}

export function mergeViewChanges(changes: Iterable<ViewChangeInput>): ViewChangeEvent {
  let directory = false;
  let threads = false;
  const threadIdSet = new Set<string>();

  for (const change of changes) {
    if (change.directory === true) {
      directory = true;
    }
    if (change.threads === true) {
      threads = true;
    }
    if (change.threadIds !== undefined) {
      for (const id of change.threadIds) {
        if (id.length > 0) {
          threadIdSet.add(id);
        }
      }
    }
  }

  return {
    directory,
    threads,
    threadIds: Array.from(threadIdSet),
  };
}

export class ViewChangeBus extends Context.Service<
  ViewChangeBus,
  {
    readonly publish: (change: ViewChangeInput) => Effect.Effect<void>;
    readonly subscribe: Stream.Stream<ViewChangeEvent>;
    readonly subscribeScoped: Effect.Effect<PubSub.Subscription<ViewChangeEvent>, never, Scope.Scope>;
  }
>()('@amadeus/domain/db/ViewChangeBus') {
  static readonly layer = Layer.effect(
    ViewChangeBus,
    Effect.gen(function* () {
      const pubsub = yield* PubSub.unbounded<ViewChangeEvent>();
      yield* Effect.addFinalizer(() => PubSub.shutdown(pubsub));

      const publish = Effect.fnUntraced(function* (change: ViewChangeInput) {
        const normalized = normalizeViewChange(change);
        if (!isEmptyViewChange(normalized)) {
          yield* PubSub.publish(pubsub, normalized);
        }
      });

      return ViewChangeBus.of({
        publish,
        subscribe: Stream.fromPubSub(pubsub),
        subscribeScoped: PubSub.subscribe(pubsub),
      });
    }),
  );
}
