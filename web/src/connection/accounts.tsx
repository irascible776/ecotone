import { useState, type FormEvent } from 'react';
import type { SessionOwner } from '../../../shared/protocol.js';

export const worldLink = (id: string) => '/?world=' + encodeURIComponent(id);

export function AccountNav({ owner, activeView }: { owner: SessionOwner | null; activeView?: 'atlas' | 'world' }) {
  const [mode, setMode] = useState<'login' | 'register'>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError('');
    const data = Object.fromEntries(new FormData(event.currentTarget));
    const isRegister = mode === 'register';
    try {
      const response = await fetch(isRegister ? '/api/accounts' : '/api/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(isRegister ? { ...data, deferWorld: true } : data),
      });
      if (!response.ok) {
        const explanation = response.status === 409 ? 'That username is taken.' :
          response.status === 401 ? 'Username or password is incorrect.' : response.status === 429 ? 'Try again in a minute.' :
          response.status === 400 ? 'Use a valid username and at least eight characters for your password.' : 'The account service is unavailable.';
        setError(explanation);
        return;
      }
      const account = await response.json() as { owner: SessionOwner };
      location.assign(account.owner.worldId ? worldLink(account.owner.worldId) : '/');
    } catch { setError('The account service is unavailable.'); }
    finally { setBusy(false); }
  }
  async function logout() {
    setError('');
    try {
      const response = await fetch('/api/session', { method: 'DELETE' });
      if (!response.ok) throw new Error();
      location.reload();
    } catch { setError('Could not sign out. Try again.'); }
  }

  return <div className="world_nav">
    <nav aria-label="World navigation">
      <a className="nav_item" href="/">Home</a>
      <a className={activeView === 'atlas' ? 'nav_item nav_active' : 'nav_item'} href="/?view=atlas">World atlas</a>
      {owner ? <>
        {owner.worldId ? <a className={activeView === 'world' ? 'nav_item nav_active' : 'nav_item'} href={worldLink(owner.worldId)}>My world</a> :
          <a className="nav_item" href="/">Create ecosystem</a>}
        <span className="nav_user">@{owner.username}</span>
        <button type="button" className="nav_item" onClick={() => void logout()}>Sign out</button>
      </> :
        <div className="nav_auth_group">
          <button type="button" className={mode === 'login' ? 'nav_item nav_active' : 'nav_item'} aria-expanded={mode === 'login'} onClick={() => { setMode(mode === 'login' ? undefined : 'login'); setError(''); }}>Sign in</button>
          <button type="button" className="nav_item nav_primary" aria-expanded={mode === 'register'} onClick={() => { setMode(mode === 'register' ? undefined : 'register'); setError(''); }}>Create account</button>
        </div>}
    </nav>
    {mode && !owner && <form key={mode} className="auth_form" onSubmit={event => void submit(event)}>
      <label>Username<input name="username" autoComplete="username" required minLength={3} maxLength={24} /></label>
      <label>Password<input name="password" type="password" autoComplete={mode === 'register' ? 'new-password' : 'current-password'} minLength={8} maxLength={128} required /></label>
      <button type="submit" disabled={busy}>{mode === 'register' ? 'Continue to setup' : 'Sign in'}</button>
    </form>}
    {error && <p role="alert">{error}</p>}
  </div>;
}
