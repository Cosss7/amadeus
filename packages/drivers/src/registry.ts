import { DriverError, DriverRegistry, ProcessSupervisor } from '@amadeus/execution';
import { Effect, Layer } from 'effect';
import type { CodexDriverConfig } from './codex/config.ts';
import { makeCodexDriver } from './codex/driver.ts';
import type { DshDriverConfig } from './dsh/config.ts';
import { makeDshDriver } from './dsh/driver.ts';
import { FakeDriverController, makeFakeDriver } from './fake/driver.ts';

export interface DriversConfig {
  readonly disableAutoDiscovery?: boolean | undefined;
  readonly enableFakeDriver?: boolean | undefined;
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

      const codexDriver = yield* makeCodexDriver(supervisor, codexConfig);
      const dshDriver = yield* makeDshDriver(supervisor, dshConfig);
      const includeFake = config.enableFakeDriver === true || config.fakeController !== undefined;
      const drivers = includeFake
        ? [codexDriver, dshDriver, makeFakeDriver(config.fakeController)]
        : [codexDriver, dshDriver];

      return yield* DriverRegistry.make(drivers);
    }),
  );
}
