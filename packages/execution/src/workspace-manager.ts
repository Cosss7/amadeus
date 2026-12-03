import { lstat, mkdir, readdir, realpath, rm, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { WorkspaceKind } from '@amadeus/contract';
import { Context, Effect, Layer, Schema, Scope } from 'effect';
import { ProcessSupervisor } from './process-supervisor.ts';
import type { CollectedProcessResult, ProcessSupervisorError } from './process-supervisor.ts';

const GIT_COMMAND_TIMEOUT_MS = 30_000;
const GIT_ENV_KEYS_TO_STRIP = new Set([
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_PREFIX',
]);

export class WorkspaceError extends Schema.TaggedError<WorkspaceError>()('WorkspaceError', {
  code: Schema.Literals([
    'invalid_root',
    'unauthorized_directory',
    'directory_not_found',
    'not_a_directory',
    'git_failed',
    'workspace_missing',
    'workspace_corrupted',
    'io_failed',
  ]),
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

export interface WorkspaceManagerConfigOptions {
  readonly authorizedRoots: readonly string[];
  readonly workspaceStorageRoot: string;
  readonly gitBin?: string | undefined;
}

export class WorkspaceManagerConfig extends Context.Service<WorkspaceManagerConfig, WorkspaceManagerConfigOptions>()(
  '@amadeus/execution/WorkspaceManagerConfig',
) {}

export interface VerifiedDirectory {
  readonly resolvedPath: string;
  readonly isGit: boolean;
  readonly gitRoot?: string | undefined;
  readonly headCommit?: string | undefined;
}

export interface ThreadWorkspaceBinding {
  readonly kind: WorkspaceKind;
  readonly cwd: string;
  readonly baseCommit?: string | undefined;
  readonly projectResolvedPath: string;
}

export interface PrepareThreadWorkspaceInput {
  readonly threadId: string;
  readonly projectResolvedPath: string;
  readonly isGit: boolean;
  readonly existing?: ThreadWorkspaceBinding | undefined;
}

export interface PreparedThreadWorkspace {
  readonly kind: WorkspaceKind;
  readonly cwd: string;
  readonly baseCommit?: string | undefined;
}

export interface VerifiedThreadWorkspace {
  readonly kind: WorkspaceKind;
  readonly cwd: string;
  readonly baseCommit?: string | undefined;
  readonly projectResolvedPath: string;
}

function getErrnoCode(cause: unknown): string | undefined {
  if (typeof cause === 'object' && cause !== null && 'code' in cause) {
    const code = (cause as { readonly code?: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}

function normalizePathForCompare(pathValue: string): string {
  const resolved = resolve(pathValue);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function isSamePath(a: string, b: string): boolean {
  return normalizePathForCompare(a) === normalizePathForCompare(b);
}

export function isPathWithinRoot(candidatePath: string, rootPath: string): boolean {
  const normRoot = normalizePathForCompare(rootPath);
  const normCandidate = normalizePathForCompare(candidatePath);
  const rel = relative(normRoot, normCandidate);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function validateSafeSegment(segment: string, label: string): Effect.Effect<string, WorkspaceError> {
  if (
    segment.length === 0 ||
    segment === '.' ||
    segment === '..' ||
    segment.trim() !== segment ||
    segment.endsWith('.') ||
    segment.includes('/') ||
    segment.includes('\\') ||
    segment.includes(':') ||
    /[\u0000-\u001f]/.test(segment)
  ) {
    return Effect.fail(
      new WorkspaceError({
        code: 'workspace_corrupted',
        message: `Invalid ${label} path segment: "${segment}"`,
      }),
    );
  }
  return Effect.succeed(segment);
}

function buildSanitizedGitEnv(extra?: Readonly<Record<string, string>>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) {
      continue;
    }
    const normalizedKey = process.platform === 'win32' ? key.toUpperCase() : key;
    if (GIT_ENV_KEYS_TO_STRIP.has(normalizedKey)) {
      continue;
    }
    env[key] = value;
  }
  env['GIT_TERMINAL_PROMPT'] = '0';
  if (extra !== undefined) {
    for (const [key, value] of Object.entries(extra)) {
      env[key] = value;
    }
  }
  return env;
}

async function canonicalizePath(targetPath: string): Promise<string> {
  return realpath(targetPath);
}

async function ensureSafeSubdirectory(root: string, targetPath: string): Promise<string> {
  const resolvedRoot = await canonicalizePath(root);
  const rel = relative(resolvedRoot, targetPath);
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new WorkspaceError({
      code: 'workspace_corrupted',
      message: `Directory "${targetPath}" escapes managed root "${resolvedRoot}"`,
    });
  }

  let current = resolvedRoot;
  const parts = rel === '' ? [] : rel.split(sep).filter((part) => part.length > 0 && part !== '.');
  for (const part of parts) {
    current = join(current, part);
    try {
      const info = await lstat(current);
      if (info.isSymbolicLink() || !info.isDirectory()) {
        throw new WorkspaceError({
          code: 'workspace_corrupted',
          message: `Managed path "${current}" is not a real directory`,
        });
      }
    } catch (cause) {
      if (cause instanceof WorkspaceError) {
        throw cause;
      }
      if (getErrnoCode(cause) !== 'ENOENT') {
        throw new WorkspaceError({
          code: 'io_failed',
          message: `Failed to inspect directory "${current}"`,
          cause,
        });
      }
      try {
        await mkdir(current, { mode: 0o700 });
      } catch (mkdirCause) {
        if (getErrnoCode(mkdirCause) !== 'EEXIST') {
          throw mkdirCause;
        }
        const concurrentInfo = await lstat(current);
        if (concurrentInfo.isSymbolicLink() || !concurrentInfo.isDirectory()) {
          throw new WorkspaceError({
            code: 'workspace_corrupted',
            message: `Managed path "${current}" is not a real directory`,
          });
        }
      }
    }

    const actual = await canonicalizePath(current);
    if (!isSamePath(actual, current)) {
      throw new WorkspaceError({
        code: 'workspace_corrupted',
        message: `Managed directory "${current}" was redirected to "${actual}"`,
      });
    }
  }
  return current;
}

export class WorkspaceManager extends Context.Service<
  WorkspaceManager,
  {
    readonly authorizedRoots: readonly string[];
    readonly workspaceStorageRoot: string;
    readonly verifyAuthorizedDirectory: (requestedPath: string) => Effect.Effect<VerifiedDirectory, WorkspaceError>;
    readonly prepareThreadWorkspace: (
      input: PrepareThreadWorkspaceInput,
    ) => Effect.Effect<PreparedThreadWorkspace, WorkspaceError>;
    readonly verifyThreadWorkspace: (
      binding: ThreadWorkspaceBinding,
    ) => Effect.Effect<VerifiedThreadWorkspace, WorkspaceError>;
    readonly withRouterWorkspace: (runId: string) => Effect.Effect<string, WorkspaceError, Scope.Scope>;
  }
>()('@amadeus/execution/WorkspaceManager') {
  static readonly layer = Layer.effect(
    WorkspaceManager,
    Effect.gen(function* () {
      const config = yield* WorkspaceManagerConfig;
      const supervisor = yield* ProcessSupervisor;
      const gitBin = config.gitBin ?? 'git';

      // Validate and canonicalize every authorized root at startup.
      const canonicalRoots: Array<string> = [];
      const seenRoots = new Set<string>();
      for (const rawRoot of config.authorizedRoots) {
        if (rawRoot.trim().length === 0) {
          return yield* new WorkspaceError({
            code: 'invalid_root',
            message: 'Authorized root path cannot be empty',
          });
        }
        const rootStat = yield* Effect.tryPromise({
          try: () => stat(rawRoot),
          catch: (cause) =>
            new WorkspaceError({
              code: 'invalid_root',
              message: `Authorized root "${rawRoot}" does not exist or cannot be accessed`,
              cause,
            }),
        });
        if (!rootStat.isDirectory()) {
          return yield* new WorkspaceError({
            code: 'invalid_root',
            message: `Authorized root "${rawRoot}" is not a directory`,
          });
        }
        const resolvedRoot = yield* Effect.tryPromise({
          try: () => canonicalizePath(rawRoot),
          catch: (cause) =>
            new WorkspaceError({
              code: 'invalid_root',
              message: `Failed to resolve realpath for authorized root "${rawRoot}"`,
              cause,
            }),
        });
        const compareKey = normalizePathForCompare(resolvedRoot);
        if (!seenRoots.has(compareKey)) {
          seenRoots.add(compareKey);
          canonicalRoots.push(resolvedRoot);
        }
      }

      // Create (if needed), validate, and canonicalize workspaceStorageRoot at startup.
      if (config.workspaceStorageRoot.trim().length === 0) {
        return yield* new WorkspaceError({
          code: 'invalid_root',
          message: 'Workspace storage root path cannot be empty',
        });
      }
      const storageRoot = yield* Effect.tryPromise({
        try: async () => {
          await mkdir(config.workspaceStorageRoot, { recursive: true, mode: 0o700 });
          const st = await stat(config.workspaceStorageRoot);
          if (!st.isDirectory()) {
            throw new WorkspaceError({
              code: 'invalid_root',
              message: `Workspace storage root "${config.workspaceStorageRoot}" is not a directory`,
            });
          }
          const resolvedStorage = await canonicalizePath(config.workspaceStorageRoot);
          // Sweep ephemeral per-run directories that may have survived a prior SIGKILL crash.
          for (const ephemeralSubdir of ['invocations', 'router']) {
            const subPath = join(resolvedStorage, ephemeralSubdir);
            try {
              const info = await lstat(subPath);
              if (!info.isSymbolicLink() && info.isDirectory()) {
                const entries = await readdir(subPath);
                await Promise.all(
                  entries.map((entry) =>
                    rm(join(subPath, entry), { recursive: true, force: true, maxRetries: 3, retryDelay: 20 }).catch(
                      () => {},
                    ),
                  ),
                );
              }
            } catch {
              // Ignore missing ephemeral directories or best-effort cleanup errors.
            }
          }
          return resolvedStorage;
        },
        catch: (cause) =>
          cause instanceof WorkspaceError
            ? cause
            : new WorkspaceError({
                code: 'invalid_root',
                message: `Failed to initialize workspace storage root "${config.workspaceStorageRoot}"`,
                cause,
              }),
      });

      const runGit = (
        cwd: string,
        args: readonly string[],
        options?: {
          readonly env?: Readonly<Record<string, string>> | undefined;
          readonly input?: string | Uint8Array | undefined;
          readonly maxBytes?: number | undefined;
          readonly truncateOutput?: boolean | undefined;
          readonly timeoutMs?: number | undefined;
        },
      ): Effect.Effect<CollectedProcessResult, ProcessSupervisorError> =>
        supervisor.runAndCollect({
          command: gitBin,
          args: ['-c', 'core.longpaths=true', '-C', cwd, ...args],
          env: buildSanitizedGitEnv(options?.env),
          input: options?.input,
          maxBytes: options?.maxBytes,
          truncateOutput: options?.truncateOutput,
          timeoutMs: options?.timeoutMs ?? GIT_COMMAND_TIMEOUT_MS,
        });

      const runGitOrFail = (
        cwd: string,
        args: readonly string[],
        errorMessage: string,
        options?: {
          readonly env?: Readonly<Record<string, string>> | undefined;
          readonly input?: string | Uint8Array | undefined;
          readonly maxBytes?: number | undefined;
          readonly truncateOutput?: boolean | undefined;
        },
      ): Effect.Effect<CollectedProcessResult, WorkspaceError> =>
        Effect.gen(function* () {
          const result = yield* runGit(cwd, args, options).pipe(
            Effect.mapError(
              (cause) =>
                new WorkspaceError({
                  code: 'git_failed',
                  message: `${errorMessage}: ${cause.message}`,
                  cause,
                }),
            ),
          );
          if (result.exitCode !== 0) {
            const detail = result.stderr.trim() || result.stdout.trim() || `exit code ${String(result.exitCode)}`;
            return yield* new WorkspaceError({
              code: 'git_failed',
              message: `${errorMessage}: ${detail}`,
            });
          }
          return result;
        });

      const verifyAuthorizedDirectory = Effect.fn('WorkspaceManager.verifyAuthorizedDirectory')(function* (
        requestedPath: string,
      ): Effect.fn.Return<VerifiedDirectory, WorkspaceError> {
        if (requestedPath.trim().length === 0) {
          return yield* new WorkspaceError({
            code: 'directory_not_found',
            message: 'Requested directory path is empty',
          });
        }

        const pathStat = yield* Effect.tryPromise({
          try: () => stat(requestedPath),
          catch: (cause) => {
            const code = getErrnoCode(cause);
            if (code === 'ENOENT' || code === 'ENOTDIR') {
              return new WorkspaceError({
                code: 'directory_not_found',
                message: `Directory "${requestedPath}" does not exist`,
                cause,
              });
            }
            return new WorkspaceError({
              code: 'io_failed',
              message: `Failed to stat directory "${requestedPath}"`,
              cause,
            });
          },
        });

        if (!pathStat.isDirectory()) {
          return yield* new WorkspaceError({
            code: 'not_a_directory',
            message: `Path "${requestedPath}" is not a directory`,
          });
        }

        const resolvedPath = yield* Effect.tryPromise({
          try: () => canonicalizePath(requestedPath),
          catch: (cause) =>
            new WorkspaceError({
              code: 'io_failed',
              message: `Failed to resolve realpath for "${requestedPath}"`,
              cause,
            }),
        });

        const authorized = canonicalRoots.some((root) => isPathWithinRoot(resolvedPath, root));
        if (!authorized) {
          return yield* new WorkspaceError({
            code: 'unauthorized_directory',
            message: `Directory "${resolvedPath}" is outside all authorized roots`,
          });
        }

        const probeResult = yield* runGit(resolvedPath, ['rev-parse', '--is-inside-work-tree', '--show-toplevel']).pipe(
          Effect.mapError(
            (cause) =>
              new WorkspaceError({
                code: 'git_failed',
                message: `Failed to probe Git status for "${resolvedPath}": ${cause.message}`,
                cause,
              }),
          ),
        );

        const probeLines = probeResult.stdout.replace(/\r\n/g, '\n').split('\n');
        if (probeResult.exitCode !== 0 || probeLines[0]?.trim() !== 'true') {
          return {
            resolvedPath,
            isGit: false,
          };
        }

        const rawGitRoot = probeLines[1]?.trim() ?? '';
        if (rawGitRoot.length === 0) {
          return yield* new WorkspaceError({
            code: 'git_failed',
            message: `Failed to determine Git repository root for "${resolvedPath}"`,
          });
        }

        const gitRoot = yield* Effect.tryPromise({
          try: () => canonicalizePath(rawGitRoot),
          catch: (cause) =>
            new WorkspaceError({
              code: 'git_failed',
              message: `Failed to resolve Git repository root "${rawGitRoot}"`,
              cause,
            }),
        });

        // Never allow Git discovery to escape into an unauthorized ancestor repository
        // above authorizedRoots (for example, a plain project inside an outer repo).
        const gitRootAuthorized = canonicalRoots.some((root) => isPathWithinRoot(gitRoot, root));
        if (!gitRootAuthorized) {
          return {
            resolvedPath,
            isGit: false,
          };
        }

        const headResult = yield* runGit(resolvedPath, ['rev-parse', '--verify', 'HEAD']).pipe(
          Effect.mapError(
            (cause) =>
              new WorkspaceError({
                code: 'git_failed',
                message: `Failed to probe HEAD commit for "${resolvedPath}": ${cause.message}`,
                cause,
              }),
          ),
        );

        const headCommit = headResult.exitCode === 0 ? headResult.stdout.trim() : undefined;

        return {
          resolvedPath,
          isGit: true,
          gitRoot,
          ...(headCommit !== undefined && headCommit.length > 0 ? { headCommit } : {}),
        };
      });

      const verifyThreadWorkspace = Effect.fn('WorkspaceManager.verifyThreadWorkspace')(function* (
        binding: ThreadWorkspaceBinding,
      ): Effect.fn.Return<VerifiedThreadWorkspace, WorkspaceError> {
        const verifiedProject = yield* verifyAuthorizedDirectory(binding.projectResolvedPath);
        if (!isSamePath(verifiedProject.resolvedPath, binding.projectResolvedPath)) {
          return yield* new WorkspaceError({
            code: 'workspace_corrupted',
            message: `Project directory "${binding.projectResolvedPath}" was redirected to "${verifiedProject.resolvedPath}"`,
          });
        }

        const cwdLstat = yield* Effect.tryPromise({
          try: () => lstat(binding.cwd),
          catch: (cause) => {
            if (getErrnoCode(cause) === 'ENOENT') {
              return new WorkspaceError({
                code: 'workspace_missing',
                message: `Recorded workspace directory "${binding.cwd}" is missing`,
                cause,
              });
            }
            return new WorkspaceError({
              code: 'io_failed',
              message: `Failed to inspect workspace directory "${binding.cwd}"`,
              cause,
            });
          },
        });

        if (cwdLstat.isSymbolicLink()) {
          return yield* new WorkspaceError({
            code: 'workspace_corrupted',
            message: `Workspace directory "${binding.cwd}" was replaced by a symbolic link`,
          });
        }

        if (!cwdLstat.isDirectory()) {
          return yield* new WorkspaceError({
            code: 'workspace_corrupted',
            message: `Workspace path "${binding.cwd}" is not a directory`,
          });
        }

        const resolvedCwd = yield* Effect.tryPromise({
          try: () => canonicalizePath(binding.cwd),
          catch: (cause) =>
            new WorkspaceError({
              code: 'workspace_corrupted',
              message: `Failed to resolve canonical path for workspace "${binding.cwd}"`,
              cause,
            }),
        });

        if (!isSamePath(resolvedCwd, binding.cwd)) {
          return yield* new WorkspaceError({
            code: 'workspace_corrupted',
            message: `Workspace directory "${binding.cwd}" was redirected to "${resolvedCwd}"`,
          });
        }

        if (!isPathWithinRoot(resolvedCwd, storageRoot)) {
          return yield* new WorkspaceError({
            code: 'workspace_corrupted',
            message: `Workspace directory "${resolvedCwd}" is outside managed workspace storage "${storageRoot}"`,
          });
        }

        if (binding.kind === 'git_worktree') {
          if (!verifiedProject.isGit) {
            return yield* new WorkspaceError({
              code: 'workspace_corrupted',
              message: `Project directory "${verifiedProject.resolvedPath}" is no longer a valid Git repository`,
            });
          }

          const worktreeProbe = yield* runGit(resolvedCwd, [
            'rev-parse',
            '--is-inside-work-tree',
            '--show-prefix',
            '--path-format=absolute',
            '--git-common-dir',
          ]).pipe(
            Effect.mapError(
              (cause) =>
                new WorkspaceError({
                  code: 'workspace_corrupted',
                  message: `Failed to verify Git worktree "${resolvedCwd}": ${cause.message}`,
                  cause,
                }),
            ),
          );
          if (worktreeProbe.exitCode !== 0) {
            return yield* new WorkspaceError({
              code: 'workspace_corrupted',
              message: `Workspace directory "${resolvedCwd}" is no longer a valid Git worktree`,
            });
          }
          const worktreeLines = worktreeProbe.stdout.replace(/\r\n/g, '\n').split('\n');
          if (worktreeLines[0]?.trim() !== 'true') {
            return yield* new WorkspaceError({
              code: 'workspace_corrupted',
              message: `Workspace directory "${resolvedCwd}" is no longer a valid Git worktree`,
            });
          }
          if ((worktreeLines[1]?.trim() ?? '') !== '') {
            return yield* new WorkspaceError({
              code: 'workspace_corrupted',
              message: `Workspace directory "${resolvedCwd}" is not a Git worktree root`,
            });
          }
          const worktreeCommonPath = worktreeLines[2]?.trim() ?? '';
          if (worktreeCommonPath.length === 0) {
            return yield* new WorkspaceError({
              code: 'workspace_corrupted',
              message: `Workspace directory "${resolvedCwd}" has a corrupted Git worktree metadata link`,
            });
          }

          const projectCommonRaw = yield* runGit(verifiedProject.resolvedPath, [
            'rev-parse',
            '--path-format=absolute',
            '--git-common-dir',
          ]).pipe(
            Effect.mapError(
              (cause) =>
                new WorkspaceError({
                  code: 'workspace_corrupted',
                  message: `Failed to query Git common directory for project "${verifiedProject.resolvedPath}": ${cause.message}`,
                  cause,
                }),
            ),
          );
          if (projectCommonRaw.exitCode !== 0) {
            return yield* new WorkspaceError({
              code: 'workspace_corrupted',
              message: `Project directory "${verifiedProject.resolvedPath}" is not a readable Git repository`,
            });
          }

          const [worktreeCommonDir, projectCommonDir] = yield* Effect.tryPromise({
            try: () =>
              Promise.all([canonicalizePath(worktreeCommonPath), canonicalizePath(projectCommonRaw.stdout.trim())]),
            catch: (cause) =>
              new WorkspaceError({
                code: 'workspace_corrupted',
                message: `Failed to resolve Git common directories for "${resolvedCwd}"`,
                cause,
              }),
          });

          if (!isSamePath(worktreeCommonDir, projectCommonDir)) {
            return yield* new WorkspaceError({
              code: 'workspace_corrupted',
              message: `Workspace worktree "${resolvedCwd}" belongs to a different Git repository`,
            });
          }

          if (binding.baseCommit !== undefined) {
            const commitCheck = yield* runGit(resolvedCwd, ['cat-file', '-e', `${binding.baseCommit}^{commit}`]).pipe(
              Effect.mapError(
                (cause) =>
                  new WorkspaceError({
                    code: 'workspace_corrupted',
                    message: `Failed to verify base commit "${binding.baseCommit}": ${cause.message}`,
                    cause,
                  }),
              ),
            );
            if (commitCheck.exitCode !== 0) {
              return yield* new WorkspaceError({
                code: 'workspace_corrupted',
                message: `Recorded base commit "${binding.baseCommit}" is missing from worktree "${resolvedCwd}"`,
              });
            }
          }
        }

        return {
          kind: binding.kind,
          cwd: resolvedCwd,
          ...(binding.baseCommit !== undefined ? { baseCommit: binding.baseCommit } : {}),
          projectResolvedPath: verifiedProject.resolvedPath,
        };
      });

      const prepareThreadWorkspace = Effect.fn('WorkspaceManager.prepareThreadWorkspace')(function* (
        input: PrepareThreadWorkspaceInput,
      ): Effect.fn.Return<PreparedThreadWorkspace, WorkspaceError> {
        const safeThreadId = yield* validateSafeSegment(input.threadId, 'threadId');
        const threadRoot = join(storageRoot, 'threads', safeThreadId);

        if (input.existing !== undefined) {
          const verified = yield* verifyThreadWorkspace(input.existing);
          return {
            kind: verified.kind,
            cwd: verified.cwd,
            ...(verified.baseCommit !== undefined ? { baseCommit: verified.baseCommit } : {}),
          };
        }

        const verifiedProject = yield* verifyAuthorizedDirectory(input.projectResolvedPath);
        const safeThreadDir = yield* Effect.tryPromise({
          try: () => ensureSafeSubdirectory(storageRoot, threadRoot),
          catch: (cause) =>
            cause instanceof WorkspaceError
              ? cause
              : new WorkspaceError({
                  code: 'io_failed',
                  message: `Failed to prepare thread storage directory "${threadRoot}"`,
                  cause,
                }),
        });

        if (input.isGit) {
          if (!verifiedProject.isGit) {
            return yield* new WorkspaceError({
              code: 'git_failed',
              message: `Project directory "${verifiedProject.resolvedPath}" is not a Git repository`,
            });
          }
          if (verifiedProject.headCommit === undefined) {
            return yield* new WorkspaceError({
              code: 'git_failed',
              message: `Git repository "${verifiedProject.resolvedPath}" has no commits yet; an initial commit is required to create a worktree`,
            });
          }

          const worktreePath = join(safeThreadDir, 'worktree');
          const alreadyExists = yield* Effect.tryPromise({
            try: async () => {
              try {
                await lstat(worktreePath);
                return true;
              } catch (cause) {
                if (getErrnoCode(cause) === 'ENOENT') {
                  return false;
                }
                throw cause;
              }
            },
            catch: (cause) =>
              new WorkspaceError({
                code: 'io_failed',
                message: `Failed to check target worktree path "${worktreePath}"`,
                cause,
              }),
          });

          if (alreadyExists) {
            return yield* new WorkspaceError({
              code: 'workspace_corrupted',
              message: `Worktree path "${worktreePath}" already exists without an existing workspace binding`,
            });
          }

          yield* runGitOrFail(
            verifiedProject.resolvedPath,
            ['worktree', 'add', '--detach', worktreePath, verifiedProject.headCommit],
            `Failed to create Git worktree at "${worktreePath}"`,
          );

          const resolvedWorktree = yield* Effect.tryPromise({
            try: () => canonicalizePath(worktreePath),
            catch: (cause) =>
              new WorkspaceError({
                code: 'io_failed',
                message: `Failed to resolve created worktree path "${worktreePath}"`,
                cause,
              }),
          });

          return {
            kind: 'git_worktree',
            cwd: resolvedWorktree,
            baseCommit: verifiedProject.headCommit,
          };
        }

        const plainWorkspacePath = join(safeThreadDir, 'workspace');
        const plainExists = yield* Effect.tryPromise({
          try: async () => {
            try {
              await lstat(plainWorkspacePath);
              return true;
            } catch (cause) {
              if (getErrnoCode(cause) === 'ENOENT') {
                return false;
              }
              throw cause;
            }
          },
          catch: (cause) =>
            new WorkspaceError({
              code: 'io_failed',
              message: `Failed to check target workspace path "${plainWorkspacePath}"`,
              cause,
            }),
        });

        if (plainExists) {
          return yield* new WorkspaceError({
            code: 'workspace_corrupted',
            message: `Workspace path "${plainWorkspacePath}" already exists without an existing workspace binding`,
          });
        }

        yield* Effect.tryPromise({
          try: () => mkdir(plainWorkspacePath, { mode: 0o700 }),
          catch: (cause) =>
            new WorkspaceError({
              code: 'io_failed',
              message: `Failed to create plain thread workspace directory "${plainWorkspacePath}"`,
              cause,
            }),
        });

        const resolvedPlainWorkspace = yield* Effect.tryPromise({
          try: () => canonicalizePath(plainWorkspacePath),
          catch: (cause) =>
            new WorkspaceError({
              code: 'io_failed',
              message: `Failed to resolve created workspace directory "${plainWorkspacePath}"`,
              cause,
            }),
        });

        return {
          kind: 'directory',
          cwd: resolvedPlainWorkspace,
        };
      });

      const withRouterWorkspace = Effect.fn('WorkspaceManager.withRouterWorkspace')(function* (
        runId: string,
      ): Effect.fn.Return<string, WorkspaceError, Scope.Scope> {
        const safeRunId = yield* validateSafeSegment(runId, 'runId');
        const routerDirPath = join(storageRoot, 'router', safeRunId);

        return yield* Effect.acquireRelease(
          Effect.tryPromise({
            try: () => ensureSafeSubdirectory(storageRoot, routerDirPath),
            catch: (cause) =>
              cause instanceof WorkspaceError
                ? cause
                : new WorkspaceError({
                    code: 'io_failed',
                    message: `Failed to create router workspace directory "${routerDirPath}"`,
                    cause,
                  }),
          }),
          (createdDir) =>
            Effect.tryPromise({
              try: () => rm(createdDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }),
              catch: () => undefined,
            }).pipe(Effect.ignore),
        );
      });

      return WorkspaceManager.of({
        authorizedRoots: canonicalRoots,
        workspaceStorageRoot: storageRoot,
        verifyAuthorizedDirectory,
        prepareThreadWorkspace,
        verifyThreadWorkspace,
        withRouterWorkspace,
      });
    }),
  );

  static readonly makeLayer = (
    config: WorkspaceManagerConfigOptions,
  ): Layer.Layer<WorkspaceManager, WorkspaceError, ProcessSupervisor> =>
    WorkspaceManager.layer.pipe(Layer.provide(Layer.succeed(WorkspaceManagerConfig, config)));
}
