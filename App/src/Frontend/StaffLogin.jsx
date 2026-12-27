import { useState } from 'react';
import { apiFetch, setSession } from './api.js';
import '../Styling/Portal.css';

export default function StaffLogin({ role, title, subtitle, demoUser, demoPass, onSuccess, onNavigate }) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function submit(e) {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      const data = await apiFetch('/staff/signin', {
        method: 'POST',
        body: { username, password },
      });
      if (data.user.role !== role) {
        throw new Error(`Please sign in with the ${role.toUpperCase()} account (${demoUser}).`);
      }
      setSession(role, data.token, data.user);
      onSuccess(data.user);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="portal-shell staff-login-shell">
      <div className="staff-login-card">
        <button type="button" className="back-link" onClick={() => onNavigate('/')}>← Back to Dellivery</button>
        <h1>{title}</h1>
        <p className="muted-note">{subtitle}</p>
        <div className="demo-creds" role="note">
          <span>Prototype account:</span>
          <code>{demoUser}</code> / <code>{demoPass}</code>
          <button
            type="button"
            className="btn-ghost-sm"
            onClick={() => { setUsername(demoUser); setPassword(demoPass); }}
          >
            Fill
          </button>
        </div>
        <form onSubmit={submit} className="stack-form">
          <label>
            Username
            <input required value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="username" />
          </label>
          <label>
            Password
            <input required type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" />
          </label>
          <button type="submit" className="primary" disabled={busy}>
            {busy ? 'Signing in…' : 'Sign In'}
          </button>
        </form>
        {error && <p className="alert-error" role="alert">{error}</p>}
      </div>
    </div>
  );
}
