import { useCallback, useEffect, useState } from 'react';
import { apiFetch, clearSession, formatIstTime } from './api.js';
import BrandLogo from './BrandLogo.jsx';
import TimelineView from './TimelineView.jsx';
import '../Styling/Portal.css';

export default function CustomerPortal({ user, onSignOut, onNavigate }) {
  const [tab, setTab] = useState('shop');
  const [brands, setBrands] = useState([]);
  const [selectedBrandId, setSelectedBrandId] = useState('');
  const [selectedProduct, setSelectedProduct] = useState(null);
  const [orderForm, setOrderForm] = useState({ quantity: 1, address: '', city: 'Bengaluru', pincode: '' });
  const [orders, setOrders] = useState([]);
  const [conversations, setConversations] = useState([]);
  const [activeConvId, setActiveConvId] = useState('');
  const [chatText, setChatText] = useState('');
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const loadData = useCallback(async () => {
    try {
      const [bRes, oRes, cRes] = await Promise.all([
        apiFetch('/brands/shop'),
        apiFetch('/customer/orders', { scope: 'customer' }),
        apiFetch('/customer/conversations', { scope: 'customer' }),
      ]);
      setBrands(bRes.brands || []);
      if (!selectedBrandId && bRes.brands?.length) setSelectedBrandId(bRes.brands[0].id);
      setOrders(oRes.orders || []);
      setConversations(cRes.conversations || []);
      if (!activeConvId && cRes.conversations?.length) setActiveConvId(cRes.conversations[0].id);
    } catch (err) {
      setError(err.message);
    }
  }, [selectedBrandId, activeConvId]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  const selectedBrand = brands.find((b) => b.id === selectedBrandId);
  const activeOrders = orders.filter((o) => o.status !== 'delivered');
  const deliveredOrders = orders.filter((o) => o.status === 'delivered');
  const activeConv = conversations.find((c) => c.id === activeConvId) || conversations[0];

  async function placeOrder(e) {
    e.preventDefault();
    if (!selectedBrand || !selectedProduct) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const res = await apiFetch('/customer/orders', {
        method: 'POST',
        scope: 'customer',
        body: {
          brandId: selectedBrand.id,
          productId: selectedProduct.id,
          quantity: Number(orderForm.quantity),
          address: orderForm.address,
          city: orderForm.city,
          pincode: orderForm.pincode,
        },
      });
      setNotice(`Order ${res.order.id} placed (AWB: ${res.order.awb}). Labelled Local — not in TMS sandbox.`);
      setSelectedProduct(null);
      setOrderForm({ quantity: 1, address: '', city: 'Bengaluru', pincode: '' });
      await loadData();
      setTab('track');
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function sendChat(e) {
    e.preventDefault();
    if (!activeConv || !chatText.trim()) return;
    setBusy(true);
    setError('');
    try {
      await apiFetch(`/customer/conversations/${activeConv.id}/messages`, {
        method: 'POST',
        scope: 'customer',
        body: { text: chatText.trim() },
      });
      setChatText('');
      await loadData();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  const qty = Math.max(1, Number(orderForm.quantity || 1));
  const unitPrice = selectedProduct ? Number(selectedProduct.price) : 0;
  const shipping = selectedProduct ? Number(selectedProduct.shipping || 0) : 0;
  const total = unitPrice * qty + shipping;

  return (
    <div className="portal-shell">
      <header className="portal-header">
        <div className="portal-brand">
          <BrandLogo brand="LeafLoom" size={38} />
          <div>
            <h1>Dellivery Shop</h1>
            <span>Signed in as {user.name} · Preferred: {user.language}</span>
          </div>
        </div>
        <div className="portal-header-actions">
          <button type="button" className="portal-nav-btn" onClick={() => onNavigate('/')}>Home</button>
          <button type="button" className="portal-nav-btn" onClick={loadData}>Refresh</button>
          <button
            type="button"
            className="portal-nav-btn"
            onClick={() => { clearSession('customer'); onSignOut(); }}
          >
            Sign Out
          </button>
        </div>
      </header>

      <main className="portal-main">
        {notice && <div className="alert-ok" role="status">{notice}</div>}
        {error && <div className="alert-error" role="alert">{error}</div>}

        <div className="tab-bar" role="tablist">
          <button type="button" role="tab" aria-selected={tab === 'shop'} className={`tab-btn ${tab === 'shop' ? 'active' : ''}`} onClick={() => setTab('shop')}>
            Shop ({brands.length})
          </button>
          <button type="button" role="tab" aria-selected={tab === 'track'} className={`tab-btn ${tab === 'track' ? 'active' : ''}`} onClick={() => setTab('track')}>
            Track products ({activeOrders.length})
          </button>
          <button type="button" role="tab" aria-selected={tab === 'delivered'} className={`tab-btn ${tab === 'delivered' ? 'active' : ''}`} onClick={() => setTab('delivered')}>
            Delivered products ({deliveredOrders.length})
          </button>
          <button type="button" role="tab" aria-selected={tab === 'chat'} className={`tab-btn ${tab === 'chat' ? 'active' : ''}`} onClick={() => setTab('chat')}>
            Chat ({conversations.length})
          </button>
        </div>

        {tab === 'shop' && (
          <>
            <div className="grid-cards">
              {brands.map((brand) => (
                <button
                  type="button"
                  key={brand.id}
                  className={`brand-card ${brand.id === selectedBrandId ? 'selected' : ''}`}
                  onClick={() => { setSelectedBrandId(brand.id); setSelectedProduct(null); }}
                >
                  <div className="brand-card-top">
                    <BrandLogo brand={brand.name} size={46} />
                    <div>
                      <h3>{brand.name}</h3>
                      <span className="badge badge-green">{brand.category}</span>
                    </div>
                  </div>
                  <p>{brand.tagline}</p>
                </button>
              ))}
            </div>

            {selectedBrand && (
              <div className="card" style={{ marginTop: 18 }}>
                <div className="section-heading">
                  <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                    <BrandLogo brand={selectedBrand.name} size={40} />
                    <div>
                      <h2>{selectedBrand.name} Products</h2>
                      <p className="muted-note">Original sample brand · Cash on Delivery orders stay local (not in TMS sandbox)</p>
                    </div>
                  </div>
                </div>

                <div className="product-grid">
                  {(selectedBrand.products || []).map((p) => (
                    <div key={p.id} className="product-card">
                      <h3>{p.name}</h3>
                      <p className="muted-note">{p.description}</p>
                      <div className="price-tag">₹{p.price}</div>
                      <span className="muted-note">Shipping: {p.shipping ? `₹${p.shipping}` : 'Free'}</span>
                      <button type="button" className="btn-primary-sm" onClick={() => setSelectedProduct(p)}>
                        Order COD
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {selectedProduct && selectedBrand && (
              <div className="card" style={{ marginTop: 18 }}>
                <div className="section-heading">
                  <h3>Order Form — {selectedBrand.name}: {selectedProduct.name}</h3>
                  <button type="button" className="btn-ghost-sm" onClick={() => setSelectedProduct(null)}>Cancel</button>
                </div>
                <form onSubmit={placeOrder} className="stack-form">
                  <div className="filters-bar">
                    <label>
                      Quantity
                      <input
                        type="number"
                        min={1}
                        max={20}
                        required
                        value={orderForm.quantity}
                        onChange={(e) => setOrderForm({ ...orderForm, quantity: e.target.value })}
                      />
                    </label>
                    <label>
                      City
                      <input
                        required
                        value={orderForm.city}
                        onChange={(e) => setOrderForm({ ...orderForm, city: e.target.value })}
                      />
                    </label>
                    <label>
                      6-digit Pincode
                      <input
                        required
                        pattern="[1-9][0-9]{5}"
                        maxLength={6}
                        placeholder="560038"
                        value={orderForm.pincode}
                        onChange={(e) => setOrderForm({ ...orderForm, pincode: e.target.value })}
                      />
                    </label>
                  </div>
                  <label>
                    Delivery address
                    <input
                      required
                      placeholder="Flat 302, Green Apartments, Sector 12"
                      value={orderForm.address}
                      onChange={(e) => setOrderForm({ ...orderForm, address: e.target.value })}
                    />
                  </label>
                  <div className="order-summary-box">
                    <div className="order-summary-row"><span>Product price ({qty} × ₹{unitPrice})</span><span>₹{unitPrice * qty}</span></div>
                    <div className="order-summary-row"><span>Shipping charge</span><span>₹{shipping}</span></div>
                    <div className="order-summary-row total"><span>Total (Cash on Delivery)</span><span>₹{total}</span></div>
                  </div>
                  <button type="submit" className="primary" disabled={busy}>
                    {busy ? 'Placing order…' : 'Place COD Order'}
                  </button>
                </form>
              </div>
            )}
          </>
        )}

        {tab === 'track' && (
          <div className="card table-wrap">
            <h2>Track Products</h2>
            {!activeOrders.length ? (
              <p className="muted-note" style={{ marginTop: 10 }}>No active orders yet. Place one from the Shop tab.</p>
            ) : (
              <table style={{ marginTop: 10 }}>
                <thead>
                  <tr>
                    <th>AWB / Order</th>
                    <th>Brand & Product</th>
                    <th>Total</th>
                    <th>Address</th>
                    <th>Status</th>
                    <th>Source</th>
                  </tr>
                </thead>
                <tbody>
                  {activeOrders.map((o) => (
                    <tr key={o.id}>
                      <td><strong>{o.awb}</strong><br /><span className="muted-note">{o.id}</span></td>
                      <td>{o.brand} — {o.productName} × {o.quantity}</td>
                      <td>₹{o.total}<br /><span className="muted-note">{o.paymentMode}</span></td>
                      <td>{o.address?.line1}, {o.address?.city} {o.address?.pincode}</td>
                      <td>
                        <span className={`badge ${o.status === 'failed_ndr' ? 'badge-amber' : o.status === 'rto' ? 'badge-red' : 'badge-green'}`}>
                          {o.status.replace(/_/g, ' ')}
                        </span>
                        {o.riderChanges && <div className="muted-note">{o.riderChanges}</div>}
                      </td>
                      <td><span className="badge badge-local">Local only</span></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        )}

        {tab === 'delivered' && (
          <div className="card table-wrap">
            <h2>Delivered Products</h2>
            {!deliveredOrders.length ? (
              <p className="muted-note" style={{ marginTop: 10 }}>No delivered orders yet.</p>
            ) : (
              <table style={{ marginTop: 10 }}>
                <thead>
                  <tr>
                    <th>AWB</th>
                    <th>Brand & Product</th>
                    <th>Total</th>
                    <th>Delivered At (IST)</th>
                    <th>Source</th>
                  </tr>
                </thead>
                <tbody>
                  {deliveredOrders.map((o) => (
                    <tr key={o.id}>
                      <td><strong>{o.awb}</strong></td>
                      <td>{o.brand} — {o.productName} × {o.quantity}</td>
                      <td>₹{o.total}</td>
                      <td><strong>{formatIstTime(o.deliveredAt)}</strong></td>
                      <td><span className="badge badge-local">Local only</span></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        )}

        {tab === 'chat' && (
          <div className="ops-split">
            <div className="conv-list">
              {!conversations.length && (
                <div className="card"><p className="muted-note">No NDR rescue chats yet. When a delivery attempt fails, your rescue chat starts here automatically.</p></div>
              )}
              {conversations.map((c) => (
                <button
                  type="button"
                  key={c.id}
                  className={`conv-list-item ${activeConv?.id === c.id ? 'active' : ''}`}
                  onClick={() => setActiveConvId(c.id)}
                >
                  <div className="conv-row-top">
                    <strong>{c.awb}</strong>
                    <span className={`badge ${c.status === 'rescued' ? 'badge-green' : c.status === 'failed' ? 'badge-red' : 'badge-amber'}`}>
                      {c.status}
                    </span>
                  </div>
                  <span className="muted-note">{c.brand} · {c.reasonCode}</span>
                </button>
              ))}
            </div>

            {activeConv && (
              <div className="card">
                <div className="section-heading">
                  <div>
                    <h3>Rescue Chat — {activeConv.awb}</h3>
                    <span className="muted-note">{activeConv.brand} · {activeConv.reasonCode} · {activeConv.language}</span>
                  </div>
                  <a className="btn-ghost-sm" href={activeConv.chatUrl} target="_blank" rel="noreferrer">
                    Open WhatsApp View
                  </a>
                </div>
                <div className="msg-feed">
                  {activeConv.messages.map((m) => (
                    <div key={m.id} className={`msg-bubble sender-${m.sender}`}>
                      <span>{m.text}</span>
                      <div className="msg-meta">
                        <span>{m.sender === 'bot' ? 'Dellivery AI' : m.sender === 'ops' ? 'Ops Team' : 'You'}</span>
                        <span>{formatIstTime(m.at)}</span>
                      </div>
                    </div>
                  ))}
                </div>
                {activeConv.optedOut || activeConv.blockedReplies ? (
                  <p className="alert-error">This chat is closed.</p>
                ) : (
                  <form onSubmit={sendChat} className="inline-compose">
                    <input
                      value={chatText}
                      onChange={(e) => setChatText(e.target.value)}
                      placeholder="Reply to reschedule, fix address, pay online, or STOP..."
                    />
                    <button type="submit" className="btn-primary-sm" disabled={busy}>Send</button>
                  </form>
                )}
                <div style={{ marginTop: 18 }}>
                  <h4>Shipment Timeline</h4>
                  <TimelineView timeline={activeConv.timeline || []} compact />
                </div>
              </div>
            )}
          </div>
        )}
      </main>
    </div>
  );
}
