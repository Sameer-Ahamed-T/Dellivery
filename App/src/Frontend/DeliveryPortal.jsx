import { useCallback, useEffect, useState } from 'react';
import { apiFetch, clearSession, formatIstTime, getSession } from './api.js';
import StaffLogin from './StaffLogin.jsx';
import '../Styling/Portal.css';

const FAIL_REASONS = ['unreachable', 'wrong address', 'not ordered', 'refused'];

export default function DeliveryPortal({ onNavigate }) {
  const [user, setUser] = useState(() => getSession('rider')?.user || null);
  const [tab, setTab] = useState('orders');
  const [orders, setOrders] = useState([]);
  const [selectedOrder, setSelectedOrder] = useState(null);
  const [failReason, setFailReason] = useState('unreachable');
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const loadOrders = useCallback(async () => {
    if (!user) return;
    try {
      const data = await apiFetch('/rider/orders', { scope: 'rider' });
      setOrders(data.orders || []);
    } catch (err) {
      setError(err.message);
    }
  }, [user]);

  useEffect(() => {
    loadOrders();
  }, [loadOrders]);

  if (!user) {
    return (
      <StaffLogin
        role="rider"
        title="Delivery Partner Portal"
        subtitle="Mark deliveries complete or report a failed attempt to launch NDR rescue."
        demoUser="rider"
        demoPass="rider123"
        onSuccess={setUser}
        onNavigate={onNavigate}
      />
    );
  }

  const activeOrders = orders.filter((o) => o.status === 'pending_delivery' || o.status === 'reattempt_scheduled');
  const deliveredOrders = orders.filter((o) => o.status === 'delivered');
  const failedOrders = orders.filter((o) => o.status === 'failed_ndr' || o.status === 'rto');
  const visibleOrders = tab === 'delivered' ? deliveredOrders : tab === 'failed' ? failedOrders : activeOrders;

  async function markDelivered(order) {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const res = await apiFetch(`/rider/orders/${order.id}/deliver`, { method: 'POST', scope: 'rider' });
      setNotice(res.message || 'Delivered! Customer and rider notified.');
      setSelectedOrder(null);
      await loadOrders();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function markFailed(order) {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const res = await apiFetch(`/rider/orders/${order.id}/fail`, {
        method: 'POST',
        scope: 'rider',
        body: { reason: failReason },
      });
      setNotice(`NDR created for ${order.awb} (${failReason}). Rescue chat started automatically!`);
      setSelectedOrder(null);
      await loadOrders();
      if (res.conversation?.chatUrl) {
        setNotice(`NDR created for ${order.awb} (${failReason}). Chat link ready in /OPS & Customer Chat.`);
      }
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="portal-shell">
      <header className="portal-header">
        <div className="portal-brand">
          <div>
            <h1>Rider App (/deliveryperson)</h1>
            <span>Signed in as {user.name} · Local shop deliveries</span>
          </div>
        </div>
        <div className="portal-header-actions">
          <button type="button" className="portal-nav-btn" onClick={() => onNavigate('/')}>Home</button>
          <button type="button" className="portal-nav-btn" onClick={loadOrders}>Refresh</button>
          <button type="button" className="portal-nav-btn" onClick={() => { clearSession('rider'); setUser(null); }}>Sign Out</button>
        </div>
      </header>

      <main className="portal-main">
        {notice && <div className="alert-ok" role="status">{notice}</div>}
        {error && <div className="alert-error" role="alert">{error}</div>}

        <div className="tab-bar" role="tablist">
          <button type="button" className={`tab-btn ${tab === 'orders' ? 'active' : ''}`} onClick={() => setTab('orders')}>
            Orders ({activeOrders.length})
          </button>
          <button type="button" className={`tab-btn ${tab === 'delivered' ? 'active' : ''}`} onClick={() => setTab('delivered')}>
            Delivered ({deliveredOrders.length})
          </button>
          <button type="button" className={`tab-btn ${tab === 'failed' ? 'active' : ''}`} onClick={() => setTab('failed')}>
            Failed ({failedOrders.length})
          </button>
        </div>

        <div className="grid-cards">
          {!visibleOrders.length && (
            <div className="card"><p className="muted-note">No orders in this tab.</p></div>
          )}
          {visibleOrders.map((o) => (
            <button
              type="button"
              key={o.id}
              className={`brand-card ${selectedOrder?.id === o.id ? 'selected' : ''}`}
              onClick={() => setSelectedOrder(o)}
            >
              <div className="conv-row-top">
                <strong>{o.awb}</strong>
                <span className={`badge ${o.status === 'delivered' ? 'badge-green' : o.status === 'reattempt_scheduled' ? 'badge-blue' : o.status === 'rto' || o.status === 'failed_ndr' ? 'badge-red' : 'badge-amber'}`}>
                  {o.status.replace(/_/g, ' ')}
                </span>
              </div>
              <p><strong>{o.brand}</strong> — {o.productName} × {o.quantity}</p>
              <p>{o.customerName} ({o.maskedPhone}) · <strong>₹{o.total} {o.paymentMode}</strong></p>
              <p>{o.address?.line1}, {o.address?.city} {o.address?.pincode}</p>
              {o.riderChanges && <div className="badge badge-blue">Customer update: {o.riderChanges}</div>}
              {o.deliveredAt && <p className="muted-note">Delivered: {formatIstTime(o.deliveredAt)}</p>}
              {o.failReason && <p className="muted-note">Last fail reason: {o.failReason}</p>}
            </button>
          ))}
        </div>

        {selectedOrder && (tab === 'orders') && (
          <div className="card" style={{ marginTop: 18 }}>
            <div className="section-heading">
              <h3>Update Delivery — {selectedOrder.awb}</h3>
              <button type="button" className="btn-ghost-sm" onClick={() => setSelectedOrder(null)}>Close</button>
            </div>
            <p className="muted-note" style={{ marginBottom: 12 }}>
              {selectedOrder.customerName} · {selectedOrder.address?.line1}, {selectedOrder.address?.city} {selectedOrder.address?.pincode}
              {selectedOrder.riderChanges ? ` · Update: ${selectedOrder.riderChanges}` : ''}
            </p>
            <div className="action-row">
              <button type="button" className="primary" disabled={busy} onClick={() => markDelivered(selectedOrder)}>
                Deliver (Mark Delivered)
              </button>
              <select value={failReason} onChange={(e) => setFailReason(e.target.value)} aria-label="Failure reason">
                {FAIL_REASONS.map((r) => (
                  <option key={r} value={r}>{r}</option>
                ))}
              </select>
              <button type="button" className="btn-danger-sm" disabled={busy} onClick={() => markFailed(selectedOrder)}>
                Not deliver (Create NDR)
              </button>
            </div>
          </div>
        )}
      </main>
    </div>
  );
}
