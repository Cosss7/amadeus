import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from '@effect/vitest';
import { Effect, Exit, Layer, Schema } from 'effect';
import { ProcessSupervisor } from './process-supervisor.ts';
import { isSamePath, WorkspaceError, WorkspaceManager } from './workspace-manager.ts';

class DeliberateRouterError extends Schema.TaggedError<DeliberateRouterError>()('DeliberateRouterError', {
  message: Schema.String,
}) {}

function withTempDir<A, E, R>(use: (dir: string) => Effect.Effect<A, E, R>): Effect.Effect<A, E, R> {
  return Effect.acquireUseRelease(
    Effect.sync(() => realpathSync(mkdtempSync(join(tmpdir(), 'amadeus-ws-test-')))),
    use,
    (dir) =>
      Effect.sync(() => {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      }),
  );
}

function makeWorkspaceLayer(authorizedRoots: readonly string[], workspaceStorageRoot: string) {
  return WorkspaceManager.makeLayer({ authorizedRoots, workspaceStorageRoot }).pipe(
    Layer.provideMerge(ProcessSupervisor.layer),
  );
}

function runGitCmd(cwd: string, args: readonly string[]) {
  return Effect.gen(function* () {
    const supervisor = yield* ProcessSupervisor;
    const res = yield* supervisor.runAndCollect({
      command: 'git',
      args: ['-c', 'core.longpaths=true', '-C', cwd, ...args],
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
    if (res.exitCode !== 0) {
      return yield* Effect.fail(new Error(`git ${args.join(' ')} failed: ${res.stderr || res.stdout}`));
    }
    return res.stdout.trim();
  });
}

function createDirLink(target: string, linkPath: string): void {
  symlinkSync(target, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
}

describe('@amadeus/execution WorkspaceManager', () => {
  it.live('validates authorized roots at layer startup and enforces directory boundary rules', () =>
    withTempDir((baseDir) =>
      Effect.gen(function* () {
        const storageDir = join(baseDir, 'storage');
        const missingRoot = join(baseDir, 'does-not-exist');
        const fileRoot = join(baseDir, 'file-root.txt');
        writeFileSync(fileRoot, 'not a dir', 'utf8');

        // Startup rejects non-existent root
        const missingRootErr = yield* Effect.flip(
          Effect.gen(function* () {
            yield* WorkspaceManager;
          }).pipe(Effect.provide(makeWorkspaceLayer([missingRoot], storageDir))),
        );
        expect(missingRootErr).toBeInstanceOf(WorkspaceError);
        expect(missingRootErr.code).toBe('invalid_root');

        // Startup rejects file as root
        const fileRootErr = yield* Effect.flip(
          Effect.gen(function* () {
            yield* WorkspaceManager;
          }).pipe(Effect.provide(makeWorkspaceLayer([fileRoot], storageDir))),
        );
        expect(fileRootErr).toBeInstanceOf(WorkspaceError);
        expect(fileRootErr.code).toBe('invalid_root');

        // Prepare valid root, prefix trap root-other, outside dir, symlink escape, and plain file
        const allowedRoot = join(baseDir, 'root');
        const nestedSubdir = join(allowedRoot, 'team', 'project-a');
        const prefixTrapDir = join(baseDir, 'root-other');
        const outsideDir = join(baseDir, 'outside');
        const regularFile = join(allowedRoot, 'readme.md');
        mkdirSync(nestedSubdir, { recursive: true });
        mkdirSync(prefixTrapDir, { recursive: true });
        mkdirSync(outsideDir, { recursive: true });
        writeFileSync(regularFile, '# hello', 'utf8');

        const escapeLink = join(allowedRoot, 'escape-link');
        createDirLink(outsideDir, escapeLink);

        yield* Effect.gen(function* () {
          const manager = yield* WorkspaceManager;

          // Exact root succeeds
          const exactRes = yield* manager.verifyAuthorizedDirectory(allowedRoot);
          expect(isSamePath(exactRes.resolvedPath, allowedRoot)).toBe(true);
          expect(exactRes.isGit).toBe(false);

          // Valid nested subdirectory succeeds
          const nestedRes = yield* manager.verifyAuthorizedDirectory(nestedSubdir);
          expect(isSamePath(nestedRes.resolvedPath, nestedSubdir)).toBe(true);
          expect(nestedRes.isGit).toBe(false);

          // Prefix trap ("root-other" vs "root") MUST fail with unauthorized_directory
          const prefixErr = yield* Effect.flip(manager.verifyAuthorizedDirectory(prefixTrapDir));
          expect(prefixErr).toBeInstanceOf(WorkspaceError);
          expect(prefixErr.code).toBe('unauthorized_directory');

          // Traversal via ".." escaping root MUST fail with unauthorized_directory
          const traversalErr = yield* Effect.flip(
            manager.verifyAuthorizedDirectory(join(allowedRoot, '..', 'outside')),
          );
          expect(traversalErr).toBeInstanceOf(WorkspaceError);
          expect(traversalErr.code).toBe('unauthorized_directory');

          // Symlink / junction escape outside root MUST fail with unauthorized_directory
          const escapeErr = yield* Effect.flip(manager.verifyAuthorizedDirectory(escapeLink));
          expect(escapeErr).toBeInstanceOf(WorkspaceError);
          expect(escapeErr.code).toBe('unauthorized_directory');

          // Non-existent path fails with directory_not_found
          const notFoundErr = yield* Effect.flip(manager.verifyAuthorizedDirectory(join(allowedRoot, 'missing-dir')));
          expect(notFoundErr).toBeInstanceOf(WorkspaceError);
          expect(notFoundErr.code).toBe('directory_not_found');

          // Regular file fails with not_a_directory
          const notDirErr = yield* Effect.flip(manager.verifyAuthorizedDirectory(regularFile));
          expect(notDirErr).toBeInstanceOf(WorkspaceError);
          expect(notDirErr.code).toBe('not_a_directory');
        }).pipe(Effect.provide(makeWorkspaceLayer([allowedRoot], storageDir)));
      }),
    ),
  );

  it.live(
    'manages Git worktree lifecycle: unborn repo rejection, isolated creation, reuse, and corruption checks',
    () =>
      withTempDir((baseDir) =>
        Effect.gen(function* () {
          const rootDir = join(baseDir, 'projects');
          const repoDir = join(rootDir, 'repo-main');
          const otherRepoDir = join(rootDir, 'repo-other');
          const storageDir = join(baseDir, 'storage');
          mkdirSync(repoDir, { recursive: true });
          mkdirSync(otherRepoDir, { recursive: true });

          // Initialize repo-main with NO commits yet
          yield* Effect.gen(function* () {
            yield* runGitCmd(repoDir, ['init']);
            yield* runGitCmd(repoDir, ['config', 'user.name', 'Amadeus Test']);
            yield* runGitCmd(repoDir, ['config', 'user.email', 'test@amadeus.local']);
          }).pipe(Effect.provide(ProcessSupervisor.layer));

          yield* Effect.gen(function* () {
            const manager = yield* WorkspaceManager;

            // Unborn HEAD repository is detected as Git without headCommit, and worktree prep fails clearly
            const unbornCheck = yield* manager.verifyAuthorizedDirectory(repoDir);
            expect(unbornCheck.isGit).toBe(true);
            expect(unbornCheck.headCommit).toBeUndefined();

            const unbornErr = yield* Effect.flip(
              manager.prepareThreadWorkspace({
                threadId: 'thread-unborn',
                projectResolvedPath: unbornCheck.resolvedPath,
                isGit: true,
              }),
            );
            expect(unbornErr).toBeInstanceOf(WorkspaceError);
            expect(unbornErr.code).toBe('git_failed');

            // Create initial commit in repo-main
            writeFileSync(join(repoDir, 'app.txt'), 'line 1\n', 'utf8');
            writeFileSync(join(repoDir, 'remove-me.txt'), 'bye\n', 'utf8');
            writeFileSync(join(repoDir, '.gitignore'), '*.ignored\n', 'utf8');
            yield* runGitCmd(repoDir, ['add', '.']);
            yield* runGitCmd(repoDir, ['commit', '-m', 'initial commit']);

            const verifiedRepo = yield* manager.verifyAuthorizedDirectory(repoDir);
            expect(verifiedRepo.isGit).toBe(true);
            expect(verifiedRepo.headCommit).toBeDefined();
            expect(isSamePath(verifiedRepo.gitRoot!, repoDir)).toBe(true);

            // Prepare isolated detached worktree
            const prepared = yield* manager.prepareThreadWorkspace({
              threadId: 'thread-git-1',
              projectResolvedPath: verifiedRepo.resolvedPath,
              isGit: true,
            });
            expect(prepared.kind).toBe('git_worktree');
            expect(prepared.baseCommit).toBe(verifiedRepo.headCommit);
            expect(existsSync(join(prepared.cwd, 'app.txt'))).toBe(true);
            // User repo is NOT polluted with .amadeus/
            expect(existsSync(join(repoDir, '.amadeus'))).toBe(false);

            // Attempting fresh prepare (without existing binding) for same threadId refuses to clobber
            const clobberErr = yield* Effect.flip(
              manager.prepareThreadWorkspace({
                threadId: 'thread-git-1',
                projectResolvedPath: verifiedRepo.resolvedPath,
                isGit: true,
              }),
            );
            expect(clobberErr).toBeInstanceOf(WorkspaceError);
            expect(clobberErr.code).toBe('workspace_corrupted');

            // Edit file inside worktree and verify reuse preserves it
            writeFileSync(join(prepared.cwd, 'app.txt'), 'line 1\nline 2\n', 'utf8');
            const binding = {
              kind: prepared.kind,
              cwd: prepared.cwd,
              baseCommit: prepared.baseCommit,
              projectResolvedPath: verifiedRepo.resolvedPath,
            } as const;

            const reused = yield* manager.prepareThreadWorkspace({
              threadId: 'thread-git-1',
              projectResolvedPath: verifiedRepo.resolvedPath,
              isGit: true,
              existing: binding,
            });
            expect(isSamePath(reused.cwd, prepared.cwd)).toBe(true);
            expect(reused.baseCommit).toBe(prepared.baseCommit);

            // Replace worktree with a DIFFERENT git repository -> fails with workspace_corrupted
            yield* runGitCmd(otherRepoDir, ['init']);
            yield* runGitCmd(otherRepoDir, ['config', 'user.name', 'Amadeus Test']);
            yield* runGitCmd(otherRepoDir, ['config', 'user.email', 'test@amadeus.local']);
            writeFileSync(join(otherRepoDir, 'other.txt'), 'other\n', 'utf8');
            yield* runGitCmd(otherRepoDir, ['add', '.']);
            yield* runGitCmd(otherRepoDir, ['commit', '-m', 'other init']);

            rmSync(prepared.cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });

            // Missing worktree -> fails with workspace_missing
            const missingErr = yield* Effect.flip(manager.verifyThreadWorkspace(binding));
            expect(missingErr).toBeInstanceOf(WorkspaceError);
            expect(missingErr.code).toBe('workspace_missing');

            // Redirect worktree path via symlink/junction to otherRepoDir -> fails with workspace_corrupted
            createDirLink(otherRepoDir, prepared.cwd);
            const symlinkErr = yield* Effect.flip(manager.verifyThreadWorkspace(binding));
            expect(symlinkErr).toBeInstanceOf(WorkspaceError);
            expect(symlinkErr.code).toBe('workspace_corrupted');
            rmSync(prepared.cwd, { recursive: true, force: true });

            // Real directory initialized as a DIFFERENT git repo at the exact worktree path -> fails with workspace_corrupted
            mkdirSync(prepared.cwd, { recursive: true });
            yield* runGitCmd(prepared.cwd, ['init']);
            yield* runGitCmd(prepared.cwd, ['config', 'user.name', 'Amadeus Test']);
            yield* runGitCmd(prepared.cwd, ['config', 'user.email', 'test@amadeus.local']);
            writeFileSync(join(prepared.cwd, 'rogue.txt'), 'rogue\n', 'utf8');
            yield* runGitCmd(prepared.cwd, ['add', '.']);
            yield* runGitCmd(prepared.cwd, ['commit', '-m', 'rogue']);

            const wrongRepoErr = yield* Effect.flip(manager.verifyThreadWorkspace(binding));
            expect(wrongRepoErr).toBeInstanceOf(WorkspaceError);
            expect(wrongRepoErr.code).toBe('workspace_corrupted');
          }).pipe(Effect.provide(makeWorkspaceLayer([rootDir], storageDir)));

          // Re-checking authorization: a WorkspaceManager without rootDir rejects verifyThreadWorkspace
          const otherRoot = join(baseDir, 'other-authorized-root');
          mkdirSync(otherRoot, { recursive: true });
          const unauthorizedReuseErr = yield* Effect.flip(
            Effect.gen(function* () {
              const manager = yield* WorkspaceManager;
              return yield* manager.verifyThreadWorkspace({
                kind: 'git_worktree',
                cwd: join(storageDir, 'threads', 'thread-git-1', 'worktree'),
                projectResolvedPath: repoDir,
              });
            }).pipe(Effect.provide(makeWorkspaceLayer([otherRoot], storageDir))),
          );
          expect(unauthorizedReuseErr).toBeInstanceOf(WorkspaceError);
          expect(unauthorizedReuseErr.code).toBe('unauthorized_directory');
        }),
      ),
    15_000,
  );

  it.live('manages plain directory workspaces and scoped router temporary workspaces', () =>
    withTempDir((baseDir) =>
      Effect.gen(function* () {
        const rootDir = join(baseDir, 'plain-root');
        const projectDir = join(rootDir, 'notes');
        const decoyDir = join(baseDir, 'decoy');
        const storageDir = join(baseDir, 'storage');
        mkdirSync(projectDir, { recursive: true });
        mkdirSync(decoyDir, { recursive: true });

        yield* Effect.gen(function* () {
          const manager = yield* WorkspaceManager;

          const verified = yield* manager.verifyAuthorizedDirectory(projectDir);
          expect(verified.isGit).toBe(false);

          // Prepare fresh plain directory workspace
          const prepared = yield* manager.prepareThreadWorkspace({
            threadId: 'thread-plain-1',
            projectResolvedPath: verified.resolvedPath,
            isGit: false,
          });
          expect(prepared.kind).toBe('directory');
          expect(prepared.baseCommit).toBeUndefined();
          expect(existsSync(prepared.cwd)).toBe(true);

          writeFileSync(join(prepared.cwd, 'draft.txt'), 'keep me', 'utf8');
          const binding = {
            kind: 'directory' as const,
            cwd: prepared.cwd,
            projectResolvedPath: verified.resolvedPath,
          };

          // Reuse passes and preserves files
          const reused = yield* manager.prepareThreadWorkspace({
            threadId: 'thread-plain-1',
            projectResolvedPath: verified.resolvedPath,
            isGit: false,
            existing: binding,
          });
          expect(isSamePath(reused.cwd, prepared.cwd)).toBe(true);
          expect(existsSync(join(reused.cwd, 'draft.txt'))).toBe(true);

          // Missing plain workspace -> workspace_missing
          rmSync(prepared.cwd, { recursive: true, force: true });
          const missingErr = yield* Effect.flip(manager.verifyThreadWorkspace(binding));
          expect(missingErr).toBeInstanceOf(WorkspaceError);
          expect(missingErr.code).toBe('workspace_missing');

          // Replaced by symlink/junction -> workspace_corrupted
          createDirLink(decoyDir, prepared.cwd);
          const linkErr = yield* Effect.flip(manager.verifyThreadWorkspace(binding));
          expect(linkErr).toBeInstanceOf(WorkspaceError);
          expect(linkErr.code).toBe('workspace_corrupted');
          rmSync(prepared.cwd, { recursive: true, force: true });

          // Replaced by regular file -> workspace_corrupted
          writeFileSync(prepared.cwd, 'file instead of dir', 'utf8');
          const fileErr = yield* Effect.flip(manager.verifyThreadWorkspace(binding));
          expect(fileErr).toBeInstanceOf(WorkspaceError);
          expect(fileErr.code).toBe('workspace_corrupted');

          // withRouterWorkspace creates directory inside Scope and deletes on normal exit
          const normalRouterDir = yield* Effect.scoped(
            Effect.gen(function* () {
              const dir = yield* manager.withRouterWorkspace('router-run-1');
              expect(existsSync(dir)).toBe(true);
              writeFileSync(join(dir, 'temp.txt'), 'ephemeral', 'utf8');
              return dir;
            }),
          );
          expect(existsSync(normalRouterDir)).toBe(false);

          // withRouterWorkspace also deletes directory when Scope exits with failure
          let failedRouterDir: string | undefined;
          const routerFailExit = yield* Effect.scoped(
            Effect.gen(function* () {
              const dir = yield* manager.withRouterWorkspace('router-run-2');
              failedRouterDir = dir;
              expect(existsSync(dir)).toBe(true);
              writeFileSync(join(dir, 'temp.txt'), 'ephemeral', 'utf8');
              return yield* new DeliberateRouterError({ message: 'boom' });
            }),
          ).pipe(Effect.exit);
          expect(Exit.isFailure(routerFailExit)).toBe(true);
          expect(failedRouterDir).toBeDefined();
          expect(existsSync(failedRouterDir!)).toBe(false);
        }).pipe(Effect.provide(makeWorkspaceLayer([rootDir], storageDir)));
      }),
    ),
  );

  it.live(
    'prevents Git discovery from escaping above authorizedRoots while supporting nested Git repos',
    () =>
      withTempDir((baseDir) =>
        Effect.gen(function* () {
          const outerRepo = join(baseDir, 'outer-repo');
          const authorizedSubRoot = join(outerRepo, 'sandbox');
          const plainSubdir = join(authorizedSubRoot, 'plain-project');
          const nestedRepo = join(authorizedSubRoot, 'inner-git-project');
          const storageDir = join(baseDir, 'storage');

          mkdirSync(plainSubdir, { recursive: true });
          mkdirSync(nestedRepo, { recursive: true });

          yield* Effect.gen(function* () {
            // Initialize outer Git repository ABOVE authorizedRoots
            yield* runGitCmd(outerRepo, ['init']);
            yield* runGitCmd(outerRepo, ['config', 'user.name', 'Amadeus Test']);
            yield* runGitCmd(outerRepo, ['config', 'user.email', 'test@amadeus.local']);
            writeFileSync(join(outerRepo, 'outer.txt'), 'outer secret\n', 'utf8');
            yield* runGitCmd(outerRepo, ['add', 'outer.txt']);
            yield* runGitCmd(outerRepo, ['commit', '-m', 'outer commit']);

            // Initialize nested Git repository INSIDE authorizedRoots
            yield* runGitCmd(nestedRepo, ['init']);
            yield* runGitCmd(nestedRepo, ['config', 'user.name', 'Amadeus Test']);
            yield* runGitCmd(nestedRepo, ['config', 'user.email', 'test@amadeus.local']);
            writeFileSync(join(nestedRepo, 'inner.txt'), 'inner repo\n', 'utf8');
            yield* runGitCmd(nestedRepo, ['add', 'inner.txt']);
            yield* runGitCmd(nestedRepo, ['commit', '-m', 'inner commit']);
          }).pipe(Effect.provide(ProcessSupervisor.layer));

          yield* Effect.gen(function* () {
            const manager = yield* WorkspaceManager;

            // Plain subdir inside outerRepo/sandbox MUST NOT escape into outerRepo
            const plainVerified = yield* manager.verifyAuthorizedDirectory(plainSubdir);
            expect(isSamePath(plainVerified.resolvedPath, plainSubdir)).toBe(true);
            expect(plainVerified.isGit).toBe(false);
            expect(plainVerified.gitRoot).toBeUndefined();
            expect(plainVerified.headCommit).toBeUndefined();

            // Nested Git repo strictly inside outerRepo/sandbox IS detected as Git
            const nestedVerified = yield* manager.verifyAuthorizedDirectory(nestedRepo);
            expect(isSamePath(nestedVerified.resolvedPath, nestedRepo)).toBe(true);
            expect(nestedVerified.isGit).toBe(true);
            expect(isSamePath(nestedVerified.gitRoot!, nestedRepo)).toBe(true);
            expect(nestedVerified.headCommit).toBeDefined();
          }).pipe(Effect.provide(makeWorkspaceLayer([authorizedSubRoot], storageDir)));
        }),
      ),
    15_000,
  );

  it.live('handles concurrent subdirectory creation cleanly and rejects invalid threadId / runId segments', () =>
    withTempDir((baseDir) =>
      Effect.gen(function* () {
        const rootDir = join(baseDir, 'root');
        const storageDir = join(baseDir, 'fresh-storage');
        mkdirSync(rootDir, { recursive: true });

        yield* Effect.gen(function* () {
          const manager = yield* WorkspaceManager;

          // 1. Concurrent withRouterWorkspace on a fresh storage root
          const routerDirs = yield* Effect.all(
            Array.from({ length: 10 }, (_, i) =>
              Effect.scoped(
                Effect.gen(function* () {
                  const dir = yield* manager.withRouterWorkspace(`concurrent-router-${i}`);
                  expect(existsSync(dir)).toBe(true);
                  return dir;
                }),
              ),
            ),
            { concurrency: 'unbounded' },
          );
          expect(routerDirs).toHaveLength(10);
          for (const dir of routerDirs) {
            expect(existsSync(dir)).toBe(false);
          }

          // 2. Reject invalid / traversal / trailing-dot / whitespace path segments
          const invalidSegments = [
            '',
            '.',
            '..',
            'a/b',
            'a\\b',
            'a:b',
            'trailing.',
            ' leading',
            'trailing ',
            'nul\0id',
          ];
          for (const bad of invalidSegments) {
            const wsErr = yield* Effect.flip(
              manager.prepareThreadWorkspace({
                threadId: bad,
                projectResolvedPath: rootDir,
                isGit: false,
              }),
            );
            expect(wsErr).toBeInstanceOf(WorkspaceError);
            expect(wsErr.code).toBe('workspace_corrupted');

            const routerErr = yield* Effect.flip(Effect.scoped(manager.withRouterWorkspace(bad)));
            expect(routerErr).toBeInstanceOf(WorkspaceError);
            expect(routerErr.code).toBe('workspace_corrupted');
          }
        }).pipe(Effect.provide(makeWorkspaceLayer([rootDir], storageDir)));
      }),
    ),
  );

  it.live('sweeps stale SIGKILL residue under <workspaceRoot>/invocations and <workspaceRoot>/router on startup', () =>
    withTempDir((baseDir) =>
      Effect.gen(function* () {
        const rootDir = join(baseDir, 'root');
        const storageDir = join(baseDir, 'storage');
        const staleInvFile = join(storageDir, 'invocations', 'run-crashed-123.json');
        const staleRouterDir = join(storageDir, 'router', 'run-router-crashed', 'nested');
        const preservedThreadDir = join(storageDir, 'threads', 'th-keep', 'workspace');

        mkdirSync(rootDir, { recursive: true });
        mkdirSync(join(storageDir, 'invocations'), { recursive: true });
        mkdirSync(staleRouterDir, { recursive: true });
        mkdirSync(preservedThreadDir, { recursive: true });

        writeFileSync(staleInvFile, '{"credential":"leaked"}', 'utf8');
        writeFileSync(join(staleRouterDir, 'leftover.txt'), 'stale', 'utf8');
        writeFileSync(join(preservedThreadDir, 'important.txt'), 'preserve', 'utf8');

        yield* Effect.gen(function* () {
          yield* WorkspaceManager;
          expect(existsSync(staleInvFile)).toBe(false);
          expect(existsSync(join(storageDir, 'router', 'run-router-crashed'))).toBe(false);
          // Thread workspaces MUST never be touched by startup temp cleanup!
          expect(existsSync(join(preservedThreadDir, 'important.txt'))).toBe(true);
        }).pipe(Effect.provide(makeWorkspaceLayer([rootDir], storageDir)));
      }),
    ),
  );
});
