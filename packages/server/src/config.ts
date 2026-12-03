import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Effect, Schema } from 'effect';
import { isMap, isScalar, isSeq, LineCounter, parseDocument } from 'yaml';
import type { Node, Pair, YAMLMap, YAMLSeq } from 'yaml';

export const DEFAULT_ADDR = '127.0.0.1:7801' as const;
export const DEFAULT_MAX_CONCURRENT = 4 as const;
export const DEFAULT_GIT_BIN = 'git' as const;

const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const DEFAULT_WEB_DIST_DIR = resolve(REPO_ROOT, '.build', 'web');

export class ConfigError extends Schema.TaggedError<ConfigError>()('ConfigError', {
  code: Schema.Literals(['file_not_found', 'read_failed', 'parse_error', 'unknown_field', 'invalid_value']),
  message: Schema.String,
  file: Schema.optional(Schema.String),
  line: Schema.optional(Schema.Int),
  cause: Schema.optional(Schema.Defect()),
}) {}

export interface LoopbackAddress {
  readonly addr: string;
  readonly host: string;
  readonly port: number;
}

export interface ServerDshDriverConfig {
  readonly command?: readonly string[] | undefined;
  readonly home?: string | undefined;
  readonly profile?: string | undefined;
  readonly provider?: string | undefined;
}

export interface ServerCodexDriverConfig {
  readonly command?: readonly string[] | undefined;
  readonly home?: string | undefined;
  readonly networkAccess?: boolean | undefined;
}

export interface ServerExecutionConfig {
  readonly roots: readonly string[];
  readonly maxConcurrent: number;
  readonly gitBin: string;
  readonly workspaceRoot: string;
}

export interface ServerDriversConfig {
  readonly disableAutoDiscovery: boolean;
  readonly enableFakeDriver: boolean;
  readonly dsh?: ServerDshDriverConfig | undefined;
  readonly codex?: ServerCodexDriverConfig | undefined;
}

export interface ServerConfig {
  readonly addr: string;
  readonly host: string;
  readonly port: number;
  readonly database: string;
  readonly configFile: string;
  readonly configFileExists: boolean;
  readonly configDir: string;
  readonly cwd: string;
  readonly webDistDir: string;
  readonly execution: ServerExecutionConfig;
  readonly drivers: ServerDriversConfig;
  readonly env: NodeJS.ProcessEnv;
}

export interface LoadServerConfigOptions {
  readonly configFile?: string | undefined;
  readonly cwd?: string | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
}

function isIpv4Loopback(host: string): boolean {
  const parts = host.split('.');
  if (parts.length !== 4) {
    return false;
  }
  for (let i = 0; i < 4; i += 1) {
    const part = parts[i] ?? '';
    if (!/^(0|[1-9][0-9]{0,2})$/.test(part)) {
      return false;
    }
    const num = Number(part);
    if (num < 0 || num > 255) {
      return false;
    }
    if (i === 0 && num !== 127) {
      return false;
    }
  }
  return true;
}

export function isLoopbackHost(rawHost: string): boolean {
  const trimmed = rawHost.trim().toLowerCase();
  if (trimmed.length === 0) {
    return false;
  }
  if (trimmed === 'localhost' || trimmed === '::1' || trimmed === '[::1]') {
    return true;
  }
  return isIpv4Loopback(trimmed);
}

export function formatLoopbackHost(host: string): string {
  const normalized = host.trim();
  if (normalized === '::1' || normalized === '[::1]') {
    return '[::1]';
  }
  return normalized.toLowerCase() === 'localhost' ? 'localhost' : normalized;
}

export function formatLoopbackAddr(host: string, port: number): string {
  return `${formatLoopbackHost(host)}:${port}`;
}

export function formatLoopbackOrigin(host: string, port: number): string {
  return `http://${formatLoopbackAddr(host, port)}`;
}

export function parseLoopbackAddr(
  rawAddr: string,
  meta?: { readonly file?: string | undefined; readonly line?: number | undefined },
): Effect.Effect<LoopbackAddress, ConfigError> {
  const trimmed = rawAddr.trim();
  if (trimmed.length === 0) {
    return Effect.fail(
      new ConfigError({
        code: 'invalid_value',
        message: 'Address cannot be empty; expected loopback host:port such as 127.0.0.1:7801',
        ...(meta?.file !== undefined ? { file: meta.file } : {}),
        ...(meta?.line !== undefined ? { line: meta.line } : {}),
      }),
    );
  }

  let hostPart = '';
  let portPart = '';

  if (trimmed.startsWith('[')) {
    const closeBracket = trimmed.indexOf(']');
    if (closeBracket === -1 || trimmed[closeBracket + 1] !== ':') {
      return Effect.fail(
        new ConfigError({
          code: 'invalid_value',
          message: `Invalid IPv6 loopback address "${rawAddr}"; expected "[::1]:PORT"`,
          ...(meta?.file !== undefined ? { file: meta.file } : {}),
          ...(meta?.line !== undefined ? { line: meta.line } : {}),
        }),
      );
    }
    hostPart = trimmed.slice(1, closeBracket);
    portPart = trimmed.slice(closeBracket + 2);
    if (hostPart !== '::1') {
      return Effect.fail(
        new ConfigError({
          code: 'invalid_value',
          message: `Bracketed address "${rawAddr}" must use IPv6 loopback "[::1]:PORT"`,
          ...(meta?.file !== undefined ? { file: meta.file } : {}),
          ...(meta?.line !== undefined ? { line: meta.line } : {}),
        }),
      );
    }
  } else {
    const colon = trimmed.lastIndexOf(':');
    if (colon === -1 || trimmed.indexOf(':') !== colon) {
      return Effect.fail(
        new ConfigError({
          code: 'invalid_value',
          message: `Invalid address "${rawAddr}"; expected loopback host:port (e.g. 127.0.0.1:7801, localhost:7801, or [::1]:7801)`,
          ...(meta?.file !== undefined ? { file: meta.file } : {}),
          ...(meta?.line !== undefined ? { line: meta.line } : {}),
        }),
      );
    }
    hostPart = trimmed.slice(0, colon);
    portPart = trimmed.slice(colon + 1);
  }

  if (!isLoopbackHost(hostPart)) {
    return Effect.fail(
      new ConfigError({
        code: 'invalid_value',
        message: `Address "${rawAddr}" must bind to a loopback host (127.x.y.z, localhost, or [::1])`,
        ...(meta?.file !== undefined ? { file: meta.file } : {}),
        ...(meta?.line !== undefined ? { line: meta.line } : {}),
      }),
    );
  }

  if (!/^(0|[1-9][0-9]{0,4})$/.test(portPart)) {
    return Effect.fail(
      new ConfigError({
        code: 'invalid_value',
        message: `Invalid port "${portPart}" in address "${rawAddr}"; expected integer 0..65535`,
        ...(meta?.file !== undefined ? { file: meta.file } : {}),
        ...(meta?.line !== undefined ? { line: meta.line } : {}),
      }),
    );
  }

  const port = Number(portPart);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    return Effect.fail(
      new ConfigError({
        code: 'invalid_value',
        message: `Port ${port} in address "${rawAddr}" is out of range (0..65535)`,
        ...(meta?.file !== undefined ? { file: meta.file } : {}),
        ...(meta?.line !== undefined ? { line: meta.line } : {}),
      }),
    );
  }

  const canonicalHost = hostPart.toLowerCase() === 'localhost' ? 'localhost' : hostPart;
  return Effect.succeed({
    addr: formatLoopbackAddr(canonicalHost, port),
    host: canonicalHost,
    port,
  });
}

export function offlineEnvironment(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const disableDriverDiscovery = 'AMADEUS_DISABLE_DRIVER_DISCOVERY';
  const environment: NodeJS.ProcessEnv = { [disableDriverDiscovery]: '1' };
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) {
      continue;
    }
    const name = key.toUpperCase();
    if (
      name === disableDriverDiscovery ||
      name === 'AMADEUS_ENABLE_FAKE_DRIVER' ||
      name === 'DSH_HOME' ||
      name === 'CODEX_HOME' ||
      name === 'AMADEUS_ADDR' ||
      name === 'AMADEUS_DB' ||
      name === 'AMADEUS_MAX_CONCURRENT' ||
      name === 'AMADEUS_CONTROL_ADDR' ||
      name === 'AMADEUS_WITH_NODE' ||
      name === 'AMADEUS_WORK_DIR' ||
      name.startsWith('AMADEUS_DSH_') ||
      name.startsWith('AMADEUS_NODE_') ||
      name.startsWith('AMADEUS_REAL_')
    ) {
      continue;
    }
    environment[key] = value;
  }
  return environment;
}

function isInMemoryDatabasePath(filename: string): boolean {
  return filename === ':memory:' || filename.startsWith('file::memory:') || filename.includes('mode=memory');
}

function hasPathSeparator(value: string): boolean {
  return value.includes('/') || value.includes('\\');
}

function isNodeExecutable(command0: string): boolean {
  const base = basename(command0).toLowerCase();
  return base === 'node' || base === 'node.exe' || base === 'nodejs';
}

function resolvePathFrom(baseDir: string, rawPath: string): string {
  const trimmed = rawPath.trim();
  return isAbsolute(trimmed) ? trimmed : resolve(baseDir, trimmed);
}

function resolveDatabasePath(baseDir: string, rawPath: string): string {
  const trimmed = rawPath.trim();
  if (isInMemoryDatabasePath(trimmed)) {
    return trimmed;
  }
  return resolvePathFrom(baseDir, trimmed);
}

function resolveExecutableFrom(baseDir: string, executable: string): string {
  const trimmed = executable.trim();
  if (hasPathSeparator(trimmed)) {
    return resolvePathFrom(baseDir, trimmed);
  }
  return trimmed;
}

function deduplicatePaths(paths: readonly string[]): readonly string[] {
  const result: Array<string> = [];
  const seen = new Set<string>();
  for (const raw of paths) {
    const trimmed = raw.trim();
    if (trimmed.length === 0) {
      continue;
    }
    const resolved = resolve(trimmed);
    const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    if (!seen.has(key)) {
      seen.add(key);
      result.push(resolved);
    }
  }
  return result;
}

function getLineNumber(lineCounter: LineCounter, node: unknown): number | undefined {
  if (typeof node === 'object' && node !== null && 'range' in node) {
    const range = (node as { readonly range?: readonly [number, number, number] | null }).range;
    if (Array.isArray(range) && typeof range[0] === 'number') {
      return lineCounter.linePos(range[0]).line;
    }
  }
  return undefined;
}

function invalidValueError(file: string, line: number | undefined, message: string): ConfigError {
  return new ConfigError({
    code: 'invalid_value',
    message,
    file,
    ...(line !== undefined ? { line } : {}),
  });
}

function unknownFieldError(file: string, line: number | undefined, fieldPath: string): ConfigError {
  const lineText = line !== undefined ? ` at line ${line}` : '';
  return new ConfigError({
    code: 'unknown_field',
    message: `Unknown configuration field "${fieldPath}"${lineText}`,
    file,
    ...(line !== undefined ? { line } : {}),
  });
}

function extractMapEntries(
  mapNode: YAMLMap<unknown, unknown>,
  allowedKeys: ReadonlySet<string>,
  prefix: string,
  file: string,
  lineCounter: LineCounter,
): Effect.Effect<Map<string, Pair<unknown, unknown>>, ConfigError> {
  return Effect.gen(function* () {
    const entries = new Map<string, Pair<unknown, unknown>>();
    for (const pair of mapNode.items) {
      const keyLine = getLineNumber(lineCounter, pair.key) ?? getLineNumber(lineCounter, pair.value);
      if (!isScalar(pair.key) || typeof pair.key.value !== 'string') {
        return yield* invalidValueError(
          file,
          keyLine,
          `Configuration keys${prefix ? ` under "${prefix}"` : ''} must be strings`,
        );
      }
      const key = pair.key.value;
      const fullPath = prefix.length > 0 ? `${prefix}.${key}` : key;
      if (!allowedKeys.has(key)) {
        return yield* unknownFieldError(file, keyLine, fullPath);
      }
      if (entries.has(key)) {
        return yield* invalidValueError(file, keyLine, `Duplicate configuration field "${fullPath}"`);
      }
      entries.set(key, pair);
    }
    return entries;
  });
}

function expectNonEmptyString(
  node: unknown,
  fieldPath: string,
  file: string,
  lineCounter: LineCounter,
): Effect.Effect<string, ConfigError> {
  const line = getLineNumber(lineCounter, node);
  if (!isScalar(node) || typeof node.value !== 'string' || node.value.trim().length === 0) {
    return Effect.fail(invalidValueError(file, line, `Configuration field "${fieldPath}" must be a non-empty string`));
  }
  return Effect.succeed(node.value.trim());
}

function expectPositiveInt(
  node: unknown,
  fieldPath: string,
  file: string,
  lineCounter: LineCounter,
): Effect.Effect<number, ConfigError> {
  const line = getLineNumber(lineCounter, node);
  if (!isScalar(node) || typeof node.value !== 'number' || !Number.isSafeInteger(node.value) || node.value < 1) {
    return Effect.fail(invalidValueError(file, line, `Configuration field "${fieldPath}" must be an integer >= 1`));
  }
  return Effect.succeed(node.value);
}

function expectBoolean(
  node: unknown,
  fieldPath: string,
  file: string,
  lineCounter: LineCounter,
): Effect.Effect<boolean, ConfigError> {
  const line = getLineNumber(lineCounter, node);
  if (!isScalar(node) || typeof node.value !== 'boolean') {
    return Effect.fail(invalidValueError(file, line, `Configuration field "${fieldPath}" must be a boolean`));
  }
  return Effect.succeed(node.value);
}

function expectStringArray(
  node: unknown,
  fieldPath: string,
  file: string,
  lineCounter: LineCounter,
  options?: { readonly allowEmpty?: boolean | undefined },
): Effect.Effect<readonly string[], ConfigError> {
  return Effect.gen(function* () {
    const line = getLineNumber(lineCounter, node);
    if (!isSeq(node)) {
      return yield* invalidValueError(file, line, `Configuration field "${fieldPath}" must be a YAML sequence`);
    }
    const seq = node as YAMLSeq<Node>;
    if (!options?.allowEmpty && seq.items.length === 0) {
      return yield* invalidValueError(file, line, `Configuration field "${fieldPath}" must contain at least one entry`);
    }
    const result: Array<string> = [];
    for (let i = 0; i < seq.items.length; i += 1) {
      const item = seq.items[i];
      const itemLine = getLineNumber(lineCounter, item) ?? line;
      if (!isScalar(item) || typeof item.value !== 'string' || item.value.trim().length === 0) {
        return yield* invalidValueError(
          file,
          itemLine,
          `Configuration field "${fieldPath}[${i}]" must be a non-empty string`,
        );
      }
      result.push(item.value.trim());
    }
    return result;
  });
}

function getEnvValue(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const direct = env[key];
  if (typeof direct === 'string') {
    const trimmed = direct.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  return undefined;
}

function parseBoolEnv(raw: string, key: string): Effect.Effect<boolean, ConfigError> {
  const lower = raw.trim().toLowerCase();
  if (lower === '1' || lower === 'true' || lower === 'yes') {
    return Effect.succeed(true);
  }
  if (lower === '0' || lower === 'false' || lower === 'no') {
    return Effect.succeed(false);
  }
  return Effect.fail(
    new ConfigError({
      code: 'invalid_value',
      message: `Environment variable ${key} must be a boolean (1/0/true/false), got "${raw}"`,
    }),
  );
}

const TOP_LEVEL_KEYS = new Set(['addr', 'database', 'execution', 'drivers']);
const EXECUTION_KEYS = new Set(['roots', 'maxConcurrent', 'gitBin', 'workspaceRoot']);
const DRIVERS_KEYS = new Set(['dsh', 'codex']);
const DSH_DRIVER_KEYS = new Set(['command', 'home', 'profile', 'provider']);
const CODEX_DRIVER_KEYS = new Set(['command', 'home', 'networkAccess']);

interface ParsedYamlConfig {
  addr?: string;
  addrLine?: number | undefined;
  database?: string;
  execution?: {
    roots?: readonly string[];
    maxConcurrent?: number;
    gitBin?: string;
    workspaceRoot?: string;
  };
  drivers?: {
    dsh?: ServerDshDriverConfig;
    codex?: ServerCodexDriverConfig;
  };
}

const parseYamlConfig = Effect.fn('ServerConfig.parseYaml')(function* (
  content: string,
  file: string,
  configDir: string,
): Effect.fn.Return<ParsedYamlConfig, ConfigError> {
  const lineCounter = new LineCounter();
  const doc = parseDocument(content, { lineCounter, prettyErrors: false });

  if (doc.errors.length > 0) {
    const first = doc.errors[0]!;
    const line = first.linePos?.[0]?.line;
    return yield* new ConfigError({
      code: 'parse_error',
      message: `Failed to parse YAML configuration "${file}": ${first.message}`,
      file,
      ...(line !== undefined ? { line } : {}),
      cause: first,
    });
  }

  const parsed: ParsedYamlConfig = {};
  if (doc.contents === null || (isScalar(doc.contents) && doc.contents.value === null)) {
    return parsed;
  }

  if (!isMap(doc.contents)) {
    const line = getLineNumber(lineCounter, doc.contents) ?? 1;
    return yield* invalidValueError(file, line, `YAML root in "${file}" must be a mapping`);
  }

  const rootEntries = yield* extractMapEntries(doc.contents, TOP_LEVEL_KEYS, '', file, lineCounter);

  const addrPair = rootEntries.get('addr');
  if (addrPair !== undefined) {
    parsed.addr = yield* expectNonEmptyString(addrPair.value, 'addr', file, lineCounter);
    parsed.addrLine = getLineNumber(lineCounter, addrPair.value) ?? getLineNumber(lineCounter, addrPair.key);
  }

  const dbPair = rootEntries.get('database');
  if (dbPair !== undefined) {
    const rawDb = yield* expectNonEmptyString(dbPair.value, 'database', file, lineCounter);
    parsed.database = resolveDatabasePath(configDir, rawDb);
  }

  const execPair = rootEntries.get('execution');
  if (execPair !== undefined && !(isScalar(execPair.value) && execPair.value.value === null)) {
    if (!isMap(execPair.value)) {
      return yield* invalidValueError(
        file,
        getLineNumber(lineCounter, execPair.value),
        'Configuration field "execution" must be a YAML mapping',
      );
    }
    const execEntries = yield* extractMapEntries(execPair.value, EXECUTION_KEYS, 'execution', file, lineCounter);
    const execParsed: NonNullable<ParsedYamlConfig['execution']> = {};

    const rootsPair = execEntries.get('roots');
    if (rootsPair !== undefined) {
      const rawRoots = yield* expectStringArray(rootsPair.value, 'execution.roots', file, lineCounter, {
        allowEmpty: false,
      });
      execParsed.roots = deduplicatePaths(rawRoots.map((entry) => resolvePathFrom(configDir, entry)));
    }

    const maxConcurrentPair = execEntries.get('maxConcurrent');
    if (maxConcurrentPair !== undefined) {
      execParsed.maxConcurrent = yield* expectPositiveInt(
        maxConcurrentPair.value,
        'execution.maxConcurrent',
        file,
        lineCounter,
      );
    }

    const gitBinPair = execEntries.get('gitBin');
    if (gitBinPair !== undefined) {
      const rawGitBin = yield* expectNonEmptyString(gitBinPair.value, 'execution.gitBin', file, lineCounter);
      execParsed.gitBin = resolveExecutableFrom(configDir, rawGitBin);
    }

    const workspaceRootPair = execEntries.get('workspaceRoot');
    if (workspaceRootPair !== undefined) {
      const rawWsRoot = yield* expectNonEmptyString(
        workspaceRootPair.value,
        'execution.workspaceRoot',
        file,
        lineCounter,
      );
      execParsed.workspaceRoot = resolvePathFrom(configDir, rawWsRoot);
    }

    parsed.execution = execParsed;
  }

  const driversPair = rootEntries.get('drivers');
  if (driversPair !== undefined && !(isScalar(driversPair.value) && driversPair.value.value === null)) {
    if (!isMap(driversPair.value)) {
      return yield* invalidValueError(
        file,
        getLineNumber(lineCounter, driversPair.value),
        'Configuration field "drivers" must be a YAML mapping',
      );
    }
    const driverEntries = yield* extractMapEntries(driversPair.value, DRIVERS_KEYS, 'drivers', file, lineCounter);
    const driversParsed: NonNullable<ParsedYamlConfig['drivers']> = {};

    const dshPair = driverEntries.get('dsh');
    if (dshPair !== undefined && !(isScalar(dshPair.value) && dshPair.value.value === null)) {
      if (!isMap(dshPair.value)) {
        return yield* invalidValueError(
          file,
          getLineNumber(lineCounter, dshPair.value),
          'Configuration field "drivers.dsh" must be a YAML mapping',
        );
      }
      const dshEntries = yield* extractMapEntries(dshPair.value, DSH_DRIVER_KEYS, 'drivers.dsh', file, lineCounter);
      let command: readonly string[] | undefined;
      let home: string | undefined;
      let profile: string | undefined;
      let provider: string | undefined;

      const cmdPair = dshEntries.get('command');
      if (cmdPair !== undefined) {
        const rawCmd = [...(yield* expectStringArray(cmdPair.value, 'drivers.dsh.command', file, lineCounter))];
        const cmd0 = resolveExecutableFrom(configDir, rawCmd[0]!);
        rawCmd[0] = cmd0;
        const cmd1 = rawCmd[1];
        if (cmd1 !== undefined && !cmd1.startsWith('-') && isNodeExecutable(cmd0)) {
          rawCmd[1] = resolvePathFrom(configDir, cmd1);
        }
        command = rawCmd;
      }

      const homePair = dshEntries.get('home');
      if (homePair !== undefined) {
        const rawHome = yield* expectNonEmptyString(homePair.value, 'drivers.dsh.home', file, lineCounter);
        home = resolvePathFrom(configDir, rawHome);
      }

      const profilePair = dshEntries.get('profile');
      if (profilePair !== undefined) {
        profile = yield* expectNonEmptyString(profilePair.value, 'drivers.dsh.profile', file, lineCounter);
      }

      const providerPair = dshEntries.get('provider');
      if (providerPair !== undefined) {
        provider = yield* expectNonEmptyString(providerPair.value, 'drivers.dsh.provider', file, lineCounter);
      }

      driversParsed.dsh = {
        ...(command !== undefined ? { command } : {}),
        ...(home !== undefined ? { home } : {}),
        ...(profile !== undefined ? { profile } : {}),
        ...(provider !== undefined ? { provider } : {}),
      };
    }

    const codexPair = driverEntries.get('codex');
    if (codexPair !== undefined && !(isScalar(codexPair.value) && codexPair.value.value === null)) {
      if (!isMap(codexPair.value)) {
        return yield* invalidValueError(
          file,
          getLineNumber(lineCounter, codexPair.value),
          'Configuration field "drivers.codex" must be a YAML mapping',
        );
      }
      const codexEntries = yield* extractMapEntries(
        codexPair.value,
        CODEX_DRIVER_KEYS,
        'drivers.codex',
        file,
        lineCounter,
      );
      let command: readonly string[] | undefined;
      let home: string | undefined;
      let networkAccess: boolean | undefined;

      const cmdPair = codexEntries.get('command');
      if (cmdPair !== undefined) {
        const rawCmd = [...(yield* expectStringArray(cmdPair.value, 'drivers.codex.command', file, lineCounter))];
        rawCmd[0] = resolveExecutableFrom(configDir, rawCmd[0]!);
        command = rawCmd;
      }

      const homePair = codexEntries.get('home');
      if (homePair !== undefined) {
        const rawHome = yield* expectNonEmptyString(homePair.value, 'drivers.codex.home', file, lineCounter);
        home = resolvePathFrom(configDir, rawHome);
      }

      const netPair = codexEntries.get('networkAccess');
      if (netPair !== undefined) {
        networkAccess = yield* expectBoolean(netPair.value, 'drivers.codex.networkAccess', file, lineCounter);
      }

      driversParsed.codex = {
        ...(command !== undefined ? { command } : {}),
        ...(home !== undefined ? { home } : {}),
        ...(networkAccess !== undefined ? { networkAccess } : {}),
      };
    }

    parsed.drivers = driversParsed;
  }

  return parsed;
});

export const loadServerConfig = Effect.fn('ServerConfig.load')(function* (
  options: LoadServerConfigOptions = {},
): Effect.fn.Return<ServerConfig, ConfigError> {
  const cwd = resolve(options.cwd ?? process.cwd());
  const env = options.env ?? process.env;
  const explicitConfigFile = options.configFile !== undefined && options.configFile.trim().length > 0;
  const configFile = explicitConfigFile
    ? resolvePathFrom(cwd, options.configFile!)
    : resolve(cwd, '.amadeus', 'config.yaml');
  const configDir = dirname(configFile);

  let configFileExists = false;
  let yamlConfig: ParsedYamlConfig = {};

  const readResult = yield* Effect.tryPromise({
    try: () => readFile(configFile, 'utf8'),
    catch: (cause) => cause,
  }).pipe(Effect.result);

  if (readResult._tag === 'Success') {
    configFileExists = true;
    yamlConfig = yield* parseYamlConfig(readResult.success, configFile, configDir);
  } else {
    const err = readResult.failure as NodeJS.ErrnoException;
    const isNotFound = typeof err === 'object' && err !== null && err.code === 'ENOENT';
    if (isNotFound && !explicitConfigFile) {
      configFileExists = false;
    } else if (isNotFound) {
      return yield* new ConfigError({
        code: 'file_not_found',
        message: `Configuration file not found: "${configFile}"`,
        file: configFile,
        cause: err,
      });
    } else {
      return yield* new ConfigError({
        code: 'read_failed',
        message: `Failed to read configuration file "${configFile}": ${err instanceof Error ? err.message : String(err)}`,
        file: configFile,
        cause: err,
      });
    }
  }

  // 1. Address (env > YAML > default)
  const envAddr = getEnvValue(env, 'AMADEUS_ADDR');
  const rawAddr = envAddr ?? yamlConfig.addr ?? DEFAULT_ADDR;
  const parsedAddr = yield* parseLoopbackAddr(
    rawAddr,
    envAddr === undefined ? { file: configFileExists ? configFile : undefined, line: yamlConfig.addrLine } : undefined,
  );

  // 2. Database (env > YAML > default)
  const envDb = getEnvValue(env, 'AMADEUS_DB');
  const database =
    envDb !== undefined
      ? resolveDatabasePath(cwd, envDb)
      : (yamlConfig.database ?? resolve(cwd, '.amadeus', 'projects.db'));

  // 3. Execution config (env > YAML > default)
  const defaultRoots = deduplicatePaths([cwd, homedir()]);
  const roots = yamlConfig.execution?.roots ?? defaultRoots;

  let maxConcurrent = yamlConfig.execution?.maxConcurrent ?? DEFAULT_MAX_CONCURRENT;
  const envMaxConcurrent = getEnvValue(env, 'AMADEUS_MAX_CONCURRENT');
  if (envMaxConcurrent !== undefined) {
    const parsedMaxConcurrent = /^[1-9][0-9]*$/.test(envMaxConcurrent) ? Number(envMaxConcurrent) : Number.NaN;
    if (!Number.isSafeInteger(parsedMaxConcurrent) || parsedMaxConcurrent < 1) {
      return yield* new ConfigError({
        code: 'invalid_value',
        message: `Environment variable AMADEUS_MAX_CONCURRENT must be a safe integer >= 1, got "${envMaxConcurrent}"`,
      });
    }
    maxConcurrent = parsedMaxConcurrent;
  }

  const gitBin = yamlConfig.execution?.gitBin ?? DEFAULT_GIT_BIN;
  const defaultWorkspaceRoot = isInMemoryDatabasePath(database)
    ? resolve(cwd, '.amadeus', 'workspaces')
    : join(dirname(database), 'workspaces');
  const workspaceRoot = yamlConfig.execution?.workspaceRoot ?? defaultWorkspaceRoot;

  // 4. Web dist dir (env > default)
  const envWebDir = getEnvValue(env, 'AMADEUS_WEB_DIR');
  const webDistDir = envWebDir !== undefined ? resolvePathFrom(cwd, envWebDir) : DEFAULT_WEB_DIST_DIR;

  // 5. Drivers config (env > YAML > default)
  let disableAutoDiscovery = false;
  const envDisableDiscovery = getEnvValue(env, 'AMADEUS_DISABLE_DRIVER_DISCOVERY');
  if (envDisableDiscovery !== undefined) {
    disableAutoDiscovery = yield* parseBoolEnv(envDisableDiscovery, 'AMADEUS_DISABLE_DRIVER_DISCOVERY');
  }

  let enableFakeDriver = false;
  const envEnableFake = getEnvValue(env, 'AMADEUS_ENABLE_FAKE_DRIVER');
  if (envEnableFake !== undefined) {
    enableFakeDriver = yield* parseBoolEnv(envEnableFake, 'AMADEUS_ENABLE_FAKE_DRIVER');
  }

  let dshConfig: ServerDshDriverConfig | undefined = yamlConfig.drivers?.dsh
    ? { ...yamlConfig.drivers.dsh }
    : undefined;
  const envDshBin = getEnvValue(env, 'AMADEUS_DSH_BIN');
  const envDshHome = getEnvValue(env, 'AMADEUS_DSH_HOME') ?? getEnvValue(env, 'DSH_HOME');
  const envDshProfile = getEnvValue(env, 'AMADEUS_DSH_PROFILE');
  const envDshProvider = getEnvValue(env, 'AMADEUS_DSH_PROVIDER');

  if (
    envDshBin !== undefined ||
    envDshHome !== undefined ||
    envDshProfile !== undefined ||
    envDshProvider !== undefined
  ) {
    dshConfig = {
      ...dshConfig,
      ...(envDshBin !== undefined ? { command: [process.execPath, resolvePathFrom(cwd, envDshBin)] } : {}),
      ...(envDshHome !== undefined ? { home: resolvePathFrom(cwd, envDshHome) } : {}),
      ...(envDshProfile !== undefined ? { profile: envDshProfile } : {}),
      ...(envDshProvider !== undefined ? { provider: envDshProvider } : {}),
    };
  }

  let codexConfig: ServerCodexDriverConfig | undefined = yamlConfig.drivers?.codex
    ? { ...yamlConfig.drivers.codex }
    : undefined;
  const envCodexHome = getEnvValue(env, 'CODEX_HOME');
  if (envCodexHome !== undefined) {
    codexConfig = {
      ...codexConfig,
      home: resolvePathFrom(cwd, envCodexHome),
    };
  }

  return {
    addr: parsedAddr.addr,
    host: parsedAddr.host,
    port: parsedAddr.port,
    database,
    configFile,
    configFileExists,
    configDir,
    cwd,
    webDistDir,
    execution: {
      roots,
      maxConcurrent,
      gitBin,
      workspaceRoot,
    },
    drivers: {
      disableAutoDiscovery,
      enableFakeDriver,
      ...(dshConfig !== undefined ? { dsh: dshConfig } : {}),
      ...(codexConfig !== undefined ? { codex: codexConfig } : {}),
    },
    env,
  };
});
