// Original custom SVG logos for our 5 sample brands (NO real brand logos used anywhere).
// Pilot dataset brand names render clean generic geometric monogram badges.

export default function BrandLogo({ brand, size = 44 }) {
  const name = String(brand || 'Brand');
  const key = name.toLowerCase().trim();

  if (key === 'leafloom') {
    return (
      <svg width={size} height={size} viewBox="0 0 48 48" aria-label="LeafLoom logo" role="img">
        <rect width="48" height="48" rx="12" fill="#0f3d2a" />
        <path d="M13 33C13 19 25 11 36 12C35 24 27 35 13 33Z" fill="#43b649" />
        <path d="M15 32C21 26 27 20 34 14" stroke="#eef8ef" strokeWidth="2.5" strokeLinecap="round" fill="none" />
      </svg>
    );
  }

  if (key === 'puredew') {
    return (
      <svg width={size} height={size} viewBox="0 0 48 48" aria-label="PureDew logo" role="img">
        <rect width="48" height="48" rx="12" fill="#e0f4e3" />
        <path d="M24 9C24 9 35 22 35 29.5C35 35.8 30 40 24 40C18 40 13 35.8 13 29.5C13 22 24 9 24 9Z" fill="#0f3d2a" />
        <path d="M20 29C20 32.3 22.3 35 25.5 35" stroke="#43b649" strokeWidth="3" strokeLinecap="round" fill="none" />
      </svg>
    );
  }

  if (key === 'pulsearc') {
    return (
      <svg width={size} height={size} viewBox="0 0 48 48" aria-label="PulseArc logo" role="img">
        <rect width="48" height="48" rx="12" fill="#1b5e20" />
        <path d="M9 26H16L20 14L26 34L30 22L33 26H39" stroke="#eef8ef" strokeWidth="3.2" strokeLinecap="round" strokeLinejoin="round" fill="none" />
        <circle cx="38" cy="14" r="4" fill="#43b649" />
      </svg>
    );
  }

  if (key === 'nestora') {
    return (
      <svg width={size} height={size} viewBox="0 0 48 48" aria-label="Nestora logo" role="img">
        <rect width="48" height="48" rx="12" fill="#0f3d2a" />
        <path d="M10 25L24 13L38 25" stroke="#43b649" strokeWidth="3.5" strokeLinecap="round" strokeLinejoin="round" fill="none" />
        <path d="M15 24V36H33V24" stroke="#eef8ef" strokeWidth="3" strokeLinejoin="round" fill="none" />
        <rect x="21" y="28" width="6" height="8" rx="1.5" fill="#43b649" />
      </svg>
    );
  }

  if (key === 'vervetint') {
    return (
      <svg width={size} height={size} viewBox="0 0 48 48" aria-label="VerveTint logo" role="img">
        <rect width="48" height="48" rx="12" fill="#43b649" />
        <polygon points="24,10 38,24 24,38 10,24" fill="#0f3d2a" />
        <circle cx="24" cy="24" r="5" fill="#eef8ef" />
      </svg>
    );
  }

  // Generic monogram badge for any pilot brand (never a real trademarked logo)
  const initials = name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0].toUpperCase())
    .join('') || 'D';

  return (
    <svg width={size} height={size} viewBox="0 0 48 48" aria-label={`${name} badge`} role="img">
      <rect width="48" height="48" rx="12" fill="#eef8ef" stroke="#0f3d2a" strokeWidth="2" />
      <text x="24" y="30" textAnchor="middle" fontFamily="Exo 2, sans-serif" fontSize="18" fontWeight="700" fill="#0f3d2a">
        {initials}
      </text>
    </svg>
  );
}
