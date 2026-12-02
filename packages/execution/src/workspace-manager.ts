import { randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readdir, realpath, rm, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { DeliveryFileEntry, DeliverySnapshot, WorkspaceKind } from '@amadeus/contract';
import { Context, DateTime, Effect, Layer, Schema, Scope } from 'effect';
import { ProcessSupervisor } from './process-supervisor.ts';
import type { CollectedProcessResult, ProcessSupervisorError } from './process-supervisor.ts';
import { trimTrailingIncompleteUtf8 } from './utf8.ts';

export const DEFAULT_MAX_DELIVERY_BYTES = 2 * 1024 * 1024;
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
  readonly deliveryDir: string;
}

export interface VerifiedThreadWorkspace {
  readonly kind: WorkspaceKind;
  readonly cwd: string;
  readonly baseCommit?: string | undefined;
  readonly projectResolvedPath: string;
}

export interface CollectDeliverySnapshotInput {
  readonly kind: WorkspaceKind;
  readonly cwd: string;
  readonly baseCommit?: string | undefined;
  readonly deliveryDir?: string | undefined;
  readonly maxBytes?: number | undefined;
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

function toPosixRelativePath(rootPath: string, targetPath: string): string {
  const rel = relative(rootPath, targetPath);
  return sep === '/' ? rel : rel.split(sep).join('/');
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

const utf8FatalDecoder = new TextDecoder('utf-8', { fatal: true });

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

interface DiscoveredDeliveryItem {
  readonly relPath: string;
  readonly fullPath: string;
  readonly kind: 'file' | 'symlink' | 'other';
}

async function walkDeliveryDirectory(
  rootRealPath: string,
  currentDir: string,
  items: Array<DiscoveredDeliveryItem>,
  diagnostics: Array<string>,
): Promise<void> {
  const entries = await readdir(currentDir, { withFileTypes: true });
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  for (const entry of entries) {
    const fullPath = join(currentDir, entry.name);
    const relPath = toPosixRelativePath(rootRealPath, fullPath);

    if (entry.isSymbolicLink()) {
      items.push({ relPath, fullPath, kind: 'symlink' });
      continue;
    }

    if (entry.isDirectory()) {
      try {
        const realSubdir = await canonicalizePath(fullPath);
        if (!isPathWithinRoot(realSubdir, rootRealPath)) {
          diagnostics.push(`${relPath}: directory escapes delivery directory`);
          continue;
        }
        await walkDeliveryDirectory(rootRealPath, fullPath, items, diagnostics);
      } catch (cause) {
        diagnostics.push(`${relPath}: failed to traverse directory (${String(cause)})`);
      }
      continue;
    }

    if (entry.isFile()) {
      items.push({ relPath, fullPath, kind: 'file' });
      continue;
    }

    items.push({ relPath, fullPath, kind: 'other' });
  }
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
    readonly prepareRunDeliveryDir: (threadId: string, runId: string) => Effect.Effect<string, WorkspaceError>;
    readonly withRouterWorkspace: (runId: string) => Effect.Effect<string, WorkspaceError, Scope.Scope>;
    readonly collectDeliverySnapshot: (
      input: CollectDeliverySnapshotInput,
    ) => Effect.Effect<DeliverySnapshot, WorkspaceError>;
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
          return canonicalizePath(config.workspaceStorageRoot);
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
        const deliveryPath = join(threadRoot, 'deliveries');

        if (input.existing !== undefined) {
          const verified = yield* verifyThreadWorkspace(input.existing);
          const deliveryDir = yield* Effect.tryPromise({
            try: () => ensureSafeSubdirectory(storageRoot, deliveryPath),
            catch: (cause) =>
              cause instanceof WorkspaceError
                ? cause
                : new WorkspaceError({
                    code: 'io_failed',
                    message: `Failed to ensure delivery directory "${deliveryPath}"`,
                    cause,
                  }),
          });
          return {
            kind: verified.kind,
            cwd: verified.cwd,
            ...(verified.baseCommit !== undefined ? { baseCommit: verified.baseCommit } : {}),
            deliveryDir,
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
        const deliveryDir = yield* Effect.tryPromise({
          try: () => ensureSafeSubdirectory(storageRoot, deliveryPath),
          catch: (cause) =>
            cause instanceof WorkspaceError
              ? cause
              : new WorkspaceError({
                  code: 'io_failed',
                  message: `Failed to prepare delivery directory "${deliveryPath}"`,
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
            deliveryDir,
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
          deliveryDir,
        };
      });

      const prepareRunDeliveryDir = Effect.fn('WorkspaceManager.prepareRunDeliveryDir')(function* (
        threadId: string,
        runId: string,
      ): Effect.fn.Return<string, WorkspaceError> {
        const safeThreadId = yield* validateSafeSegment(threadId, 'threadId');
        const safeRunId = yield* validateSafeSegment(runId, 'runId');
        const target = join(storageRoot, 'threads', safeThreadId, 'deliveries', safeRunId);
        return yield* Effect.tryPromise({
          try: () => ensureSafeSubdirectory(storageRoot, target),
          catch: (cause) =>
            cause instanceof WorkspaceError
              ? cause
              : new WorkspaceError({
                  code: 'io_failed',
                  message: `Failed to prepare run delivery directory "${target}"`,
                  cause,
                }),
        });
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

      const collectGitDiffWithTempIndex = Effect.fn('WorkspaceManager.collectGitDiffWithTempIndex')(function* (
        cwd: string,
        baseCommit: string,
        remainingBytes: number,
      ): Effect.fn.Return<{ readonly diff: string; readonly truncated: boolean }, WorkspaceError> {
        const tmpRoot = yield* Effect.tryPromise({
          try: () => ensureSafeSubdirectory(storageRoot, join(storageRoot, 'tmp')),
          catch: (cause) =>
            cause instanceof WorkspaceError
              ? cause
              : new WorkspaceError({
                  code: 'io_failed',
                  message: 'Failed to prepare temporary directory for Git index snapshot',
                  cause,
                }),
        });

        return yield* Effect.acquireUseRelease(
          Effect.sync(() => join(tmpRoot, `git-index-${randomUUID()}`)),
          (indexPath) =>
            Effect.gen(function* () {
              const gitEnv = { GIT_INDEX_FILE: indexPath };

              yield* runGitOrFail(cwd, ['read-tree', 'HEAD'], 'Failed to populate temporary Git index from HEAD', {
                env: gitEnv,
              });

              const lsFiles = yield* runGitOrFail(
                cwd,
                ['ls-files', '--cached', '--others', '--exclude-standard', '-z'],
                'Failed to enumerate files for Git delivery diff',
                { env: gitEnv },
              );

              if (lsFiles.stdout.length > 0) {
                yield* runGitOrFail(
                  cwd,
                  ['--literal-pathspecs', 'add', '--all', '--pathspec-from-file=-', '--pathspec-file-nul'],
                  'Failed to stage working tree snapshot into temporary Git index',
                  { env: gitEnv, input: lsFiles.stdout },
                );
              }

              const probeLimit = Math.max(1, remainingBytes);
              const diffResult = yield* runGitOrFail(
                cwd,
                ['diff', '--cached', '--no-ext-diff', '--no-textconv', baseCommit, '--'],
                `Failed to compute Git diff against base commit "${baseCommit}"`,
                {
                  env: gitEnv,
                  maxBytes: probeLimit,
                  truncateOutput: true,
                },
              );

              if (remainingBytes === 0) {
                const hasDiff = diffResult.stdout.length > 0 || diffResult.stdoutTruncated;
                return { diff: '', truncated: hasDiff };
              }

              return {
                diff: diffResult.stdout,
                truncated: diffResult.stdoutTruncated,
              };
            }),
          (indexPath) =>
            Effect.tryPromise({
              try: async () => {
                await Promise.allSettled([
                  rm(indexPath, { force: true, maxRetries: 5, retryDelay: 25 }),
                  rm(`${indexPath}.lock`, { force: true, maxRetries: 5, retryDelay: 25 }),
                ]);
              },
              catch: () => undefined,
            }).pipe(Effect.ignore),
        );
      });

      const collectDeliverySnapshot = Effect.fn('WorkspaceManager.collectDeliverySnapshot')(function* (
        input: CollectDeliverySnapshotInput,
      ): Effect.fn.Return<DeliverySnapshot, WorkspaceError> {
        const maxBytes = Math.max(0, Math.floor(input.maxBytes ?? DEFAULT_MAX_DELIVERY_BYTES));
        let remainingBytes = maxBytes;
        let totalBytes = 0;
        let anyTruncated = false;
        const files: Array<DeliveryFileEntry> = [];
        const diagnostics: Array<string> = [];

        // 1. Collect files from deliveryDir (if provided and present).
        if (input.deliveryDir !== undefined) {
          const deliveryDirCheck = yield* Effect.tryPromise({
            try: async (): Promise<
              { readonly exists: false } | { readonly exists: true; readonly realPath: string }
            > => {
              try {
                const lst = await lstat(input.deliveryDir!);
                if (lst.isSymbolicLink()) {
                  throw new WorkspaceError({
                    code: 'workspace_corrupted',
                    message: `Delivery directory "${input.deliveryDir!}" is a symbolic link`,
                  });
                }
                if (!lst.isDirectory()) {
                  throw new WorkspaceError({
                    code: 'not_a_directory',
                    message: `Delivery path "${input.deliveryDir!}" is not a directory`,
                  });
                }
                const realPath = await canonicalizePath(input.deliveryDir!);
                if (!isSamePath(realPath, input.deliveryDir!)) {
                  throw new WorkspaceError({
                    code: 'workspace_corrupted',
                    message: `Delivery directory "${input.deliveryDir!}" was redirected to "${realPath}"`,
                  });
                }
                return { exists: true, realPath };
              } catch (cause) {
                if (getErrnoCode(cause) === 'ENOENT') {
                  return { exists: false };
                }
                throw cause;
              }
            },
            catch: (cause) =>
              cause instanceof WorkspaceError
                ? cause
                : new WorkspaceError({
                    code: 'io_failed',
                    message: `Failed to inspect delivery directory "${input.deliveryDir!}"`,
                    cause,
                  }),
          });

          if (deliveryDirCheck.exists) {
            const rootRealPath = deliveryDirCheck.realPath;
            const discovered: Array<DiscoveredDeliveryItem> = [];

            yield* Effect.tryPromise({
              try: () => walkDeliveryDirectory(rootRealPath, rootRealPath, discovered, diagnostics),
              catch: (cause) =>
                new WorkspaceError({
                  code: 'io_failed',
                  message: `Failed to enumerate delivery directory "${rootRealPath}"`,
                  cause,
                }),
            });

            discovered.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));

            for (const item of discovered) {
              if (item.kind === 'other') {
                const reason = 'Not a regular file';
                files.push({ path: item.relPath, sizeBytes: 0, missingReason: reason });
                diagnostics.push(`${item.relPath}: ${reason}`);
                continue;
              }

              if (item.kind === 'symlink') {
                const symlinkResolution = yield* Effect.tryPromise({
                  try: async (): Promise<
                    { readonly ok: true; readonly targetPath: string } | { readonly ok: false; readonly reason: string }
                  > => {
                    let targetPath: string;
                    try {
                      targetPath = await canonicalizePath(item.fullPath);
                    } catch {
                      return { ok: false, reason: 'Symlink target cannot be resolved or escapes delivery directory' };
                    }
                    if (!isPathWithinRoot(targetPath, rootRealPath)) {
                      return { ok: false, reason: 'Symlink escapes delivery directory' };
                    }
                    const targetStat = await stat(targetPath);
                    if (!targetStat.isFile()) {
                      return { ok: false, reason: 'Symlink does not point to a regular file' };
                    }
                    return { ok: true, targetPath };
                  },
                  catch: (cause) => cause,
                }).pipe(
                  Effect.catch((cause) =>
                    Effect.succeed({
                      ok: false as const,
                      reason: `Failed to validate symlink (${String(cause)})`,
                    }),
                  ),
                );

                if (!symlinkResolution.ok) {
                  files.push({
                    path: item.relPath,
                    sizeBytes: 0,
                    missingReason: symlinkResolution.reason,
                  });
                  diagnostics.push(`${item.relPath}: ${symlinkResolution.reason}`);
                  continue;
                }
              }

              const readOutcome = yield* Effect.tryPromise({
                try: async (): Promise<
                  | {
                      readonly ok: true;
                      readonly entry: DeliveryFileEntry;
                      readonly bytesUsed: number;
                      readonly truncated: boolean;
                    }
                  | {
                      readonly ok: false;
                      readonly entry: DeliveryFileEntry;
                      readonly diagnostic: string;
                      readonly truncated: boolean;
                    }
                > => {
                  const realFile = await canonicalizePath(item.fullPath);
                  if (!isPathWithinRoot(realFile, rootRealPath)) {
                    const reason = 'File path escapes delivery directory';
                    return {
                      ok: false,
                      entry: { path: item.relPath, sizeBytes: 0, missingReason: reason },
                      diagnostic: `${item.relPath}: ${reason}`,
                      truncated: false,
                    };
                  }

                  const handle = await open(realFile, 'r');
                  try {
                    const fileStat = await handle.stat();
                    if (!fileStat.isFile()) {
                      const reason = 'Not a regular file';
                      return {
                        ok: false,
                        entry: { path: item.relPath, sizeBytes: 0, missingReason: reason },
                        diagnostic: `${item.relPath}: ${reason}`,
                        truncated: false,
                      };
                    }

                    const sizeBytes = fileStat.size;
                    if (sizeBytes === 0) {
                      return {
                        ok: true,
                        entry: { path: item.relPath, sizeBytes: 0, content: '' },
                        bytesUsed: 0,
                        truncated: false,
                      };
                    }

                    if (remainingBytes === 0) {
                      const reason = 'Skipped: delivery byte budget exhausted';
                      return {
                        ok: false,
                        entry: { path: item.relPath, sizeBytes, truncated: true, missingReason: reason },
                        diagnostic: `${item.relPath}: ${reason}`,
                        truncated: true,
                      };
                    }

                    const bytesToRead = Math.min(sizeBytes, remainingBytes);
                    const fileTruncated = sizeBytes > remainingBytes;
                    const buffer = Buffer.allocUnsafe(bytesToRead);
                    let offset = 0;
                    while (offset < bytesToRead) {
                      const { bytesRead } = await handle.read(buffer, offset, bytesToRead - offset, offset);
                      if (bytesRead === 0) {
                        break;
                      }
                      offset += bytesRead;
                    }

                    const actualSlice = buffer.subarray(0, offset);
                    const safeSlice = fileTruncated ? trimTrailingIncompleteUtf8(actualSlice) : actualSlice;

                    if (safeSlice.includes(0)) {
                      const reason = 'File content appears to be binary (contains NUL byte)';
                      return {
                        ok: false,
                        entry: { path: item.relPath, sizeBytes, missingReason: reason },
                        diagnostic: `${item.relPath}: ${reason}`,
                        truncated: false,
                      };
                    }

                    let content: string;
                    try {
                      content = utf8FatalDecoder.decode(safeSlice);
                    } catch {
                      const reason = 'File content is not valid UTF-8 text';
                      return {
                        ok: false,
                        entry: { path: item.relPath, sizeBytes, missingReason: reason },
                        diagnostic: `${item.relPath}: ${reason}`,
                        truncated: false,
                      };
                    }

                    const bytesUsed = Buffer.byteLength(content, 'utf8');
                    return {
                      ok: true,
                      entry: {
                        path: item.relPath,
                        sizeBytes,
                        content,
                        ...(fileTruncated ? { truncated: true } : {}),
                      },
                      bytesUsed,
                      truncated: fileTruncated,
                    };
                  } finally {
                    await handle.close();
                  }
                },
                catch: (cause) => cause,
              }).pipe(
                Effect.catch((cause) => {
                  const reason = `Failed to read file: ${cause instanceof Error ? cause.message : String(cause)}`;
                  return Effect.succeed({
                    ok: false as const,
                    entry: { path: item.relPath, sizeBytes: 0, missingReason: reason },
                    diagnostic: `${item.relPath}: ${reason}`,
                    truncated: false,
                  });
                }),
              );

              files.push(readOutcome.entry);
              if (readOutcome.truncated) {
                anyTruncated = true;
              }
              if (readOutcome.ok) {
                remainingBytes -= readOutcome.bytesUsed;
                totalBytes += readOutcome.bytesUsed;
              } else {
                diagnostics.push(readOutcome.diagnostic);
              }
            }
          }
        }

        // 2. Collect cumulative Git diff relative to baseCommit for git_worktree workspaces.
        let gitDiff: string | undefined;
        let gitDiffTruncated = false;

        if (input.kind === 'git_worktree' && input.baseCommit !== undefined) {
          const diffOutcome = yield* collectGitDiffWithTempIndex(input.cwd, input.baseCommit, remainingBytes).pipe(
            Effect.map((result) => ({ ok: true as const, result })),
            Effect.catch((error) => Effect.succeed({ ok: false as const, error })),
          );

          if (diffOutcome.ok) {
            const diffBytes = Buffer.byteLength(diffOutcome.result.diff, 'utf8');
            remainingBytes -= diffBytes;
            totalBytes += diffBytes;
            gitDiff = diffOutcome.result.diff;
            if (diffOutcome.result.truncated) {
              gitDiffTruncated = true;
              anyTruncated = true;
            }
          } else {
            diagnostics.push(`git diff: ${diffOutcome.error.message}`);
          }
        }

        const capturedAt = DateTime.formatIso(yield* DateTime.now);
        return {
          workspaceKind: input.kind,
          ...(input.baseCommit !== undefined ? { baseCommit: input.baseCommit } : {}),
          ...(gitDiff !== undefined ? { gitDiff } : {}),
          ...(gitDiffTruncated ? { gitDiffTruncated: true } : {}),
          files,
          totalBytes,
          truncated: anyTruncated,
          ...(diagnostics.length > 0 ? { incompleteReason: diagnostics.join('\n') } : {}),
          capturedAt,
        };
      });

      return WorkspaceManager.of({
        authorizedRoots: canonicalRoots,
        workspaceStorageRoot: storageRoot,
        verifyAuthorizedDirectory,
        prepareThreadWorkspace,
        verifyThreadWorkspace,
        prepareRunDeliveryDir,
        withRouterWorkspace,
        collectDeliverySnapshot,
      });
    }),
  );

  static readonly makeLayer = (
    config: WorkspaceManagerConfigOptions,
  ): Layer.Layer<WorkspaceManager, WorkspaceError, ProcessSupervisor> =>
    WorkspaceManager.layer.pipe(Layer.provide(Layer.succeed(WorkspaceManagerConfig, config)));
}
