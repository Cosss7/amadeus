import { DriverRegistry, ProcessSupervisor } from '@amadeus/execution';
import { describe, expect, it } from '@effect/vitest';
import { Effect, Layer } from 'effect';
import { DriverRegistryLive } from './registry.ts';

describe('@amadeus/drivers DriverRegistryLive', () => {
  it.live('registers fake, dsh, and codex with disableAutoDiscovery cleanly', () =>
    Effect.gen(function* () {
      const registry = yield* DriverRegistry;

      const workerCatalog = registry.catalog('worker');
      const routerCatalog = registry.catalog('router');
      expect(workerCatalog.map((d) => d.id)).toEqual(['fake', 'dsh', 'codex']);
      expect(routerCatalog.map((d) => d.id)).toEqual(['fake', 'dsh', 'codex']);

      expect(registry.isAvailable('fake', 'worker')).toBe(true);
      expect(registry.isAvailable('fake', 'router')).toBe(true);
      expect(registry.isAvailable('dsh', 'worker')).toBe(false);
      expect(registry.isAvailable('codex', 'worker')).toBe(false);

      yield* registry.validateConfig('worker', { driverId: 'fake' });
      const unavailErr = yield* Effect.flip(registry.validateConfig('worker', { driverId: 'codex' }));
      expect(unavailErr.code).toBe('driver_unavailable');
    }).pipe(
      Effect.provide(
        DriverRegistryLive({
          disableAutoDiscovery: true,
          dsh: { env: {} },
          codex: { env: {} },
        }).pipe(Layer.provide(ProcessSupervisor.layer)),
      ),
    ),
  );
});
