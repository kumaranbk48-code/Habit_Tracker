import { useState, useEffect, useCallback } from 'react';
import { useAuth } from '../contexts/AuthContext';
import supabase from '../lib/supabase';
import {
  User, Mail, Download, Edit3, LogOut, Sparkles,
  Camera, Trash2, HelpCircle, ChevronRight, Heart,
  BellRing, Layers, ExternalLink, Copy, Check
} from 'lucide-react';
import BadgeGrid from '../components/BadgeGrid';
import Modal from '../components/Modal';
import UserAvatar from '../components/UserAvatar';
import { motion } from 'framer-motion';
import { calculateXP, checkNewBadges, getLevelInfo, calculateCategoryStreaks } from '../hooks/useGamification';
import { fetchAllPaginated } from '../lib/fetchAllPages';
import { fetchSharedJson } from '../lib/sharedDataStore';
import { formatProfileDaysActiveLabel } from '../lib/readoutLabels';
import { useAppStats } from '../contexts/AppStatsContext';
import { formatLocalYMD } from '../lib/goalReminderUtils';
import {
  isNative,
  getAlarmPermissionStatus,
  requestFullScreenIntentPermission,
  openOverlaySettings,
  getAlarmDiagnostics,
} from '../lib/nativeNotifications';

export default function Profile() {
  const { user, signOut, signOutDirect } = useAuth();
  const { setStatsData } = useAppStats();
  const [dashStats, setDashStats] = useState(null);
  const [categoryStreaks, setCategoryStreaks] = useState({ dailyStreak: 0, weeklyStreak: 0, monthlyStreak: 0 });
  const [unlockedIds, setUnlockedIds] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [badgesLoading, setBadgesLoading] = useState(true);
  const [badgesError, setBadgesError] = useState(false);
  const [savingName, setSavingName] = useState(false);
  const [editNameModal, setEditNameModal] = useState(false);
  const [helpModal, setHelpModal] = useState(false);

  const initialName = user?.user_metadata?.full_name || user?.email?.split('@')[0] || 'User';
  const initialAvatar = user?.user_metadata?.avatar_url || '';
  const [fullName, setFullName] = useState(initialName);
  const [avatarUrl, setAvatarUrl] = useState(initialAvatar);
  const [exporting, setExporting] = useState(false);
  const [deleteModal, setDeleteModal] = useState(false);
  const [deleteConfirmText, setDeleteConfirmText] = useState('');
  const [deleting, setDeleting] = useState(false);
  const [digestEnabled, setDigestEnabled] = useState(() => Boolean(user?.user_metadata?.digest_enabled));
  const [savingDigest, setSavingDigest] = useState(false);
  const [alarmPermStatus, setAlarmPermStatus] = useState({
    fsiNeeded: false,
    fsiGranted: true,
    overlayGranted: true,
  });
  const [diagCopied, setDiagCopied] = useState(false);
  const [diagStatusText, setDiagStatusText] = useState('');

  const refreshAlarmPermissions = useCallback(async () => {
    if (!isNative) return;
    try {
      const st = await getAlarmPermissionStatus();
      setAlarmPermStatus({
        fsiNeeded: Boolean(st.fsiNeeded),
        fsiGranted: Boolean(st.fsiGranted),
        overlayGranted: Boolean(st.overlayGranted),
      });
    } catch {}
  }, []);

  useEffect(() => {
    if (!isNative) return undefined;
    refreshAlarmPermissions();

    const handleForegroundRefresh = () => {
      if (typeof document !== 'undefined' && document.hidden) return;
      refreshAlarmPermissions();
    };

    window.addEventListener('focus', handleForegroundRefresh);
    document.addEventListener('visibilitychange', handleForegroundRefresh);
    document.addEventListener('resume', handleForegroundRefresh);
    return () => {
      window.removeEventListener('focus', handleForegroundRefresh);
      document.removeEventListener('visibilitychange', handleForegroundRefresh);
      document.removeEventListener('resume', handleForegroundRefresh);
    };
  }, [refreshAlarmPermissions]);

  const handleCopyAlarmDiagnostics = async () => {
    try {
      const entries = await getAlarmDiagnostics();
      const text = entries.length > 0
        ? entries.join('\n')
        : 'No alarm diagnostics recorded yet.';
      if (navigator?.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.focus();
        ta.select();
        document.execCommand('copy');
        document.body.removeChild(ta);
      }
      setDiagCopied(true);
      setDiagStatusText(entries.length > 0 ? `Copied ${entries.length} entries` : 'Copied (empty log)');
      setTimeout(() => {
        setDiagCopied(false);
        setDiagStatusText('');
      }, 2500);
    } catch {
      setDiagStatusText('Could not copy diagnostics');
    }
  };

  useEffect(() => {
    if (user?.user_metadata) {
      setFullName(user.user_metadata.full_name || user?.email?.split('@')[0] || 'User');
      setAvatarUrl(user.user_metadata.avatar_url || '');
      if (typeof user.user_metadata.digest_enabled === 'boolean') {
        setDigestEnabled(user.user_metadata.digest_enabled);
      }
    }
  }, [user]);

  const fetchProfileData = useCallback(async (opts = false) => {
    const force = opts === true || opts?.force === true;
    setLoading(true);
    setLoadError(false);
    setBadgesLoading(true);
    setBadgesError(false);
    try {
      const { data: { session } = {} } = await supabase.auth.getSession();
      if (!session) {
        setLoadError(true);
        return;
      }

      const authHeaders = { headers: { Authorization: `Bearer ${session.access_token}` } };
      const [dashRes, achRes, habitsRes, trackingRes] = await Promise.all([
        fetchSharedJson('/api/dashboard', {
          accessToken: session.access_token,
          userId: session.user?.id || user?.id,
          force,
        }).catch(() => ({ ok: false, data: null })),
        fetch('/api/achievements', authHeaders).catch(() => null),
        fetchAllPaginated('/api/habits?includeArchived=true', authHeaders).catch(() => ({ ok: false, data: [] })),
        fetchAllPaginated('/api/tracking', authHeaders).catch(() => ({ ok: false, data: [] })),
      ]);

      let statsData = null;
      if (dashRes && dashRes.ok) {
        statsData = dashRes.data;
        setDashStats(statsData);
        if (statsData) setStatsData(statsData);
      } else {
        setLoadError(true);
      }

      const allHabitsArr = habitsRes?.ok && Array.isArray(habitsRes.data) ? habitsRes.data : [];
      const trackingArr = trackingRes?.ok && Array.isArray(trackingRes.data) ? trackingRes.data : [];
      const streaks = calculateCategoryStreaks(allHabitsArr, trackingArr);
      setCategoryStreaks(streaks);

      let earned = [];
      if (achRes && achRes.ok) {
        const achJson = await achRes.json();
        earned = Array.isArray(achJson) ? achJson.map(a => a.badge_id) : [];
      } else {
        setBadgesError(true);
      }

      if (statsData) {
        const newBadges = checkNewBadges({ ...statsData, ...streaks }, earned);
        const allUnlocked = [...new Set([...earned, ...newBadges])];
        setUnlockedIds(allUnlocked);
        if (allUnlocked.length > 0 && achRes && !achRes.ok) {
          setBadgesError(false);
        }
      } else {
        setUnlockedIds(earned);
      }
    } catch (e) {
      console.error('Failed to fetch profile stats', e);
      setLoadError(true);
      setBadgesError(true);
    } finally {
      setLoading(false);
      setBadgesLoading(false);
    }
  }, [user?.id, setStatsData]);

  useEffect(() => {
    fetchProfileData();
  }, [fetchProfileData]);

  useEffect(() => {
    const handleUpdate = () => fetchProfileData({ force: true });
    window.addEventListener('habittracker-stats-updated', handleUpdate);
    return () => window.removeEventListener('habittracker-stats-updated', handleUpdate);
  }, [fetchProfileData]);

  // Handle Direct Image File Upload with strict validation & canvas compression
  const handleFileChange = (e) => {
    const file = e.target.files?.[0];
    if (!file) return;

    const ALLOWED_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
    if (!ALLOWED_TYPES.includes(file.type)) {
      alert('Please upload a valid image file (JPEG, PNG, or WebP).');
      return;
    }
    if (file.size > 3 * 1024 * 1024) {
      alert('Image file size should be less than 3MB.');
      return;
    }

    const reader = new FileReader();
    reader.onload = (event) => {
      const img = new window.Image();
      img.onload = () => {
        // Resize and compress via canvas to max 160x160 to prevent JWT header bloat
        const canvas = document.createElement('canvas');
        const maxDim = 160;
        let width = img.width;
        let height = img.height;
        if (width > height) {
          if (width > maxDim) {
            height = Math.round((height * maxDim) / width);
            width = maxDim;
          }
        } else {
          if (height > maxDim) {
            width = Math.round((width * maxDim) / height);
            height = maxDim;
          }
        }
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        if (ctx) {
          ctx.drawImage(img, 0, 0, width, height);
          const compressedDataUrl = canvas.toDataURL('image/jpeg', 0.82);
          setAvatarUrl(compressedDataUrl);
        } else {
          setAvatarUrl(event.target.result);
        }
      };
      img.src = event.target.result;
    };
    reader.readAsDataURL(file);
  };

  // Handle Update Profile Full Name & Photo in Supabase Auth Metadata
  const handleUpdateProfile = async (e) => {
    e.preventDefault();
    if (!fullName.trim()) return;
    setSavingName(true);
    try {
      const { error } = await supabase.auth.updateUser({
        data: {
          full_name: fullName.trim(),
          avatar_url: avatarUrl || null,
        },
      });

      if (error) throw error;
      setEditNameModal(false);
      window.dispatchEvent(new CustomEvent('habittracker-stats-updated'));
    } catch (err) {
      alert('Failed to update profile: ' + err.message);
    } finally {
      setSavingName(false);
    }
  };

  // Handle Complete Data Export
  const handleExportData = async () => {
    const { data: { session } } = await supabase.auth.getSession();
    if (!session) return;
    setExporting(true);
    try {
      const res = await fetch('/api/account', {
        headers: { Authorization: `Bearer ${session.access_token}` },
      });
      if (!res.ok) throw new Error('Export request failed');
      const exportJson = await res.json();
      const blob = new Blob([JSON.stringify(exportJson, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `HabiZ_Full_Archive_${formatLocalYMD()}.json`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (e) {
      alert('Failed to export data: ' + e.message);
    } finally {
      setExporting(false);
    }
  };

  // Handle Permanent Account Deletion
  const handleDeleteAccount = async (e) => {
    e.preventDefault();
    if (deleteConfirmText.trim() !== 'DELETE') {
      alert('Please type DELETE to confirm account deletion.');
      return;
    }
    const { data: { session } } = await supabase.auth.getSession();
    if (!session) return;
    setDeleting(true);
    try {
      const res = await fetch('/api/account', {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${session.access_token}` },
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error || 'Deletion failed');
      }
      await signOutDirect();
      window.location.href = '/login';
    } catch (e) {
      alert('Failed to delete account: ' + e.message);
      setDeleting(false);
    }
  };

  const handleToggleDigest = async () => {
    if (savingDigest) return;
    const { data: { session } } = await supabase.auth.getSession();
    if (!session) return;
    const nextEnabled = !digestEnabled;
    setSavingDigest(true);
    setDigestEnabled(nextEnabled);
    try {
      const res = await fetch('/api/account', {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${session.access_token}`,
        },
        body: JSON.stringify({ digest_enabled: nextEnabled }),
      });
      if (!res.ok) {
        setDigestEnabled(!nextEnabled);
      }
    } catch {
      setDigestEnabled(!nextEnabled);
    } finally {
      setSavingDigest(false);
    }
  };

  const displayName = user?.user_metadata?.full_name || user?.email?.split('@')[0] || 'User';
  const avatar = user?.user_metadata?.avatar_url;
  const xp = calculateXP(dashStats);
  const streak = Number(dashStats?.currentStreak) || 0;
  const longestStreak = Math.max(Number(dashStats?.longestStreak) || 0, streak);
  const totalCompletions = dashStats?.totalAllTimeCompletions || 0;
  const joinedDate = user?.created_at ? new Date(user.created_at).toLocaleDateString('en-US', { month: 'short', year: 'numeric' }) : 'Recent';

  // Level & XP values — shared single source of truth with Dashboard
  const levelInfo = getLevelInfo(xp);
  const currentLevel = levelInfo.current.level;
  const levelTitle = levelInfo.current.title;
  const currentLevelXP = levelInfo.xpIntoLevel;
  const nextLevelXPNeeded = levelInfo.xpNeeded;
  const levelProgressPct = levelInfo.progress;
  const xpToNextLevel = levelInfo.next ? Math.max(0, levelInfo.next.xpRequired - xp) : 0;

  return (
    <div className="space-y-6 page-enter pb-12">
      {/* ── Page Header ── */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl sm:text-3xl font-extrabold text-white tracking-tight">
            Profile
          </h1>
          <p className="text-xs sm:text-sm text-slate-400 mt-1">
            Manage your account and view milestones.
          </p>
        </div>
      </div>

      {/* ── Load Error Banner with Retry ── */}
      {loadError && !dashStats && (
        <div className="p-4 rounded-2xl bg-rose-500/10 border border-rose-500/30 flex items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <div className="w-8 h-8 rounded-xl bg-rose-500/20 text-rose-400 flex items-center justify-center font-bold text-sm flex-shrink-0">
              !
            </div>
            <div>
              <p className="text-sm font-bold text-rose-200">Unable to load profile data</p>
              <p className="text-xs text-rose-300/70">Check your connection and try again.</p>
            </div>
          </div>
          <button
            onClick={() => fetchProfileData()}
            className="px-4 py-2 rounded-xl text-xs font-bold bg-rose-500/20 hover:bg-rose-500/30 text-rose-200 border border-rose-500/40 transition-all cursor-pointer flex-shrink-0"
          >
            Retry
          </button>
        </div>
      )}

      {/* ── User Header Card (Theme-matched Emerald / Teal Atmospheric Glassmorphic Card) ── */}
      <div className="relative rounded-3xl overflow-hidden border border-teal-500/25 bg-gradient-to-br from-[#0a1922] via-[#0d212b] to-[#07131a] p-4 sm:p-8 shadow-2xl">
        {/* Subtle landscape artwork blend on right, matching Goals & Learning banners */}
        <div
          className="absolute right-0 top-0 bottom-0 w-full sm:w-1/2 opacity-20 pointer-events-none bg-cover bg-right mix-blend-screen"
          style={{
            backgroundImage: 'url(/assets/hero-landscape.jpg)',
            maskImage: 'linear-gradient(to right, transparent 0%, rgba(0,0,0,0.5) 30%, black 100%)',
            WebkitMaskImage: 'linear-gradient(to right, transparent 0%, rgba(0,0,0,0.5) 30%, black 100%)',
          }}
        />

        {/* Atmospheric Glowing Radial Gradients Matching HabiZ Brand */}
        <div
          className="absolute -right-12 -top-12 w-80 h-80 pointer-events-none rounded-full blur-3xl opacity-35"
          style={{ background: 'radial-gradient(circle, #178274 0%, #2dd4bf 40%, transparent 70%)' }}
        />
        <div
          className="absolute -left-12 -bottom-12 w-64 h-64 pointer-events-none rounded-full blur-3xl opacity-20"
          style={{ background: 'radial-gradient(circle, #0f766e 0%, transparent 70%)' }}
        />

        {/* Subtle geometric dot grid pattern overlay */}
        <div
          className="absolute inset-0 pointer-events-none opacity-[0.04]"
          style={{
            backgroundImage: 'radial-gradient(#2dd4bf 1px, transparent 1px)',
            backgroundSize: '24px 24px',
          }}
        />

        <div className="relative z-10 flex flex-col sm:flex-row sm:items-center justify-between gap-6">
          {/* Avatar + Name + Badges */}
          <div className="flex items-center gap-5 min-w-0">
            <div className="relative flex-shrink-0">
              <div className="w-20 h-20 sm:w-24 sm:h-24 rounded-full p-1 bg-gradient-to-tr from-[#178274] via-[#2dd4bf] to-emerald-400 shadow-[0_0_24px_rgba(45,212,191,0.3)]">
                <div className="w-full h-full rounded-full overflow-hidden bg-[#0c1820] flex items-center justify-center text-2xl sm:text-3xl font-black text-white">
                  <UserAvatar src={avatar} name={displayName} fallbackInitial="U" />
                </div>
              </div>
            </div>

            <div className="min-w-0">
              <div className="flex items-center gap-2 flex-wrap mb-1">
                <span className="px-2.5 py-0.5 rounded-full text-[10px] font-bold uppercase tracking-wider bg-teal-950/80 text-teal-300 border border-teal-500/35 shadow-xs">
                  ✦ HabiZ Member
                </span>
                <span className="text-[11px] text-slate-400 font-medium">
                  Joined {joinedDate}
                </span>
              </div>

              <h2 className="text-2xl sm:text-3xl font-extrabold text-white tracking-tight truncate">
                {displayName}
              </h2>

              <p className="text-xs sm:text-sm text-slate-300/80 mt-1 flex items-center gap-2 truncate">
                <Mail size={13} className="text-teal-400 flex-shrink-0" />
                <span className="truncate">{user?.email}</span>
              </p>
            </div>
          </div>

          {/* Action button: Edit Profile */}
          <motion.button
            whileHover={{ scale: 1.05 }}
            whileTap={{ scale: 0.95 }}
            onClick={() => setEditNameModal(true)}
            className="self-start sm:self-center px-4 py-2 rounded-xl text-xs font-bold text-teal-200 bg-teal-500/20 hover:bg-teal-500/30 border border-teal-500/35 transition-all shadow-md shadow-teal-950/40 cursor-pointer flex items-center gap-1.5"
          >
            <Edit3 size={13} />
            <span>Edit Profile</span>
          </motion.button>
        </div>

        {/* Quick Highlights Strip inside Profile Card */}
        <div className="relative z-10 grid grid-cols-2 sm:grid-cols-4 gap-3 mt-6 pt-6 border-t border-white/[0.08]">
          <div className="p-3 rounded-2xl bg-white/[0.03] border border-white/[0.05]">
            <div className="text-[10px] font-semibold text-slate-400 uppercase tracking-wider">Current Streak</div>
            {dashStats ? (
              <div className="text-lg sm:text-xl font-black text-amber-400 mt-0.5 flex items-center gap-1">
                <span>{streak}</span>
                <span className="text-xs font-normal text-slate-400">{streak === 1 ? 'day' : 'days'} 🔥</span>
              </div>
            ) : loadError ? (
              <div className="text-lg sm:text-xl font-bold text-slate-500 mt-0.5">--</div>
            ) : (
              <div className="h-6 w-16 bg-white/10 rounded-lg animate-pulse mt-1" />
            )}
          </div>

          <div className="p-3 rounded-2xl bg-white/[0.03] border border-white/[0.05]">
            <div className="text-[10px] font-semibold text-slate-400 uppercase tracking-wider">Best Streak</div>
            {dashStats ? (
              <div className="text-lg sm:text-xl font-black text-teal-300 mt-0.5 flex items-center gap-1">
                <span>{longestStreak}</span>
                <span className="text-xs font-normal text-slate-400">{longestStreak === 1 ? 'day' : 'days'} 🏆</span>
              </div>
            ) : loadError ? (
              <div className="text-lg sm:text-xl font-bold text-slate-500 mt-0.5">--</div>
            ) : (
              <div className="h-6 w-16 bg-white/10 rounded-lg animate-pulse mt-1" />
            )}
          </div>

          <div className="p-3 rounded-2xl bg-white/[0.03] border border-white/[0.05]">
            <div className="text-[10px] font-semibold text-slate-400 uppercase tracking-wider">Completions</div>
            {dashStats ? (
              <div className="text-lg sm:text-xl font-black text-white mt-0.5 flex items-center gap-1">
                <span>{totalCompletions}</span>
                <span className="text-xs font-normal text-slate-400">{totalCompletions === 1 ? 'ritual' : 'rituals'} ✅</span>
              </div>
            ) : loadError ? (
              <div className="text-lg sm:text-xl font-bold text-slate-500 mt-0.5">--</div>
            ) : (
              <div className="h-6 w-16 bg-white/10 rounded-lg animate-pulse mt-1" />
            )}
          </div>

          <div className="p-3 rounded-2xl bg-white/[0.03] border border-white/[0.05]">
            <div className="text-[10px] font-semibold text-slate-400 uppercase tracking-wider">Badges Unlocked</div>
            {badgesLoading ? (
              <div className="h-6 w-16 bg-white/10 rounded-lg animate-pulse mt-1" />
            ) : dashStats && !badgesError ? (
              <div className="text-lg sm:text-xl font-black text-white mt-0.5 flex items-center gap-1">
                <span>{unlockedIds.length}</span>
                <span className="text-xs font-normal text-slate-400">achievements 🎖️</span>
              </div>
            ) : (badgesError || loadError) ? (
              <div className="text-lg sm:text-xl font-bold text-slate-500 mt-0.5">--</div>
            ) : (
              <div className="h-6 w-16 bg-white/10 rounded-lg animate-pulse mt-1" />
            )}
          </div>
        </div>

        {/* Level XP Bar */}
        <div className="relative z-10 mt-5 pt-5 border-t border-white/[0.06]">
          {dashStats ? (
            <>
              <div className="flex items-center justify-between text-xs font-semibold mb-2">
                <span className="text-white font-bold flex items-center gap-2">
                  <span className="px-2 py-0.5 rounded-md bg-teal-500/20 text-teal-300 text-[10px] font-black uppercase">Level {currentLevel}</span>
                  <span>{levelTitle}</span>
                </span>
                <span className="text-slate-400">
                  {levelInfo.next ? (
                    <>
                      <span className="text-teal-300 font-mono font-bold">{currentLevelXP}</span>
                      <span className="text-slate-500"> / {nextLevelXPNeeded} XP ({xpToNextLevel} XP to next level)</span>
                    </>
                  ) : (
                    <span className="text-teal-300 font-mono font-bold">{xp} XP • Max Level</span>
                  )}
                </span>
              </div>

              <div className="w-full h-2.5 rounded-full bg-slate-900/80 border border-white/[0.06] overflow-hidden p-0.5">
                <div
                  className="h-full rounded-full bg-gradient-to-r from-[#178274] via-[#2dd4bf] to-emerald-400 transition-all duration-700 shadow-[0_0_12px_rgba(45,212,191,0.4)]"
                  style={{ width: `${Math.min(100, Math.max(levelProgressPct > 0 ? 5 : 0, levelProgressPct))}%` }}
                />
              </div>
            </>
          ) : loadError ? (
            <div className="flex items-center justify-between text-xs text-slate-500 py-1">
              <span>Stats unavailable</span>
              <button
                onClick={() => fetchProfileData()}
                className="text-teal-400 hover:text-teal-300 hover:underline cursor-pointer font-semibold"
              >
                Retry
              </button>
            </div>
          ) : (
            <div className="space-y-2">
              <div className="h-4 w-32 bg-white/10 rounded animate-pulse" />
              <div className="w-full h-2.5 rounded-full bg-white/5 animate-pulse" />
            </div>
          )}
        </div>
      </div>

      {/* ── Two Column Balanced Layout (Perfect 50/50 Equal-Height Alignment) ── */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-6 items-stretch">
        {/* Left Card: Account & Actions */}
        <div className="habiz-panel rounded-3xl p-4 sm:p-7 flex flex-col justify-between h-full border border-white/[0.08] shadow-xl">
          <div>
            <div className="flex items-center gap-3 mb-5 pb-4 border-b border-white/[0.06]">
              <div className="w-10 h-10 rounded-2xl bg-teal-500/15 border border-teal-500/25 text-teal-300 flex items-center justify-center flex-shrink-0">
                <Sparkles size={18} />
              </div>
              <div>
                <h3 className="text-base font-bold text-white tracking-tight">Account &amp; Actions</h3>
                <p className="text-xs text-slate-400">Manage credentials, guides &amp; session</p>
              </div>
            </div>

            <div className="space-y-3">
              {/* Menu Item 1: Edit Profile */}
              <motion.button
                whileHover={{ x: 3 }}
                transition={{ duration: 0.15 }}
                onClick={() => setEditNameModal(true)}
                className="w-full p-3.5 rounded-2xl bg-white/[0.02] hover:bg-teal-500/[0.08] border border-white/[0.05] hover:border-teal-500/30 flex items-center justify-between group transition-all cursor-pointer text-left"
              >
                <div className="flex items-center gap-3.5">
                  <div className="w-10 h-10 rounded-xl bg-teal-500/10 border border-teal-500/20 text-teal-400 flex items-center justify-center flex-shrink-0 group-hover:scale-105 transition-transform">
                    <User size={18} />
                  </div>
                  <div>
                    <span className="text-sm font-bold text-white block">Edit Profile</span>
                    <span className="text-xs text-slate-400">Change your display name or photo</span>
                  </div>
                </div>
                <ChevronRight size={17} className="text-slate-500 group-hover:text-teal-300 group-hover:translate-x-0.5 transition-all" />
              </motion.button>

              {/* Menu Item 2: Help & Support */}
              <motion.button
                whileHover={{ x: 3 }}
                transition={{ duration: 0.15 }}
                onClick={() => setHelpModal(true)}
                className="w-full p-3.5 rounded-2xl bg-white/[0.02] hover:bg-teal-500/[0.08] border border-white/[0.05] hover:border-teal-500/30 flex items-center justify-between group transition-all cursor-pointer text-left"
              >
                <div className="flex items-center gap-3.5">
                  <div className="w-10 h-10 rounded-xl bg-teal-500/10 border border-teal-500/20 text-teal-400 flex items-center justify-center flex-shrink-0 group-hover:scale-105 transition-transform">
                    <HelpCircle size={18} />
                  </div>
                  <div>
                    <span className="text-sm font-bold text-white block">Help &amp; Support</span>
                    <span className="text-xs text-slate-400">FAQ, user guides, habit tips &amp; export</span>
                  </div>
                </div>
                <ChevronRight size={17} className="text-slate-500 group-hover:text-teal-300 group-hover:translate-x-0.5 transition-all" />
              </motion.button>

              {/* Menu Item 2b: Weekly Email Digest Opt-In */}
              <div className="w-full p-3.5 rounded-2xl bg-white/[0.02] border border-white/[0.05] flex items-center justify-between gap-3">
                <div className="flex items-center gap-3.5 min-w-0">
                  <div className="w-10 h-10 rounded-xl bg-teal-500/10 border border-teal-500/20 text-teal-400 flex items-center justify-center flex-shrink-0">
                    <Mail size={18} />
                  </div>
                  <div className="min-w-0">
                    <span className="text-sm font-bold text-white block">Weekly Email Digest</span>
                    <span className="text-xs text-slate-400 block">Opt in to receive weekly progress summaries</span>
                  </div>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={digestEnabled}
                  aria-label="Toggle weekly email digest"
                  disabled={savingDigest}
                  onClick={handleToggleDigest}
                  className={`relative inline-flex h-6 w-11 flex-shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ${
                    digestEnabled ? 'bg-[#178274]' : 'bg-white/[0.14]'
                  } disabled:opacity-50`}
                >
                  <span
                    className={`pointer-events-none inline-block h-5 w-5 transform rounded-full bg-white shadow transition duration-200 ${
                      digestEnabled ? 'translate-x-5' : 'translate-x-0'
                    }`}
                  />
                </button>
              </div>

              {/* Menu Item 3: Log Out */}
              <motion.button
                whileHover={{ x: 3 }}
                transition={{ duration: 0.15 }}
                onClick={(e) => signOut(e.currentTarget)}
                className="w-full p-3.5 rounded-2xl bg-white/[0.02] hover:bg-red-500/[0.08] border border-white/[0.05] hover:border-red-500/30 flex items-center justify-between group transition-all cursor-pointer text-left"
              >
                <div className="flex items-center gap-3.5">
                  <div className="w-10 h-10 rounded-xl bg-red-500/10 border border-red-500/20 text-red-400 flex items-center justify-center flex-shrink-0 group-hover:scale-105 transition-transform">
                    <LogOut size={18} />
                  </div>
                  <div>
                    <span className="text-sm font-bold text-red-400 block">Log Out</span>
                    <span className="text-xs text-slate-400">Safely sign out of your HabiZ account</span>
                  </div>
                </div>
                <ChevronRight size={17} className="text-slate-500 group-hover:text-red-400 group-hover:translate-x-0.5 transition-all" />
              </motion.button>
            </div>
          </div>

          {/* Danger zone subtle trigger */}
          <div className="pt-4 mt-4 border-t border-white/[0.05] flex items-center justify-between text-xs">
            <span className="text-slate-500 text-[11px]">Erase account &amp; data:</span>
            <button
              onClick={() => { setDeleteConfirmText(''); setDeleteModal(true); }}
              className="text-[11px] font-medium text-slate-400 hover:text-red-400 transition-colors cursor-pointer"
            >
              Permanently Delete
            </button>
          </div>
        </div>

        {/* Right Card: Daily Mindfulness Inspiration */}
        <div className="habiz-panel rounded-3xl overflow-hidden relative flex flex-col justify-between h-full min-h-[260px] sm:min-h-[300px] p-5 sm:p-7 border border-white/[0.08] shadow-xl group">
          {/* Scenic Nature Image Background */}
          <img
            src="/assets/nature-card.jpg"
            alt="Nature Inspiration"
            className="absolute inset-0 w-full h-full object-cover filter brightness-[0.55] contrast-[1.1] scale-105 group-hover:scale-100 transition-transform duration-700 pointer-events-none"
          />
          {/* Gradient Overlay for Text Readability */}
          <div className="absolute inset-0 bg-gradient-to-t from-[#080d12] via-[#080d12]/60 to-transparent pointer-events-none" />

          {/* Content Overlay Top */}
          <div className="relative z-10 flex items-center justify-between">
            <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-black/50 backdrop-blur-md border border-white/10 text-[11px] font-bold text-teal-300">
              ✦ Daily Mindfulness
            </span>
            <span className="text-[11px] font-medium text-slate-300/80 bg-black/40 backdrop-blur-md px-2.5 py-0.5 rounded-full border border-white/5">
              🌱 Habit Mindset
            </span>
          </div>

          {/* Content Overlay Bottom */}
          <div className="relative z-10 space-y-3 pt-6">
            <div className="w-10 h-10 rounded-2xl bg-teal-500/20 backdrop-blur-md border border-teal-400/30 flex items-center justify-center text-teal-300 shadow-sm">
              <Heart size={19} />
            </div>
            <blockquote className="text-base sm:text-lg font-bold text-white tracking-tight leading-snug">
              &quot;A little progress each day adds up to big results.&quot;
            </blockquote>
            <p className="text-xs text-slate-300/80 font-normal">
              Small rituals practiced with patience reshape your daily rhythm and purpose.
            </p>
            <div className="flex items-center gap-2.5 pt-1 text-xs text-slate-200 font-medium flex-wrap">
              {dashStats ? (
                <>
                  <span className="px-3 py-1 rounded-full bg-black/50 backdrop-blur-md border border-white/10">
                    🔥 {formatProfileDaysActiveLabel(dashStats)}
                  </span>
                  <span className="px-3 py-1 rounded-full bg-black/50 backdrop-blur-md border border-white/10">
                    ✅ {totalCompletions} Completed
                  </span>
                </>
              ) : loadError ? (
                <span className="px-3 py-1 rounded-full bg-black/50 backdrop-blur-md border border-white/10 text-slate-500">
                  Stats unavailable
                </span>
              ) : (
                <div className="h-6 w-44 bg-white/10 rounded-full animate-pulse" />
              )}
            </div>
          </div>
        </div>
      </div>

      {/* ── Section: Alarm Permissions (APK only) ── */}
      {isNative && (
        <div className="habiz-panel p-5 sm:p-6 rounded-3xl border border-white/[0.08] shadow-xl space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <span className="text-xs font-bold uppercase tracking-wider text-slate-400 block">
                Alarm permissions
              </span>
              <p className="text-xs text-slate-400 mt-1">
                Allow both permissions so scheduled alarms wake your screen reliably on lock screen or over other apps.
              </p>
            </div>
            <button
              type="button"
              onClick={handleCopyAlarmDiagnostics}
              className="px-3.5 py-2 rounded-xl bg-white/[0.04] hover:bg-teal-500/[0.08] border border-white/[0.08] hover:border-teal-500/30 text-xs font-semibold text-slate-200 inline-flex items-center gap-1.5 transition-all cursor-pointer"
            >
              {diagCopied ? <Check size={14} className="text-emerald-400" /> : <Copy size={14} className="text-teal-400" />}
              <span>{diagCopied ? 'Copied!' : 'Copy alarm diagnostics'}</span>
            </button>
          </div>

          {diagStatusText && (
            <p className="text-[11px] text-teal-300">{diagStatusText}</p>
          )}

          <div className="space-y-2.5">
            {alarmPermStatus.fsiNeeded && (
              <div className="p-3.5 rounded-2xl bg-white/[0.02] border border-white/[0.05] flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div className="flex items-center gap-3 min-w-0">
                  <div className="w-10 h-10 rounded-xl bg-teal-500/10 border border-teal-500/20 text-teal-400 flex items-center justify-center flex-shrink-0">
                    <BellRing size={18} />
                  </div>
                  <div className="min-w-0">
                    <span className="text-sm font-bold text-white block">Full-screen notifications</span>
                    <span className={`text-xs font-medium ${alarmPermStatus.fsiGranted ? 'text-emerald-400' : 'text-amber-300'}`}>
                      {alarmPermStatus.fsiGranted ? 'Granted' : 'Not allowed'}
                    </span>
                  </div>
                </div>
                {!alarmPermStatus.fsiGranted && (
                  <button
                    type="button"
                    onClick={async () => {
                      await requestFullScreenIntentPermission();
                      await refreshAlarmPermissions();
                    }}
                    className="w-full sm:w-auto min-h-[40px] px-3.5 py-2 rounded-xl bg-[#178274] hover:bg-[#136c60] text-white text-xs font-bold inline-flex items-center justify-center gap-1.5 transition-all cursor-pointer flex-shrink-0"
                  >
                    <span>Open settings</span>
                    <ExternalLink size={12} />
                  </button>
                )}
              </div>
            )}

            <div className="p-3.5 rounded-2xl bg-white/[0.02] border border-white/[0.05] flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div className="flex items-center gap-3 min-w-0">
                <div className="w-10 h-10 rounded-xl bg-teal-500/10 border border-teal-500/20 text-teal-400 flex items-center justify-center flex-shrink-0">
                  <Layers size={18} />
                </div>
                <div className="min-w-0">
                  <span className="text-sm font-bold text-white block">Display over other apps</span>
                  <span className={`text-xs font-medium ${alarmPermStatus.overlayGranted ? 'text-emerald-400' : 'text-amber-300'}`}>
                    {alarmPermStatus.overlayGranted ? 'Granted' : 'Not allowed'}
                  </span>
                </div>
              </div>
              {!alarmPermStatus.overlayGranted && (
                <button
                  type="button"
                  onClick={async () => {
                    await openOverlaySettings();
                    await refreshAlarmPermissions();
                  }}
                  className="w-full sm:w-auto min-h-[40px] px-3.5 py-2 rounded-xl bg-[#178274] hover:bg-[#136c60] text-white text-xs font-bold inline-flex items-center justify-center gap-1.5 transition-all cursor-pointer flex-shrink-0"
                >
                  <span>Open settings</span>
                  <ExternalLink size={12} />
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {/* ── Section: Full Achievements & Badges Showcase ── */}
      <BadgeGrid
        unlockedIds={unlockedIds}
        newlyUnlocked={[]}
        loading={badgesLoading || loading}
        error={badgesError || (loadError && !dashStats)}
        onRetry={fetchProfileData}
        categoryStreaks={categoryStreaks}
      />

      {/* ── Edit Profile Modal ── */}
      <Modal open={editNameModal} onClose={() => setEditNameModal(false)} title="Edit Profile">
        <form onSubmit={handleUpdateProfile} className="space-y-4">
          <div>
            <label className="block text-xs font-semibold text-slate-300 mb-1">Full Name</label>
            <input
              required
              value={fullName}
              onChange={(e) => setFullName(e.target.value)}
              className="w-full px-3.5 py-2.5 bg-white/[0.04] border border-white/[0.08] rounded-xl text-sm outline-none focus:ring-1 focus:ring-teal-400 text-white placeholder-slate-500"
              placeholder="Your Name"
            />
          </div>

          <div>
            <label className="block text-xs font-semibold text-slate-300 mb-1.5">Profile Photo</label>
            <div className="flex items-center gap-3.5 p-3.5 bg-white/[0.03] rounded-2xl border border-white/[0.06]">
              <div className="w-16 h-16 rounded-2xl overflow-hidden bg-black/40 border border-white/10 flex items-center justify-center text-slate-400 flex-shrink-0 relative">
                {avatarUrl ? (
                  <img src={avatarUrl} alt="Avatar Preview" className="w-full h-full object-cover" onError={(e) => { e.target.style.display = 'none'; }} />
                ) : (
                  <Camera size={24} className="text-slate-400" />
                )}
              </div>

              <div className="flex-1 space-y-1">
                <input
                  type="file"
                  id="avatar-device-input"
                  accept="image/*"
                  onChange={handleFileChange}
                  className="hidden"
                />
                <div className="flex items-center gap-2 flex-wrap">
                  <label
                    htmlFor="avatar-device-input"
                    className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl text-xs font-semibold bg-white/[0.06] hover:bg-white/[0.1] text-teal-300 border border-white/[0.08] cursor-pointer transition-colors"
                  >
                    <Camera size={13} />
                    <span>Upload Image</span>
                  </label>
                  {avatarUrl && (
                    <button
                      type="button"
                      onClick={() => setAvatarUrl('')}
                      className="inline-flex items-center gap-1 px-2.5 py-2 rounded-xl text-xs font-semibold text-red-400 hover:bg-red-500/10 transition-colors cursor-pointer"
                    >
                      <Trash2 size={13} /> Remove
                    </button>
                  )}
                </div>
                <p className="text-[11px] text-slate-400">Select any square image from your computer (max 5MB).</p>
              </div>
            </div>
          </div>

          <div className="flex justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={() => setEditNameModal(false)}
              className="px-4 py-2 text-xs font-medium text-slate-400 hover:text-white rounded-xl transition-colors cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={savingName}
              className="px-4 py-2 bg-[#178274] hover:bg-[#136c60] text-white font-bold text-xs rounded-xl transition-colors cursor-pointer"
            >
              {savingName ? 'Saving...' : 'Save Profile'}
            </button>
          </div>
        </form>
      </Modal>

      {/* ── Help & Support Modal ── */}
      <Modal open={helpModal} onClose={() => setHelpModal(false)} title="HabiZ Help & Quick Guide">
        <div className="space-y-4 text-xs text-slate-300">
          <div className="p-3.5 rounded-xl bg-teal-500/10 border border-teal-500/20">
            <h4 className="font-bold text-teal-300 text-sm mb-1">Building Lasting Consistency</h4>
            <p className="text-slate-300">
              HabiZ is built on micro-shifts. Don&apos;t aim to overhaul your whole day at once — focus on completing 2-3 core habits daily to safeguard your streak.
            </p>
          </div>

          <div className="space-y-2">
            <h5 className="font-bold text-white text-xs">Features Overview</h5>
            <ul className="space-y-1.5 list-disc list-inside text-slate-400">
              <li><strong className="text-slate-200">Dashboard:</strong> Your command center with streak fire, quick check-offs, and XP level.</li>
              <li><strong className="text-slate-200">Learning Space:</strong> Structured roadmaps to master tech and habit skills.</li>
              <li><strong className="text-slate-200">Goals & Tasks:</strong> Link long-term dreams to concrete daily milestones.</li>
              <li><strong className="text-slate-200">Reminders:</strong> Desktop alarms and push alerts to never miss what matters.</li>
              <li><strong className="text-slate-200">Reports:</strong> Visual analytics, weekly/monthly navigation, and PDF summaries.</li>
            </ul>
          </div>

          <div className="pt-3 border-t border-white/[0.06] flex items-center justify-between gap-3">
            <div>
              <span className="text-xs text-white font-semibold block">Data Archive</span>
              <span className="text-[11px] text-slate-400">Export your habits &amp; tracking JSON</span>
            </div>
            <button
              type="button"
              onClick={handleExportData}
              disabled={exporting}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-white/[0.05] hover:bg-white/[0.1] text-teal-300 border border-teal-500/20 text-xs font-semibold transition-colors cursor-pointer"
            >
              <Download size={13} />
              <span>{exporting ? 'Exporting...' : 'Export JSON'}</span>
            </button>
          </div>

          <div className="pt-2 flex justify-end">
            <button
              onClick={() => setHelpModal(false)}
              className="px-4 py-2 bg-[#178274] text-white rounded-xl text-xs font-bold cursor-pointer"
            >
              Got It
            </button>
          </div>
        </div>
      </Modal>

      {/* ── Delete Account Confirmation Modal ── */}
      <Modal open={deleteModal} onClose={() => !deleting && setDeleteModal(false)} title="Delete Account & All Data">
        <form onSubmit={handleDeleteAccount} className="space-y-4">
          <div className="p-4 bg-red-950/30 border border-red-900/50 rounded-2xl text-xs text-red-300 space-y-2">
            <p className="font-bold text-sm">Warning: This action is permanent and irreversible!</p>
            <p>All your habits, streak history, goals, milestones, reminders, and learning journeys will be permanently erased.</p>
          </div>

          <div>
            <label className="block text-xs font-semibold text-slate-300 mb-1">
              Type <span className="font-mono font-bold text-red-400">DELETE</span> to confirm:
            </label>
            <input
              required
              value={deleteConfirmText}
              onChange={(e) => setDeleteConfirmText(e.target.value)}
              placeholder="DELETE"
              className="w-full px-3.5 py-2.5 bg-black/40 border border-white/[0.08] rounded-xl text-sm outline-none focus:ring-1 focus:ring-red-400 text-white font-mono"
            />
          </div>

          <div className="flex justify-end gap-2 pt-2">
            <button
              type="button"
              disabled={deleting}
              onClick={() => setDeleteModal(false)}
              className="px-4 py-2 text-xs font-medium text-slate-400 hover:text-white rounded-xl transition-colors cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={deleting || deleteConfirmText.trim() !== 'DELETE'}
              className="px-4 py-2 bg-red-600 hover:bg-red-700 disabled:opacity-50 text-white font-bold text-xs rounded-xl transition-colors cursor-pointer"
            >
              {deleting ? 'Erasing Account...' : 'Permanently Delete My Account'}
            </button>
          </div>
        </form>
      </Modal>
    </div>
  );
}
