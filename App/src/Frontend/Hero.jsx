import '../Styling/Hero.css';

export default function Hero({ user, onOpenAuth, onGoPortal, onSignOut, onNavigate }) {
  return (
    <div className="hero-layout">
      <header className="hero-topbar">
        <div className="hero-logo-mark">
          <span className="hero-logo-dot" aria-hidden="true" />
          <span>Dellivery NDR Rescue</span>
        </div>
        <nav className="hero-actions" aria-label="Account actions">
          {user ? (
            <>
              <span className="hero-user">Hi, {user.name}</span>
              <button type="button" className="primary" onClick={onGoPortal}>Open Shop</button>
              <button type="button" className="hero-outline" onClick={onSignOut}>Sign out</button>
            </>
          ) : (
            <>
              <button type="button" className="hero-outline" onClick={() => onOpenAuth('signin')}>Sign In</button>
              <button type="button" className="primary" onClick={() => onOpenAuth('signup')}>Sign Up</button>
            </>
          )}
        </nav>
      </header>

      <section className="brand">
        <h1>Dellivery</h1>
        <p>Every mile, rescued and delivered with care.</p>
        <div className="hero-cta">
          {user ? (
            <button type="button" className="primary" onClick={onGoPortal}>Go to Customer Portal</button>
          ) : (
            <button type="button" className="primary" onClick={() => onOpenAuth('signup')}>Start Shopping</button>
          )}
        </div>
      </section>

      <footer className="hero-footer" aria-label="Operations portals">
        <span className="hero-footer-label">Staff Portals:</span>
        <button type="button" className="hero-portal-link" onClick={() => onNavigate('/deliveryperson')}>Rider App</button>
        <button type="button" className="hero-portal-link" onClick={() => onNavigate('/TMS')}>TMS Console</button>
        <button type="button" className="hero-portal-link" onClick={() => onNavigate('/OPS')}>OPS Console</button>
      </footer>
    </div>
  );
}
