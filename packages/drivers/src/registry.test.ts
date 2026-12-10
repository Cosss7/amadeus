import { DriverRegistry, ProcessSupervisor } from '@amadeus/execution';
import { describe, expect, it } from '@effect/vitest';
import { Effect, Layer } from 'effect';
import { DriverRegistryLive } from './registry.ts';

describe('@amadeus/drivers DriverRegistryLive', () => {
  it.live('hides fake driver by default and registers [codex, dsh] in production mode', () =>
    Effect.gen(function* () {
      const registry = yield* DriverRegistry;

      const catalog = registry.catalog();
      expect(catalog.map((d) => d.id)).toEqual(['codex', 'dsh']);

      expect(registry.isAvailable('fake')).toBe(false);
      expect(registry.isAvailable('dsh')).toBe(false);
      expect(registry.isAvailable('codex')).toBe(false);

      const fakeErr = yield* Effect.flip(registry.validateConfig({ driverId: 'fake' }));
      expect(fakeErr.code).toBe('driver_not_found');

      const unavailErr = yield* Effect.flip(registry.validateConfig({ driverId: 'codex' }));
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

  it.live('registers fake driver when explicitly enabled via enableFakeDriver', () =>
    Effect.gen(function* () {
      const registry = yield* DriverRegistry;

      expect(registry.catalog().map((d) => d.id)).toEqual(['codex', 'dsh', 'fake']);
      expect(registry.isAvailable('fake')).toBe(true);
      yield* registry.validateConfig({ driverId: 'fake' });
    }).pipe(
      Effect.provide(
        DriverRegistryLive({
          disableAutoDiscovery: true,
          enableFakeDriver: true,
          dsh: { env: {} },
          codex: { env: {} },
        }).pipe(Layer.provide(ProcessSupervisor.layer)),
      ),
    ),
  );
});
