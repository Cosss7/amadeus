import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { APIError, createWorkspaceAPI, sessionAPI, type SessionView, type WorkspaceAPI } from './api.ts';
import { App } from './App.tsx';

type SessionState =
  | { kind: 'loading' }
  | { kind: 'unavailable' }
  | { kind: 'signedOut'; notice: string }
  | { kind: 'signedIn'; account: SessionView; lifetime: AbortController; api: WorkspaceAPI };

const isUnauthorized = (error: unknown) => error instanceof APIError && error.status === 401;

function LoginForm({
  notice,
  disabled,
  onLogin,
}: {
  notice: string;
  disabled: boolean;
  onLogin: (account: SessionView) => void;
}) {
  const [login, setLogin] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const submitting = useRef(false);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (disabled || submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setError('');
    try {
      onLogin(await sessionAPI.login(login, password));
    } catch (cause) {
      setError(isUnauthorized(cause) ? '登录名或密码错误' : '登录失败，请重试');
    } finally {
      setPassword('');
      setBusy(false);
      submitting.current = false;
    }
  };

  return (
    <form id="login-form" className="create-form" onSubmit={(event) => void submit(event)}>
      <h1>登录</h1>
      <fieldset disabled={disabled || busy}>
        <label htmlFor="login-name">登录名</label>
        <input
          id="login-name"
          name="login"
          autoComplete="username"
          autoCapitalize="none"
          spellCheck={false}
          value={login}
          onChange={(event) => setLogin(event.target.value)}
          required
        />
        <label htmlFor="login-password">密码</label>
        <input
          id="login-password"
          name="password"
          type="password"
          autoComplete="current-password"
          value={password}
          onChange={(event) => setPassword(event.target.value)}
          required
        />
        <button type="submit" className="primary">
          {busy ? '登录中…' : '登录'}
        </button>
      </fieldset>
      {error ? (
        <p className="error" role="alert">
          {error}
        </p>
      ) : (
        notice && <p role="status">{notice}</p>
      )}
    </form>
  );
}

export function SessionApp() {
  const [session, setSession] = useState<SessionState>({ kind: 'loading' });
  const [attempt, setAttempt] = useState(0);
  const [signingOut, setSigningOut] = useState(false);
  const [logoutError, setLogoutError] = useState('');
  const logoutInFlight = useRef(false);

  const endSession = useCallback((lifetime: AbortController, notice: string) => {
    lifetime.abort();
    setSession((current) =>
      current.kind === 'signedIn' && current.lifetime === lifetime ? { kind: 'signedOut', notice } : current,
    );
  }, []);

  const openSession = useCallback(
    (account: SessionView) => {
      const lifetime = new AbortController();
      const api = createWorkspaceAPI(lifetime.signal, () => endSession(lifetime, '会话已失效，请重新登录'));
      setLogoutError('');
      setSession({ kind: 'signedIn', account, lifetime, api });
    },
    [endSession],
  );

  useEffect(() => {
    const controller = new AbortController();
    void sessionAPI.current(controller.signal).then(
      (account) => {
        if (!controller.signal.aborted) openSession(account);
      },
      (cause: unknown) => {
        if (controller.signal.aborted) return;
        setSession(isUnauthorized(cause) ? { kind: 'signedOut', notice: '' } : { kind: 'unavailable' });
      },
    );
    return () => controller.abort();
  }, [attempt, openSession]);

  const lifetime = session.kind === 'signedIn' ? session.lifetime : null;
  useEffect(() => () => lifetime?.abort(), [lifetime]);

  const logout = async () => {
    if (session.kind !== 'signedIn' || logoutInFlight.current) return;
    logoutInFlight.current = true;
    setSigningOut(true);
    setLogoutError('');
    try {
      await sessionAPI.logout();
      endSession(session.lifetime, '');
    } catch (cause) {
      if (isUnauthorized(cause)) endSession(session.lifetime, '');
      else if (!session.lifetime.signal.aborted) setLogoutError('退出失败，请重试');
    } finally {
      setSigningOut(false);
      logoutInFlight.current = false;
    }
  };

  if (session.kind === 'signedIn') {
    return (
      <App
        key={session.account.userId}
        account={session.account}
        api={session.api}
        logout={() => void logout()}
        signingOut={signingOut}
        logoutError={logoutError}
      />
    );
  }

  return (
    <div className="app">
      <header className="app-header">
        <span className="brand">Amadeus</span>
      </header>
      <main className="session-panel">
        {session.kind === 'loading' && <p role="status">正在读取会话…</p>}
        {session.kind === 'unavailable' && (
          <>
            <p className="error" role="alert">
              无法读取会话
            </p>
            <button
              type="button"
              onClick={() => {
                setSession({ kind: 'loading' });
                setAttempt((current) => current + 1);
              }}
            >
              重试
            </button>
          </>
        )}
        {session.kind === 'signedOut' && (
          <LoginForm notice={session.notice} disabled={signingOut} onLogin={openSession} />
        )}
      </main>
    </div>
  );
}
