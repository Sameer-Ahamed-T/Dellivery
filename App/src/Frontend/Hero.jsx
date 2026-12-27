import '../Styling/Hero.css';

export default function Hero({ user, onOpenAuth, onGoPortal, onSignOut, onNavigate }) {
  return (
    <div className="hero-layout">
      <header className="hero-topbar">
        <div className="hero-logo-mark">
          <span className="hero-logo-dot" aria-hidden="true" />
        </div>
        <nav className="hero-actions" aria-label="Account actions">
          {user ? (
            <>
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
        <div className="hero-cta" style={{ marginTop: 28 }}>
          {user ? (
            <button type="button" className="primary" onClick={onGoPortal}>Go to Shop</button>
          ) : (
            <button type="button" className="primary" onClick={() => onOpenAuth('signup')}>Start Shopping</button>
          )}
        </div>
      </section>

      <footer className="hero-footer" aria-label="Staff portals">
        <button type="button" className="hero-portal-link" onClick={() => onNavigate('/deliveryperson')}>Rider App</button>
        <button type="button" className="hero-portal-link" onClick={() => onNavigate('/TMS')}>TMS</button>
        <button type="button" className="hero-portal-link" onClick={() => onNavigate('/OPS')}>OPS</button>
      </footer>
    </div>
  );
}
