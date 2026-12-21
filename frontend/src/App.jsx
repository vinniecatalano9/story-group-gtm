import { useEffect, useState } from 'react';
import { Routes, Route, NavLink } from 'react-router-dom';
import Dashboard from './pages/Dashboard';
import Leads from './pages/Leads';
import Replies from './pages/Replies';
import LinkedInReplies from './pages/LinkedInReplies';
import Scrapers from './pages/Scrapers';
import LeadCleaner from './pages/LeadCleaner';
import Transcripts from './pages/Transcripts';
import Tracker from './pages/Tracker';
import Command from './pages/Command';
import AdLeads from './pages/AdLeads';

const API = import.meta.env.VITE_API_URL || '';

function Nav() {
  const link = (to, label) => (
    <NavLink
      to={to}
      className={({ isActive }) =>
        `px-4 py-2 rounded-xl text-sm font-medium transition-all duration-200 ${
          isActive
            ? 'bg-brand-500/20 text-white border border-brand-500/30 shadow-[0_0_12px_rgba(255,34,87,0.2)]'
            : 'text-white/50 hover:text-white/80 hover:bg-white/5'
        }`
      }
    >
      {label}
    </NavLink>
  );

  return (
    <nav className="glass-nav sticky top-0 z-50 px-6 py-3 flex items-center gap-2">
      <NavLink to="/" className="mr-6 flex items-baseline gap-1.5 hover:opacity-90 transition-opacity" title="Back to Coaching Snapshot">
        <span className="font-serif italic font-bold text-xl text-brand-500 leading-none">story</span>
        <span className="text-muted text-base font-medium">group</span>
        <span className="text-muted/70 text-[10px] ml-2 font-semibold tracking-[0.14em] uppercase">GTM</span>
      </NavLink>
      {link('/', 'Dashboard')}
      {link('/command', 'Command')}
      {/* {link('/leads', 'Leads')} */}
      {link('/ad-leads', 'Ad Leads')}
      {link('/replies', 'Email Replies')}
      {link('/linkedin', 'LinkedIn')}
      {/* {link('/scrapers', 'Scrapers')} */}
      {link('/transcripts', 'Transcripts')}
      {link('/cleaner', 'Email Cleaner')}
      {link('/tracker', 'Tracker')}
      <div className="relative group">
        <button
          type="button"
          className="px-4 py-2 rounded-xl text-sm font-medium transition-all duration-200 text-white/50 group-hover:text-white/80 group-hover:bg-white/5 flex items-center gap-1.5"
        >
          Vendors
          <span className="text-[9px] opacity-60">▼</span>
        </button>
        <div className="hidden group-hover:block absolute left-0 top-full pt-2 z-50">
          <div className="glass-nav rounded-xl border border-white/10 py-2 min-w-[220px] shadow-xl">
            {[
              ['/expenditure-explorer/vendors-master.html', 'Master Vendor List'],
              ['/expenditure-explorer/video.html', 'Could Use Video'],
              ['/expenditure-explorer/outreach-ready.html', 'Outreach-Ready Contacts'],
              ['/expenditure-explorer/texting.html', 'Texting Buyers'],
              ['/expenditure-explorer/subvendors.html', 'Sub-Vendor Links'],
              ['/expenditure-explorer/', 'Expenditure Explorer'],
            ].map(([href, label]) => (
              <a
                key={href}
                href={href}
                className="block px-4 py-2 text-sm font-medium text-white/50 hover:text-white/90 hover:bg-white/5 transition-all duration-150"
              >
                {label}
              </a>
            ))}
          </div>
        </div>
      </div>
      <a
        href="/pr-mastery/"
        className="px-4 py-2 rounded-xl text-sm font-medium transition-all duration-200 text-white/50 hover:text-white/80 hover:bg-white/5"
      >
        PR Mastery
      </a>
      <a
        href="/strategy-scorecard/"
        className="px-4 py-2 rounded-xl text-sm font-medium transition-all duration-200 text-white/50 hover:text-white/80 hover:bg-white/5"
      >
        Strategy Scorecard
      </a>
      <a
        href="/business-audit/"
        className="px-4 py-2 rounded-xl text-sm font-medium transition-all duration-200 text-white/50 hover:text-white/80 hover:bg-white/5"
      >
        Business Audit
      </a>
      <a
        href="/lead-filter/"
        className="px-4 py-2 rounded-xl text-sm font-medium transition-all duration-200 text-white/50 hover:text-white/80 hover:bg-white/5"
      >
        LinkedIn Lead List Filter
      </a>
    </nav>
  );
}

// Passcode screen (12/20): the client-facing /onboarding/ page lives on this same address, so the dashboard
// asks for the team code once per browser. The code is checked by the backend (DASHBOARD_PASSCODE in its .env).
const GATE_KEY = 'sg-dashboard-gate';
function Gate({ children }) {
  const [state, setState] = useState(() => { try { return localStorage.getItem(GATE_KEY) === 'ok' ? 'open' : 'checking'; } catch { return 'checking'; } });
  const [code, setCode] = useState('');
  const [msg, setMsg] = useState('');
  useEffect(() => {
    if (state !== 'checking') return;
    fetch(`${API}/api/gate`).then(r => r.json()).then(j => setState(j && j.required === false ? 'open' : 'locked')).catch(() => setState('locked'));
  }, [state]);
  if (state === 'open') return children;
  if (state === 'checking') return null;
  const submit = async e => {
    e.preventDefault();
    setMsg('');
    try {
      const r = await fetch(`${API}/api/gate`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code }) });
      const j = await r.json().catch(() => ({}));
      if (r.ok && j.ok) { try { localStorage.setItem(GATE_KEY, 'ok'); } catch { /* ignore */ } setState('open'); }
      else { setMsg(j.error || 'That code is not right.'); setCode(''); }
    } catch { setMsg("Couldn't reach the server. Try again."); }
  };
  return (
    <div className="min-h-screen flex items-center justify-center px-6">
      <form onSubmit={submit} className="w-full max-w-xs text-center">
        <div className="text-white/80 text-lg font-semibold mb-1">Story Group team</div>
        <div className="text-white/40 text-sm mb-5">Enter the team code to continue.</div>
        <input
          type="password" autoCapitalize="none" autoCorrect="off" autoFocus value={code} onChange={e => setCode(e.target.value)} aria-label="Team code"
          className="w-full px-4 py-3 rounded-xl bg-white/5 border border-white/10 text-white text-center tracking-widest focus:outline-none focus:border-brand-500/60"
        />
        <button type="submit" className="mt-3 w-full px-4 py-3 rounded-xl bg-brand-500 text-white font-semibold">Continue</button>
        <div className="mt-3 text-sm text-red-300 min-h-[1.25rem]">{msg}</div>
      </form>
    </div>
  );
}

export default function App() {
  return (
    <Gate>
    <div className="min-h-screen">
      <Nav />
      <main className="max-w-7xl mx-auto px-6 py-6">
        <Routes>
          <Route path="/" element={<Dashboard api={API} />} />
          <Route path="/leads" element={<Leads api={API} />} />
          <Route path="/replies" element={<Replies api={API} />} />
          <Route path="/linkedin" element={<LinkedInReplies api={API} />} />
          <Route path="/scrapers" element={<Scrapers api={API} />} />
          <Route path="/transcripts" element={<Transcripts api={API} />} />
          <Route path="/cleaner" element={<LeadCleaner api={API} />} />
          <Route path="/tracker" element={<Tracker />} />
          <Route path="/command" element={<Command api={API} />} />
          <Route path="/ad-leads" element={<AdLeads api={API} />} />
        </Routes>
      </main>
    </div>
    </Gate>
  );
}
