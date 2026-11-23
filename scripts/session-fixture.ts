import { spawnSync } from 'node:child_process';
import path from 'node:path';

export interface FixtureAccount {
  login: string;
  userId: string;
  displayName: string;
  password: string;
}

export interface FixtureUser {
  userId: string;
  displayName: string;
}

export function accountCommand(executable: string, args: string[], cwd: string): FixtureAccount {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => !['AMADEUS_CONTROL_ADDR', 'AMADEUS_CONTROL_DB'].includes(key.toUpperCase()),
    ),
  );
  const result = spawnSync(executable, args, { cwd, env, encoding: 'utf8', timeout: 10_000, windowsHide: true });
  if (result.status !== 0)
    throw new Error(result.error?.message ?? (result.stderr.trim() || `Account command failed (${result.status})`));
  let account: FixtureAccount;
  try {
    account = JSON.parse(result.stdout) as FixtureAccount;
  } catch {
    throw new Error('Account command returned invalid JSON');
  }
  if (!account.login || !account.userId || !account.displayName || !account.password)
    throw new Error('Account command returned incomplete credentials');
  return account;
}

export function provisionAccount(
  executable: string,
  cwd: string,
  database: string,
  login: string,
  displayName: string,
): FixtureAccount {
  const filename = path.resolve(cwd, database);
  return accountCommand(
    executable,
    ['-create-account', '-addr', '127.0.0.1:1', '-db', filename, '-login', login, '-display-name', displayName],
    path.dirname(filename),
  );
}

export async function openSession(base: string, { login, password }: Pick<FixtureAccount, 'login' | 'password'>) {
  const response = await fetch(base + '/api/session', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ login, password }),
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) throw new Error(`Fixture login failed (HTTP ${response.status})`);
  const cookie = response.headers.get('set-cookie')?.split(';', 1)[0];
  if (!cookie) throw new Error('Fixture login returned no session cookie');
  const user = (await response.json()) as FixtureUser;
  return { cookie, user };
}
