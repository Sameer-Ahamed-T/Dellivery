import { useCallback, useEffect, useState } from 'react';
import { apiFetch, clearSession, formatAge, formatIstTime, getSession } from './api.js';
import BrandLogo from './BrandLogo.jsx';
import StaffLogin from './StaffLogin.jsx';
import TimelineView from './TimelineView.jsx';
import BrandSettings from './BrandSettings.jsx';
import EvalPanel from './EvalPanel.jsx';
import '../Styling/Portal.css';

function getIstDateBounds() {
  const toIst = (offsetDays) => {
    const now = new Date();
    const utc = now.getTime() + now.getTimezoneOffset() * 60000;
    const ist = new Date(utc + 5.5 * 60 * 60000);
    ist.setDate(ist.getDate() + offsetDays);
    return `${ist.getFullYear()}-${String(ist.getMonth() + 1).padStart(2, '0')}-${String(ist.getDate()).padStart(2, '0')}`;
  };
  return { min: toIst(0), max: toIst(3), tomorrow: toIst(1) };
}

function defaultResolutionDraft(conv) {
  const bounds = getIstDateBounds();
  const src = conv?.pendingResolution || conv?.suggestedResolution || null;
  const action = src?.action && ['reattempt', 'address_update', 'prepaid'].includes(src.action)
    ? src.action
    : 'reattempt';
  const p = src?.payload || {};
  return {
    action,
    date: p.date || bounds.tomorrow,
    slot: p.slot || 'evening',
    line1: p.line1 || conv?.address?.line1 || '',
    landmark: p.landmark || conv?.address?.landmark || '',
    city: p.city || conv?.address?.city || '',
    pincode: p.pincode || conv?.address?.pincode || '',
    note: conv?.pendingResolution?.note || '',
  };
}

function formatOutcomeSummary(s) {
  if (!s) return '';
  if (s.action === 'reattempt') return `Re-attempt: ${s.payload?.date || '?'} (${s.payload?.slot || '?'})`;
  if (s.action === 'address_update') {
    return `Address: ${s.payload?.line1 || ''}${s.payload?.landmark ? `, near ${s.payload.landmark}` : ''}, pin ${s.payload?.pincode || '?'}`;
  }
  if (s.action === 'prepaid') return 'Switch COD → Prepaid';
  if (s.action === 'rto') return `RTO (${s.payload?.reason || 'refused'})`;
  return s.action;
}

export default function OpsPortal({ onNavigate }) {
  const [user, setUser] = useState(() => getSession('ops')?.user || null);
  const [tab, setTab] = useState('open'); // open | rescued_chatbot | rescued_ops | failed | brands | eval
  const [metrics, setMetrics] = useState(null);
  const [aiStatus, setAiStatus] = useState(null);
  const [conversations, setConversations] = useState([]);
  const [facets, setFacets] = useState({ brands: [], reasons: [], languages: [] });
  const [filters, setFilters] = useState({ reason: '', brand: '', language: '', date: '' });
  const [selectedId, setSelectedId] = useState('');
  const [detail, setDetail] = useState(null);
  const [opsReply, setOpsReply] = useState('');
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  // Mark as Success modal state
  const [resolveOpen, setResolveOpen] = useState(false);
  const [resolveForm, setResolveForm] = useState(null);
  const [resolveError, setResolveError] = useState('');
  const [resolveIdemKey, setResolveIdemKey] = useState('');
  const [resolving, setResolving] = useState(false);

  const statusParam = tab === 'rescued_chatbot'
    ? 'rescued_chatbot'
    : tab === 'rescued_ops'
      ? 'rescued_ops'
      : tab === 'failed'
        ? 'failed'
        : tab === 'open'
          ? 'open'
          : '';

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
      setAiStatus(data.aiStatus || null);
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
        title="OPS Console"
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
    await doAction(`/ops/conversations/${selectedId}/reply`, { text: opsReply.trim() }, 'Reply sent (AI continues reading silently in background).');
    setOpsReply('');
  }

  function openResolveModal(conv) {
    setResolveForm(defaultResolutionDraft(conv));
    setResolveError(conv.lastWriteError || '');
    setResolveIdemKey(conv.pendingResolution?.idempotencyKey || '');
    setResolveOpen(true);
  }

  async function submitResolve(e) {
    e.preventDefault();
    if (!activeConv || !resolveForm || resolving) return;
    setResolving(true);
    setResolveError('');
    setNotice('');
    setError('');

    const payload = resolveForm.action === 'reattempt'
      ? { date: resolveForm.date, slot: resolveForm.slot, note: resolveForm.note }
      : resolveForm.action === 'address_update'
        ? { line1: resolveForm.line1, landmark: resolveForm.landmark, city: resolveForm.city, pincode: resolveForm.pincode }
        : { mode: 'prepaid' };

    try {
      const res = await fetch(`/api/ops/conversations/${encodeURIComponent(activeConv.id)}/resolve`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${getSession('ops')?.token || ''}`,
        },
        body: JSON.stringify({
          action: resolveForm.action,
          payload,
          note: resolveForm.note,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (data.conversation && data.timeline) {
        setDetail({ conversation: data.conversation, timeline: data.timeline });
      }
      if (!res.ok) {
        setResolveError(data.error || 'TMS write failed. NDR kept open for retry.');
        if (data.idempotencyKey) setResolveIdemKey(data.idempotencyKey);
        await loadOverview();
        return;
      }
      setResolveOpen(false);
      setResolveError('');
      setResolveIdemKey('');
      setNotice(
        data.deduplicated
          ? 'Already resolved with the same Idempotency-Key (no duplicate write created).'
          : 'Resolved by Ops! Moved to "Resolved by Ops" and synced for re-attempt.'
      );
      await loadOverview();
    } catch (err) {
      setResolveError(err.message || 'Network error. NDR remains open — safe to retry.');
    } finally {
      setResolving(false);
    }
  }

  function copyChatLink(chatUrl) {
    const full = `${window.location.origin}${chatUrl}`;
    navigator.clipboard?.writeText(full);
    setNotice(`Copied unguessable WhatsApp chat link: ${full}`);
  }

  const activeConv = detail?.conversation;
  const dateBounds = getIstDateBounds();
  const canMarkSuccess = activeConv && activeConv.status !== 'rescued';

  return (
    <div className="portal-shell">
      <header className="portal-header">
        <div className="portal-brand">
          <div>
            <h1>OPS Console</h1>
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
        {aiStatus && !aiStatus.available && (
          <div className="alert-error" role="status">
            AI unavailable{aiStatus.lastError ? ` — ${aiStatus.lastError}` : ''}. Using rule fallback.
          </div>
        )}

        {metrics && (
          <div className="kpi-grid" aria-label="Operations metrics">
            <div className="kpi-card"><div className="kpi-label">Contacted</div><div className="kpi-value">{metrics.contacted}</div></div>
            <div className="kpi-card"><div className="kpi-label">Rescued (Chatbot)</div><div className="kpi-value">{metrics.rescuedByChatbot ?? 0}</div></div>
            <div className="kpi-card kpi-card-ops"><div className="kpi-label">Resolved by Ops</div><div className="kpi-value">{metrics.rescuedByOps ?? 0}</div></div>
            <div className="kpi-card"><div className="kpi-label">Rescued %</div><div className="kpi-value">{metrics.rescuedPct}%</div></div>
            <div className="kpi-card"><div className="kpi-label">RTO Rate</div><div className="kpi-value">{metrics.rtoRate}%</div></div>
            <div className="kpi-card"><div className="kpi-label">Re-attempt Success</div><div className="kpi-value">{metrics.reattemptSuccessPct}%</div></div>
            <div className="kpi-card"><div className="kpi-label">Avg Resolve Time</div><div className="kpi-value">{metrics.avgResolveMinutes}m</div></div>
            <div className="kpi-card"><div className="kpi-label">Cost / Rescued</div><div className="kpi-value">₹{metrics.costPerRescuedInr}</div></div>
          </div>
        )}

        <div className="tab-bar" role="tablist">
          <button type="button" className={`tab-btn ${tab === 'open' ? 'active' : ''}`} onClick={() => setTab('open')}>Open NDR</button>
          <button type="button" className={`tab-btn ${tab === 'rescued_chatbot' ? 'active' : ''}`} onClick={() => setTab('rescued_chatbot')}>Success by chatbot</button>
          <button type="button" className={`tab-btn ${tab === 'rescued_ops' ? 'active' : ''}`} onClick={() => setTab('rescued_ops')}>Resolved by Ops</button>
          <button type="button" className={`tab-btn ${tab === 'failed' ? 'active' : ''}`} onClick={() => setTab('failed')}>Failed</button>
          <button type="button" className={`tab-btn ${tab === 'brands' ? 'active' : ''}`} onClick={() => setTab('brands')}>Brand Settings</button>
          <button type="button" className={`tab-btn ${tab === 'eval' ? 'active' : ''}`} onClick={() => setTab('eval')}>Eval (300 Samples)</button>
        </div>

        {tab === 'brands' && <BrandSettings />}
        {tab === 'eval' && <EvalPanel />}

        {(tab === 'open' || tab === 'rescued_chatbot' || tab === 'rescued_ops' || tab === 'failed') && (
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
                      <span className={`badge ${c.status === 'rescued' ? (c.resolvedBy === 'ops' ? 'badge-blue' : 'badge-green') : c.status === 'failed' ? 'badge-red' : c.mode === 'human' ? 'badge-blue' : 'badge-amber'}`}>
                        {c.status === 'rescued' && c.resolvedBy === 'ops'
                          ? 'Resolved by Ops'
                          : c.mode === 'human' && c.status !== 'rescued' && c.status !== 'failed'
                            ? 'HUMAN'
                            : c.status}
                      </span>
                    </div>
                    <div className="muted-note">
                      {c.brand} · {c.reasonCode} · {c.language} · {formatAge(c.updatedAt)}
                    </div>
                        <div className="action-row">
                      <span className={`badge ${c.tmsSyncStatus === 'local_only' || c.source === 'local' ? 'badge-local' : c.tmsSyncStatus === 'failed' ? 'badge-red' : c.tmsSyncStatus === 'pending' ? 'badge-amber' : 'badge-green'}`}>
                        {c.tmsSyncStatus === 'local_only' || c.source === 'local'
                          ? 'Local only'
                          : c.tmsSyncStatus === 'failed'
                            ? 'Failed'
                            : c.tmsSyncStatus === 'pending'
                              ? 'Pending'
                              : 'Synced'}
                      </span>
                      {c.outcome && <span className="badge badge-gray">{c.outcome}</span>}
                      {c.aiUnavailable && <span className="badge badge-amber">AI unavailable</span>}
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

                    {activeConv.status === 'rescued' && activeConv.resolvedBy === 'ops' && (
                      <div className="alert-ok" role="status">
                        <strong>Resolved by Ops</strong>
                        {activeConv.resolvedByName ? ` (${activeConv.resolvedByName})` : ''}
                        {activeConv.resolutionMethod === 'ops_auto_ai' ? ' · Auto-applied after customer agreement' : ''}
                        {activeConv.resolutionNote ? ` — Note: ${activeConv.resolutionNote}` : ''}
                      </div>
                    )}

                    {activeConv.lastWriteError && activeConv.status !== 'rescued' && (
                      <div className="alert-error" role="alert">
                        <strong>Last TMS write failed (kept open for retry):</strong> {activeConv.lastWriteError}
                        {activeConv.pendingResolution?.idempotencyKey && (
                          <div className="muted-note" style={{ color: '#7f1d1d', marginTop: 4 }}>
                            Retry Idempotency-Key: <code>{activeConv.pendingResolution.idempotencyKey}</code>
                          </div>
                        )}
                      </div>
                    )}

                    {activeConv.suggestedResolution && activeConv.status !== 'rescued' && (
                      <div className="demo-creds" style={{ marginBottom: 10 }} role="note">
                        <span className="badge badge-blue">AI draft from chat</span>
                        <span>{formatOutcomeSummary(activeConv.suggestedResolution)}</span>
                      </div>
                    )}

                    <div className="action-row" style={{ marginBottom: 12 }}>
                      {canMarkSuccess && (
                        <button
                          type="button"
                          className="btn-primary-sm"
                          disabled={busy || resolving}
                          onClick={() => openResolveModal(activeConv)}
                        >
                          {activeConv.lastWriteError ? 'Retry / Mark as Success' : 'Mark as Success'}
                        </button>
                      )}
                      {activeConv.mode === 'bot' ? (
                        <button type="button" className="btn-dark-sm" disabled={busy} onClick={() => doAction(`/ops/conversations/${activeConv.id}/takeover`, undefined, 'Taken over by ops. AI will read silently in background.')}>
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
                      {activeConv.aiUnavailable && <span className="badge badge-amber">AI unavailable</span>}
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

                    {!activeConv.optedOut ? (
                      <form onSubmit={sendReply} className="inline-compose">
                        <input
                          value={opsReply}
                          onChange={(e) => setOpsReply(e.target.value)}
                          placeholder="Reply to customer…"
                        />
                        <button type="submit" className="btn-dark-sm" disabled={busy}>Send</button>
                      </form>
                    ) : (
                      <p className="muted-note" style={{ marginTop: 8 }}>Customer opted out (STOP) — messaging is disabled.</p>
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

      {resolveOpen && activeConv && resolveForm && (
        <div className="overlay" onClick={(e) => { if (e.target === e.currentTarget && !resolving) setResolveOpen(false); }}>
          <div className="modal modal-wide" role="dialog" aria-modal="true" aria-labelledby="resolve-modal-title">
            <button type="button" className="close" aria-label="Close" disabled={resolving} onClick={() => setResolveOpen(false)}>×</button>
            <h2 id="resolve-modal-title">Mark as Success — {activeConv.awb}</h2>
            {activeConv.optedOut && (
              <p className="alert-error">Customer opted out — no message will be sent.</p>
            )}

            {resolveError && (
              <div className="alert-error" role="alert">
                {resolveError}
                {resolveIdemKey && (
                  <div className="muted-note" style={{ color: '#7f1d1d', marginTop: 4 }}>
                    Retrying reuses Idempotency-Key: <code>{resolveIdemKey}</code>
                  </div>
                )}
              </div>
            )}

            <form onSubmit={submitResolve} className="stack-form">
              <label>
                Outcome
                <select
                  value={resolveForm.action}
                  onChange={(e) => setResolveForm({ ...resolveForm, action: e.target.value })}
                >
                  <option value="reattempt">Re-attempt delivery</option>
                  <option value="address_update">Corrected address & pincode</option>
                  <option value="prepaid">Switch COD to Prepaid</option>
                </select>
              </label>

              {resolveForm.action === 'reattempt' && (
                <>
                  <label>
                    Date (IST: today to 3 days ahead, no Sundays)
                    <input
                      type="date"
                      required
                      min={dateBounds.min}
                      max={dateBounds.max}
                      value={resolveForm.date}
                      onChange={(e) => setResolveForm({ ...resolveForm, date: e.target.value })}
                    />
                  </label>
                  <label>
                    Slot
                    <select
                      required
                      value={resolveForm.slot}
                      onChange={(e) => setResolveForm({ ...resolveForm, slot: e.target.value })}
                    >
                      <option value="morning">morning (9 AM - 12 PM)</option>
                      <option value="afternoon">afternoon (12 PM - 4 PM)</option>
                      <option value="evening">evening (4 PM - 8 PM)</option>
                    </select>
                  </label>
                </>
              )}

              {resolveForm.action === 'address_update' && (
                <>
                  <label>
                    Corrected address line
                    <input
                      required
                      minLength={4}
                      value={resolveForm.line1}
                      onChange={(e) => setResolveForm({ ...resolveForm, line1: e.target.value })}
                      placeholder="Flat 302, Shanti Apartments, Sector 21"
                    />
                  </label>
                  <label>
                    Landmark
                    <input
                      value={resolveForm.landmark}
                      onChange={(e) => setResolveForm({ ...resolveForm, landmark: e.target.value })}
                      placeholder="Near SBI ATM"
                    />
                  </label>
                  <div className="filters-bar" style={{ marginBottom: 0 }}>
                    <label>
                      City
                      <input
                        value={resolveForm.city}
                        onChange={(e) => setResolveForm({ ...resolveForm, city: e.target.value })}
                      />
                    </label>
                    <label>
                      6-digit Pincode
                      <input
                        required
                        pattern="[1-9][0-9]{5}"
                        maxLength={6}
                        value={resolveForm.pincode}
                        onChange={(e) => setResolveForm({ ...resolveForm, pincode: e.target.value })}
                        placeholder="560038"
                      />
                    </label>
                  </div>
                </>
              )}

              {resolveForm.action === 'prepaid' && (
                <p className="muted-note">Switches payment mode to <strong>Prepaid</strong> in TMS and updates the rider&apos;s order.</p>
              )}

              <label>
                Short resolution note (required; no refunds/discounts)
                <input
                  required
                  minLength={3}
                  value={resolveForm.note}
                  onChange={(e) => setResolveForm({ ...resolveForm, note: e.target.value })}
                  placeholder="e.g. Confirmed with customer on phone call"
                />
              </label>

              <div className="action-row" style={{ justifyContent: 'flex-end' }}>
                <button type="button" className="btn-ghost-sm" disabled={resolving} onClick={() => setResolveOpen(false)}>Cancel</button>
                <button type="submit" className="primary" disabled={resolving}>
                  {resolving ? 'Saving to TMS…' : resolveError ? 'Retry Confirm Success' : 'Confirm & Save Success'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
