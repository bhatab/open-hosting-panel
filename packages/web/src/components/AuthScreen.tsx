import { useState, type FormEvent } from 'react';

type AuthScreenProps = {
  setup: boolean;
  busy: boolean;
  onSubmit: (username: string, password: string, setup: boolean) => Promise<void>;
};

export function AuthScreen({ setup, busy, onSubmit }: AuthScreenProps) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState('');

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const cleanUsername = username.trim();
    if (!/^[a-zA-Z0-9._-]{3,64}$/.test(cleanUsername)) return setError('Use 3–64 letters, numbers, dots, dashes, or underscores.');
    if (password.length < (setup ? 12 : 1)) return setError(setup ? 'Use at least 12 characters for the password.' : 'Enter your password.');
    if (setup && confirm !== password) return setError('The passwords do not match.');
    setError('');
    void onSubmit(cleanUsername, password, setup);
  }

  return (
    <main className="container-fluid min-vh-100 d-flex align-items-center justify-content-center bg-body-tertiary py-4">
      <section className="card border-0 shadow-sm w-100" style={{ maxWidth: 420 }}>
        <div className="card-body p-4 p-sm-5">
          <div className="d-flex align-items-center gap-3 mb-4"><img width="44" height="44" src="/morrow-panel.svg" alt="" /><span className="fw-semibold">Morrow Panel</span></div>
          <h1 className="h4 mb-2">{setup ? 'Create your account' : 'Sign in'}</h1>
          <p className="text-body-secondary mb-4">{setup ? 'Choose a username and a strong password.' : 'Enter your username and password.'}</p>
          <form onSubmit={submit} noValidate>
            <div className="mb-3"><label className="form-label" htmlFor="auth-username">Username</label><input id="auth-username" className="form-control" autoComplete="username" autoFocus value={username} onChange={(event) => setUsername(event.currentTarget.value)} required /></div>
            <div className="mb-3"><label className="form-label" htmlFor="auth-password">Password</label><input id="auth-password" className="form-control" type="password" autoComplete={setup ? 'new-password' : 'current-password'} value={password} onChange={(event) => setPassword(event.currentTarget.value)} required /></div>
            {setup && <div className="mb-3"><label className="form-label" htmlFor="auth-confirm">Confirm password</label><input id="auth-confirm" className="form-control" type="password" autoComplete="new-password" value={confirm} onChange={(event) => setConfirm(event.currentTarget.value)} required /></div>}
            {error && <div className="alert alert-danger py-2" role="alert">{error}</div>}
            <button className="btn btn-primary w-100" type="submit" disabled={busy}>{busy ? 'Please wait…' : setup ? 'Create account' : 'Sign in'}</button>
          </form>
        </div>
      </section>
    </main>
  );
}
