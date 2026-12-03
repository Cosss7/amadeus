import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AmadeusApi, type ThreadDetail } from '@amadeus/contract';
import { offlineEnvironment } from '@amadeus/server';
import { Effect } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { HttpApiClient } from 'effect/http-api';

const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const CLI_ENTRY = fileURLToPath(new URL('./main.ts', import.meta.url));

const GIT_ENV_STRIP = new Set([
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_PREFIX',
]);

function sanitizedGitEnv(baseEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) {
      continue;
    }
    if (GIT_ENV_STRIP.has(key.toUpperCase())) {
      continue;
    }
    env[key] = value;
  }
  env['GIT_TERMINAL_PROMPT'] = '0';
  return env;
}

function runGit(cwd: string, args: readonly string[], env: NodeJS.ProcessEnv): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    execFile(
      'git',
      ['-c', 'core.longpaths=true', '-C', cwd, ...args],
      { env: sanitizedGitEnv(env), windowsHide: true, timeout: 30_000 },
      (error, stdout, stderr) => {
        if (error) {
          reject(new Error(`git ${args.join(' ')} failed: ${stderr.trim() || stdout.trim() || error.message}`));
          return;
        }
        resolvePromise();
      },
    );
  });
}

function allocateFreeLoopbackPort(): Promise<number> {
  return new Promise((resolvePromise, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (addr === null || typeof addr === 'string') {
        server.close(() => reject(new Error('Failed to allocate an ephemeral loopback port')));
        return;
      }
      const { port } = addr;
      server.close((err) => {
        if (err) {
          reject(err);
        } else {
          resolvePromise(port);
        }
      });
    });
  });
}

function runCliSubcommand(
  args: readonly string[],
  options: { readonly cwd: string; readonly env: NodeJS.ProcessEnv },
): Promise<{ readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [CLI_ENTRY, ...args], {
      cwd: options.cwd,
      env: options.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const out: Array<string> = [];
    const err: Array<string> = [];
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => out.push(chunk));
    child.stderr?.on('data', (chunk: string) => err.push(chunk));
    child.on('error', reject);
    child.on('close', (code, signal) => {
      const stdout = out.join('');
      const stderr = err.join('');
      if (code === 0) {
        resolvePromise({ stdout, stderr });
        return;
      }
      const detail = stderr.trim() || stdout.trim() || (signal ? `signal ${signal}` : `exit code ${code ?? 1}`);
      reject(new Error(`amadeus ${args.join(' ')} failed: ${detail}`));
    });
  });
}

async function pollUntil<A>(fn: () => Promise<A | undefined>, label: string, timeoutMs = 20_000): Promise<A> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const result = await fn();
      if (result !== undefined) {
        return result;
      }
    } catch (error) {
      lastError = error;
    }
    await new Promise<void>((r) => setTimeout(r, 50));
  }
  const suffix = lastError
    ? ` (last error: ${lastError instanceof Error ? lastError.message : String(lastError)})`
    : '';
  throw new Error(`Timed out waiting for ${label}${suffix}`);
}

export interface RunDemoOptions {
  readonly repoRoot?: string | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
}

export async function runDemo(options: RunDemoOptions = {}): Promise<number> {
  const repoRoot = resolve(options.repoRoot ?? REPO_ROOT);
  const demoId = `${Date.now()}-${randomBytes(3).toString('hex')}`;
  const demoDir = join(repoRoot, '.build', `demo-${demoId}`);
  const repoDir = join(demoDir, 'repo');
  const configPath = join(demoDir, 'config.yaml');
  const stateDir = join(demoDir, 'state');

  const baseEnv: NodeJS.ProcessEnv = {
    ...offlineEnvironment(options.env ?? process.env),
    AMADEUS_ENABLE_FAKE_DRIVER: '1',
    AMADEUS_STATE_DIR: stateDir,
  };

  await mkdir(repoDir, { recursive: true });
  await writeFile(join(repoDir, 'README.md'), '# Amadeus Offline Demo Repository\n', 'utf8');
  await runGit(repoDir, ['init'], baseEnv);
  await runGit(repoDir, ['config', 'user.name', 'Amadeus Demo'], baseEnv);
  await runGit(repoDir, ['config', 'user.email', 'demo@amadeus.local'], baseEnv);
  await runGit(repoDir, ['add', 'README.md'], baseEnv);
  await runGit(repoDir, ['commit', '-m', 'Initial demo commit'], baseEnv);

  const port = await allocateFreeLoopbackPort();
  const addr = `127.0.0.1:${port}`;
  const baseUrl = `http://${addr}`;

  await writeFile(
    configPath,
    [
      `addr: ${addr}`,
      'database: demo.db',
      'execution:',
      '  roots:',
      '    - ./repo',
      '  workspaceRoot: ./workspaces',
    ].join('\n'),
    'utf8',
  );

  console.log(`[demo] Workspace: ${demoDir}`);
  console.log(`[demo] Starting Amadeus daemon on ${baseUrl}...`);

  let upAttempted = false;
  let primaryFailed = false;
  try {
    upAttempted = true;
    const upOutput = await runCliSubcommand(['up', '--config', configPath], {
      cwd: repoRoot,
      env: baseEnv,
    });
    if (upOutput.stdout.trim().length > 0) {
      console.log(upOutput.stdout.trim());
    }

    await Effect.runPromise(
      Effect.gen(function* () {
        const client = yield* HttpApiClient.make(AmadeusApi, { baseUrl });

        const health = yield* client.system.health();
        console.log(`[demo] Health OK: version=${health.version} pid=${health.pid}`);

        // 1. Configure Christina (RouterAgent) with offline fake driver.
        const router = yield* client.directory.setRouterAgent({
          payload: { driverId: 'fake' },
        });
        console.log(`[demo] Configured RouterAgent ${router.name} with driver=${router.config?.driverId}`);

        // 2. Register a Worker with offline fake driver.
        const worker = yield* client.directory.createAgent({
          payload: { name: 'DemoWorker', driverId: 'fake' },
        });
        console.log(`[demo] Registered Worker ${worker.name} (${worker.id})`);

        // 3. Create project bound to the isolated Git repository and wait until ready.
        const project = yield* client.directory.createProject({
          payload: { name: 'Offline Demo Project', path: repoDir },
        });
        const readyDir = yield* Effect.promise(() =>
          pollUntil(async () => {
            const dir = await Effect.runPromise(client.directory.getProjectDirectory({ params: { id: project.id } }));
            if (dir.state === 'failed') {
              throw new Error(`Project directory preparation failed: ${dir.failure?.message ?? 'unknown'}`);
            }
            return dir.state === 'ready' ? dir : undefined;
          }, 'project directory ready'),
        );
        console.log(`[demo] Project directory ready: ${readyDir.resolvedPath}`);

        // 4. Create Thread mentioning registered Worker -> invites a new ThreadAgent.
        const created = yield* client.threads.createThread({
          payload: {
            clientId: `demo-thread-${demoId}`,
            title: 'Offline Demo Collaboration Thread',
            projectId: project.id,
            body: 'Hello DemoWorker, please verify our demo repository setup.',
            mention: { kind: 'registered_agent', id: worker.id },
          },
        });
        console.log(`[demo] Created Thread "${created.thread.title}" (${created.thread.id})`);

        // 5. Wait for first Worker reply and completed work.
        const afterFirstTurn = yield* Effect.promise(() =>
          pollUntil<ThreadDetail>(async () => {
            const detail = await Effect.runPromise(client.threads.getThread({ params: { id: created.thread.id } }));
            const firstPost = detail.posts[0];
            if (firstPost?.work?.state === 'failed' || firstPost?.work?.state === 'interrupted') {
              throw new Error(
                `First worker work failed: ${firstPost.work.diagnostic?.message ?? firstPost.work.state}`,
              );
            }
            const agentPosts = detail.posts.filter((p) => p.author.kind === 'agent');
            if (agentPosts.length >= 1 && firstPost?.work?.state === 'completed' && detail.threadAgents.length === 1) {
              return detail;
            }
            return undefined;
          }, 'first worker reply'),
        );

        const threadAgent = afterFirstTurn.threadAgents[0]!;
        const firstReply = afterFirstTurn.posts.find((p) => p.author.kind === 'agent')!;
        console.log(
          `[demo] Turn 1 completed by ${threadAgent.name} (session=${threadAgent.sessionId}): ${firstReply.body.slice(0, 80)}`,
        );

        // 6. Follow-up post mentioning the SAME ThreadAgent to verify session resume.
        const followUpPost = yield* client.threads.createPost({
          params: { id: created.thread.id },
          payload: {
            clientId: `demo-followup-${demoId}`,
            body: 'Great! Please confirm we resumed the same ThreadAgent session.',
            mention: { kind: 'thread_agent', id: threadAgent.id },
          },
        });

        const afterSecondTurn = yield* Effect.promise(() =>
          pollUntil<ThreadDetail>(async () => {
            const detail = await Effect.runPromise(client.threads.getThread({ params: { id: created.thread.id } }));
            const trigger = detail.posts.find((p) => p.id === followUpPost.id);
            if (trigger?.work?.state === 'failed' || trigger?.work?.state === 'interrupted') {
              throw new Error(`Follow-up work failed: ${trigger.work.diagnostic?.message ?? trigger.work.state}`);
            }
            const agentPosts = detail.posts.filter((p) => p.author.kind === 'agent');
            if (agentPosts.length >= 2 && trigger?.work?.state === 'completed') {
              return detail;
            }
            return undefined;
          }, 'second worker reply (session resume)'),
        );

        const agentPosts = afterSecondTurn.posts.filter((p) => p.author.kind === 'agent');
        const secondReply = agentPosts[agentPosts.length - 1]!;
        if (afterSecondTurn.threadAgents.length !== 1 || secondReply.author.id !== threadAgent.id) {
          throw new Error('Expected follow-up reply to reuse the same ThreadAgent and Session');
        }
        if (!secondReply.body.includes('turn 2')) {
          throw new Error(`Expected resumed fake session turn 2, got: ${secondReply.body}`);
        }
        if (afterSecondTurn.workspace?.state !== 'ready' || afterSecondTurn.workspace.kind !== 'git_worktree') {
          throw new Error(`Expected ready git_worktree workspace, got: ${JSON.stringify(afterSecondTurn.workspace)}`);
        }

        console.log(
          `[demo] Turn 2 resumed ${threadAgent.name} (session=${threadAgent.sessionId}, workspace=${afterSecondTurn.workspace.kind}): ${secondReply.body.slice(0, 80)}`,
        );
      }).pipe(Effect.provide(FetchHttpClient.layer)),
    );

    console.log('[demo] Offline demo succeeded.');
    return 0;
  } catch (error) {
    primaryFailed = true;
    throw error;
  } finally {
    if (upAttempted) {
      console.log(`[demo] Stopping Amadeus daemon on ${addr}...`);
      try {
        const downOutput = await runCliSubcommand(['down', '--addr', addr], {
          cwd: repoRoot,
          env: baseEnv,
        });
        if (downOutput.stdout.trim().length > 0) {
          console.log(downOutput.stdout.trim());
        }
      } catch (cleanupError) {
        if (primaryFailed) {
          console.error(
            `[demo] Cleanup stop also failed: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`,
          );
        } else {
          throw cleanupError;
        }
      }
    }
  }
}
