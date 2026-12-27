import { formatIstTime } from './api.js';

const TYPE_META = {
  ndr: { badge: 'NDR', color: '#b45309', bg: '#fef3c7' },
  order: { badge: 'ORDER', color: '#0f3d2a', bg: '#eef8ef' },
  message: { badge: 'MSG', color: '#166534', bg: '#dcfce7' },
  ai_decision: { badge: 'AI', color: '#1d4ed8', bg: '#dbeafe' },
  api_call: { badge: 'API', color: '#6b21a8', bg: '#f3e8ff' },
  retry: { badge: 'RETRY', color: '#9a3412', bg: '#ffedd5' },
  result: { badge: 'RESULT', color: '#14532d', bg: '#bbf7d0' },
  takeover: { badge: 'OPS', color: '#0f172a', bg: '#e2e8f0' },
  reminder: { badge: 'REMIND', color: '#854d0e', bg: '#fef9c3' },
};

export default function TimelineView({ timeline = [], compact = false }) {
  if (!timeline.length) {
    return <p className="muted-note">No timeline events recorded yet.</p>;
  }

  return (
    <ol className={`timeline-list ${compact ? 'timeline-compact' : ''}`} aria-label="Shipment timeline">
      {timeline.map((ev, idx) => {
        const meta = TYPE_META[ev.type] || { badge: 'EVT', color: '#0f3d2a', bg: '#eef8ef' };
        return (
          <li key={ev.id || idx} className="timeline-item">
            <span className="timeline-dot" style={{ background: meta.color }} aria-hidden="true" />
            <div className="timeline-body">
              <div className="timeline-head">
                <span className="timeline-badge" style={{ color: meta.color, background: meta.bg }}>
                  {meta.badge}
                </span>
                <strong className="timeline-label">{ev.label}</strong>
                <span className="timeline-time">{formatIstTime(ev.at)}</span>
              </div>
              {ev.detail && <p className="timeline-detail">{ev.detail}</p>}
            </div>
          </li>
        );
      })}
    </ol>
  );
}
