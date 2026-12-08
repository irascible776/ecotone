import { useRef, useState, type FormEvent } from 'react';
import type { AtlasWorld, SessionOwner } from '../../../shared/protocol.js';
import { worldLink } from '../connection/accounts.js';
import { EcosystemBuilder } from './ecosystem_builder.js';
import { LandingBackdrop } from './landing_backdrop.js';

export function LandingPage({ owner, worlds, onOwnerChange }: {
  owner: SessionOwner | null;
  worlds?: AtlasWorld[];
  onOwnerChange: (next: SessionOwner | null) => void;
}) {
  const [authMode, setAuthMode] = useState<'register' | 'login'>('register');
  const [justRegistered, setJustRegistered] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const usernameInput = useRef<HTMLInputElement>(null);

  const ownEntry = owner?.worldId ? worlds?.find(world => world.id === owner.worldId) : undefined;
  const ownName = owner?.worldName ?? ownEntry?.name ?? (owner ? owner.username + '’s colony' : 'Your colony');

  async function submitAuth(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError('');
    const data = Object.fromEntries(new FormData(event.currentTarget));
    const isRegister = authMode === 'register';
    try {
      const response = await fetch(isRegister ? '/api/accounts' : '/api/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(isRegister ? { ...data, deferWorld: true } : data),
      });
      if (!response.ok) {
        setError(response.status === 409 ? 'That username is taken.' :
          response.status === 401 ? 'Username or password is incorrect.' :
          response.status === 429 ? 'Try again in a minute.' :
          response.status === 400 ? 'Use a valid username and at least 8 characters for your password.' :
          'The account service is unavailable.');
        return;
      }
      const account = await response.json() as { owner: SessionOwner };
      if (!isRegister && account.owner.worldId) {
        location.assign(worldLink(account.owner.worldId));
        return;
      }
      setJustRegistered(isRegister);
      onOwnerChange(account.owner);
    } catch {
      setError('The account service is unavailable.');
    } finally {
      setBusy(false);
    }
  }

  async function logout() {
    setError('');
    try {
      const response = await fetch('/api/session', { method: 'DELETE' });
      if (!response.ok) throw new Error();
      setJustRegistered(false);
      onOwnerChange(null);
    } catch {
      setError('Could not sign out. Try again.');
    }
  }

  function jumpToLogin() {
    setAuthMode('login');
    setError('');
    usernameInput.current?.focus();
  }

  return <section className="landing_frame" aria-label="Welcome to Ecotone">
    <LandingBackdrop />
    <div className="landing_foreground">
      <header className="landing_header">
        <div className="brand">
          <div className="brand-mark" aria-hidden="true">E</div>
          <div>
            <h1>Ecotone</h1>
            <p>Persistent Autonomous Colony</p>
          </div>
        </div>
        <nav className="landing_nav" aria-label="Landing navigation">
          <a className="btn_secondary" href="/?view=atlas">Spectate Ecosystems</a>
          {owner ? <>
            <span className="user_badge">@{owner.username}</span>
            <button type="button" className="btn_secondary" onClick={() => void logout()}>Sign out</button>
          </> : <button type="button" className="btn_primary" onClick={jumpToLogin}>Sign in</button>}
        </nav>
      </header>

      <div className="landing_content">
        <div className="landing_grid">
          <div className="hero_col">
            <p className="hero_eyebrow">Live Simulation · 1 real minute = 1 game hour</p>

            <h2>A valley that grows, learns, and lives on its own.</h2>

            <p className="hero_copy">
              Seed a 40 × 40 ecosystem with your first colonists. Even when nobody is watching, they forage, farm depleted soil, build shelters, mentor one another, and raise new generations.
            </p>

            <p className="hero_points">
              Choose starting bots &amp; roles · Traits &amp; habits evolve in-game · Public live spectating
            </p>

            <a className="hero_link" href={worldLink('alder-basin')}>Watch Alder Basin live without an account →</a>
          </div>

          <div className="landing_card action_card">
            {!owner && <div className="auth_panel">
              <div className="panel_head">
                <h2>Enter Ecotone</h2>
                <p className="muted_copy">Username &amp; password only — no email required.</p>
              </div>

              <div className="mode_switch" role="tablist" aria-label="Account mode">
                <button type="button" role="tab" aria-selected={authMode === 'register'}
                  className={authMode === 'register' ? 'btn_primary' : 'tab_muted'}
                  onClick={() => { setAuthMode('register'); setError(''); }}>
                  New Player
                </button>
                <button type="button" role="tab" aria-selected={authMode === 'login'}
                  className={authMode === 'login' ? 'btn_primary' : 'tab_muted'}
                  onClick={() => { setAuthMode('login'); setError(''); }}>
                  Returning Player
                </button>
              </div>

              <form className="landing_auth_form" onSubmit={event => void submitAuth(event)}>
                <label className="field_group">
                  <span>Username</span>
                  <input ref={usernameInput} name="username" type="text" autoComplete="username" required
                    minLength={3} maxLength={24} placeholder="e.g. alder_keeper" />
                  <small className="muted_copy">3–24 lowercase letters, numbers, hyphens, or underscores</small>
                </label>
                <label className="field_group">
                  <span>Password</span>
                  <input name="password" type="password"
                    autoComplete={authMode === 'register' ? 'new-password' : 'current-password'}
                    required minLength={8} maxLength={128} placeholder="At least 8 characters" />
                </label>
                <button type="submit" className="btn_primary full_width" disabled={busy}>
                  {busy ? 'Checking…' : authMode === 'register' ? 'Continue to Create Ecosystem →' : 'Sign In to My Ecosystem →'}
                </button>
              </form>

              <p className="muted_copy">
                Returning on the same browser skips login automatically for 30 days.
              </p>
              {error && <p className="form_error" role="alert">{error}</p>}
            </div>}

            {owner && !owner.worldId && <EcosystemBuilder username={owner.username} initialOpen={justRegistered} />}

            {owner && owner.worldId && <div className="returning_panel">
              <div className="panel_head builder_head">
                <div>
                  <span className="status_tag live_text">Signed in as @{owner.username}</span>
                  <h2>{ownName}</h2>
                  <p className="muted_copy">Your persistent ecosystem continues running on the server.</p>
                </div>
                {ownEntry?.day !== undefined && <span className="amber_pill">Day {ownEntry.day}</span>}
              </div>

              <div className="summary_stats">
                <div className="summary_box">
                  <span className="muted_copy">Status</span>
                  <strong>{ownEntry?.population !== undefined ? 'Active on server' : 'Provisioning…'}</strong>
                </div>
                <div className="summary_box">
                  <span className="muted_copy">Organisms</span>
                  <strong>{ownEntry?.population ?? '—'}</strong>
                </div>
                <div className="summary_box">
                  <span className="muted_copy">Access</span>
                  <strong>Owner controls</strong>
                </div>
              </div>

              <div className="builder_actions">
                <a className="btn_primary flex_grow" href={worldLink(owner.worldId)}>Open My Ecosystem →</a>
                <a className="btn_secondary" href="/?view=atlas">Spectate Others</a>
              </div>
              {error && <p className="form_error" role="alert">{error}</p>}
            </div>}
          </div>
        </div>
      </div>
    </div>
  </section>;
}
