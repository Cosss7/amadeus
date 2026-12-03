import { closeSync, existsSync, mkdirSync, openSync, readSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  AMADEUS_DB_APPLICATION_ID,
  AMADEUS_DB_SCHEMA_VERSION,
  AMADEUS_SCHEMA_STATEMENTS,
  AmadeusDb,
  ViewChangeBus,
} from '@amadeus/domain';
import { SqliteClient } from '@effect/sql-sqlite-node';
import { Clock, Context, Effect, Exit, Layer, Schedule, Schema, Scope } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { SqlClient } from 'effect/sql';
import type { SqlError } from 'effect/sql';

export class DatabaseError extends Schema.TaggedError<DatabaseError>()('DatabaseError', {
  code: Schema.Literals(['open_failed', 'locked', 'invalid_database', 'schema_init_failed', 'sqlite_error']),
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

export interface SqliteDatabaseOptions {
  readonly filename: string;
  readonly busyTimeoutMs?: number | undefined;
}

const DEFAULT_BUSY_TIMEOUT_MS = 5_000;
const NANOS_PER_MILLI = 1_000_000n;
const SQLITE_CORRUPT = 11;
const SQLITE_NOTADB = 26;

function isInMemoryFilename(filename: string): boolean {
  return filename === ':memory:' || filename.startsWith('file::memory:') || filename.includes('mode=memory');
}

function extractSqliteErrCode(value: unknown, depth = 0): number | undefined {
  if (depth > 4 || typeof value !== 'object' || value === null) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  if (typeof record['errcode'] === 'number') {
    return record['errcode'];
  }
  if (typeof record['errno'] === 'number') {
    return record['errno'];
  }
  if ('cause' in record) {
    return extractSqliteErrCode(record['cause'], depth + 1);
  }
  if ('reason' in record) {
    return extractSqliteErrCode(record['reason'], depth + 1);
  }
  return undefined;
}

function isLockSqlError(error: SqlError.SqlError): boolean {
  if (error.reason._tag === 'LockTimeoutError') {
    return true;
  }
  const text = `${error.message} ${String(error.cause ?? '')}`.toLowerCase();
  return text.includes('database is locked') || text.includes('database is busy') || text.includes('sqlite_busy');
}

function isInvalidDatabaseSqlError(error: SqlError.SqlError): boolean {
  const errcode = extractSqliteErrCode(error);
  if (errcode === SQLITE_NOTADB || errcode === SQLITE_CORRUPT) {
    return true;
  }
  const text = `${error.message} ${String(error.cause ?? '')} ${String(error.reason.cause ?? '')}`.toLowerCase();
  return (
    text.includes('file is not a database') ||
    text.includes('not a database') ||
    text.includes('database disk image is malformed') ||
    text.includes('sqlite_notadb') ||
    text.includes('sqlite_corrupt')
  );
}

function mapSqlError(
  error: SqlError.SqlError,
  fallbackCode: 'open_failed' | 'schema_init_failed' | 'sqlite_error',
  filename: string,
): DatabaseError {
  if (isLockSqlError(error)) {
    return new DatabaseError({
      code: 'locked',
      message: `SQLite database "${filename}" is locked by another process or connection: ${error.message}`,
      cause: error,
    });
  }
  if (isInvalidDatabaseSqlError(error)) {
    return new DatabaseError({
      code: 'invalid_database',
      message: `SQLite database "${filename}" is corrupt or not a valid SQLite file: ${error.message}`,
      cause: error,
    });
  }
  return new DatabaseError({
    code: fallbackCode,
    message: `SQLite operation failed for "${filename}": ${error.message}`,
    cause: error,
  });
}

function formatHexId(value: number): string {
  return `0x${(value >>> 0).toString(16).toUpperCase().padStart(8, '0')}`;
}

function isLockRawError(error: unknown): boolean {
  const errcode = extractSqliteErrCode(error);
  if (errcode === 5 || errcode === 6) {
    return true;
  }
  const text = (error instanceof Error ? error.message : String(error)).toLowerCase();
  return text.includes('database is locked') || text.includes('database is busy') || text.includes('sqlite_busy');
}

function isInvalidDatabaseRawError(error: unknown): boolean {
  const errcode = extractSqliteErrCode(error);
  if (errcode === SQLITE_NOTADB || errcode === SQLITE_CORRUPT) {
    return true;
  }
  const text = (error instanceof Error ? error.message : String(error)).toLowerCase();
  return (
    text.includes('file is not a database') ||
    text.includes('not a database') ||
    text.includes('database disk image is malformed') ||
    text.includes('sqlite_notadb') ||
    text.includes('sqlite_corrupt')
  );
}

const SQLITE_HEADER_MAGIC = Buffer.from('SQLite format 3\0', 'ascii');
const SQLITE_HEADER_BYTES = 100;
const SQLITE_READONLY = 8;

function isReadOnlyRecoveryRawError(error: unknown): boolean {
  const errcode = extractSqliteErrCode(error);
  if (errcode !== undefined && (errcode & 0xff) === SQLITE_READONLY) {
    return true;
  }
  const text = (error instanceof Error ? error.message : String(error)).toLowerCase();
  return text.includes('readonly database') || text.includes('sqlite_readonly');
}

function readSqliteFileHeader(
  filename: string,
): { readonly applicationId: number; readonly userVersion: number } | 'not_sqlite' {
  const fd = openSync(filename, 'r');
  try {
    const header = Buffer.alloc(SQLITE_HEADER_BYTES);
    const bytesRead = readSync(fd, header, 0, SQLITE_HEADER_BYTES, 0);
    if (
      bytesRead < SQLITE_HEADER_BYTES ||
      !header.subarray(0, SQLITE_HEADER_MAGIC.length).equals(SQLITE_HEADER_MAGIC)
    ) {
      return 'not_sqlite';
    }
    const userVersion = header.readInt32BE(60);
    const applicationId = header.readInt32BE(68);
    return { applicationId, userVersion };
  } finally {
    closeSync(fd);
  }
}

/**
 * Inspect an existing non-empty file in strict read-only mode BEFORE SqliteClient opens it read-write.
 * This guarantees foreign SQLite files (even those with hot rollback journals) are never modified.
 */
function precheckExistingSqliteFileReadOnly(
  filename: string,
  busyTimeoutMs: number,
): Effect.Effect<void, DatabaseError> {
  return Effect.suspend(() => {
    let existsAndNonEmpty = false;
    try {
      if (existsSync(filename)) {
        const info = statSync(filename);
        if (!info.isFile()) {
          return Effect.fail(
            new DatabaseError({
              code: 'invalid_database',
              message: `SQLite database path "${filename}" exists and is not a regular file`,
            }),
          );
        }
        existsAndNonEmpty = info.size > 0;
      }
    } catch (cause) {
      return Effect.fail(
        new DatabaseError({
          code: 'open_failed',
          message: `Failed to inspect SQLite database "${filename}"`,
          cause,
        }),
      );
    }

    if (!existsAndNonEmpty) {
      for (const suffix of ['-wal', '-journal'] as const) {
        const sidecarPath = `${filename}${suffix}`;
        try {
          if (existsSync(sidecarPath)) {
            const sidecarInfo = statSync(sidecarPath);
            if (!sidecarInfo.isFile() || sidecarInfo.size > 0) {
              return Effect.fail(
                new DatabaseError({
                  code: 'invalid_database',
                  message: `Refusing to open empty or missing SQLite database "${filename}" paired with non-empty "${sidecarPath}"`,
                }),
              );
            }
          }
        } catch (cause) {
          return Effect.fail(
            new DatabaseError({
              code: 'open_failed',
              message: `Failed to inspect SQLite sidecar "${sidecarPath}"`,
              cause,
            }),
          );
        }
      }
      return Effect.void;
    }

    let header: { readonly applicationId: number; readonly userVersion: number } | 'not_sqlite';
    try {
      header = readSqliteFileHeader(filename);
    } catch (cause) {
      return Effect.fail(
        new DatabaseError({
          code: 'open_failed',
          message: `Failed to read header of SQLite database "${filename}"`,
          cause,
        }),
      );
    }

    if (header === 'not_sqlite') {
      return Effect.fail(
        new DatabaseError({
          code: 'invalid_database',
          message: `SQLite database "${filename}" is corrupt or not a valid SQLite file`,
        }),
      );
    }

    const headerIsZero = header.applicationId === 0 && header.userVersion === 0;
    const headerMatchesAmadeus =
      header.applicationId === AMADEUS_DB_APPLICATION_ID && header.userVersion === AMADEUS_DB_SCHEMA_VERSION;

    if (!headerIsZero && !headerMatchesAmadeus) {
      return Effect.fail(
        new DatabaseError({
          code: 'invalid_database',
          message:
            `Refusing to open incompatible SQLite database "${filename}": ` +
            `application_id=${formatHexId(header.applicationId)} (expected ${formatHexId(AMADEUS_DB_APPLICATION_ID)}), ` +
            `user_version=${header.userVersion} (expected ${AMADEUS_DB_SCHEMA_VERSION})`,
        }),
      );
    }

    let probe: DatabaseSync | undefined;
    try {
      probe = new DatabaseSync(filename, { readOnly: true, timeout: Math.max(0, Math.round(busyTimeoutMs)) });
      const appIdRow = probe.prepare('PRAGMA application_id').get() as { readonly application_id?: number } | undefined;
      const versionRow = probe.prepare('PRAGMA user_version').get() as { readonly user_version?: number } | undefined;
      const tableRow = probe
        .prepare("SELECT count(*) AS count FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
        .get() as { readonly count?: number } | undefined;

      const applicationId = Number(appIdRow?.application_id ?? 0);
      const userVersion = Number(versionRow?.user_version ?? 0);
      const tableCount = Number(tableRow?.count ?? 0);

      const isEmptyNewDb = applicationId === 0 && userVersion === 0 && tableCount === 0;
      const isMatchingAmadeusDb =
        applicationId === AMADEUS_DB_APPLICATION_ID && userVersion === AMADEUS_DB_SCHEMA_VERSION;

      if (!isEmptyNewDb && !isMatchingAmadeusDb) {
        return Effect.fail(
          new DatabaseError({
            code: 'invalid_database',
            message:
              `Refusing to open incompatible SQLite database "${filename}": ` +
              `application_id=${formatHexId(applicationId)} (expected ${formatHexId(AMADEUS_DB_APPLICATION_ID)}), ` +
              `user_version=${userVersion} (expected ${AMADEUS_DB_SCHEMA_VERSION}), ` +
              `user_tables=${tableCount}`,
          }),
        );
      }
      return Effect.void;
    } catch (cause) {
      if (isLockRawError(cause)) {
        return Effect.fail(
          new DatabaseError({
            code: 'locked',
            message: `SQLite database "${filename}" is locked by another process or connection: ${cause instanceof Error ? cause.message : String(cause)}`,
            cause,
          }),
        );
      }
      if (isInvalidDatabaseRawError(cause)) {
        return Effect.fail(
          new DatabaseError({
            code: 'invalid_database',
            message: `SQLite database "${filename}" is corrupt or not a valid SQLite file: ${cause instanceof Error ? cause.message : String(cause)}`,
            cause,
          }),
        );
      }
      if (isReadOnlyRecoveryRawError(cause)) {
        // Genuine Amadeus DBs may require WAL recovery after an unclean shutdown; foreign DBs with
        // hot journals must be rejected without replaying their journal on disk.
        if (headerMatchesAmadeus) {
          return Effect.void;
        }
        return Effect.fail(
          new DatabaseError({
            code: 'invalid_database',
            message: `Refusing to open incompatible SQLite database "${filename}" with an active/hot journal`,
            cause,
          }),
        );
      }
      return Effect.fail(
        new DatabaseError({
          code: 'open_failed',
          message: `Failed to pre-inspect SQLite database "${filename}": ${cause instanceof Error ? cause.message : String(cause)}`,
          cause,
        }),
      );
    } finally {
      try {
        probe?.close();
      } catch {
        // Ignore close failures on failed probe.
      }
    }
  });
}

const enableWalWithRetry = (
  client: SqliteClient.SqliteClient & SqlClient.SqlClient,
  busyTimeoutMs: number,
): Effect.Effect<void, SqlError.SqlError> =>
  Effect.gen(function* () {
    const deadline =
      (yield* Clock.monotonicTimeNanos) + BigInt(Math.max(0, Math.round(busyTimeoutMs))) * NANOS_PER_MILLI;
    yield* client.unsafe('PRAGMA journal_mode = WAL').unprepared.pipe(
      Effect.retry({
        while: (error) =>
          isLockSqlError(error) ? Effect.map(Clock.monotonicTimeNanos, (now) => now < deadline) : Effect.succeed(false),
        schedule: Schedule.spaced('10 millis'),
      }),
      Effect.asVoid,
    );
  });

export const openSqliteDatabase = Effect.fn('SqliteDatabase.open')(function* (
  options: SqliteDatabaseOptions,
): Effect.fn.Return<
  SqliteClient.SqliteClient & SqlClient.SqlClient,
  DatabaseError,
  Scope.Scope | Reactivity.Reactivity
> {
  const filename = options.filename;
  const busyTimeoutMs = options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS;
  const inMemory = isInMemoryFilename(filename);

  if (!inMemory) {
    yield* Effect.try({
      try: () => {
        const parentDir = dirname(filename);
        if (parentDir.length > 0 && parentDir !== '.') {
          mkdirSync(parentDir, { recursive: true, mode: 0o700 });
        }
      },
      catch: (cause) =>
        new DatabaseError({
          code: 'open_failed',
          message: `Failed to create parent directory for SQLite database "${filename}"`,
          cause,
        }),
    });

    yield* precheckExistingSqliteFileReadOnly(filename, busyTimeoutMs);
  }

  const parentScope = yield* Scope.Scope;
  const dbScope = yield* Scope.fork(parentScope);

  const setup = Effect.gen(function* () {
    // Pass disableWAL: true so opening never mutates a foreign/incompatible file
    // before we inspect and validate its identity.
    const client = yield* SqliteClient.make({
      filename,
      busyTimeout: busyTimeoutMs,
      disableWAL: true,
    }).pipe(
      Effect.provideService(Scope.Scope, dbScope),
      Effect.mapError((error) => mapSqlError(error, 'open_failed', filename)),
    );

    yield* Effect.gen(function* () {
      yield* client.unsafe('PRAGMA foreign_keys = ON').unprepared;
      if (!inMemory) {
        yield* client.unsafe('PRAGMA locking_mode = EXCLUSIVE').unprepared;
        yield* client.unsafe('PRAGMA synchronous = NORMAL').unprepared;
      }
    }).pipe(Effect.mapError((error) => mapSqlError(error, 'open_failed', filename)));

    // Validate database identity in read-only mode BEFORE switching to WAL or running DDL.
    const wasEmptyNewDb = yield* Effect.gen(function* () {
      const appIdRows = yield* client.unsafe<{ readonly application_id: number }>('PRAGMA application_id').unprepared;
      const versionRows = yield* client.unsafe<{ readonly user_version: number }>('PRAGMA user_version').unprepared;
      const tableRows = yield* client.unsafe<{ readonly count: number }>(
        "SELECT count(*) AS count FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
      ).unprepared;

      const applicationId = Number(appIdRows[0]?.application_id ?? 0);
      const userVersion = Number(versionRows[0]?.user_version ?? 0);
      const tableCount = Number(tableRows[0]?.count ?? 0);

      const isEmptyNewDb = applicationId === 0 && userVersion === 0 && tableCount === 0;
      const isMatchingAmadeusDb =
        applicationId === AMADEUS_DB_APPLICATION_ID && userVersion === AMADEUS_DB_SCHEMA_VERSION;

      if (!isEmptyNewDb && !isMatchingAmadeusDb) {
        return yield* new DatabaseError({
          code: 'invalid_database',
          message:
            `Refusing to open incompatible SQLite database "${filename}": ` +
            `application_id=${formatHexId(applicationId)} (expected ${formatHexId(AMADEUS_DB_APPLICATION_ID)}), ` +
            `user_version=${userVersion} (expected ${AMADEUS_DB_SCHEMA_VERSION}), ` +
            `user_tables=${tableCount}`,
        });
      }

      return isEmptyNewDb;
    }).pipe(
      Effect.mapError((error) =>
        error._tag === 'DatabaseError' ? error : mapSqlError(error, 'open_failed', filename),
      ),
    );

    // Only after validation succeeds, switch file-backed DBs to WAL mode.
    if (!inMemory) {
      yield* enableWalWithRetry(client, busyTimeoutMs).pipe(
        Effect.mapError((error) => mapSqlError(error, 'open_failed', filename)),
      );
    }

    // Initialize schema and write header PRAGMAs inside BEGIN IMMEDIATE so the
    // Amadeus identity is persisted atomically and SQLite immediately acquires
    // and holds the OS-level EXCLUSIVE lock on file-backed databases.
    yield* client
      .withTransaction(
        Effect.gen(function* () {
          for (const statement of AMADEUS_SCHEMA_STATEMENTS) {
            yield* client.unsafe(statement).unprepared;
          }

          yield* client.unsafe(`PRAGMA application_id = ${AMADEUS_DB_APPLICATION_ID}`).unprepared;
          yield* client.unsafe(`PRAGMA user_version = ${AMADEUS_DB_SCHEMA_VERSION}`).unprepared;
        }),
      )
      .pipe(Effect.mapError((error) => mapSqlError(error, 'schema_init_failed', filename)));

    // Persist the Amadeus application_id & user_version onto page 1 of the main .db file
    // immediately on fresh creation so an unclean SIGKILL before close never leaves page 1 zeroed.
    if (!inMemory && wasEmptyNewDb) {
      yield* client
        .unsafe('PRAGMA wal_checkpoint(TRUNCATE)')
        .unprepared.pipe(Effect.mapError((error) => mapSqlError(error, 'schema_init_failed', filename)));
    }

    return client;
  });

  // Immediately release the SQLite handle if validation or setup fails while the
  // caller's Scope remains open.
  return yield* setup.pipe(Effect.onError((cause) => Scope.close(dbScope, Exit.failCause(cause))));
});

export const SqliteDatabaseLayer = (
  options: SqliteDatabaseOptions,
): Layer.Layer<SqliteClient.SqliteClient | SqlClient.SqlClient, DatabaseError> =>
  Layer.effectContext(
    openSqliteDatabase(options).pipe(
      Effect.map((client) =>
        Context.make(SqliteClient.SqliteClient, client).pipe(Context.add(SqlClient.SqlClient, client)),
      ),
    ),
  ).pipe(Layer.provide(Reactivity.layer));

export const AmadeusDbLive = (
  options: SqliteDatabaseOptions,
): Layer.Layer<AmadeusDb | ViewChangeBus | SqlClient.SqlClient | SqliteClient.SqliteClient, DatabaseError> =>
  AmadeusDb.layer.pipe(Layer.provideMerge(Layer.mergeAll(SqliteDatabaseLayer(options), ViewChangeBus.layer)));
