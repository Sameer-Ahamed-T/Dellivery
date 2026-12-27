import { useCallback, useEffect, useState } from 'react';
import { apiFetch } from './api.js';
import BrandLogo from './BrandLogo.jsx';

const ACTION_OPTIONS = [
  { key: 'reattempt', label: 'Re-attempt' },
  { key: 'address_update', label: 'Address update' },
  { key: 'prepaid', label: 'Switch to prepaid' },
  { key: 'rto', label: 'RTO / Cancel' },
];

const LANG_OPTIONS = [
  { key: 'en', label: 'English' },
  { key: 'hinglish', label: 'Hinglish' },
  { key: 'hi', label: 'Hindi' },
  { key: 'ta', label: 'Tamil' },
];

const TONES = ['warm', 'friendly', 'formal', 'concise'];

export default function BrandSettings() {
  const [brands, setBrands] = useState([]);
  const [savingId, setSavingId] = useState('');
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    try {
      const data = await apiFetch('/ops/brands', { scope: 'ops' });
      setBrands(data.brands || []);
    } catch (err) {
      setError(err.message);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  function updateLocal(id, patch) {
    setBrands((prev) =>
      prev.map((b) => (b.id === id ? { ...b, settings: { ...b.settings, ...patch } } : b))
    );
  }

  function toggleInList(id, field, key) {
    const brand = brands.find((b) => b.id === id);
    const curr = brand?.settings?.[field] || [];
    const next = curr.includes(key) ? curr.filter((x) => x !== key) : [...curr, key];
    if (field === 'languages' && next.length === 0) return; // require at least 1 language
    updateLocal(id, { [field]: next });
  }

  async function saveBrand(brand) {
    setSavingId(brand.id);
    setError('');
    setNotice('');
    try {
      await apiFetch(`/ops/brands/${encodeURIComponent(brand.id)}`, {
        method: 'PUT',
        scope: 'ops',
        body: brand.settings,
      });
      setNotice(`Saved settings for ${brand.name}. The agent will obey these immediately.`);
    } catch (err) {
      setError(err.message);
    } finally {
      setSavingId('');
    }
  }

  return (
    <div>
      <div className="section-heading">
        <div>
          <h2>Per-Brand Agent Settings</h2>
          <p className="muted-note">Tone, allowed actions, and languages are stored in brands.json and enforced on every agent turn.</p>
        </div>
      </div>

      {notice && <div className="alert-ok" role="status">{notice}</div>}
      {error && <div className="alert-error" role="alert">{error}</div>}

      <div className="brand-settings-grid">
        {brands.map((b) => {
          const s = b.settings || {};
          return (
            <div key={b.id} className="card" style={{ marginTop: 0, display: 'grid', gap: 12 }}>
              <div className="brand-card-top">
                <BrandLogo brand={b.name} size={40} />
                <div>
                  <h3>{b.name}</h3>
                  <span className={`badge ${b.isShopBrand ? 'badge-local' : 'badge-gray'}`}>
                    {b.isShopBrand ? 'Sample Shop Brand' : 'Pilot Brand'}
                  </span>
                </div>
              </div>

              <label>
                Tone
                <select value={s.tone || 'warm'} onChange={(e) => updateLocal(b.id, { tone: e.target.value })}>
                  {TONES.map((t) => <option key={t} value={t}>{t}</option>)}
                </select>
              </label>

              <div>
                <span className="kpi-label">Allowed actions</span>
                <div className="check-group" style={{ marginTop: 6 }}>
                  {ACTION_OPTIONS.map((a) => (
                    <label key={a.key} className="check-pill">
                      <input
                        type="checkbox"
                        checked={(s.allowedActions || []).includes(a.key)}
                        onChange={() => toggleInList(b.id, 'allowedActions', a.key)}
                      />
                      {a.label}
                    </label>
                  ))}
                </div>
              </div>

              <div>
                <span className="kpi-label">Allowed languages</span>
                <div className="check-group" style={{ marginTop: 6 }}>
                  {LANG_OPTIONS.map((l) => (
                    <label key={l.key} className="check-pill">
                      <input
                        type="checkbox"
                        checked={(s.languages || []).includes(l.key)}
                        onChange={() => toggleInList(b.id, 'languages', l.key)}
                      />
                      {l.label}
                    </label>
                  ))}
                </div>
              </div>

              <label>
                Reminder delay (minutes, max 1 reminder)
                <input
                  type="number"
                  min={1}
                  max={240}
                  value={s.reminderDelayMinutes ?? 15}
                  onChange={(e) => updateLocal(b.id, { reminderDelayMinutes: Number(e.target.value) })}
                />
              </label>

              <button type="button" className="btn-primary-sm" disabled={savingId === b.id} onClick={() => saveBrand(b)}>
                {savingId === b.id ? 'Saving…' : `Save ${b.name}`}
              </button>
            </div>
          );
        })}
      </div>
    </div>
  );
}
