import { useCallback, useEffect, useState } from 'react';
import { apiFetch, clearSession, formatAge, formatIstTime, getSession } from './api.js';
import StaffLogin from './StaffLogin.jsx';
import TimelineView from './TimelineView.jsx';
import '../Styling/Portal.css';

export default function TmsPortal({ onNavigate }) {
  const [user, setUser] = useState(() => getSession('tms')?.user || null);
  const [tab, setTab] = useState('open');
  const [ndrs, setNdrs] = useState([]);
  const [statusInfo, setStatusInfo] = useState(null);
  const [selectedAwb, setSelectedAwb] = useState('');
  const [timeline, setTimeline] = useState([]);
  const [sandboxForm, setSandboxForm] = useState({ reason_code: 'CUSTOMER_NOT_REACHABLE', language: 'en', customer_name: 'Demo Buyer' });
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const loadNdrs = useCallback(async () => {
    if (!user) return;
    try {
      const [nRes, sRes] = await Promise.all([
        apiFetch('/tms/ndrs', { scope: 'tms' }),
        apiFetch('/tms/status', { scope: 'tms' }),
      ]);
      setNdrs(nRes.ndrs || []);
      setStatusInfo(sRes);
    } catch (err) {
      setError(err.message);
    }
  }, [user]);

  useEffect(() => {
    loadNdrs();
  }, [loadNdrs]);

  async function viewTimeline(awb) {
    setSelectedAwb(awb);
    try {
      const data = await apiFetch(`/tms/shipments/${encodeURIComponent(awb)}/timeline`, { scope: 'tms' });
      setTimeline(data.timeline || []);
    } catch (err) {
      setError(err.message);
    }
  }

  async function syncSandbox() {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const res = await apiFetch('/tms/sync', { method: 'POST', scope: 'tms', body: { maxPages: 2 } });
      setNotice(`Synced ${res.fetched} open NDRs from TMS sandbox (${res.created} new chats created).`);
      await loadNdrs();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function createTestNdr(e) {
    e.preventDefault();
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const res = await apiFetch('/tms/sandbox-ndr', { method: 'POST', scope: 'tms', body: sandboxForm });
      setNotice(`Created sandbox NDR ${res.conversation?.awb || ''}! WhatsApp chat link is ready.`);
      await loadNdrs();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  if (!user) {
    return (
      <StaffLogin
        role="tms"
        title="TMS Console (/TMS)"
        subtitle="Review NDR reports sorted by age, sync the TMS sandbox, and inspect write-back timelines."
        demoUser="tms"
        demoPass="tms123"
        onSuccess={setUser}
        onNavigate={onNavigate}
      />
    );
  }

  const openNdrs = ndrs.filter((n) => n.status === 'open' || n.status === 'human');
  const successNdrs = ndrs.filter((n) => n.status === 'rescued');
  const failedNdrs = ndrs.filter((n) => n.status === 'failed');
  const visible = tab === 'success' ? successNdrs : tab === 'failed' ? failedNdrs : openNdrs;

  return (
    <div className="portal-shell">
      <header className="portal-header">
        <div className="portal-brand">
          <div>
            <h1>TMS Console (/TMS)</h1>
            <span>Signed in as {user.name} · Sorted oldest-first by age</span>
          </div>
        </div>
        <div className="portal-header-actions">
          <button type="button" className="portal-nav-btn" onClick={() => onNavigate('/OPS')}>Open OPS</button>
          <button type="button" className="portal-nav-btn" onClick={() => onNavigate('/')}>Home</button>
          <button type="button" className="portal-nav-btn" onClick={loadNdrs}>Refresh</button>
          <button type="button" className="portal-nav-btn" onClick={() => { clearSession('tms'); setUser(null); }}>Sign Out</button>
        </div>
      </header>

      <main className="portal-main">
        {notice && <div className="alert-ok" role="status">{notice}</div>}
        {error && <div className="alert-error" role="alert">{error}</div>}

        <div className="card" style={{ marginBottom: 16 }}>
          <div className="section-heading">
            <div>
              <h3>TMS Sandbox Connection</h3>
              <p className="muted-note">
                {statusInfo?.tmsConfigured
                  ? `Connected to ${statusInfo.tmsBaseUrl} (rate limit 30 req/min/key, Idempotency-Key enabled)`
                  : 'TMS_API_KEY not set in App/.env — local shop NDRs work; add a sandbox key to sync live TMS NDRs.'}
              </p>
            </div>
            <div className="action-row">
              <button type="button" className="btn-dark-sm" disabled={busy || !statusInfo?.tmsConfigured} onClick={syncSandbox}>
                Sync Sandbox NDRs
              </button>
            </div>
          </div>

          {statusInfo?.tmsConfigured && (
            <form onSubmit={createTestNdr} className="filters-bar" style={{ marginBottom: 0 }}>
              <label>
                Reason
                <select value={sandboxForm.reason_code} onChange={(e) => setSandboxForm({ ...sandboxForm, reason_code: e.target.value })}>
                  <option value="CUSTOMER_NOT_REACHABLE">CUSTOMER_NOT_REACHABLE</option>
                  <option value="ADDRESS_ISSUE">ADDRESS_ISSUE</option>
                  <option value="COD_NOT_READY">COD_NOT_READY</option>
                  <option value="CUSTOMER_REFUSED">CUSTOMER_REFUSED</option>
                  <option value="FUTURE_DELIVERY_REQUESTED">FUTURE_DELIVERY_REQUESTED</option>
                </select>
              </label>
              <label>
                Language
                <select value={sandboxForm.language} onChange={(e) => setSandboxForm({ ...sandboxForm, language: e.target.value })}>
                  <option value="en">en</option>
                  <option value="hi">hi</option>
                  <option value="ta">ta</option>
                  <option value="hinglish">hinglish</option>
                </select>
              </label>
              <label>
                Customer Name
                <input value={sandboxForm.customer_name} onChange={(e) => setSandboxForm({ ...sandboxForm, customer_name: e.target.value })} />
              </label>
              <button type="submit" className="btn-primary-sm" disabled={busy}>Create Test NDR</button>
            </form>
          )}
        </div>

        <div className="tab-bar" role="tablist">
          <button type="button" className={`tab-btn ${tab === 'open' ? 'active' : ''}`} onClick={() => setTab('open')}>
            NDR reports ({openNdrs.length})
          </button>
          <button type="button" className={`tab-btn ${tab === 'success' ? 'active' : ''}`} onClick={() => setTab('success')}>
            Success NDR ({successNdrs.length})
          </button>
          <button type="button" className={`tab-btn ${tab === 'failed' ? 'active' : ''}`} onClick={() => setTab('failed')}>
            Failed NDR ({failedNdrs.length})
          </button>
        </div>

        <div className="card table-wrap">
          {!visible.length ? (
            <p className="muted-note">No NDRs in this tab.</p>
          ) : (
            <table>
              <thead>
                <tr>
                  <th>Age</th>
                  <th>AWB / NDR</th>
                  <th>Brand</th>
                  <th>Reason</th>
                  <th>Outcome / Changes</th>
                  <th>Source</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {visible.map((n) => (
                  <tr key={n.id} className="clickable-row" onClick={() => viewTimeline(n.awb)}>
                    <td><strong>{formatAge(n.attemptedAt || n.createdAt)}</strong><br /><span className="muted-note">{formatIstTime(n.attemptedAt || n.createdAt)}</span></td>
                    <td><strong>{n.awb}</strong><br /><span className="muted-note">{n.ndrId}</span></td>
                    <td>{n.brand}</td>
                    <td>{n.reasonCode}</td>
                    <td>
                      <span className={`badge ${n.status === 'rescued' ? 'badge-green' : n.status === 'failed' ? 'badge-red' : 'badge-amber'}`}>
                        {n.outcome || n.status}
                      </span>
                      {n.outcomePayload && (
                        <div className="muted-note">{JSON.stringify(n.outcomePayload)}</div>
                      )}
                    </td>
                    <td>
                      <span className={`badge ${n.source === 'local' ? 'badge-local' : 'badge-green'}`}>
                        {n.source === 'local' ? 'Local (not TMS)' : 'TMS Sandbox'}
                      </span>
                    </td>
                    <td>
                      <div className="action-row" onClick={(e) => e.stopPropagation()}>
                        <a className="btn-ghost-sm" href={n.chatUrl} target="_blank" rel="noreferrer">Open Chat</a>
                        <button type="button" className="btn-ghost-sm" onClick={() => viewTimeline(n.awb)}>Timeline</button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>

        {selectedAwb && (
          <div className="card" style={{ marginTop: 16 }}>
            <div className="section-heading">
              <h3>Shipment Timeline — {selectedAwb}</h3>
              <button type="button" className="btn-ghost-sm" onClick={() => setSelectedAwb('')}>Close</button>
            </div>
            <TimelineView timeline={timeline} />
          </div>
        )}
      </main>
    </div>
  );
}
