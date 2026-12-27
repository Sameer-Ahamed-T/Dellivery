import { useCallback, useEffect, useState } from 'react';
import Hero from './Frontend/Hero.jsx';
import AuthModal from './Frontend/AuthModal.jsx';
import CustomerPortal from './Frontend/CustomerPortal.jsx';
import DeliveryPortal from './Frontend/DeliveryPortal.jsx';
import TmsPortal from './Frontend/TmsPortal.jsx';
import OpsPortal from './Frontend/OpsPortal.jsx';
import WhatsAppChat from './Frontend/WhatsAppChat.jsx';
import { clearSession, getSession } from './Frontend/api.js';
import './App.css';

export default function App() {
  const [path, setPath] = useState(() => window.location.pathname || '/');
  const [authStep, setAuthStep] = useState(null); // null | 'signin' | 'signup'
  const [customerUser, setCustomerUser] = useState(() => getSession('customer')?.user || null);

  const navigate = useCallback((nextPath) => {
    if (window.location.pathname !== nextPath) {
      window.history.pushState({}, '', nextPath);
    }
    setPath(nextPath);
    window.scrollTo(0, 0);
  }, []);

  useEffect(() => {
    const onPop = () => setPath(window.location.pathname || '/');
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  const lower = path.toLowerCase();

  // Unguessable WhatsApp-style chat page: /chat/:token
  const chatMatch = path.match(/^\/chat\/([^/]+)\/?$/i);
  if (chatMatch) {
    return <WhatsAppChat token={decodeURIComponent(chatMatch[1])} />;
  }

  if (lower.startsWith('/deliveryperson')) {
    return <DeliveryPortal onNavigate={navigate} />;
  }

  if (lower.startsWith('/tms')) {
    return <TmsPortal onNavigate={navigate} />;
  }

  if (lower.startsWith('/ops')) {
    return <OpsPortal onNavigate={navigate} />;
  }

  if (lower.startsWith('/shop') || lower.startsWith('/customer')) {
    if (customerUser) {
      return (
        <CustomerPortal
          user={customerUser}
          onSignOut={() => { setCustomerUser(null); navigate('/'); }}
          onNavigate={navigate}
        />
      );
    }
  }

  return (
    <main className="hero">
      <Hero
        user={customerUser}
        onOpenAuth={(step) => setAuthStep(step)}
        onGoPortal={() => navigate('/shop')}
        onSignOut={() => { clearSession('customer'); setCustomerUser(null); }}
        onNavigate={navigate}
      />
      {authStep && (
        <AuthModal
          initialStep={authStep}
          onClose={() => setAuthStep(null)}
          onSignedIn={(u) => {
            setCustomerUser(u);
            setAuthStep(null);
            navigate('/shop');
          }}
        />
      )}
    </main>
  );
}
