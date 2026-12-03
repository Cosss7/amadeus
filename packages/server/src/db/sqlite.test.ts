import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { AMADEUS_DB_APPLICATION_ID, AMADEUS_DB_SCHEMA_VERSION, AmadeusDb, ViewChangeBus } from '@amadeus/domain';
import { describe, expect, it } from '@effect/vitest';
import { Deferred, Effect, Exit, Fiber, PubSub, Schema, Scope } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { SqlClient } from 'effect/sql';
import { AmadeusDbLive, DatabaseError, openSqliteDatabase } from './sqlite.ts';

function withTempDir<A, E, R>(use: (dir: string) => Effect.Effect<A, E, R>): Effect.Effect<A, E, R> {
  return Effect.acquireUseRelease(
    Effect.sync(() => mkdtempSync(join(tmpdir(), 'amadeus-sqlite-test-'))),
    use,
    (dir) =>
      Effect.sync(() => {
        rmSync(dir, { recursive: true, force: true });
      }),
  );
}

class DeliberateRollbackError extends Schema.TaggedError<DeliberateRollbackError>()('DeliberateRollbackError', {
  reason: Schema.String,
}) {}

describe('@amadeus/server SQLite infrastructure & AmadeusDb', () => {
  it.live('opens in-memory, 0-byte empty file, and nested file-backed SQLite DBs with required PRAGMAs', () =>
    withTempDir((dir) =>
      Effect.gen(function* () {
        // 1. In-memory DB
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const fk = yield* sql<{ readonly foreign_keys: number }>`PRAGMA foreign_keys`;
          const appId = yield* sql<{ readonly application_id: number }>`PRAGMA application_id`;
          const userVersion = yield* sql<{ readonly user_version: number }>`PRAGMA user_version`;

          expect(fk[0]?.foreign_keys).toBe(1);
          expect(appId[0]?.application_id).toBe(AMADEUS_DB_APPLICATION_ID);
          expect(userVersion[0]?.user_version).toBe(AMADEUS_DB_SCHEMA_VERSION);
        }).pipe(Effect.provide(AmadeusDbLive({ filename: ':memory:' })));

        // 2. Pre-existing 0-byte empty file initializes cleanly
        const emptyFilePath = join(dir, 'empty.sqlite');
        writeFileSync(emptyFilePath, new Uint8Array());
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const appId = yield* sql<{ readonly application_id: number }>`PRAGMA application_id`;
          const userVersion = yield* sql<{ readonly user_version: number }>`PRAGMA user_version`;
          expect(appId[0]?.application_id).toBe(AMADEUS_DB_APPLICATION_ID);
          expect(userVersion[0]?.user_version).toBe(AMADEUS_DB_SCHEMA_VERSION);
        }).pipe(Effect.provide(AmadeusDbLive({ filename: emptyFilePath })));

        // 3. File-backed DB inside a nested directory that does not exist yet
        const dbPath = join(dir, 'nested', 'amadeus.sqlite');
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const fk = yield* sql<{ readonly foreign_keys: number }>`PRAGMA foreign_keys`;
          const appId = yield* sql<{ readonly application_id: number }>`PRAGMA application_id`;
          const userVersion = yield* sql<{ readonly user_version: number }>`PRAGMA user_version`;
          const journal = yield* sql<{ readonly journal_mode: string }>`PRAGMA journal_mode`;
          const locking = yield* sql<{ readonly locking_mode: string }>`PRAGMA locking_mode`;

          expect(fk[0]?.foreign_keys).toBe(1);
          expect(appId[0]?.application_id).toBe(AMADEUS_DB_APPLICATION_ID);
          expect(userVersion[0]?.user_version).toBe(AMADEUS_DB_SCHEMA_VERSION);
          expect(journal[0]?.journal_mode.toLowerCase()).toBe('wal');
          expect(locking[0]?.locking_mode.toLowerCase()).toBe('exclusive');
        }).pipe(Effect.provide(AmadeusDbLive({ filename: dbPath })));
      }),
    ),
  );

  it.live('enforces OS-level EXCLUSIVE lock on both fresh and reopened file DBs and releases on Scope close', () =>
    withTempDir((dir) =>
      Effect.gen(function* () {
        const dbPath = join(dir, 'exclusive.sqlite');

        // Open DB #1 (fresh file) in an explicit scope
        const scope1 = yield* Scope.make();
        yield* openSqliteDatabase({ filename: dbPath, busyTimeoutMs: 100 }).pipe(
          Effect.provideService(Scope.Scope, scope1),
        );

        // Opening DB #2 while DB #1 is open MUST fail once with DatabaseError(locked)
        const secondError = yield* Effect.flip(
          Effect.scoped(openSqliteDatabase({ filename: dbPath, busyTimeoutMs: 100 })),
        );
        expect(secondError).toBeInstanceOf(DatabaseError);
        expect(secondError.code).toBe('locked');

        // Close DB #1's scope -> lock is released
        yield* Scope.close(scope1, Exit.void);

        // Reopen DB #2 on the ALREADY-INITIALIZED file in a new scope -> succeeds
        const scope2 = yield* Scope.make();
        const client2 = yield* openSqliteDatabase({ filename: dbPath, busyTimeoutMs: 100 }).pipe(
          Effect.provideService(Scope.Scope, scope2),
        );
        const rows = yield* client2<{ readonly user_version: number }>`PRAGMA user_version`;
        expect(rows[0]?.user_version).toBe(AMADEUS_DB_SCHEMA_VERSION);

        // Opening DB #3 while DB #2 (reopened) is open MUST STILL fail with DatabaseError(locked)
        const thirdError = yield* Effect.flip(
          Effect.scoped(openSqliteDatabase({ filename: dbPath, busyTimeoutMs: 100 })),
        );
        expect(thirdError).toBeInstanceOf(DatabaseError);
        expect(thirdError.code).toBe('locked');

        // Closing DB #2 allows DB #3 to open cleanly
        yield* Scope.close(scope2, Exit.void);
        yield* Effect.scoped(openSqliteDatabase({ filename: dbPath, busyTimeoutMs: 100 }));
      }).pipe(Effect.provide(Reactivity.layer)),
    ),
  );

  it.live('rejects foreign, wrong-version, and corrupt files without mutating bytes or leaking handles', () =>
    withTempDir((dir) =>
      Effect.gen(function* () {
        // Case 1: Foreign SQLite DB with rollback journal mode (delete) and simulated hot journal
        const foreignPath = join(dir, 'foreign.sqlite');
        const foreignDb = new DatabaseSync(foreignPath);
        foreignDb.exec('PRAGMA journal_mode = DELETE');
        foreignDb.exec('CREATE TABLE unrelated (id TEXT PRIMARY KEY)');
        foreignDb.close();
        const hotJournalPath = `${foreignPath}-journal`;
        const hotJournalBytes = Buffer.from('simulated-hot-journal-payload', 'utf8');
        writeFileSync(hotJournalPath, hotJournalBytes);
        const bytesBefore = readFileSync(foreignPath);

        // Open inside a long-lived parent scope to verify failed open immediately releases the handle.
        const parentScope = yield* Scope.make();
        const foreignErr = yield* Effect.flip(
          openSqliteDatabase({ filename: foreignPath, busyTimeoutMs: 100 }).pipe(
            Effect.provideService(Scope.Scope, parentScope),
          ),
        );
        expect(foreignErr).toBeInstanceOf(DatabaseError);
        expect(foreignErr.code).toBe('invalid_database');

        // Verify byte-for-byte unchanged, hot journal untouched, no -wal/-shm sidecars, journal_mode untouched
        expect(readFileSync(foreignPath).equals(bytesBefore)).toBe(true);
        expect(existsSync(hotJournalPath)).toBe(true);
        expect(readFileSync(hotJournalPath).equals(hotJournalBytes)).toBe(true);
        expect(existsSync(`${foreignPath}-wal`)).toBe(false);
        expect(existsSync(`${foreignPath}-shm`)).toBe(false);
        unlinkSync(hotJournalPath);

        const verifyForeign = new DatabaseSync(foreignPath, { readOnly: true });
        const foreignAppId = (verifyForeign.prepare('PRAGMA application_id').get() as { application_id: number })
          .application_id;
        const foreignJournal = (verifyForeign.prepare('PRAGMA journal_mode').get() as { journal_mode: string })
          .journal_mode;
        verifyForeign.close();
        expect(foreignAppId).toBe(0);
        expect(foreignJournal.toLowerCase()).toBe('delete');

        // Handle MUST already be closed while parentScope is STILL open (unlinkSync fails with EBUSY on Windows if leaked).
        unlinkSync(foreignPath);
        expect(existsSync(foreignPath)).toBe(false);

        // Case 2: Wrong user_version on an AMDB-tagged DB
        const legacyPath = join(dir, 'legacy-version.sqlite');
        const legacyDb = new DatabaseSync(legacyPath);
        legacyDb.exec(`PRAGMA application_id = ${AMADEUS_DB_APPLICATION_ID}`);
        legacyDb.exec('PRAGMA user_version = 99');
        legacyDb.close();
        const legacyBytesBefore = readFileSync(legacyPath);

        const legacyErr = yield* Effect.flip(
          openSqliteDatabase({ filename: legacyPath, busyTimeoutMs: 100 }).pipe(
            Effect.provideService(Scope.Scope, parentScope),
          ),
        );
        expect(legacyErr).toBeInstanceOf(DatabaseError);
        expect(legacyErr.code).toBe('invalid_database');
        expect(readFileSync(legacyPath).equals(legacyBytesBefore)).toBe(true);
        expect(existsSync(`${legacyPath}-wal`)).toBe(false);
        expect(existsSync(`${legacyPath}-shm`)).toBe(false);

        // Case 3: Corrupt / non-SQLite file
        const corruptPath = join(dir, 'not-a-db.sqlite');
        const corruptContent = Buffer.from('this is definitely not a sqlite database file\n', 'utf8');
        writeFileSync(corruptPath, corruptContent);

        const corruptErr = yield* Effect.flip(
          openSqliteDatabase({ filename: corruptPath, busyTimeoutMs: 100 }).pipe(
            Effect.provideService(Scope.Scope, parentScope),
          ),
        );
        expect(corruptErr).toBeInstanceOf(DatabaseError);
        expect(corruptErr.code).toBe('invalid_database');
        expect(readFileSync(corruptPath).equals(corruptContent)).toBe(true);
        expect(existsSync(`${corruptPath}-wal`)).toBe(false);
        expect(existsSync(`${corruptPath}-shm`)).toBe(false);

        // Removing the corrupt file while parentScope is still open confirms no handle leak.
        unlinkSync(corruptPath);
        yield* Scope.close(parentScope, Exit.void);
      }).pipe(Effect.provide(Reactivity.layer)),
    ),
  );

  it.live('immediately checkpoints fresh file DB header to page 1 on disk and survives SIGKILL before close', () =>
    withTempDir((dir) =>
      Effect.gen(function* () {
        // (a1) Without closing Scope, main .db file first 100 bytes on disk already persist AMDB + schema version 1
        const freshPath = join(dir, 'fresh-checkpoint.sqlite');
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* openSqliteDatabase({ filename: freshPath, busyTimeoutMs: 200 });

            const rawHeader = readFileSync(freshPath).subarray(0, 100);
            expect(rawHeader.length).toBe(100);
            expect(rawHeader.subarray(0, 16).equals(Buffer.from('SQLite format 3\0', 'ascii'))).toBe(true);
            expect(rawHeader.readInt32BE(68)).toBe(AMADEUS_DB_APPLICATION_ID);
            expect(rawHeader.readInt32BE(60)).toBe(AMADEUS_DB_SCHEMA_VERSION);
          }),
        );

        // Reopen succeeds cleanly
        yield* Effect.scoped(openSqliteDatabase({ filename: freshPath, busyTimeoutMs: 200 }));

        // (a2) Child process initializes fresh DB, writes uncheckpointed WAL row, and is SIGKILLed without closing
        const crashDbPath = join(dir, 'sigkill-fresh.sqlite');
        const sqliteModuleUrl = new URL('./sqlite.ts', import.meta.url).href;
        const childScript = [
          `import { Effect, Scope } from 'effect';`,
          `import { Reactivity } from 'effect/reactivity';`,
          `import { openSqliteDatabase } from ${JSON.stringify(sqliteModuleUrl)};`,
          `const scope = Effect.runSync(Scope.make());`,
          `const client = await Effect.runPromise(`,
          `  openSqliteDatabase({ filename: ${JSON.stringify(crashDbPath)} }).pipe(`,
          `    Effect.provideService(Scope.Scope, scope),`,
          `    Effect.provide(Reactivity.layer),`,
          `  ),`,
          `);`,
          `await Effect.runPromise(client\`INSERT INTO projects (id, name, created_at) VALUES ('p_crash', 'CrashSurvived', '2026-12-03T00:00:00.000Z')\`);`,
          `process.stdout.write('READY\\n');`,
          `setInterval(() => {}, 10_000);`,
        ].join('\n');

        yield* Effect.promise(
          () =>
            new Promise<void>((resolve, reject) => {
              const child = spawn(process.execPath, ['--input-type=module', '-e', childScript], {
                cwd: fileURLToPath(new URL('../../../../', import.meta.url)),
                stdio: ['ignore', 'pipe', 'pipe'],
              });
              let stdout = '';
              let stderr = '';
              let killed = false;
              child.stdout.on('data', (chunk: Buffer) => {
                stdout += chunk.toString('utf8');
                if (!killed && stdout.includes('READY')) {
                  killed = true;
                  child.kill('SIGKILL');
                }
              });
              child.stderr.on('data', (chunk: Buffer) => {
                stderr += chunk.toString('utf8');
              });
              child.on('error', reject);
              child.on('close', () => {
                if (!killed) {
                  reject(new Error(`Child exited before READY. stderr:\n${stderr}`));
                } else {
                  resolve();
                }
              });
            }),
        );

        const crashHeader = readFileSync(crashDbPath).subarray(0, 100);
        expect(crashHeader.readInt32BE(68)).toBe(AMADEUS_DB_APPLICATION_ID);
        expect(crashHeader.readInt32BE(60)).toBe(AMADEUS_DB_SCHEMA_VERSION);
        expect(existsSync(`${crashDbPath}-wal`) && statSync(`${crashDbPath}-wal`).size > 0).toBe(true);

        // Reopen recovers WAL cleanly without rejecting its own DB as foreign!
        const recoveredRows = yield* Effect.scoped(
          Effect.gen(function* () {
            const client = yield* openSqliteDatabase({ filename: crashDbPath, busyTimeoutMs: 500 });
            return yield* client<{ readonly id: string; readonly name: string }>`
              SELECT id, name FROM projects WHERE id = 'p_crash'
            `;
          }),
        );
        expect(recoveredRows).toEqual([{ id: 'p_crash', name: 'CrashSurvived' }]);
      }).pipe(Effect.provide(Reactivity.layer)),
    ),
  );

  it.live(
    'rejects 0-byte or missing main files paired with non-empty -wal or -journal sidecars without mutating disk',
    () =>
      withTempDir((dir) =>
        Effect.scoped(
          Effect.gen(function* () {
            const parentScope = yield* Scope.Scope;
            const fakeWalPayload = Buffer.from('uncheckpointed-foreign-wal-frames', 'utf8');
            const fakeJournalPayload = Buffer.from('hot-foreign-rollback-journal-frames', 'utf8');

            // 1. 0-byte main file + non-empty -wal
            const zeroWalPath = join(dir, 'zero-with-wal.sqlite');
            writeFileSync(zeroWalPath, new Uint8Array());
            writeFileSync(`${zeroWalPath}-wal`, fakeWalPayload);

            const zeroWalErr = yield* Effect.flip(
              openSqliteDatabase({ filename: zeroWalPath, busyTimeoutMs: 100 }).pipe(
                Effect.provideService(Scope.Scope, parentScope),
              ),
            );
            expect(zeroWalErr).toBeInstanceOf(DatabaseError);
            expect(zeroWalErr.code).toBe('invalid_database');
            expect(statSync(zeroWalPath).size).toBe(0);
            expect(readFileSync(`${zeroWalPath}-wal`).equals(fakeWalPayload)).toBe(true);
            unlinkSync(zeroWalPath);
            unlinkSync(`${zeroWalPath}-wal`);

            // 2. 0-byte main file + non-empty -journal
            const zeroJournalPath = join(dir, 'zero-with-journal.sqlite');
            writeFileSync(zeroJournalPath, new Uint8Array());
            writeFileSync(`${zeroJournalPath}-journal`, fakeJournalPayload);

            const zeroJournalErr = yield* Effect.flip(
              openSqliteDatabase({ filename: zeroJournalPath, busyTimeoutMs: 100 }).pipe(
                Effect.provideService(Scope.Scope, parentScope),
              ),
            );
            expect(zeroJournalErr).toBeInstanceOf(DatabaseError);
            expect(zeroJournalErr.code).toBe('invalid_database');
            expect(statSync(zeroJournalPath).size).toBe(0);
            expect(readFileSync(`${zeroJournalPath}-journal`).equals(fakeJournalPayload)).toBe(true);
            unlinkSync(zeroJournalPath);
            unlinkSync(`${zeroJournalPath}-journal`);

            // 3. Missing main file + non-empty -wal / -journal
            const missingWalPath = join(dir, 'missing-with-wal.sqlite');
            writeFileSync(`${missingWalPath}-wal`, fakeWalPayload);
            const missingWalErr = yield* Effect.flip(
              openSqliteDatabase({ filename: missingWalPath, busyTimeoutMs: 100 }).pipe(
                Effect.provideService(Scope.Scope, parentScope),
              ),
            );
            expect(missingWalErr).toBeInstanceOf(DatabaseError);
            expect(missingWalErr.code).toBe('invalid_database');
            expect(existsSync(missingWalPath)).toBe(false);
            expect(readFileSync(`${missingWalPath}-wal`).equals(fakeWalPayload)).toBe(true);

            const missingJournalPath = join(dir, 'missing-with-journal.sqlite');
            writeFileSync(`${missingJournalPath}-journal`, fakeJournalPayload);
            const missingJournalErr = yield* Effect.flip(
              openSqliteDatabase({ filename: missingJournalPath, busyTimeoutMs: 100 }).pipe(
                Effect.provideService(Scope.Scope, parentScope),
              ),
            );
            expect(missingJournalErr).toBeInstanceOf(DatabaseError);
            expect(missingJournalErr.code).toBe('invalid_database');
            expect(existsSync(missingJournalPath)).toBe(false);
            expect(readFileSync(`${missingJournalPath}-journal`).equals(fakeJournalPayload)).toBe(true);
          }),
        ).pipe(Effect.provide(Reactivity.layer)),
      ),
  );

  it.live('enforces relational constraints, partial unique indexes, and sparse post delivery tracking', () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const now = '2026-12-02T00:00:00.000Z';

      // Foreign key violation: inserting thread for nonexistent project fails
      const fkExit = yield* sql`
        INSERT INTO threads (id, project_id, title, created_at, updated_at)
        VALUES ('t_bad', 'missing_project', 'Nope', ${now}, ${now})
      `.pipe(Effect.exit);
      expect(Exit.isFailure(fkExit)).toBe(true);

      // Seed projects & directory ownership/binding invariants
      yield* sql`
        INSERT INTO projects (id, name, created_at)
        VALUES ('p1', 'Project 1', ${now}), ('p2', 'Project 2', ${now})
      `;

      // project_directory_bindings_current: at most one is_current = 1 per project
      yield* sql`
        INSERT INTO project_directory_bindings (id, project_id, requested_path, resolved_path, state, is_current, created_at, updated_at)
        VALUES
          ('b1', 'p1', '/repo/a', '/repo/a', 'ready', 1, ${now}, ${now}),
          ('b0', 'p1', '/repo/old', '/repo/old', 'ready', 0, ${now}, ${now})
      `;
      const dupCurrentBinding = yield* sql`
        INSERT INTO project_directory_bindings (id, project_id, requested_path, state, is_current, created_at, updated_at)
        VALUES ('b2', 'p1', '/repo/b', 'queued', 1, ${now}, ${now})
      `.pipe(Effect.exit);
      expect(Exit.isFailure(dupCurrentBinding)).toBe(true);

      // project_directory_ownership: one resolved_path belongs to at most one project
      yield* sql`
        INSERT INTO project_directory_ownership (resolved_path, project_id, created_at)
        VALUES ('/repo/a', 'p1', ${now})
      `;
      const dupOwnership = yield* sql`
        INSERT INTO project_directory_ownership (resolved_path, project_id, created_at)
        VALUES ('/repo/a', 'p2', ${now})
      `.pipe(Effect.exit);
      expect(Exit.isFailure(dupOwnership)).toBe(true);

      // Seed agents, threads, posts
      yield* sql`
        INSERT INTO registered_agents (id, name, driver_id, created_at)
        VALUES ('ra1', 'Worker1', 'fake', ${now}), ('ra2', 'Worker2', 'fake', ${now})
      `;
      yield* sql`
        INSERT INTO threads (id, project_id, title, created_at, updated_at)
        VALUES ('t1', 'p1', 'Thread 1', ${now}, ${now}), ('t2', 'p1', 'Thread 2', ${now}, ${now})
      `;

      // posts: multiple NULL client_id rows allowed for same author in same thread,
      // while duplicate non-NULL client_id is rejected
      yield* sql`
        INSERT INTO posts (id, thread_id, sequence, author_kind, author_id, author_name, client_id, initial_body, current_body, created_at)
        VALUES
          ('post1', 't1', 1, 'user', 'local_user', '你', 'client_1', 'Do task 1', 'Do task 1', ${now}),
          ('post1_agent_a', 't1', 2, 'agent', 'ta1', 'Worker1', NULL, 'Progress A', 'Progress A', ${now}),
          ('post1_agent_b', 't1', 3, 'agent', 'ta1', 'Worker1', NULL, 'Progress B', 'Progress B', ${now}),
          ('post2', 't2', 1, 'user', 'local_user', '你', 'client_1', 'Do task 2', 'Do task 2', ${now})
      `;
      const dupPostClientId = yield* sql`
        INSERT INTO posts (id, thread_id, sequence, author_kind, author_id, author_name, client_id, initial_body, current_body, created_at)
        VALUES ('post1_dup', 't1', 4, 'user', 'local_user', '你', 'client_1', 'Duplicate', 'Duplicate', ${now})
      `.pipe(Effect.exit);
      expect(Exit.isFailure(dupPostClientId)).toBe(true);

      // Seed sessions, thread_agents, workspaces
      yield* sql`
        INSERT INTO sessions (id, kind, project_id, thread_id, registered_agent_id, driver_id, config_json, created_at, updated_at)
        VALUES
          ('s1', 'worker', 'p1', 't1', 'ra1', 'fake', '{}', ${now}, ${now}),
          ('s2', 'worker', 'p1', 't2', 'ra2', 'fake', '{}', ${now}, ${now}),
          ('s_router', 'router', 'p1', NULL, NULL, 'fake', '{}', ${now}, ${now})
      `;
      yield* sql`
        INSERT INTO thread_agents (id, thread_id, registered_agent_id, name, session_id, created_at)
        VALUES
          ('ta1', 't1', 'ra1', 'Worker1', 's1', ${now}),
          ('ta2', 't2', 'ra2', 'Worker2', 's2', ${now})
      `;
      yield* sql`
        INSERT INTO thread_workspaces (id, thread_id, project_id, command_id, state, kind, cwd, created_at, updated_at)
        VALUES
          ('ws1', 't1', 'p1', 'cmd_ws1', 'ready', 'directory', '/tmp/ws1', ${now}, ${now}),
          ('ws2', 't2', 'p1', 'cmd_ws2', 'ready', 'directory', '/tmp/ws2', ${now}, ${now})
      `;

      // works: same post_id allows one primary ('worker') AND one 'worker_preparation',
      // rejects second primary, enforces role CHECK and UNIQUE(session_id, sequence)
      yield* sql`
        INSERT INTO works (id, thread_id, post_id, kind, thread_agent_id, session_id, sequence, state, created_at, updated_at)
        VALUES
          ('w1', 't1', 'post1', 'worker', 'ta1', 's1', 1, 'queued', ${now}, ${now}),
          ('w1_prep', 't1', 'post1', 'worker_preparation', NULL, 's_router', 1, 'queued', ${now}, ${now}),
          ('w2', 't2', 'post2', 'worker', 'ta2', 's2', 1, 'queued', ${now}, ${now})
      `;

      const dupPrimaryWork = yield* sql`
        INSERT INTO works (id, thread_id, post_id, kind, thread_agent_id, session_id, sequence, state, created_at, updated_at)
        VALUES ('w1_dup', 't1', 'post1', 'router', NULL, 's_router', 2, 'queued', ${now}, ${now})
      `.pipe(Effect.exit);
      expect(Exit.isFailure(dupPrimaryWork)).toBe(true);

      const workerWithoutAgent = yield* sql`
        INSERT INTO works (id, thread_id, post_id, kind, thread_agent_id, session_id, sequence, state, created_at, updated_at)
        VALUES ('w_bad_worker', 't1', 'post1_agent_a', 'worker', NULL, 's1', 2, 'queued', ${now}, ${now})
      `.pipe(Effect.exit);
      expect(Exit.isFailure(workerWithoutAgent)).toBe(true);

      const routerWithAgent = yield* sql`
        INSERT INTO works (id, thread_id, post_id, kind, thread_agent_id, session_id, sequence, state, created_at, updated_at)
        VALUES ('w_bad_router', 't1', 'post1_agent_a', 'router', 'ta1', 's_router', 2, 'queued', ${now}, ${now})
      `.pipe(Effect.exit);
      expect(Exit.isFailure(routerWithAgent)).toBe(true);

      const dupSessionSeq = yield* sql`
        INSERT INTO works (id, thread_id, post_id, kind, thread_agent_id, session_id, sequence, state, created_at, updated_at)
        VALUES ('w_dup_seq', 't1', 'post1_agent_a', 'worker', 'ta1', 's1', 1, 'queued', ${now}, ${now})
      `.pipe(Effect.exit);
      expect(Exit.isFailure(dupSessionSeq)).toBe(true);

      // worker_initial_contexts: rejects self-referential preparation_work_id = work_id
      const selfPrepContext = yield* sql`
        INSERT INTO worker_initial_contexts (work_id, preparation_work_id)
        VALUES ('w1', 'w1')
      `.pipe(Effect.exit);
      expect(Exit.isFailure(selfPrepContext)).toBe(true);

      yield* sql`
        INSERT INTO worker_initial_contexts (work_id, preparation_work_id)
        VALUES ('w1', 'w1_prep')
      `;

      // Active run #1 holds thread t1, session s1, workspace ws1
      yield* sql`
        INSERT INTO runs (id, work_id, thread_id, session_id, workspace_id, status, released_at, created_at, updated_at)
        VALUES ('r1', 'w1', 't1', 's1', 'ws1', 'running', NULL, ${now}, ${now})
      `;

      // Second active run on SAME thread_id -> MUST fail (runs_active_thread)
      const sameThreadExit = yield* sql`
        INSERT INTO runs (id, work_id, thread_id, session_id, workspace_id, status, released_at, created_at, updated_at)
        VALUES ('r_dup_thread', 'w1', 't1', 's2', NULL, 'claimed', NULL, ${now}, ${now})
      `.pipe(Effect.exit);
      expect(Exit.isFailure(sameThreadExit)).toBe(true);

      // Second active run on SAME session_id -> MUST fail (runs_active_session)
      const sameSessionExit = yield* sql`
        INSERT INTO runs (id, work_id, thread_id, session_id, workspace_id, status, released_at, created_at, updated_at)
        VALUES ('r_dup_session', 'w2', 't2', 's1', 'ws2', 'claimed', NULL, ${now}, ${now})
      `.pipe(Effect.exit);
      expect(Exit.isFailure(sameSessionExit)).toBe(true);

      // Composite (thread_id, ...) foreign keys reject cross-Thread bindings at the SQLite layer!
      const crossThreadReply = yield* sql`
        INSERT INTO posts (id, thread_id, sequence, author_kind, author_id, author_name, initial_body, current_body, reply_to_post_id, created_at)
        VALUES ('post2_bad_reply', 't2', 2, 'user', 'local_user', '你', 'Cross-thread reply', 'Cross-thread reply', 'post1', ${now})
      `.pipe(Effect.exit);
      expect(Exit.isFailure(crossThreadReply)).toBe(true);

      const crossThreadPending = yield* sql`
        INSERT INTO pending_questions (post_id, thread_id, created_at)
        VALUES ('post1', 't2', ${now})
      `.pipe(Effect.exit);
      expect(Exit.isFailure(crossThreadPending)).toBe(true);

      const crossThreadWork = yield* sql`
        INSERT INTO works (id, thread_id, post_id, kind, thread_agent_id, session_id, sequence, state, created_at, updated_at)
        VALUES ('w_cross', 't2', 'post1', 'worker', 'ta2', 's2', 9, 'queued', ${now}, ${now})
      `.pipe(Effect.exit);
      expect(Exit.isFailure(crossThreadWork)).toBe(true);

      const crossThreadRunWs = yield* sql`
        INSERT INTO runs (id, work_id, thread_id, session_id, workspace_id, status, released_at, created_at, updated_at)
        VALUES ('r_cross_ws', 'w2', 't2', 's2', 'ws1', 'claimed', NULL, ${now}, ${now})
      `.pipe(Effect.exit);
      expect(Exit.isFailure(crossThreadRunWs)).toBe(true);

      const crossThreadRunWork = yield* sql`
        INSERT INTO runs (id, work_id, thread_id, session_id, workspace_id, status, released_at, created_at, updated_at)
        VALUES ('r_cross_work', 'w1', 't2', 's2', 'ws2', 'claimed', NULL, ${now}, ${now})
      `.pipe(Effect.exit);
      expect(Exit.isFailure(crossThreadRunWork)).toBe(true);

      // Sparse post delivery tracking: turn 1 delivers post1_agent_b (seq 3) without post1 (seq 1)
      yield* sql`
        INSERT INTO session_delivered_posts (session_id, post_id, run_id, delivered_at)
        VALUES ('s1', 'post1_agent_b', 'r1', ${now})
      `;
      const dupDelivered = yield* sql`
        INSERT INTO session_delivered_posts (session_id, post_id, run_id, delivered_at)
        VALUES ('s1', 'post1_agent_b', 'r1', ${now})
      `.pipe(Effect.exit);
      expect(Exit.isFailure(dupDelivered)).toBe(true);

      // Once r1 publishes post1_agent_a and sets released_at, r2 can run on (t1, s1, ws1),
      // deliver earlier undelivered post1, and CANNOT reuse published_post_id = post1_agent_a.
      yield* sql`
        UPDATE runs
        SET status = 'completed', published_post_id = 'post1_agent_a', released_at = ${now}, updated_at = ${now}
        WHERE id = 'r1'
      `;
      yield* sql`
        INSERT INTO runs (id, work_id, thread_id, session_id, workspace_id, status, released_at, created_at, updated_at)
        VALUES ('r2', 'w1', 't1', 's1', 'ws1', 'claimed', NULL, ${now}, ${now})
      `;
      yield* sql`
        INSERT INTO session_delivered_posts (session_id, post_id, run_id, delivered_at)
        VALUES ('s1', 'post1', 'r2', ${now})
      `;

      const dupPublishedPost = yield* sql`
        UPDATE runs SET published_post_id = 'post1_agent_a' WHERE id = 'r2'
      `.pipe(Effect.exit);
      expect(Exit.isFailure(dupPublishedPost)).toBe(true);

      const delivered = yield* sql<{ readonly post_id: string }>`
        SELECT post_id FROM session_delivered_posts WHERE session_id = 's1' ORDER BY post_id
      `;
      expect(delivered.map((row) => row.post_id)).toEqual(['post1', 'post1_agent_b']);

      const activeRuns = yield* sql<{ readonly id: string }>`SELECT id FROM runs WHERE released_at IS NULL`;
      expect(activeRuns.map((row) => row.id)).toEqual(['r2']);
    }).pipe(Effect.provide(AmadeusDbLive({ filename: ':memory:' }))),
  );

  it.live('publishes merged ViewChangeEvent via afterCommit without cross-fiber contamination', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const db = yield* AmadeusDb;
        const bus = yield* ViewChangeBus;
        const subscription = yield* bus.subscribeScoped;
        const now = '2026-12-02T00:00:00.000Z';

        // 1. Committed transaction merges multiple notify calls into one event
        yield* db.transact((tx) =>
          Effect.gen(function* () {
            yield* tx.sql`INSERT INTO projects (id, name, created_at) VALUES ('p1', 'P1', ${now})`;
            yield* tx.notify({ directory: true, threadIds: ['t1'] });
            yield* tx.notify({ threads: true, threadIds: ['t1', 't2'] });
          }),
        );

        const firstEvent = yield* PubSub.take(subscription);
        expect(firstEvent).toEqual({
          directory: true,
          threads: true,
          threadIds: ['t1', 't2'],
        });
        expect(yield* PubSub.remaining(subscription)).toBe(0);

        // 2. Rolled-back transaction publishes ZERO events and rolls back writes
        const rollbackExit = yield* db
          .transact((tx) =>
            Effect.gen(function* () {
              yield* tx.sql`INSERT INTO projects (id, name, created_at) VALUES ('p_rolled_back', 'Nope', ${now})`;
              yield* tx.notify({ directory: true, threads: true, threadIds: ['t_rolled_back'] });
              return yield* new DeliberateRollbackError({ reason: 'abort' });
            }),
          )
          .pipe(Effect.exit);
        expect(Exit.isFailure(rollbackExit)).toBe(true);
        expect(yield* PubSub.remaining(subscription)).toBe(0);

        const rolledBackRows = yield* db.sql<{ readonly id: string }>`
          SELECT id FROM projects WHERE id = 'p_rolled_back'
        `;
        expect(rolledBackRows).toHaveLength(0);

        // 3. Nested AmadeusDb.transact: inner commits, outer commits -> publishes ONCE on outer commit
        yield* db.transact((outerTx) =>
          Effect.gen(function* () {
            yield* outerTx.sql`INSERT INTO projects (id, name, created_at) VALUES ('p2', 'P2', ${now})`;
            yield* outerTx.notify({ directory: true });

            yield* db.transact((innerTx) =>
              Effect.gen(function* () {
                yield* innerTx.sql`INSERT INTO projects (id, name, created_at) VALUES ('p3', 'P3', ${now})`;
                yield* innerTx.notify({ threads: true, threadIds: ['t3'] });
              }),
            );

            // Outer has NOT committed yet -> ZERO events published so far
            expect(yield* PubSub.remaining(subscription)).toBe(0);
          }),
        );

        const nestedEvent = yield* PubSub.take(subscription);
        expect(nestedEvent).toEqual({
          directory: true,
          threads: true,
          threadIds: ['t3'],
        });
        expect(yield* PubSub.remaining(subscription)).toBe(0);

        // 4. Nested AmadeusDb.transact: inner commits, outer FAILS -> ZERO events published
        const outerFailExit = yield* db
          .transact((outerTx) =>
            Effect.gen(function* () {
              yield* outerTx.sql`INSERT INTO projects (id, name, created_at) VALUES ('p4', 'P4', ${now})`;
              yield* outerTx.notify({ directory: true });

              yield* db.transact((innerTx) =>
                Effect.gen(function* () {
                  yield* innerTx.sql`INSERT INTO projects (id, name, created_at) VALUES ('p5', 'P5', ${now})`;
                  yield* innerTx.notify({ threadIds: ['t5'] });
                }),
              );

              return yield* new DeliberateRollbackError({ reason: 'outer failed' });
            }),
          )
          .pipe(Effect.exit);
        expect(Exit.isFailure(outerFailExit)).toBe(true);
        expect(yield* PubSub.remaining(subscription)).toBe(0);

        const p4p5 = yield* db.sql<{ readonly id: string }>`SELECT id FROM projects WHERE id IN ('p4', 'p5')`;
        expect(p4p5).toHaveLength(0);

        // 5. Nested AmadeusDb.transact: inner FAILS (savepoint rollback), outer catches & commits -> ONLY outer event
        yield* db.transact((outerTx) =>
          Effect.gen(function* () {
            yield* outerTx.sql`INSERT INTO projects (id, name, created_at) VALUES ('p6', 'P6', ${now})`;
            yield* outerTx.notify({ threadIds: ['t6'] });

            yield* db
              .transact((innerTx) =>
                Effect.gen(function* () {
                  yield* innerTx.sql`INSERT INTO projects (id, name, created_at) VALUES ('p7', 'P7', ${now})`;
                  yield* innerTx.notify({ directory: true, threadIds: ['t7'] });
                  return yield* new DeliberateRollbackError({ reason: 'inner failed' });
                }),
              )
              .pipe(Effect.catchTag('DeliberateRollbackError', () => Effect.void));
          }),
        );

        const savepointEvent = yield* PubSub.take(subscription);
        expect(savepointEvent).toEqual({
          directory: false,
          threads: false,
          threadIds: ['t6'],
        });
        expect(yield* PubSub.remaining(subscription)).toBe(0);

        // 6. AmadeusDb.transact nested inside a RAW sql.withTransaction that rolls back -> ZERO events published!
        const rawRollbackExit = yield* db.sql
          .withTransaction(
            Effect.gen(function* () {
              yield* db.transact((tx) =>
                Effect.gen(function* () {
                  yield* tx.sql`INSERT INTO projects (id, name, created_at) VALUES ('p_raw_rb', 'RawRB', ${now})`;
                  yield* tx.notify({ directory: true, threadIds: ['t_raw_rb'] });
                }),
              );
              // Still inside enclosing raw transaction -> must NOT have published yet
              expect(yield* PubSub.remaining(subscription)).toBe(0);
              return yield* new DeliberateRollbackError({ reason: 'raw outer rollback' });
            }),
          )
          .pipe(Effect.exit);
        expect(Exit.isFailure(rawRollbackExit)).toBe(true);
        expect(yield* PubSub.remaining(subscription)).toBe(0);

        // 7. Concurrent fibers sharing AmadeusDb do not cross-contaminate view changes
        const fiberAEntered = yield* Deferred.make<void>();
        const releaseFiberA = yield* Deferred.make<void>();

        const fiberA = yield* Effect.forkChild(
          db.transact((tx) =>
            Effect.gen(function* () {
              yield* tx.sql`INSERT INTO projects (id, name, created_at) VALUES ('p_conc_a', 'A', ${now})`;
              yield* tx.notify({ threadIds: ['t_conc_a'] });
              yield* Deferred.succeed(fiberAEntered, undefined);
              yield* Deferred.await(releaseFiberA);
            }),
          ),
        );

        yield* Deferred.await(fiberAEntered);

        const fiberB = yield* Effect.forkChild(
          db.transact((tx) =>
            Effect.gen(function* () {
              yield* tx.sql`INSERT INTO projects (id, name, created_at) VALUES ('p_conc_b', 'B', ${now})`;
              yield* tx.notify({ threadIds: ['t_conc_b'] });
            }),
          ),
        );

        yield* Deferred.succeed(releaseFiberA, undefined);
        yield* Fiber.join(fiberA);
        yield* Fiber.join(fiberB);

        const eventA = yield* PubSub.take(subscription);
        const eventB = yield* PubSub.take(subscription);
        expect(eventA).toEqual({ directory: false, threads: false, threadIds: ['t_conc_a'] });
        expect(eventB).toEqual({ directory: false, threads: false, threadIds: ['t_conc_b'] });
        expect(yield* PubSub.remaining(subscription)).toBe(0);
      }),
    ).pipe(Effect.provide(AmadeusDbLive({ filename: ':memory:' }))),
  );
});
