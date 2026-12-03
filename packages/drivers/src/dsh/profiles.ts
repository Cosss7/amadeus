import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Predicate } from 'effect';
import { parse as parseYaml } from 'yaml';

export const DEFAULT_DSH_WORKER_PROFILE = 'sdk' as const;
export const RETIRED_DSH_WORKER_PROFILE = 'sdk-minimal' as const;
export const DSH_ROUTER_PROFILE_NAME = 'amadeus-router' as const;

const DISALLOWED_PROFILES = new Set([
  '.',
  '..',
  'node_modules',
  'web',
  'desktop',
  'headless',
  'acp',
  DSH_ROUTER_PROFILE_NAME,
]);
const SDK_BUNDLES = new Set(['@deepseek-ai/dsh-sdk-app', '@deepseek-ai/dsh-sdk-minimal']);
const NON_SDK_BUNDLES = new Set(['@deepseek-ai/dsh-web-app', '@deepseek-ai/dsh-headless', '@deepseek-ai/dsh-acp-app']);
const SDK_SERVER_PACKAGE = '@deepseek-ai/dsh-sdk-jsonrpc-server';

/**
 * Validates profile names including legacy profiles already stored on existing Workers.
 */
export function isValidDshProfile(name: string): boolean {
  if (
    name.length === 0 ||
    name !== name.trim() ||
    name.includes('/') ||
    name.includes('\\') ||
    /[\u0000-\u001f\u007f]/.test(name)
  ) {
    return false;
  }
  return !DISALLOWED_PROFILES.has(name.toLowerCase());
}

/**
 * Validates profile names selectable for new Worker registrations and deployment defaults.
 */
export function isSelectableDshProfile(name: string): boolean {
  return isValidDshProfile(name) && name.toLowerCase() !== RETIRED_DSH_WORKER_PROFILE;
}

function declaresSdkProfile(profileDir: string): boolean {
  let manifestRaw: string;
  try {
    manifestRaw = readFileSync(join(profileDir, 'package.json'), 'utf8');
  } catch {
    return false;
  }

  let manifest: unknown;
  try {
    manifest = JSON.parse(manifestRaw);
  } catch {
    return false;
  }

  if (Predicate.isObject(manifest)) {
    const dsh = (manifest as Record<string, unknown>)['dsh'];
    if (Predicate.isObject(dsh)) {
      const profile = (dsh as Record<string, unknown>)['profile'];
      if (Predicate.isObject(profile)) {
        const bundles = (profile as Record<string, unknown>)['bundles'];
        if (Array.isArray(bundles)) {
          const bundleNames = bundles.filter((item): item is string => typeof item === 'string');
          if (bundleNames.some((bundle) => SDK_BUNDLES.has(bundle))) {
            return true;
          }
          if (bundleNames.some((bundle) => NON_SDK_BUNDLES.has(bundle))) {
            return false;
          }
        }
      }
    }
  }

  let patchRaw: string;
  try {
    patchRaw = readFileSync(join(profileDir, 'cordis.patch.yml'), 'utf8');
  } catch {
    return false;
  }

  let patches: unknown;
  try {
    patches = parseYaml(patchRaw);
  } catch {
    return false;
  }

  if (!Array.isArray(patches)) {
    return false;
  }

  for (const patch of patches) {
    if (!Predicate.isObject(patch)) {
      continue;
    }
    const insert = (patch as Record<string, unknown>)['insert'];
    if (!Array.isArray(insert)) {
      continue;
    }
    for (const row of insert) {
      if (!Predicate.isObject(row)) {
        continue;
      }
      const rowRecord = row as Record<string, unknown>;
      if (
        rowRecord['name'] === SDK_SERVER_PACKAGE &&
        (rowRecord['disabled'] === undefined || rowRecord['disabled'] === false)
      ) {
        return true;
      }
    }
  }

  return false;
}

/**
 * Discovers selectable SDK profiles under `home/profiles` purely read-only without booting dsh.
 */
export function discoverDshProfiles(home: string, configuredProfile: string): readonly string[] {
  const profiles: Array<string> = [DEFAULT_DSH_WORKER_PROFILE];
  if (isSelectableDshProfile(configuredProfile) && !profiles.includes(configuredProfile)) {
    profiles.push(configuredProfile);
  }

  if (home.trim().length === 0) {
    return profiles;
  }

  const profilesRoot = join(home, 'profiles');
  let entries;
  try {
    entries = readdirSync(profilesRoot, { withFileTypes: true });
  } catch {
    return profiles;
  }

  for (const entry of entries) {
    const name = entry.name;
    if (!isSelectableDshProfile(name) || profiles.includes(name)) {
      continue;
    }
    if ((entry.isDirectory() || entry.isSymbolicLink()) && declaresSdkProfile(join(profilesRoot, name))) {
      profiles.push(name);
    }
  }

  return profiles;
}
