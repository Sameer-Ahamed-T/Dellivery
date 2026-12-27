import { useEffect, useState } from 'react';
import { apiFetch } from './api.js';

export default function EvalPanel() {
  const [info, setInfo] = useState(null);
  const [result, setResult] = useState(null);
  const [importedRecords, setImportedRecords] = useState(null);
  const [useLlm, setUseLlm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    apiFetch('/ops/eval/info', { scope: 'ops' })
      .then(setInfo)
      .catch((err) => setError(err.message));
  }, []);

  async function handleFileUpload(e) {
    const file = e.target.files?.[0];
    if (!file) return;
    setError('');
    try {
      const text = await file.text();
      const rows = text
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean)
        .map((l) => JSON.parse(l));
      setImportedRecords(rows);
    } catch (err) {
      setError(`Could not parse JSONL file: ${err.message}`);
    }
  }

  async function runEval() {
    setBusy(true);
    setError('');
    try {
      const data = await apiFetch('/ops/eval/run', {
        method: 'POST',
        scope: 'ops',
        body: { records: importedRecords || undefined, useLlm },
      });
      setResult(data);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div>
      <div className="card">
        <div className="section-heading">
          <div>
            <h2>Eval Harness — 300 Sample Conversations</h2>
            <p className="muted-note">
              {importedRecords
                ? `Loaded ${importedRecords.length} imported JSONL conversations.`
                : `Pilot pack ready: ${info?.availableSamples ?? '…'} sample conversations found.`}
            </p>
          </div>
          <div className="action-row">
            <label className="btn-ghost-sm" style={{ cursor: 'pointer' }}>
              Import JSONL
              <input type="file" accept=".jsonl,.txt" style={{ display: 'none' }} onChange={handleFileUpload} />
            </label>
            {info?.aiConfigured && (
              <label className="check-pill">
                <input type="checkbox" checked={useLlm} onChange={(e) => setUseLlm(e.target.checked)} />
                Use LLM ({info.aiModel})
              </label>
            )}
            <button type="button" className="btn-primary-sm" disabled={busy} onClick={runEval}>
              {busy ? 'Running eval…' : 'Run Evaluation'}
            </button>
          </div>
        </div>
        {error && <div className="alert-error">{error}</div>}
      </div>

      {result && (
        <>
          <div className="kpi-grid" style={{ marginTop: 16 }}>
            <div className="kpi-card">
              <div className="kpi-label">Overall Accuracy</div>
              <div className="kpi-value">{result.accuracyPct}%</div>
              <div className="muted-note">{result.correct} / {result.total}</div>
            </div>
            <div className="kpi-card">
              <div className="kpi-label">Rescued in Eval</div>
              <div className="kpi-value">{result.rescuedCount}</div>
            </div>
            <div className="kpi-card">
              <div className="kpi-label">Est. Cost / Rescue</div>
              <div className="kpi-value">₹{result.costPerRescueInr}</div>
              <div className="muted-note">Total ₹{result.totalCostInr}</div>
            </div>
            <div className="kpi-card">
              <div className="kpi-label">Mode</div>
              <div className="kpi-value" style={{ fontSize: '1.05rem' }}>{result.mode}</div>
            </div>
          </div>

          <div className="ops-split">
            <div className="card table-wrap">
              <h3>Accuracy by Language</h3>
              <table style={{ marginTop: 10 }}>
                <thead><tr><th>Language</th><th>Correct</th><th>Total</th><th>Accuracy</th></tr></thead>
                <tbody>
                  {Object.entries(result.perLanguage || {}).map(([lang, stats]) => (
                    <tr key={lang}>
                      <td><strong>{lang}</strong></td>
                      <td>{stats.correct}</td>
                      <td>{stats.total}</td>
                      <td><span className={`badge ${stats.accuracyPct >= 90 ? 'badge-green' : 'badge-amber'}`}>{stats.accuracyPct}%</span></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="card table-wrap">
              <h3>Accuracy by Outcome Action</h3>
              <table style={{ marginTop: 10 }}>
                <thead><tr><th>Action</th><th>Correct</th><th>Total</th><th>Accuracy</th></tr></thead>
                <tbody>
                  {Object.entries(result.perAction || {}).map(([act, stats]) => (
                    <tr key={act}>
                      <td><strong>{act}</strong></td>
                      <td>{stats.correct}</td>
                      <td>{stats.total}</td>
                      <td><span className={`badge ${stats.accuracyPct >= 90 ? 'badge-green' : 'badge-amber'}`}>{stats.accuracyPct}%</span></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          {result.failures?.length > 0 && (
            <div className="card table-wrap" style={{ marginTop: 16 }}>
              <h3>Sample Mismatches ({result.failures.length})</h3>
              <table style={{ marginTop: 8 }}>
                <thead><tr><th>ID</th><th>Lang</th><th>Expected</th><th>Predicted</th><th>Turns</th></tr></thead>
                <tbody>
                  {result.failures.map((f) => (
                    <tr key={f.id}>
                      <td>{f.id}</td>
                      <td>{f.language}</td>
                      <td>{f.expected}</td>
                      <td>{f.predicted}</td>
                      <td className="muted-note">{(f.turns || []).join(' → ')}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </div>
  );
}
