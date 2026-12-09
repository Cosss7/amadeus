import { describe, expect, it } from '@effect/vitest';
import { getPathExtEnv, lookPath } from './path-utils.ts';

describe('@amadeus/drivers path-utils', () => {
  it('skips extensionless Unix shims and non-spawnable extensions on Windows', () => {
    const files = new Set(
      [
        'C:\\nvm\\installs\\v26\\codex',
        'C:\\nvm\\installs\\v26\\codex.ps1',
        'C:\\nvm\\installs\\v26\\codex.cmd',
        'C:\\nvm\\.nodejs\\codex.exe',
      ].map((p) => p.toLowerCase()),
    );
    const isFile = (filePath: string) => files.has(filePath.toLowerCase());

    // When installs\v26 precedes .nodejs, lookPath must pick codex.cmd (never extensionless codex or codex.ps1).
    expect(
      lookPath(
        'codex',
        {
          PATH: 'C:\\nvm\\installs\\v26;C:\\nvm\\.nodejs',
          PATHEXT: '.COM;.EXE;.BAT;.CMD;.VBS;.JS;.PS1',
        },
        { platform: 'win32', isFile },
      ),
    ).toBe('C:\\nvm\\installs\\v26\\codex.cmd');

    // When .nodejs precedes installs\v26, lookPath picks codex.exe.
    expect(
      lookPath(
        'codex',
        {
          Path: 'C:\\nvm\\.nodejs;C:\\nvm\\installs\\v26',
        },
        { platform: 'win32', isFile },
      ),
    ).toBe('C:\\nvm\\.nodejs\\codex.exe');

    // When only extensionless codex and codex.ps1 exist in an earlier dir, lookPath continues to later dir.
    const onlyShFiles = new Set(
      ['C:\\nvm\\installs\\v26\\codex', 'C:\\nvm\\installs\\v26\\codex.ps1', 'C:\\nvm\\.nodejs\\codex.exe'].map((p) =>
        p.toLowerCase(),
      ),
    );
    expect(
      lookPath(
        'codex',
        { PATH: 'C:\\nvm\\installs\\v26;C:\\nvm\\.nodejs' },
        { platform: 'win32', isFile: (p) => onlyShFiles.has(p.toLowerCase()) },
      ),
    ).toBe('C:\\nvm\\.nodejs\\codex.exe');

    // Only extensionless file in PATH -> not found on Windows.
    expect(
      lookPath(
        'codex',
        { PATH: 'C:\\nvm\\installs\\v26' },
        { platform: 'win32', isFile: (p) => onlyShFiles.has(p.toLowerCase()) },
      ),
    ).toBeUndefined();

    expect(getPathExtEnv({ PATHEXT: '.COM;.EXE;.BAT;.CMD;.VBS;.JS' }, 'win32')).toEqual([
      '.com',
      '.exe',
      '.bat',
      '.cmd',
    ]);
  });

  it('resolves executable files on POSIX platforms', () => {
    const posixFiles = new Set(['/usr/local/bin/codex', '/opt/dsh/bin/dsh']);
    const isFile = (filePath: string) => posixFiles.has(filePath);

    expect(lookPath('codex', { PATH: '/usr/bin:/usr/local/bin' }, { platform: 'linux', isFile })).toBe(
      '/usr/local/bin/codex',
    );
    expect(lookPath('/opt/dsh/bin/dsh', {}, { platform: 'darwin', isFile })).toBe('/opt/dsh/bin/dsh');
    expect(lookPath('/opt/dsh/bin/missing', {}, { platform: 'darwin', isFile })).toBeUndefined();
    expect(getPathExtEnv({}, 'linux')).toEqual(['']);
  });
});
