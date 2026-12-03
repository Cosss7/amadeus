import { DriverError, DriverRegistry, ProcessSupervisor } from '@amadeus/execution';
import { Effect, Layer } from 'effect';
import type { CodexDriverConfig } from './codex/config.ts';
import { makeCodexDriver } from './codex/driver.ts';
import type { DshDriverConfig } from './dsh/config.ts';
import { makeDshDriver } from './dsh/driver.ts';
import { FakeDriverController, makeFakeDriver } from './fake/driver.ts';

export interface DriversConfig {
  readonly disableAutoDiscovery?: boolean | undefined;
  readonly dsh?: DshDriverConfig | undefined;
  readonly codex?: CodexDriverConfig | undefined;
  readonly fakeController?: FakeDriverController | undefined;
  readonly routerHistoryRoot?: string | undefined;
}

export function DriverRegistryLive(
  config: DriversConfig = {},
): Layer.Layer<DriverRegistry, DriverError, ProcessSupervisor> {
  return Layer.effect(
    DriverRegistry,
    Effect.gen(function* () {
      const supervisor = yield* ProcessSupervisor;

      const fakeDriver = makeFakeDriver(config.fakeController);

      const dshConfig: DshDriverConfig = {
        ...config.dsh,
        disableAutoDiscovery: config.dsh?.disableAutoDiscovery ?? config.disableAutoDiscovery,
        ...(config.dsh?.routerHistoryRoot === undefined && config.routerHistoryRoot !== undefined
          ? { routerHistoryRoot: config.routerHistoryRoot }
          : {}),
      };

      const codexConfig: CodexDriverConfig = {
        ...config.codex,
        disableAutoDiscovery: config.codex?.disableAutoDiscovery ?? config.disableAutoDiscovery,
      };

      const dshDriver = yield* makeDshDriver(supervisor, dshConfig);
      const codexDriver = yield* makeCodexDriver(supervisor, codexConfig);

      return yield* DriverRegistry.make([fakeDriver, dshDriver, codexDriver]);
    }),
  );
}
