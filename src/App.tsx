import { lazy, Suspense, useEffect } from 'react';
import { BrowserRouter, Routes, Route, useLocation } from 'react-router-dom';
import { AuthProvider } from './contexts/AuthContext';
import ProtectedRoute from './components/ProtectedRoute';
import Layout from './components/Layout';
import PWAInstallBanner from './components/PWAInstallBanner';
import PWAUpdateNotification from './components/PWAUpdateNotification';
import ApkUpdateCard from './components/ApkUpdateCard';
import LayoutDebugOverlay from './components/LayoutDebugOverlay';

import ErrorBoundary from './components/ErrorBoundary';

const Login = lazy(() => import('./pages/Login'));
const Dashboard = lazy(() => import('./pages/Dashboard'));
const Habits = lazy(() => import('./pages/Habits'));
const Goals = lazy(() => import('./pages/Goals'));
const Reminders = lazy(() => import('./pages/Reminders'));
const Reports = lazy(() => import('./pages/Reports'));
const CalendarPage = lazy(() => import('./pages/CalendarPage'));
const Profile = lazy(() => import('./pages/Profile'));
const LearningHubDashboard = lazy(() => import('./pages/LearningHubDashboard'));
const LearningJourneyDetail = lazy(() => import('./pages/LearningJourneyDetail'));
const PrivacyPolicy = lazy(() => import('./pages/PrivacyPolicy'));
const TermsOfService = lazy(() => import('./pages/TermsOfService'));
const NotFound = lazy(() => import('./pages/NotFound'));

import HabizLoader from './components/HabizLoader';

const SITE_ORIGIN = 'https://habit-tracker-phi-six-20.vercel.app';
const ROUTE_META: Array<{ match: (p: string) => boolean; title: string; description: string }> = [
  {
    match: (p: string) => p === '/',
    title: 'Dashboard — HabiZ',
    description: 'Track your daily habits, rings, streaks, and milestones on HabiZ.',
  },
  {
    match: (p: string) => p === '/login',
    title: 'Sign In — HabiZ',
    description: 'Sign in to HabiZ to track daily rituals, goals, learning tracks, and alarms.',
  },
  {
    match: (p: string) => p === '/habits',
    title: 'My Habits — HabiZ',
    description: 'Manage your daily, weekly, and monthly habit routines and focus timer.',
  },
  {
    match: (p: string) => p === '/learning',
    title: 'Learning Hub — HabiZ',
    description: 'Track structured learning journeys, topics, notes, and daily streaks.',
  },
  {
    match: (p: string) => p.startsWith('/learning/journey/'),
    title: 'Learning Journey — HabiZ',
    description: 'Inspect topics, milestones, resources, and mastery inside your HabiZ journey.',
  },
  {
    match: (p: string) => p === '/calendar',
    title: 'Calendar — HabiZ',
    description: 'Review your habit consistency calendar and daily completion breakdown.',
  },
  {
    match: (p: string) => p === '/goals',
    title: 'Goals — HabiZ',
    description: 'Set measurable goals, track milestones, and measure completion pace.',
  },
  {
    match: (p: string) => p === '/reminders',
    title: 'Reminders — HabiZ',
    description: 'Configure smart notifications and recurring reminders across habits and goals.',
  },
  {
    match: (p: string) => p === '/reports',
    title: 'Reports — HabiZ',
    description: 'Analyze weekly, monthly, and custom period habit completion reports and PDFs.',
  },
  {
    match: (p: string) => p === '/profile',
    title: 'Profile & Settings — HabiZ',
    description: 'Manage your HabiZ profile, XP badges, email digest, push alerts, and account data.',
  },
  {
    match: (p: string) => p === '/privacy',
    title: 'Privacy Policy — HabiZ',
    description: 'Learn how HabiZ handles, exports, and deletes your personal data.',
  },
  {
    match: (p: string) => p === '/terms',
    title: 'Terms of Service — HabiZ',
    description: 'Read the HabiZ terms of service and acceptable usage guidelines.',
  },
];

function RouteMetaManager() {
  const { pathname } = useLocation();

  useEffect(() => {
    const cleanPath = pathname.length > 1 ? pathname.replace(/\/+$/, '') : '/';
    const matched = ROUTE_META.find((entry) => entry.match(cleanPath));
    const title = matched ? matched.title : 'Page Not Found — HabiZ';
    const description = matched
      ? matched.description
      : 'The requested page could not be found on HabiZ.';

    document.title = title;

    const setMeta = (selector: string, attrName: string, attrVal: string, content: string) => {
      let el = document.querySelector(selector);
      if (!el) {
        el = document.createElement('meta');
        el.setAttribute(attrName, attrVal);
        document.head.appendChild(el);
      }
      el.setAttribute('content', content);
    };

    setMeta('meta[name="description"]', 'name', 'description', description);
    setMeta('meta[property="og:title"]', 'property', 'og:title', title);
    setMeta('meta[property="og:description"]', 'property', 'og:description', description);
    setMeta('meta[name="twitter:title"]', 'name', 'twitter:title', title);
    setMeta('meta[name="twitter:description"]', 'name', 'twitter:description', description);
    setMeta('meta[name="robots"]', 'name', 'robots', matched ? 'index, follow' : 'noindex, nofollow');

    const canonicalUrl = `${SITE_ORIGIN}${cleanPath}`;
    setMeta('meta[property="og:url"]', 'property', 'og:url', canonicalUrl);
    let canonical = document.querySelector('link[rel="canonical"]');
    if (!canonical) {
      canonical = document.createElement('link');
      canonical.setAttribute('rel', 'canonical');
      document.head.appendChild(canonical);
    }
    canonical.setAttribute('href', canonicalUrl);
  }, [pathname]);

  return null;
}

const PageLoader = () => (
  <div className="flex flex-col items-center justify-center min-h-[100dvh] bg-[#f7f9fa] dark:bg-[#080d12]">
    <HabizLoader size="fullscreen" text="Loading HabiZ..." />
  </div>
);

function App() {
  return (
    <ErrorBoundary>
      <AuthProvider>
        <BrowserRouter>
          <RouteMetaManager />
          <Suspense fallback={<PageLoader />}>
            <Routes>
              <Route path="/login" element={<Login />} />

              {/* Authenticated Application Routes sharing persistent Layout & Scheduler */}
              <Route element={<ProtectedRoute><Layout /></ProtectedRoute>}>
                <Route path="/" element={<Dashboard />} />
                <Route path="/habits" element={<Habits />} />
                <Route path="/learning" element={<LearningHubDashboard />} />
                <Route path="/learning/journey/:id" element={<LearningJourneyDetail />} />
                <Route path="/calendar" element={<CalendarPage />} />
                <Route path="/goals" element={<Goals />} />
                <Route path="/reminders" element={<Reminders />} />
                <Route path="/reports" element={<Reports />} />
                <Route path="/profile" element={<Profile />} />
              </Route>

              {/* Public Legal & Informational Pages */}
              <Route path="/privacy" element={<PrivacyPolicy />} />
              <Route path="/terms" element={<TermsOfService />} />
              {/* 404 Not Found Catch-All */}
              <Route path="/404" element={<NotFound />} />
              <Route path="*" element={<NotFound />} />
            </Routes>
          </Suspense>

          {/* PWA update notification & install prompt */}
          <PWAUpdateNotification />
          <ApkUpdateCard />
          <PWAInstallBanner />
          <LayoutDebugOverlay />
        </BrowserRouter>
      </AuthProvider>
    </ErrorBoundary>
  );
}

export default App;
