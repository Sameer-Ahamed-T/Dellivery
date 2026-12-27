import { useCallback, useEffect, useState } from 'react';
import { apiFetch, clearSession, formatAge, formatIstTime, getSession } from './api.js';
import BrandLogo from './BrandLogo.jsx';
import StaffLogin from './StaffLogin.jsx';
import TimelineView from './TimelineView.jsx';
import BrandSettings from './BrandSettings.jsx';
import EvalPanel from './EvalPanel.jsx';
import '../Styling/Portal.css';

export default function OpsPortal({ onNavigate }) {
  const [user, setUser] = useState(() => getSession('ops')?.user || null);
  const [tab, setTab] = useState('open'); // open | rescued | failed | brands | eval
  const [metrics, setMetrics] = useState(null);
  const [conversations, setConversations] = useState([]);
  const [facets, setFacets] = useState({ brands: [], reasons: [], languages: [] });
  const [filters, setFilters] = useState({ reason: '', brand: '', language: '', date: '' });
  const [selectedId, setSelectedId] = useState('');
  const [detail, setDetail] = useState(null);
  const [opsReply, setOpsReply] = useState('');
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const statusParam = tab === 'rescued' ? 'rescued' : tab === 'failed' ? 'failed' : tab === 'open' ? 'open' : '';

  const loadOverview = useCallback(async () => {
    if (!user) return;
    try {
      const qs = new URLSearchParams();
      if (statusParam) qs.set('status', statusParam);
      if (filters.reason) qs.set('reason', filters.reason);
      if (filters.brand) qs.set('brand', filters.brand);
      if (filters.language) qs.set('language', filters.language);
      if (filters.date) qs.set('date', filters.date);

      const data = await apiFetch(`/ops/overview?${qs.toString()}`, { scope: 'ops' });
      setMetrics(data.metrics);
      setConversations(data.conversations || []);
      setFacets(data.facets || { brands: [], reasons: [], languages: [] });
    } catch (err) {
      setError(err.message);
    }
  }, [user, statusParam, filters]);

  const loadDetail = useCallback(async (id) => {
    if (!id || !user) return;
    try {
      const data = await apiFetch(`/ops/conversations/${encodeURIComponent(id)}`, { scope: 'ops' });
      setDetail(data);
    } catch (err) {
      setError(err.message);
    }
  }, [user]);

  useEffect(() => {
    loadOverview();
  }, [loadOverview]);

  useEffect(() => {
    if (selectedId) loadDetail(selectedId);
  }, [selectedId, loadDetail]);

  if (!user) {
    return (
      <StaffLogin
        role="ops"
        title="OPS Rescue Console (/OPS)"
        subtitle="Monitor live NDR conversations, take over chats, open unguessable WhatsApp links, inspect timelines, and configure brands."
        demoUser="ops"
        demoPass="ops123"
        onSuccess={setUser}
        onNavigate={onNavigate}
      />
    );
  }

  async function doAction(path, body = undefined, successMsg = '') {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const res = await apiFetch(path, { method: 'POST', scope: 'ops', body });
      if (res.conversation && res.timeline) setDetail({ conversation: res.conversation, timeline: res.timeline });
      if (successMsg) setNotice(successMsg);
      await loadOverview();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function sendReply(e) {
    e.preventDefault();
    if (!selectedId || !opsReply.trim()) return;
    await doAction(`/ops/conversations/${selectedId}/reply`, { text: opsReply.trim() }, 'Reply sent.');
    setOpsReply('');
  }

  function copyChatLink(chatUrl) {
    const full = `${window.location.origin}${chatUrl}`;
    navigator.clipboard?.writeText(full);
    setNotice(`Copied unguessable WhatsApp chat link: ${full}`);
  }

  const activeConv = detail?.conversation;

  return (
    <div className="portal-shell">
      <header className="portal-header">
        <div className="portal-brand">
          <div>
            <h1>OPS Rescue Console (/OPS)</h1>
            <span>Signed in as {user.name} · Live conversations, metrics & brand guardrails</span>
          </div>
        </div>
        <div className="portal-header-actions">
          <button type="button" className="portal-nav-btn" onClick={() => onNavigate('/TMS')}>TMS</button>
          <button type="button" className="portal-nav-btn" onClick={() => onNavigate('/')}>Home</button>
          <button type="button" className="portal-nav-btn" onClick={() => { loadOverview(); if (selectedId) loadDetail(selectedId); }}>Refresh</button>
          <button type="button" className="portal-nav-btn" onClick={() => { clearSession('ops'); setUser(null); }}>Sign Out</button>
        </div>
      </header>

      <main className="portal-main">
        {notice && <div className="alert-ok" role="status">{notice}</div>}
        {error && <div className="alert-error" role="alert">{error}</div>}

        {metrics && (
          <div className="kpi-grid" aria-label="Operations metrics">
            <div className="kpi-card"><div className="kpi-label">Contacted</div><div className="kpi-value">{metrics.contacted}</div></div>
            <div className="kpi-card"><div className="kpi-label">Resolved</div><div className="kpi-value">{metrics.resolved}</div></div>
            <div className="kpi-card"><div className="kpi-label">Rescued %</div><div className="kpi-value">{metrics.rescuedPct}%</div></div>
            <div className="kpi-card"><div className="kpi-label">RTO Rate</div><div className="kpi-value">{metrics.rtoRate}%</div></div>
            <div className="kpi-card"><div className="kpi-label">Re-attempt Success</div><div className="kpi-value">{metrics.reattemptSuccessPct}%</div></div>
            <div className="kpi-card"><div className="kpi-label">Avg Time to Resolve</div><div className="kpi-value">{metrics.avgResolveMinutes}m</div></div>
            <div className="kpi-card"><div className="kpi-label">Cost / Rescued</div><div className="kpi-value">₹{metrics.costPerRescuedInr}</div></div>
          </div>
        )}

        <div className="tab-bar" role="tablist">
          <button type="button" className={`tab-btn ${tab === 'open' ? 'active' : ''}`} onClick={() => setTab('open')}>Open NDR</button>
          <button type="button" className={`tab-btn ${tab === 'rescued' ? 'active' : ''}`} onClick={() => setTab('rescued')}>Success by chatbot</button>
          <button type="button" className={`tab-btn ${tab === 'failed' ? 'active' : ''}`} onClick={() => setTab('failed')}>Failed</button>
          <button type="button" className={`tab-btn ${tab === 'brands' ? 'active' : ''}`} onClick={() => setTab('brands')}>Brand Settings</button>
          <button type="button" className={`tab-btn ${tab === 'eval' ? 'active' : ''}`} onClick={() => setTab('eval')}>Eval (300 Samples)</button>
        </div>

        {tab === 'brands' && <BrandSettings />}
        {tab === 'eval' && <EvalPanel />}

        {(tab === 'open' || tab === 'rescued' || tab === 'failed') && (
          <>
            <div className="filters-bar">
              <label>
                Reason
                <select value={filters.reason} onChange={(e) => setFilters({ ...filters, reason: e.target.value })}>
                  <option value="">All reasons</option>
                  {facets.reasons.map((r) => <option key={r} value={r}>{r}</option>)}
                </select>
              </label>
              <label>
                Brand
                <select value={filters.brand} onChange={(e) => setFilters({ ...filters, brand: e.target.value })}>
                  <option value="">All brands</option>
                  {facets.brands.map((b) => <option key={b} value={b}>{b}</option>)}
                </select>
              </label>
              <label>
                Language
                <select value={filters.language} onChange={(e) => setFilters({ ...filters, language: e.target.value })}>
                  <option value="">All languages</option>
                  {facets.languages.map((l) => <option key={l} value={l}>{l}</option>)}
                </select>
              </label>
              <label>
                Date
                <input type="date" value={filters.date} onChange={(e) => setFilters({ ...filters, date: e.target.value })} />
              </label>
              <button type="button" className="btn-ghost-sm" onClick={() => setFilters({ reason: '', brand: '', language: '', date: '' })}>
                Clear
              </button>
            </div>

            <div className="ops-split">
              <div className="conv-list">
                {!conversations.length && (
                  <div className="card"><p className="muted-note">No conversations match this tab and filter.</p></div>
                )}
                {conversations.map((c) => (
                  <button
                    type="button"
                    key={c.id}
                    className={`conv-list-item ${selectedId === c.id ? 'active' : ''}`}
                    onClick={() => setSelectedId(c.id)}
                  >
                    <div className="conv-row-top">
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                        <BrandLogo brand={c.brand} size={24} />
                        <strong>{c.awb}</strong>
                      </span>
                      <span className={`badge ${c.status === 'rescued' ? 'badge-green' : c.status === 'failed' ? 'badge-red' : c.mode === 'human' ? 'badge-blue' : 'badge-amber'}`}>
                        {c.mode === 'human' && c.status !== 'rescued' && c.status !== 'failed' ? 'HUMAN' : c.status}
                      </span>
                    </div>
                    <div className="muted-note">
                      {c.brand} · {c.reasonCode} · {c.language} · {formatAge(c.updatedAt)}
                    </div>
                    <div className="action-row">
                      <span className={`badge ${c.source === 'local' ? 'badge-local' : 'badge-green'}`}>
                        {c.source === 'local' ? 'Local' : 'TMS Sandbox'}
                      </span>
                      {c.outcome && <span className="badge badge-gray">{c.outcome}</span>}
                    </div>
                  </button>
                ))}
              </div>

              <div className="card">
                {!activeConv ? (
                  <p className="muted-note">Select a conversation to view the full chat, unguessable WhatsApp chat link, controls, and shipment timeline.</p>
                ) : (
                  <>
                    <div className="section-heading">
                      <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                        <BrandLogo brand={activeConv.brand} size={38} />
                        <div>
                          <h3>{activeConv.awb} · {activeConv.brand}</h3>
                          <span className="muted-note">
                            {activeConv.customer?.displayName} ({activeConv.customer?.maskedPhone}) · {activeConv.reasonCode} · Lang: {activeConv.language}
                          </span>
                        </div>
                      </div>
                      <div className="action-row">
                        <a className="btn-primary-sm" href={activeConv.chatUrl} target="_blank" rel="noreferrer">
                          Open WhatsApp Chat
                        </a>
                        <button type="button" className="btn-ghost-sm" onClick={() => copyChatLink(activeConv.chatUrl)}>
                          Copy Link
                        </button>
                      </div>
                    </div>

                    <div className="action-row" style={{ marginBottom: 12 }}>
                      {activeConv.mode === 'bot' ? (
                        <button type="button" className="btn-dark-sm" disabled={busy} onClick={() => doAction(`/ops/conversations/${activeConv.id}/takeover`, undefined, 'Taken over by ops.')}>
                          Human Takeover
                        </button>
                      ) : (
                        <button type="button" className="btn-ghost-sm" disabled={busy} onClick={() => doAction(`/ops/conversations/${activeConv.id}/handback`, undefined, 'Handed back to chatbot.')}>
                          Hand back to Bot
                        </button>
                      )}
                      {!activeConv.reminderSentAt && !activeConv.optedOut && activeConv.status === 'open' && (
                        <button type="button" className="btn-ghost-sm" disabled={busy} onClick={() => doAction(`/ops/conversations/${activeConv.id}/reminder`, undefined, 'Single reminder sent.')}>
                          Send 1 Reminder
                        </button>
                      )}
                      {activeConv.optedOut && <span className="badge badge-red">OPTED OUT (STOP)</span>}
                      {activeConv.blockedReplies && <span className="badge badge-red">ABUSE CLOSED</span>}
                      <span className="muted-note">Est. cost: ₹{((activeConv.estimatedCostInr || 0) + 0.35).toFixed(2)}</span>
                    </div>

                    <div className="msg-feed">
                      {(activeConv.messages || []).map((m) => (
                        <div key={m.id} className={`msg-bubble sender-${m.sender}`}>
                          <span>{m.text}</span>
                          <div className="msg-meta">
                            <span>{m.sender === 'bot' ? 'Chatbot' : m.sender === 'ops' ? 'OPS Human' : 'Customer'}</span>
                            <span>{formatIstTime(m.at)}</span>
                          </div>
                        </div>
                      ))}
                    </div>

                    {!activeConv.optedOut && (
                      <form onSubmit={sendReply} className="inline-compose">
                        <input
                          value={opsReply}
                          onChange={(e) => setOpsReply(e.target.value)}
                          placeholder="Send a human ops reply..."
                        />
                        <button type="submit" className="btn-dark-sm" disabled={busy}>Send</button>
                      </form>
                    )}

                    <div style={{ marginTop: 20, paddingTop: 14, borderTop: '1px solid #d2e6d5' }}>
                      <h3>Shipment Timeline ({detail.timeline?.length || 0} events)</h3>
                      <TimelineView timeline={detail.timeline || []} />
                    </div>
                  </>
                )}
              </div>
            </div>
          </>
        )}
      </main>
    </div>
  );
}
