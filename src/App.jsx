import { useState, useEffect } from 'react';
import './index.css';
import Auth from './components/Auth';
import Settings from './components/Settings';
import HelpDictionary from './components/HelpDictionary';
import Sidebar from './components/Sidebar';
import TopNav from './components/TopNav';
import TutorialModal from './components/TutorialModal';
import Analytics from './components/Analytics';
import MasterDataV2 from './components/v2/MasterDataV2';
import InventoryManagementV2 from './components/v2/InventoryManagementV2';
import AssemblyBOMV2 from './components/v2/AssemblyBOMV2';
import SupplyChainV2 from './components/v2/SupplyChainV2';
import OutboundV2 from './components/v2/OutboundV2';
import FinanceV2 from './components/v2/FinanceV2';
import ManagerialV2 from './components/v2/ManagerialV2';
import FlowGuide from './components/FlowGuide';
import ErrorBoundary from './components/ErrorBoundary';
import StoreHealthBanner from './components/StoreHealthBanner';
import { apiService } from './services/apiService';

// --- Route slugs (hash-based; no router dependency) ---------------------------
// Each page gets a stable URL slug so it can be deep-linked and QA'd directly.
const ROUTE_SLUGS = {
  inventory: '/inventory',
  scm: '/scm',
  assembly: '/assembly',
  outbound: '/outbound',
  finance: '/finance',
  master_data: '/master-data',
  managerial: '/managerial',
  analytics: '/analytics',
  help: '/help',
  settings: '/settings',
};
const VIEW_BY_SLUG = Object.fromEntries(
  Object.entries(ROUTE_SLUGS).map(([view, slug]) => [slug, view])
);

// A deep link may arrive as "/analytics" (path) or "#/analytics" (hash). Only
// the hash form used to be understood, so a shared path link rendered the app
// shell with nothing inside — the "blank page" reported in QA simulasi (B8).
function slugFromLocation() {
  if (typeof window === 'undefined') return '';
  const hash = window.location.hash || '';
  if (hash) {
    const parts = hash.replace(/^#\/?/, '').split('/');
    return '/' + (parts[0] || '');
  }
  const path = (window.location.pathname || '/').replace(/\/+$/, '');
  return path === '' ? '/' : path;
}

function viewFromLocation() {
  if (typeof window === 'undefined') return 'inventory';
  if (!(window.location.hash || '')) {
    const path = (window.location.pathname || '/').replace(/\/+$/, '');
    if (path && path !== '/' && !/^\/api\b/.test(path) && !/\.[a-z0-9]+$/i.test(path)) {
      return VIEW_BY_SLUG[path] || 'inventory';
    }
  }
  return VIEW_BY_SLUG[slugFromLocation()] || 'inventory';
}

function featureFromLocation() {
  if (typeof window === 'undefined') return null;
  const hash = window.location.hash || '';
  if (!hash) {
    const parts = (window.location.pathname || '/').split('/').filter(Boolean);
    return parts[1] || null;
  }
  const parts = hash.replace(/^#\/?/, '').split('/');
  return parts[1] || null;
}

function App() {
  const [session, setSession] = useState(() => {
    try {
      const saved = localStorage.getItem('moai_auth_session');
      if (saved) return JSON.parse(saved);
    } catch (e) {
      console.error('Failed to parse saved session', e);
    }
    return null;
  });
  const [language, setLanguage] = useState('en');

  const [currentView, setCurrentViewState] = useState(viewFromLocation);
  const [currentFeature, setCurrentFeatureState] = useState(featureFromLocation);

  // Navigating sets the URL slug (module + optional feature) and reacts to it.
  const setCurrentView = (view, feature) => {
    const slug = ROUTE_SLUGS[view] || '/inventory';
    const target = '#' + (feature ? slug + '/' + feature : slug);
    if (window.location.hash !== target) window.location.hash = target;
    setCurrentViewState(view);
    setCurrentFeatureState(feature || null);
  };

  const [forceTutorial, setForceTutorial] = useState(false);

  const handleLogout = async () => {
    localStorage.removeItem('moai_auth_session');
    localStorage.removeItem('moai_auth_token');
    localStorage.removeItem('moai_demo_mode');
    setSession(null);
  };

  // Validate the stored session against the API instead of the Supabase SDK.
  // QA Round 4 P2: App.jsx was the last direct Supabase dependency, and with no
  // SDK client it never revalidated anything — an expired or forged token in
  // localStorage kept the whole UI open.
  useEffect(() => {
    const token = localStorage.getItem('moai_auth_token');
    if (!token) return;
    apiService.auth.me()
      .then((me) => {
        if (!me?.authenticated) throw new Error('not authenticated');
      })
      .catch((err) => {
        // Only a real rejection (401/403) ends the session. A tunnel hiccup or a
        // 500 during deploy used to wipe the token and drop the user on the
        // login screen with no explanation.
        const status = Number(err && err.status);
        if (status === 401 || status === 403) {
          localStorage.removeItem('moai_auth_session');
          localStorage.removeItem('moai_auth_token');
          localStorage.removeItem('moai_demo_mode');
          setSession(null);
        } else {
          console.warn('[Auth] session kept — /auth/me failed:', err && err.message);
        }
      });
  }, []);

  useEffect(() => {
    if (session) {
      localStorage.setItem('moai_auth_session', JSON.stringify(session));
      localStorage.setItem('moai_auth_token', session.token || session.access_token || '');
    }
  }, [session]);

  // Rewrite "/analytics" → "/#/analytics" once, so later navigation and refresh
  // behave the same as a hash link.
  useEffect(() => {
    if (window.location.hash) return;
    const path = (window.location.pathname || '/').replace(/\/+$/, '');
    if (!path || path === '/' || /\.[a-z0-9]+$/i.test(path)) return;
    const slug = ROUTE_SLUGS[currentView] || '/inventory';
    window.history.replaceState(null, '', '/' + '#' + slug + (currentFeature ? '/' + currentFeature : ''));
  }, [currentView, currentFeature]);

  useEffect(() => {
    const onHashChange = () => {
      setCurrentViewState(viewFromLocation());
      setCurrentFeatureState(featureFromLocation());
    };
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);

  if (!session) {
    if (currentView === 'help') {
      return (
        <div style={{ minHeight: '100vh', backgroundColor: 'var(--bg-color)' }}>
          <div style={{ padding: '2rem', maxWidth: '1200px', margin: '0 auto' }}>
            <button
              onClick={() => setCurrentView('inventory')}
              className="btn btn-primary"
              style={{ marginBottom: '2rem', display: 'inline-flex', alignItems: 'center', gap: '0.5rem', backgroundColor: 'var(--primary-color)', color: 'white', border: 'none', padding: '0.5rem 1rem', borderRadius: '0.5rem', cursor: 'pointer', fontWeight: '500' }}
            >
              ← {language === 'id' ? 'Kembali ke Login' : 'Back to Login'}
            </button>
            <HelpDictionary
              language={language}
              onOpenTutorial={() => alert(language === 'id' ? 'Anda harus masuk/login terlebih dahulu untuk menggunakan fitur Tur Interaktif.' : 'You must log in first to use the Interactive Tour feature.')}
            />
          </div>
        </div>
      );
    }
    return (
      <Auth
        onGoToHelp={() => setCurrentView('help')}
        onDemoLogin={async (demoSession) => {
          // Quick Demo Access now exchanges a real, server-signed session token.
          // Previously the client invented `moai_token_<ts>`, which the API
          // accepted as a bypass (QA Round 4 CRITICAL-1).
          let token = demoSession?.token || demoSession?.session?.token || null;
          let user = demoSession?.user || demoSession?.session?.user || null;
          if (!token) {
            try {
              const data = await apiService.auth.demo({ company_name: user?.user_metadata?.company_name });
              token = data?.session?.token || null;
              user = user || data?.user || null;
            } catch (err) {
              alert('Demo login gagal: ' + (err?.message || 'unknown error'));
              return;
            }
          }
          if (!token) {
            alert('Demo login gagal: token tidak diterima dari server.');
            return;
          }
          const sessionWithToken = { user, token, access_token: token };
          setSession(sessionWithToken);
          localStorage.setItem('moai_demo_mode', 'true');
          localStorage.setItem('moai_auth_session', JSON.stringify(sessionWithToken));
          localStorage.setItem('moai_auth_token', token);
        }}
      />
    );
  }

  return (
    <div className="app-container">
      <TutorialModal forceOpen={forceTutorial} setForceOpen={setForceTutorial} currentView={currentView} setCurrentView={setCurrentView} language={language} />
      <TopNav currentView={currentView} setCurrentView={setCurrentView} handleLogout={handleLogout} session={session} language={language} setLanguage={setLanguage} />

      <div className="app-body">
        <Sidebar currentView={currentView} setCurrentView={setCurrentView} language={language} />

        {/* Main Content */}
        <main className="main-content">
          {/* End-to-end process flow guide (across the function-grouped modules) */}
          {['inventory', 'scm', 'assembly', 'outbound', 'finance', 'master_data'].includes(currentView) && (
            <FlowGuide currentView={currentView} currentFeature={currentFeature} language={language} />
          )}
          {/* Content Area */}
          <div className="content-area">
            <div className="px-1 pb-3">
              <StoreHealthBanner />
            </div>
            <ErrorBoundary key={currentView} label={currentView}>
            {currentView === 'help' ? <HelpDictionary language={language} onOpenTutorial={() => setForceTutorial(true)} /> :
             currentView === 'settings' ? <Settings session={session} language={language} /> :
             currentView === 'analytics' ? <Analytics session={session} language={language} /> :
             currentView === 'master_data' ? <MasterDataV2 session={session} language={language} activeFeature={currentFeature} onFeatureChange={(f) => setCurrentView('master_data', f)} /> :
             currentView === 'scm' ? <SupplyChainV2 session={session} language={language} activeFeature={currentFeature} onFeatureChange={(f) => setCurrentView('scm', f)} /> :
             currentView === 'assembly' ? <AssemblyBOMV2 session={session} language={language} activeFeature={currentFeature} onFeatureChange={(f) => setCurrentView('assembly', f)} /> :
             currentView === 'outbound' ? <OutboundV2 session={session} language={language} activeFeature={currentFeature} onFeatureChange={(f) => setCurrentView('outbound', f)} /> :
             currentView === 'finance' ? <FinanceV2 session={session} language={language} activeFeature={currentFeature} onFeatureChange={(f) => setCurrentView('finance', f)} /> :
             currentView === 'managerial' ? <ManagerialV2 session={session} language={language} /> :
             <InventoryManagementV2 session={session} language={language} activeFeature={currentFeature} onFeatureChange={(f) => setCurrentView('inventory', f)} />}
            </ErrorBoundary>
          </div>
        </main>
      </div>
    </div>
  );
}

export default App;
