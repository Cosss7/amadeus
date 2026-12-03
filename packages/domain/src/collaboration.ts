import { DriverRegistry, Executor } from '@amadeus/execution';
import { Context, Effect, Layer } from 'effect';
import { makeAgentsOperations, type AgentsOperations } from './agents.ts';
import { SchedulerConfig, SchedulerWakeup } from './config.ts';
import { AmadeusDb } from './db/transactor.ts';
import { makeProjectsOperations, type ProjectsOperations } from './projects.ts';
import { RunMentionTargets } from './run-targets.ts';
import { makeThreadsOperations, type ThreadsOperations } from './threads.ts';
import { makeToolsOperations, type ToolsOperations } from './tools.ts';

export type CollaborationServiceInterface = AgentsOperations & ProjectsOperations & ThreadsOperations & ToolsOperations;

export class CollaborationService extends Context.Service<CollaborationService, CollaborationServiceInterface>()(
  '@amadeus/domain/CollaborationService',
) {
  static readonly layer = Layer.effect(
    CollaborationService,
    Effect.gen(function* () {
      const db = yield* AmadeusDb;
      const driverRegistry = yield* DriverRegistry;
      const executor = yield* Executor;
      const wakeup = yield* SchedulerWakeup;
      const schedulerConfig = yield* SchedulerConfig;
      const runTargets = yield* RunMentionTargets;

      const agents = makeAgentsOperations(db, driverRegistry);
      const projects = makeProjectsOperations(db, wakeup);
      const threads = makeThreadsOperations(db, executor, {
        wakeup,
        workerPrepTimeoutMs: schedulerConfig.workerPrepTimeoutMs,
      });
      const tools = makeToolsOperations(db, {
        wakeup,
        runTargets,
        workerPrepTimeoutMs: schedulerConfig.workerPrepTimeoutMs,
      });

      return CollaborationService.of({
        ...agents,
        ...projects,
        ...threads,
        ...tools,
      });
    }),
  );
}
