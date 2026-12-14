import { useState, useEffect, lazy, Suspense } from 'react';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '../contexts/AuthContext';
import { Calendar as CalendarIcon, Search, Menu } from 'lucide-react';
import NotificationCenter from './NotificationCenter';
import UserAvatar from './UserAvatar';

const GlobalSearchModal = lazy(() => import('./GlobalSearchModal'));

export default function TopBar({ onOpenMobileMenu }) {
  const { user } = useAuth();
  const navigate = useNavigate();
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');

  const displayName = user?.user_metadata?.full_name || user?.email?.split('@')[0] || 'User';
  const avatar = user?.user_metadata?.avatar_url;

  const now = new Date();
  const todayStr = now.toLocaleDateString('en-US', {
    weekday: 'long',
    month: 'long',
    day: 'numeric'
  });
  const shortTodayStr = now.toLocaleDateString('en-US', {
    weekday: 'short',
    month: 'short',
    day: 'numeric'
  });

  // Global Ctrl+K / Cmd+K shortcut listener
  useEffect(() => {
    const handleKeyDown = (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setSearchOpen(prev => !prev);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, []);

  const handleOpenSearch = (e) => {
    e?.preventDefault();
    setSearchOpen(true);
  };

  return (
    <>
      <header className="w-full flex items-center justify-between gap-2 sm:gap-4 py-3 sm:py-4 px-3 sm:px-4 mb-3 sm:mb-4 border-b border-white/[0.04] min-w-0">
        {/* Left: Mobile menu button + Date */}
        <div className="flex items-center gap-2 sm:gap-3 min-w-0">
          {onOpenMobileMenu && (
            <button
              onClick={onOpenMobileMenu}
              className="md:hidden w-10 h-10 flex items-center justify-center text-slate-400 hover:text-white rounded-xl bg-[#0f1721] border border-white/[0.06] transition-colors flex-shrink-0"
              aria-label="Open menu"
            >
              <Menu size={18} />
            </button>
          )}

          <div className="flex items-center gap-2 text-xs sm:text-sm text-slate-400 font-medium min-w-0">
            <CalendarIcon size={14} className="text-teal-400/80 hidden sm:inline flex-shrink-0" />
            <span className="text-slate-300 font-medium whitespace-nowrap truncate sm:hidden">{shortTodayStr}</span>
            <span className="text-slate-300 font-medium whitespace-nowrap hidden sm:inline">{todayStr}</span>
          </div>
        </div>

        {/* Right: Search, Notifications, Theme, Avatar */}
        <div className="flex items-center gap-1.5 sm:gap-3 flex-shrink-0">
          {/* Interactive Search Bar / Trigger */}
          <button
            type="button"
            onClick={handleOpenSearch}
            aria-label="Search habits"
            className="group relative flex items-center gap-1.5 sm:gap-2.5 w-auto sm:w-56 md:w-64 min-h-[38px] pl-7 sm:pl-8 pr-2.5 py-1.5 text-xs rounded-xl bg-[#0e1620] border border-white/[0.08] hover:border-teal-500/40 text-slate-400 hover:text-slate-200 transition-all cursor-pointer shadow-xs text-left flex-shrink-0"
          >
            <Search size={14} className="absolute left-2 sm:left-2.5 top-1/2 -translate-y-1/2 text-slate-400 group-hover:text-teal-400 transition-colors pointer-events-none" />
            <span className="sm:hidden font-medium">Search</span>
            <span className="hidden sm:inline truncate">Search Habits...</span>
            <kbd className="hidden sm:inline-flex items-center gap-0.5 ml-auto text-[10px] font-mono font-bold text-slate-400 bg-white/[0.05] border border-white/[0.08] px-1.5 py-0.5 rounded-md">
              <span className="text-[11px]">⌘</span>K
            </kbd>
          </button>

          {/* Notifications */}
          <NotificationCenter />

          {/* User Avatar Circle */}
          <button
            onClick={() => navigate('/profile')}
            title={displayName}
            className="w-9 h-9 rounded-full bg-gradient-to-br from-teal-500 to-[#1d534f] text-white flex items-center justify-center font-bold text-xs ring-2 ring-white/[0.08] hover:ring-teal-400/50 transition-all flex-shrink-0 cursor-pointer overflow-hidden shadow-sm"
          >
            <UserAvatar src={avatar} name={displayName} fallbackInitial="B" />
          </button>
        </div>
      </header>

      {/* Global Search & Command Modal (lazy-loaded on open) */}
      {searchOpen && (
        <Suspense fallback={null}>
          <GlobalSearchModal
            open={searchOpen}
            onClose={() => setSearchOpen(false)}
            initialQuery={searchQuery}
          />
        </Suspense>
      )}
    </>
  );
}
