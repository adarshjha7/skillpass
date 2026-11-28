import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, Link, Navigate, Route, Routes } from 'react-router-dom';
import { session } from './api';
import { LiveProvider, useLiveStatus } from './live';
import { Login } from './pages/Login';
import { BatchDetail, CentreBatches } from './pages/Centre';
import { CaseDetail, Handover, Queue } from './pages/Review';
import { Activity, Certificates, Chaos, Corrections, Partners, Policy, Rules, Stuck, Trace } from './pages/State';
import { CandidateCertificate, VerifyForm, VerifyResult } from './pages/Public';
import './styles.css';

const NAV: Record<string, Array<[string, string]>> = {
  CENTRE: [['/', 'My batches'], ['/activity', 'Activity']],
  DISTRICT_OFFICER: [['/', 'Waiting for me'], ['/handover', 'Hand over'], ['/activity', 'Activity']],
  QUALITY: [['/', 'Waiting for me'], ['/activity', 'Activity']],
  STATE: [['/', 'Final approval'], ['/stuck', 'Stuck'], ['/rules', 'Rules'], ['/policy', 'Policy'], ['/certificates', 'Certificates'], ['/corrections', 'Corrections'], ['/partners', 'Partners'], ['/trace', 'Trace'], ['/activity', 'Activity'], ['/chaos', 'Chaos']],
};

function Shell() {
  const u = session.user;
  const live = useLiveStatus();
  if (!u) return <Navigate to="/login" />;
  return (
    <>
      <header>
        <strong>SkillPass</strong>
        {NAV[u.role]!.map(([to, label]) => <Link key={to} to={to}>{label}</Link>)}
        <span className="spacer" />
        <span className={live ? 'live on' : 'live'}>{live ? '● live' : '○ offline'}</span>
        <span>{u.name} · {u.role}{u.districtId ? ` · ${u.districtId}` : ''}</span>
        <button className="link" onClick={() => (session.clear(), (location.href = '/login'))}>Sign out</button>
      </header>
      <main>
        <Routes>
          <Route path="/" element={u.role === 'CENTRE' ? <CentreBatches /> : <Queue />} />
          <Route path="/batches/:id" element={<BatchDetail />} />
          <Route path="/cases/:id" element={<CaseDetail />} />
          <Route path="/handover" element={<Handover />} />
          <Route path="/stuck" element={<Stuck />} />
          <Route path="/rules" element={<Rules />} />
          <Route path="/policy" element={<Policy />} />
          <Route path="/certificates" element={<Certificates />} />
          <Route path="/corrections" element={<Corrections />} />
          <Route path="/partners" element={<Partners />} />
          <Route path="/trace" element={<Trace />} />
          <Route path="/activity" element={<Activity />} />
          <Route path="/chaos" element={<Chaos />} />
          <Route path="*" element={<Navigate to="/" />} />
        </Routes>
      </main>
    </>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <BrowserRouter>
      <Routes>
        <Route path="/login" element={<main><Login /></main>} />
        <Route path="/verify" element={<main><VerifyForm /></main>} />
        <Route path="/v/:number" element={<main><VerifyResult /></main>} />
        <Route path="/my/:id" element={<main><CandidateCertificate /></main>} />
        <Route path="/*" element={<LiveProvider><Shell /></LiveProvider>} />
      </Routes>
    </BrowserRouter>
  </StrictMode>,
);
