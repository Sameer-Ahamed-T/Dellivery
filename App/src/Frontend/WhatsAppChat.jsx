import { useCallback, useEffect, useRef, useState } from 'react';
import { apiFetch, formatIstTime } from './api.js';
import BrandLogo from './BrandLogo.jsx';
import TimelineView from './TimelineView.jsx';
import '../Styling/Chat.css';
import '../Styling/Portal.css';

export default function WhatsAppChat({ token }) {
  const [data, setData] = useState(null);
  const [text, setText] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const endRef = useRef(null);

  const load = useCallback(async () => {
    try {
      const res = await apiFetch(`/chat/${encodeURIComponent(token)}`);
      setData(res);
      setError('');
    } catch (err) {
      setError(err.message);
    }
  }, [token]);

  useEffect(() => {
    load();
  }, [load]);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [data?.conversation?.messages?.length]);

  async function send(e, quickText = null) {
    if (e) e.preventDefault();
    const msg = String(quickText ?? text).trim();
    if (!msg || busy) return;
    setBusy(true);
    setError('');
    try {
      const res = await apiFetch(`/chat/${encodeURIComponent(token)}/messages`, {
        method: 'POST',
        body: { text: msg },
      });
      setData({ conversation: res.conversation, timeline: res.timeline });
      setText('');
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  if (error && !data) {
    return (
      <div className="wa-page">
        <div className="card" style={{ maxWidth: 440, textAlign: 'center' }}>
          <h2>Chat link unavailable</h2>
          <p className="muted-note" style={{ marginTop: 8 }}>{error}</p>
        </div>
      </div>
    );
  }

  if (!data) {
    return (
      <div className="wa-page">
        <div className="card"><p className="muted-note">Loading delivery chat…</p></div>
      </div>
    );
  }

  const conv = data.conversation;
  const closed = conv.optedOut || conv.blockedReplies;

  return (
    <div className="wa-page">
      <div className="wa-layout">
        <section className="wa-phone" aria-label="Delivery rescue chat">
          <header className="wa-header">
            <BrandLogo brand={conv.brand} size={40} />
            <div className="wa-header-info">
              <h1>{conv.brand} · Dellivery Assistant</h1>
              <p>{conv.awb} · {conv.mode === 'human' ? 'Human specialist active' : 'Online · NDR Rescue'}</p>
            </div>
            <span className={`badge ${conv.status === 'rescued' ? 'badge-green' : conv.status === 'failed' ? 'badge-red' : 'badge-amber'}`}>
              {conv.status}
            </span>
          </header>

          <div className="wa-status-strip">
            <span>Issue: <strong>{conv.reasonCode}</strong></span>
            <span>COD: <strong>₹{conv.codAmount}</strong></span>
            <span className={`badge ${conv.source === 'local' ? 'badge-local' : 'badge-green'}`}>
              {conv.source === 'local' ? 'Local Order' : 'TMS Sandbox'}
            </span>
          </div>

          <div className="wa-messages">
            {(conv.messages || []).map((m) => (
              <div key={m.id} className={`wa-bubble ${m.sender}`}>
                <span>{m.text}</span>
                <div className="wa-bubble-meta">
                  <span>{m.sender === 'ops' ? 'Ops · ' : ''}{formatIstTime(m.at)}</span>
                  {m.sender === 'customer' && <span className="wa-ticks" aria-label="Sent">✓✓</span>}
                </div>
              </div>
            ))}
            <div ref={endRef} />
          </div>

          {closed ? (
            <div className="wa-closed-note">
              {conv.optedOut ? 'You have opted out (STOP). No further messages will be sent.' : 'This conversation is closed.'}
            </div>
          ) : (
            <div>
              <div className="wa-quick-replies">
                <button type="button" className="wa-quick-chip" onClick={() => send(null, 'Deliver tomorrow evening please')}>Tomorrow evening</button>
                <button type="button" className="wa-quick-chip" onClick={() => send(null, 'Can I pay online instead?')}>Pay online (UPI)</button>
                <button type="button" className="wa-quick-chip" onClick={() => send(null, 'Yes, correct')}>Yes, correct</button>
                <button type="button" className="wa-quick-chip" onClick={() => send(null, 'STOP')}>STOP</button>
              </div>
              {error && <div className="alert-error" style={{ margin: '0 12px 6px' }}>{error}</div>}
              <form className="wa-compose" onSubmit={send}>
                <input
                  value={text}
                  onChange={(e) => setText(e.target.value)}
                  placeholder="Type a message (English, Hindi, Tamil, Hinglish)…"
                  aria-label="Message"
                />
                <button type="submit" className="wa-send-btn" disabled={busy}>
                  {busy ? '…' : 'Send'}
                </button>
              </form>
            </div>
          )}
        </section>

        <aside className="wa-timeline-card">
          <h3>Shipment Timeline</h3>
          <p className="muted-note" style={{ marginBottom: 8 }}>Live updates for {conv.awb}</p>
          <TimelineView timeline={data.timeline || []} compact />
        </aside>
      </div>
    </div>
  );
}
