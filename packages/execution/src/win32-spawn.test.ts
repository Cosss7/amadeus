import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from '@effect/vitest';
import { Effect } from 'effect';
import { ProcessSupervisor, ProcessSupervisorError } from './process-supervisor.ts';
import { isWin32Platform } from './win32-job.ts';
import {
  buildWindowsCmdShimCommandLine,
  findWindowsExecutable,
  getWin32SpawnableExts,
  parseWindowsCmdShim,
  quoteWindowsCmdArgument,
  resolveWindowsCmdShim,
  resolveWindowsSpawn,
  WindowsCmdLineBreakError,
} from './win32-spawn.ts';

function withTempDir<A, E, R>(use: (dir: string) => Effect.Effect<A, E, R>): Effect.Effect<A, E, R> {
  return Effect.acquireUseRelease(
    Effect.sync(() => mkdtempSync(join(tmpdir(), 'amadeus-win32-spawn-test-'))),
    use,
    (dir) =>
      Effect.sync(() => {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      }),
  );
}

describe('@amadeus/execution win32-spawn', () => {
  it('filters PATHEXT to spawnable Windows extensions and preserves order', () => {
    expect(getWin32SpawnableExts({ PATHEXT: '.COM;.EXE;.BAT;.CMD;.VBS;.JS;.PS1' })).toEqual([
      '.com',
      '.exe',
      '.bat',
      '.cmd',
    ]);
    expect(getWin32SpawnableExts({ pathext: ' .CMD ; .EXE ; .PS1 ; .cmd ' })).toEqual(['.cmd', '.exe']);
    expect(getWin32SpawnableExts({ PATHEXT: '.VBS;.JS' })).toEqual(['.com', '.exe', '.bat', '.cmd']);
    expect(getWin32SpawnableExts({})).toEqual(['.com', '.exe', '.bat', '.cmd']);
  });

  it('findWindowsExecutable skips extensionless files, non-spawnable extensions, and relative PATH entries', () => {
    const files = new Set(
      [
        'C:\\repo\\codex.exe',
        'C:\\nvm\\installs\\v26\\codex',
        'C:\\nvm\\installs\\v26\\codex.ps1',
        'C:\\nvm\\installs\\v26\\codex.vbs',
        'C:\\nvm\\.nodejs\\codex.exe',
        'C:\\Program Files\\Tools\\dsh.cmd',
      ].map((p) => p.toLowerCase()),
    );
    const isFile = (filePath: string) => files.has(filePath.toLowerCase());

    // Relative '.' entry and extensionless / .ps1 files in earlier dir must be ignored.
    expect(
      findWindowsExecutable(
        'codex',
        {
          Path: '.;.\\bin;C:\\nvm\\installs\\v26;"C:\\nvm\\.nodejs"',
          PATHEXT: '.COM;.EXE;.BAT;.CMD;.VBS;.JS;.PS1',
        },
        { isFile },
      ),
    ).toBe('C:\\nvm\\.nodejs\\codex.exe');

    // Extensionless file alone is never considered executable on Windows.
    expect(findWindowsExecutable('codex', { PATH: 'C:\\nvm\\installs\\v26' }, { isFile })).toBeUndefined();

    // Quoted PATH entry with .cmd works.
    expect(findWindowsExecutable('dsh', { PATH: '"C:\\Program Files\\Tools"' }, { isFile })).toBe(
      'C:\\Program Files\\Tools\\dsh.cmd',
    );

    // Explicit path with separator rejects extensionless and .ps1, accepts spawnable sibling.
    expect(findWindowsExecutable('C:\\nvm\\installs\\v26\\codex', {}, { isFile })).toBeUndefined();
    expect(findWindowsExecutable('C:\\nvm\\installs\\v26\\codex.ps1', {}, { isFile })).toBeUndefined();
    expect(findWindowsExecutable('C:\\nvm\\.nodejs\\codex', {}, { isFile })).toBe('C:\\nvm\\.nodejs\\codex.exe');
    expect(findWindowsExecutable('C:\\Program Files\\Tools\\dsh.cmd', {}, { isFile })).toBe(
      'C:\\Program Files\\Tools\\dsh.cmd',
    );
  });

  it('parses standard npm/pnpm .cmd shims and rejects custom or unsafe batch scripts', () => {
    const modernNpmCodexShim = [
      '@ECHO off',
      'GOTO start',
      ':find_dp0',
      'SET dp0=%~dp0',
      'EXIT /b',
      ':start',
      'SETLOCAL',
      'CALL :find_dp0',
      '',
      'IF EXIST "%dp0%\\node.exe" (',
      '  SET "_prog=%dp0%\\node.exe"',
      ') ELSE (',
      '  SET "_prog=node"',
      '  SET PATHEXT=%PATHEXT:;.JS;=;%',
      ')',
      '',
      'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*',
    ].join('\r\n');

    expect(parseWindowsCmdShim(modernNpmCodexShim)).toEqual({
      kind: 'node',
      script: 'node_modules\\@openai\\codex\\bin\\codex.js',
    });

    const pnpmBranchedShim = [
      '@SETLOCAL',
      '@IF NOT DEFINED NODE_PATH (',
      '  @SET "NODE_PATH=C:\\pnpm\\node_modules"',
      ') ELSE (',
      '  @SET "NODE_PATH=C:\\pnpm\\node_modules;%NODE_PATH%"',
      ')',
      '@IF EXIST "%~dp0\\node.exe" (',
      '  "%~dp0\\node.exe"  "%~dp0\\node_modules\\pkg\\cli.js" %*',
      ') ELSE (',
      '  @SETLOCAL',
      '  @SET PATHEXT=%PATHEXT:;.JS;=;%',
      '  node  "%~dp0\\node_modules\\pkg\\cli.js" %*',
      ')',
    ].join('\r\n');

    expect(parseWindowsCmdShim(pnpmBranchedShim)).toEqual({
      kind: 'node',
      script: 'node_modules\\pkg\\cli.js',
      nodePathPrefix: 'C:\\pnpm\\node_modules',
    });

    const directExeShim = '@ECHO off\r\n"%~dp0\\bin\\tool.exe" %*\r\n';
    expect(parseWindowsCmdShim(directExeShim)).toEqual({
      kind: 'direct',
      target: 'bin\\tool.exe',
    });

    // Custom launcher like DeepSeek Harness dsh.cmd sets env vars -> must return null for cmd.exe fallback.
    const customDshCmd = [
      '@echo off',
      'setlocal DisableDelayedExpansion',
      'set "ELECTRON_RUN_AS_NODE=1"',
      '"%~dp0..\\..\\DeepSeek Harness.exe" "%~dp0..\\cli.js" %*',
      'exit /b %errorlevel%',
    ].join('\r\n');
    expect(parseWindowsCmdShim(customDshCmd)).toBeNull();

    // Unsafe metacharacters in script path must be rejected.
    expect(parseWindowsCmdShim('@ECHO off\r\n"%~dp0\\bin\\a&b.exe" %*\r\n')).toBeNull();
  });

  it('quotes cmd.exe arguments safely and rejects embedded line breaks', () => {
    expect(quoteWindowsCmdArgument('plain')).toBe('"plain"');
    expect(quoteWindowsCmdArgument('100%TEMP%')).toBe('"100"^%"TEMP"^%""');
    expect(quoteWindowsCmdArgument('a & b | c')).toBe('"a & b | c"');
    expect(buildWindowsCmdShimCommandLine('C:\\My Dir\\dsh.cmd', ['--profile', 'sdk'])).toBe(
      '/d /v:off /s /c ""C:\\My Dir\\dsh.cmd" "--profile" "sdk""',
    );
    expect(() => buildWindowsCmdShimCommandLine('C:\\dsh.cmd', ['line1\nline2'])).toThrow(WindowsCmdLineBreakError);
  });

  it('resolveWindowsSpawn resolves bare names safely, unwraps known shims, and falls back to ComSpec', () => {
    const files = new Set(['c:\\bin\\tool.cmd']);
    const isFile = (p: string) => files.has(p.toLowerCase());

    // Unwrapped npm shim bypasses cmd.exe.
    expect(
      resolveWindowsSpawn(
        'tool',
        ['app-server'],
        { PATH: 'C:\\bin', ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
        {
          isFile,
          resolveCmdShim: (prog) =>
            prog.toLowerCase() === 'c:\\bin\\tool.cmd'
              ? { program: 'C:\\bin\\node.exe', prefixArgs: ['C:\\bin\\cli.js'] }
              : null,
        },
      ),
    ).toEqual({
      file: 'C:\\bin\\node.exe',
      args: ['C:\\bin\\cli.js', 'app-server'],
    });

    // Unrecognized .cmd falls back to ComSpec with verbatim arguments.
    expect(
      resolveWindowsSpawn(
        'C:\\Apps\\dsh.cmd',
        ['--profile', 'sdk'],
        { ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
        { resolveCmdShim: () => null },
      ),
    ).toEqual({
      file: 'C:\\Windows\\System32\\cmd.exe',
      args: ['/d /v:off /s /c ""C:\\Apps\\dsh.cmd" "--profile" "sdk""'],
      windowsVerbatimArguments: true,
    });

    // Missing bare name never returns a bare name (prevents libuv CWD search).
    expect(
      resolveWindowsSpawn(
        'missing-tool',
        [],
        { PATH: 'C:\\empty', SystemRoot: 'C:\\Windows' },
        { isFile: () => false },
      ),
    ).toEqual({
      file: 'C:\\Windows\\System32\\missing-tool',
      args: [],
    });
  });

  if (isWin32Platform()) {
    it.live('executes npm .cmd shim directly via node.exe and custom .cmd via ComSpec under ProcessSupervisor', () =>
      withTempDir((dir) =>
        Effect.gen(function* () {
          const supervisor = yield* ProcessSupervisor;

          // 1. Standard npm cmd-shim -> unwrapped directly to node.exe (supports multiline args!).
          const scriptDir = join(dir, 'node_modules', 'demo', 'bin');
          mkdirSync(scriptDir, { recursive: true });
          const cliScript = join(scriptDir, 'demo.mjs');
          writeFileSync(
            cliScript,
            'process.stdout.write(JSON.stringify({ argv: process.argv.slice(2), flag: process.env.CUSTOM_FLAG ?? null }));\n',
            'utf8',
          );

          const npmShimPath = join(dir, 'demo.cmd');
          writeFileSync(
            npmShimPath,
            [
              '@ECHO off',
              'GOTO start',
              ':find_dp0',
              'SET dp0=%~dp0',
              'EXIT /b',
              ':start',
              'SETLOCAL',
              'CALL :find_dp0',
              '',
              'IF EXIST "%dp0%\\node.exe" (',
              '  SET "_prog=%dp0%\\node.exe"',
              ') ELSE (',
              '  SET "_prog=node"',
              '  SET PATHEXT=%PATHEXT:;.JS;=;%',
              ')',
              '',
              'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\demo\\bin\\demo.mjs" %*',
            ].join('\r\n'),
            'utf8',
          );

          const envWithNode = {
            ...process.env,
            PATH: `${dirname(process.execPath)};${process.env['PATH'] ?? ''}`,
          };

          const unwrapped = resolveWindowsCmdShim(npmShimPath, envWithNode);
          expect(unwrapped).not.toBeNull();
          expect(unwrapped!.prefixArgs).toEqual([cliScript]);

          const npmResult = yield* supervisor.runAndCollect({
            command: npmShimPath,
            args: ['hello & world', 'line1\nline2', '%COMSPEC%'],
            env: envWithNode,
          });
          expect(npmResult.exitCode).toBe(0);
          expect(JSON.parse(npmResult.stdout)).toEqual({
            argv: ['hello & world', 'line1\nline2', '%COMSPEC%'],
            flag: null,
          });

          // 2. Custom .cmd wrapper (like dsh.cmd setting an env var) -> runs via ComSpec fallback.
          const customCmdPath = join(dir, 'custom-wrapper.cmd');
          writeFileSync(
            customCmdPath,
            [
              '@echo off',
              'setlocal DisableDelayedExpansion',
              'set "CUSTOM_FLAG=from-cmd-wrapper"',
              `"${process.execPath}" "${cliScript}" %*`,
              'exit /b %errorlevel%',
            ].join('\r\n'),
            'utf8',
          );
          expect(resolveWindowsCmdShim(customCmdPath, envWithNode)).toBeNull();

          const customResult = yield* supervisor.runAndCollect({
            command: customCmdPath,
            args: ['hello & world', '%COMSPEC%'],
            env: envWithNode,
          });
          expect(customResult.exitCode).toBe(0);
          expect(JSON.parse(customResult.stdout)).toEqual({
            argv: ['hello & world', '%COMSPEC%'],
            flag: 'from-cmd-wrapper',
          });

          // Custom .cmd with embedded newline fails cleanly with spawn_failed.
          const lineBreakErr = yield* Effect.flip(
            supervisor.runAndCollect({
              command: customCmdPath,
              args: ['bad\narg'],
              env: envWithNode,
            }),
          );
          expect(lineBreakErr).toBeInstanceOf(ProcessSupervisorError);
          expect(lineBreakErr.reason).toBe('spawn_failed');
        }).pipe(Effect.provide(ProcessSupervisor.layer)),
      ),
    );
  }
});
