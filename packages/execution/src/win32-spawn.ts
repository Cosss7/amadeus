import { lstatSync, readFileSync, statSync, type Stats } from 'node:fs';
import { win32 } from 'node:path';

export const WIN32_SPAWNABLE_EXTENSIONS = ['.com', '.exe', '.bat', '.cmd'] as const;
const WIN32_SPAWNABLE_EXTENSION_SET = new Set<string>(WIN32_SPAWNABLE_EXTENSIONS);
const CMD_INTERPRETED_EXTENSIONS = ['.cmd', '.bat'] as const;
const DIRECT_TARGET_EXTENSIONS = ['.exe', '.com'] as const;
const DEFAULT_PATHEXT = '.COM;.EXE;.BAT;.CMD;.VBS;.VBE;.JS;.JSE;.WSF;.WSH;.MSC';

// Bound reads of unrecognized or malformed shim files.
const MAX_SHIM_BYTES = 64 * 1024;

// Both dp0 spellings end in a separator; tolerate a redundant trailing one.
const DP0 = String.raw`(?:%~dp0|%dp0%)\\?`;
const DP0_NODE_EXE = `"${DP0}node\\.exe"`;
const dp0Path = (group: string): string => `"${DP0}(?<${group}>[^"\\r\\n]+)"`;

const ECHO_OFF = String.raw`@echo off\n`;
const FIND_DP0 = String.raw`GOTO start\n:find_dp0\nSET dp0=%~dp0\nEXIT /b\n:start\nSETLOCAL\nCALL :find_dp0\n`;
const NODE_PATH_BLOCK = String.raw`(?:@IF NOT DEFINED NODE_PATH \(\n@SET "NODE_PATH=(?<nodePath>[^"\r\n]*)"\n\) ELSE \(\n@SET "NODE_PATH=(?<nodePathElse>[^"\r\n]*)"\n\)\n)?`;
const PATHEXT_STRIP = String.raw`SET PATHEXT=%PATHEXT:;\.JS;=;%`;

// Modern npm cmd-shim selects the interpreter through %_prog%.
const NPM_PROG_NODE_SHIM = new RegExp(
  String.raw`^${ECHO_OFF}${FIND_DP0}IF EXIST ${DP0_NODE_EXE} \(\nSET "_prog=${DP0}node\.exe"\n\) ELSE \(\nSET "_prog=node"\n${PATHEXT_STRIP}\n\)\nendLocal & goto #_undefined_# 2>NUL \|\| title %COMSPEC% & "%_prog%" +${dp0Path('script')} +%\*$`,
  'i',
);

// Legacy npm and pnpm repeat the script in both interpreter branches.
const BRANCHED_NODE_SHIM = new RegExp(
  String.raw`^(?:@SETLOCAL\n)?${NODE_PATH_BLOCK}@?IF EXIST ${DP0_NODE_EXE} \(\n${DP0_NODE_EXE} +${dp0Path('script')} +%\*\n\) ELSE \(\n(?:@?SETLOCAL\n)?@?${PATHEXT_STRIP}\nnode +${dp0Path('scriptElse')} +%\*\n\)$`,
  'i',
);

// npm shims for native executables need no interpreter.
const NPM_DIRECT_SHIM = new RegExp(String.raw`^${ECHO_OFF}(?:${FIND_DP0})?${dp0Path('target')} +%\*$`, 'i');

// pnpm native-executable shims may omit echo-off.
const PNPM_DIRECT_SHIM = new RegExp(String.raw`^(?:@SETLOCAL\n)?@?${dp0Path('target')} +%\*$`, 'i');

// Reject drive-relative paths and alternate streams: isAbsolute alone permits D:evil.js and a.js:zone.
const UNSAFE_SHIM_PATH = /[%^&|<>":\r\n]/;

// \" leaves runs cmd reads unquoted, so only printable ASCII without cmd-active characters qualifies.
const CMD_ACTIVE_OR_NON_ASCII = /[^!-~]|[&|<>^%!(),;=]/;

export type ParsedWindowsCmdShim =
  | { readonly kind: 'node'; readonly script: string; readonly nodePathPrefix?: string | undefined }
  | { readonly kind: 'direct'; readonly target: string };

export interface WindowsCmdShimResolution {
  readonly program: string;
  readonly prefixArgs: readonly string[];
  readonly env?: NodeJS.ProcessEnv | undefined;
}

export interface ResolvedWindowsSpawn {
  readonly file: string;
  readonly args: readonly string[];
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly windowsVerbatimArguments?: boolean | undefined;
}

export class WindowsCmdLineBreakError extends Error {
  constructor() {
    super('cmd.exe cannot receive an argument containing a line break');
    this.name = 'WindowsCmdLineBreakError';
  }
}

function firstEnvKey(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const lower = name.toLowerCase();
  return Object.keys(env).find((key) => key.toLowerCase() === lower && env[key] !== undefined);
}

function readEnvValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const key = firstEnvKey(env, name);
  return key !== undefined ? env[key] : undefined;
}

function systemRoot(env: NodeJS.ProcessEnv = process.env): string {
  return readEnvValue(env, 'SystemRoot') ?? readEnvValue(env, 'windir') ?? 'C:\\Windows';
}

export function windowsSystem32Binary(fileName: string, env: NodeJS.ProcessEnv = process.env): string {
  return win32.join(systemRoot(env), 'System32', fileName);
}

export function isCmdInterpretedProgram(program: string): boolean {
  const lower = program.toLowerCase();
  return CMD_INTERPRETED_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

export function isWin32SpawnableProgram(program: string): boolean {
  const lower = program.toLowerCase();
  return WIN32_SPAWNABLE_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

export function isBareWindowsExecutable(program: string): boolean {
  return (
    program.length > 0 &&
    !program.includes('/') &&
    !program.includes('\\') &&
    !program.includes(':') &&
    !program.includes('\0')
  );
}

export function getWin32SpawnableExts(env: NodeJS.ProcessEnv = process.env): readonly string[] {
  const raw = readEnvValue(env, 'PATHEXT');
  if (raw === undefined || raw.trim().length === 0) {
    return WIN32_SPAWNABLE_EXTENSIONS;
  }
  const exts: Array<string> = [];
  for (const part of raw.split(';')) {
    const ext = part.trim().toLowerCase();
    if (WIN32_SPAWNABLE_EXTENSION_SET.has(ext) && !exts.includes(ext)) {
      exts.push(ext);
    }
  }
  return exts.length > 0 ? exts : WIN32_SPAWNABLE_EXTENSIONS;
}

export function isWin32RunnableFile(filePath: string): boolean {
  try {
    return statSync(filePath).isFile();
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? (error as { readonly code?: unknown }).code : undefined;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return false;
    }
    // Store app aliases (WindowsApps\*.exe) are reparse points libuv launches but stat cannot follow.
    try {
      return !lstatSync(filePath).isDirectory();
    } catch {
      return false;
    }
  }
}

function statRegularFile(filePath: string): Stats | null {
  try {
    const stats = statSync(filePath);
    return stats.isFile() ? stats : null;
  } catch {
    return null;
  }
}

/**
 * Locate a spawnable Windows executable (`.com`, `.exe`, `.bat`, `.cmd`).
 * Never matches extensionless files (such as npm's `#!/bin/sh` shims), non-spawnable
 * extensions (such as `.ps1`/`.vbs`), or relative PATH entries (such as `.`).
 */
export function findWindowsExecutable(
  executable: string,
  env: NodeJS.ProcessEnv = process.env,
  options?: {
    readonly includeSystem32?: boolean | undefined;
    readonly isFile?: ((filePath: string) => boolean) | undefined;
  },
): string | undefined {
  const trimmed = executable.trim();
  if (trimmed.length === 0 || trimmed.includes('\0')) {
    return undefined;
  }

  const isFile = options?.isFile ?? isWin32RunnableFile;
  const exts = getWin32SpawnableExts(env);

  if (!isBareWindowsExecutable(trimmed)) {
    if (isWin32SpawnableProgram(trimmed)) {
      return isFile(trimmed) ? trimmed : undefined;
    }
    for (const ext of exts) {
      const candidate = `${trimmed}${ext}`;
      if (isFile(candidate)) {
        return candidate;
      }
    }
    return undefined;
  }

  const candidateNames = isWin32SpawnableProgram(trimmed) ? [trimmed] : exts.map((ext) => `${trimmed}${ext}`);
  const pathValue = readEnvValue(env, 'PATH') ?? '';

  for (const rawEntry of pathValue.split(';')) {
    const dir = rawEntry
      .trim()
      .replace(/^"(.*)"$/, '$1')
      .trim();
    // Skip empty and relative PATH entries (e.g. '.') so cwd is never searched.
    if (dir.length === 0 || !win32.isAbsolute(dir)) {
      continue;
    }
    for (const name of candidateNames) {
      const candidate = win32.join(dir, name);
      if (isFile(candidate)) {
        return candidate;
      }
    }
  }

  if (options?.includeSystem32) {
    for (const name of candidateNames) {
      const candidate = windowsSystem32Binary(name, env);
      if (isFile(candidate)) {
        return candidate;
      }
    }
  }

  return undefined;
}

function isPlainRelativePath(spelled: string): boolean {
  return !UNSAFE_SHIM_PATH.test(spelled) && !win32.isAbsolute(spelled);
}

function canonicalizeShim(contents: string): string {
  return contents
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .join('\n');
}

/** Parse standard npm/pnpm Windows `.cmd` shims; returns null for any custom or unrecognized script. */
export function parseWindowsCmdShim(contents: string): ParsedWindowsCmdShim | null {
  const canonical = canonicalizeShim(contents);

  const prog = NPM_PROG_NODE_SHIM.exec(canonical)?.groups;
  if (prog?.['script']) {
    return isPlainRelativePath(prog['script']) ? { kind: 'node', script: prog['script'] } : null;
  }

  const branched = BRANCHED_NODE_SHIM.exec(canonical)?.groups;
  if (branched?.['script']) {
    if (branched['script'] !== branched['scriptElse'] || !isPlainRelativePath(branched['script'])) {
      return null;
    }
    const nodePath = branched['nodePath'];
    if (nodePath === undefined) {
      return { kind: 'node', script: branched['script'] };
    }
    if (nodePath.includes('%') || branched['nodePathElse'] !== `${nodePath};%NODE_PATH%`) {
      return null;
    }
    return { kind: 'node', script: branched['script'], nodePathPrefix: nodePath };
  }

  for (const pattern of [NPM_DIRECT_SHIM, PNPM_DIRECT_SHIM]) {
    const target = pattern.exec(canonical)?.groups?.['target'];
    if (target) {
      return isPlainRelativePath(target) ? { kind: 'direct', target } : null;
    }
  }

  return null;
}

function probeShimNode(directory: string, env: NodeJS.ProcessEnv): string | null {
  const sibling = win32.join(directory, 'node.exe');
  if (statRegularFile(sibling) !== null) {
    return sibling;
  }
  const pathValue = readEnvValue(env, 'PATH') ?? '';
  const pathExtValue = readEnvValue(env, 'PATHEXT') || DEFAULT_PATHEXT;
  const extensions = pathExtValue
    .split(';')
    .map((extension) => extension.trim().toLowerCase())
    .filter((extension) => extension.startsWith('.'));

  for (const entry of pathValue.split(';')) {
    const trimmed = entry
      .trim()
      .replace(/^"(.*)"$/, '$1')
      .trim();
    if (trimmed.length === 0 || !win32.isAbsolute(trimmed)) {
      continue;
    }
    // Stop at any PATHEXT winner so skipping a shadowing non-.exe wrapper cannot run a different binary.
    for (const extension of extensions) {
      const candidate = win32.join(trimmed, `node${extension}`);
      if (statRegularFile(candidate) === null) {
        continue;
      }
      return extension === '.exe' ? candidate : null;
    }
  }
  return null;
}

function withNodePath(env: NodeJS.ProcessEnv, prefix: string): NodeJS.ProcessEnv {
  const key = firstEnvKey(env, 'NODE_PATH') ?? 'NODE_PATH';
  const existing = env[key];
  return { ...env, [key]: existing ? `${prefix};${existing}` : prefix };
}

/**
 * Unwrap known npm/pnpm `.cmd` shims to their direct `.exe` / `node.exe <script>` target.
 * Returns null for unrecognized shims so callers fall back to `cmd.exe`.
 */
export function resolveWindowsCmdShim(
  program: string,
  env: NodeJS.ProcessEnv = process.env,
): WindowsCmdShimResolution | null {
  if (!win32.isAbsolute(program)) {
    return null;
  }
  const stats = statRegularFile(program);
  if (stats === null || stats.size > MAX_SHIM_BYTES) {
    return null;
  }
  let contents: string;
  try {
    contents = readFileSync(program, 'utf8');
  } catch {
    return null;
  }
  const parsed = parseWindowsCmdShim(contents);
  if (parsed === null) {
    return null;
  }
  const directory = win32.dirname(program);

  if (parsed.kind === 'direct') {
    const target = win32.resolve(directory, parsed.target);
    const lower = target.toLowerCase();
    if (!DIRECT_TARGET_EXTENSIONS.some((ext) => lower.endsWith(ext))) {
      return null;
    }
    return statRegularFile(target) !== null ? { program: target, prefixArgs: [] } : null;
  }

  const script = win32.resolve(directory, parsed.script);
  if (statRegularFile(script) === null) {
    return null;
  }
  const node = probeShimNode(directory, env);
  if (node === null) {
    return null;
  }
  return {
    program: node,
    prefixArgs: [script],
    ...(parsed.nodePathPrefix !== undefined ? { env: withNodePath(env, parsed.nodePathPrefix) } : {}),
  };
}

// Doubled quotes decode literally while preserving cmd quote parity; backslashes still need doubling.
function quoteWindows(value: string, escapePercent: boolean): string {
  if (!(escapePercent ? /[\\"%]/ : /[\\"]/).test(value)) {
    return `"${value}"`;
  }
  let quoted = '"';
  let backslashes = 0;
  for (const char of value) {
    if (char === '\\') {
      backslashes += 1;
      continue;
    }
    if (char === '"') {
      quoted += `${'\\'.repeat(backslashes * 2)}""`;
      backslashes = 0;
      continue;
    }
    if (escapePercent && char === '%') {
      // Break %VAR% expansion outside quotes; double backslashes before the inserted closing quote.
      quoted += `${'\\'.repeat(backslashes * 2)}"^%"`;
      backslashes = 0;
      continue;
    }
    quoted += `${'\\'.repeat(backslashes)}${char}`;
    backslashes = 0;
  }
  return `${quoted}${'\\'.repeat(backslashes * 2)}"`;
}

// Mirrors libuv quote_cmd_arg (Node's own spawn quoting).
function quoteWindowsArgumentLikeLibuv(value: string): string {
  if (value === '') {
    return '""';
  }
  if (!/[ \t"]/.test(value)) {
    return value;
  }
  if (!/["\\]/.test(value)) {
    return `"${value}"`;
  }
  let quoted = '"';
  let backslashes = 0;
  for (const char of value) {
    if (char === '\\') {
      backslashes += 1;
      continue;
    }
    quoted += char === '"' ? `${'\\'.repeat(backslashes * 2 + 1)}"` : `${'\\'.repeat(backslashes)}${char}`;
    backslashes = 0;
  }
  return `${quoted}${'\\'.repeat(backslashes * 2)}"`;
}

export function quoteWindowsCmdArgument(value: string): string {
  const quotes = value.split('"').length - 1;
  if (quotes > 0 && quotes % 2 === 0 && !CMD_ACTIVE_OR_NON_ASCII.test(value)) {
    return quoteWindowsArgumentLikeLibuv(value);
  }
  return quoteWindows(value, true);
}

export function validateWindowsCmdArguments(values: readonly string[]): void {
  for (const value of values) {
    // cmd.exe terminates a command at CR/LF regardless of quoting.
    if (/[\r\n]/.test(value)) {
      throw new WindowsCmdLineBreakError();
    }
  }
}

/** Requires `windowsVerbatimArguments: true` and `shell: false` to preserve quoting and `windowsHide`. */
export function buildWindowsCmdShimCommandLine(program: string, args: readonly string[]): string {
  validateWindowsCmdArguments([program, ...args]);
  const inner = [program, ...args].map(quoteWindowsCmdArgument).join(' ');
  // Disable AutoRun (/d) and delayed expansion (/v:off); /s strips only the outer quote pair.
  return `/d /v:off /s /c "${inner}"`;
}

/**
 * Prepare a Windows `child_process.spawn` invocation:
 * 1. Resolve bare names strictly from absolute PATH entries + System32 (never searching cwd).
 * 2. Unwrap recognized npm/pnpm `.cmd`/`.bat` shims directly to their `.exe` or `node.exe <script>` target.
 * 3. Fall back to `ComSpec /d /v:off /s /c "..."` with `windowsVerbatimArguments: true` for custom batch scripts.
 */
export function resolveWindowsSpawn(
  program: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  options?: {
    readonly isFile?: ((filePath: string) => boolean) | undefined;
    readonly resolveCmdShim?:
      ((program: string, env: NodeJS.ProcessEnv) => WindowsCmdShimResolution | null) | undefined;
  },
): ResolvedWindowsSpawn {
  let resolvedProgram = program;
  if (isBareWindowsExecutable(program)) {
    // Never leave a bare name on win32: libuv searches cwd before PATH.
    resolvedProgram =
      findWindowsExecutable(program, env, { includeSystem32: true, isFile: options?.isFile }) ??
      windowsSystem32Binary(program, env);
  }

  if (!isCmdInterpretedProgram(resolvedProgram)) {
    return { file: resolvedProgram, args };
  }

  const shimResolver = options?.resolveCmdShim ?? resolveWindowsCmdShim;
  const shim = shimResolver(resolvedProgram, env);
  if (shim !== null) {
    return {
      file: shim.program,
      args: [...shim.prefixArgs, ...args],
      ...(shim.env !== undefined ? { env: shim.env } : {}),
    };
  }

  const comSpec =
    readEnvValue(env, 'ComSpec') ?? readEnvValue(process.env, 'ComSpec') ?? windowsSystem32Binary('cmd.exe', env);
  return {
    file: comSpec,
    args: [buildWindowsCmdShimCommandLine(resolvedProgram, args)],
    windowsVerbatimArguments: true,
  };
}
