import { useState, useEffect, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { Capacitor } from '@capacitor/core';
import supabase from '../lib/supabase';
import { signInWithGoogle, formatGoogleAuthError } from '../lib/googleAuth';
import { useAuth } from '../contexts/AuthContext';
import { Mail, Lock, UserPlus, LogIn, Eye, EyeOff, Sparkles, KeyRound, Download } from 'lucide-react';
import { motion, AnimatePresence } from 'framer-motion';
import PublicOfflineBanner from '../components/PublicOfflineBanner';

const EMAIL_REGEX = /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/;

export default function Login() {
  const [isSignUp, setIsSignUp] = useState(false);
  const [isForgotPassword, setIsForgotPassword] = useState(false);
  const [isRecovery, setIsRecovery] = useState(false);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPass, setShowPass] = useState(false);
  const [showConfirmPass, setShowConfirmPass] = useState(false);
  const [error, setError] = useState('');
  const [emailError, setEmailError] = useState('');
  const [info, setInfo] = useState('');
  const [loading, setLoading] = useState(false);
  const [googleLoading, setGoogleLoading] = useState(false);
  const navigate = useNavigate();
  const { user, loading: authLoading, oauthError, clearOauthError } = useAuth();
  const scrollRef = useRef(null);
  const [viewportBoxHeight, setViewportBoxHeight] = useState(null);

  useEffect(() => {
    if (typeof window === 'undefined' || !window.visualViewport) return undefined;
    const vv = window.visualViewport;
    const updateViewportHeight = () => {
      const keyboardOpen = window.innerHeight - vv.height > 80;
      if (!keyboardOpen) {
        setViewportBoxHeight(null);
        return;
      }
      const styles = window.getComputedStyle(document.body);
      const padTop = parseFloat(styles.paddingTop) || 0;
      const padBottom = parseFloat(styles.paddingBottom) || 0;
      setViewportBoxHeight(`${Math.max(220, Math.floor(vv.height - padTop - padBottom))}px`);
      if (window.scrollY !== 0) {
        window.scrollTo(0, 0);
      }
    };

    updateViewportHeight();
    vv.addEventListener('resize', updateViewportHeight);
    vv.addEventListener('scroll', updateViewportHeight);
    window.addEventListener('resize', updateViewportHeight);
    return () => {
      vv.removeEventListener('resize', updateViewportHeight);
      vv.removeEventListener('scroll', updateViewportHeight);
      window.removeEventListener('resize', updateViewportHeight);
    };
  }, []);

  useEffect(() => {
    // Check if URL contains recovery indicators or auth error descriptions
    const params = new URLSearchParams(window.location.search);
    const hash = window.location.hash ? new URLSearchParams(window.location.hash.substring(1)) : null;

    const errorDesc = params.get('error_description') || hash?.get('error_description');
    const urlOauthError = params.get('error') || hash?.get('error');
    if (errorDesc || urlOauthError) {
      setError(formatGoogleAuthError(urlOauthError, errorDesc));
    }

    if (params.get('mode') === 'recovery' || hash?.get('type') === 'recovery') {
      setIsRecovery(true);
      setIsForgotPassword(false);
    }

    const { data: { subscription } } = supabase.auth.onAuthStateChange((event) => {
      if (event === 'PASSWORD_RECOVERY') {
        setIsRecovery(true);
        setIsForgotPassword(false);
      }
    });

    return () => {
      subscription?.unsubscribe();
    };
  }, []);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const hash = window.location.hash ? new URLSearchParams(window.location.hash.substring(1)) : null;
    const inRecovery = isRecovery || params.get('mode') === 'recovery' || hash?.get('type') === 'recovery';

    // Do not redirect to dashboard if the user is in the middle of password recovery
    if (!authLoading && user && !inRecovery) {
      navigate('/', { replace: true });
    }
  }, [user, authLoading, navigate, isRecovery]);

  useEffect(() => {
    if (oauthError) {
      setError(oauthError);
      setGoogleLoading(false);
    }
  }, [oauthError]);

  const validateInputs = () => {
    const cleanEmail = email.trim();
    const cleanPassword = password;

    if (!cleanEmail) {
      return 'Please enter your email address.';
    }
    if (!EMAIL_REGEX.test(cleanEmail)) {
      return 'Please enter a valid email address.';
    }
    if (!cleanPassword) {
      return 'Password is required.';
    }
    if (isSignUp && cleanPassword.length < 8) {
      return 'Password must be at least 8 characters long.';
    }
    return null;
  };

  const handleEmailBlur = () => {
    const cleanEmail = email.trim();
    if (cleanEmail && !EMAIL_REGEX.test(cleanEmail)) {
      setEmailError('Please enter a valid email address.');
    } else {
      setEmailError('');
    }
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    setError('');
    setInfo('');
    setEmailError('');

    const cleanEmail = email.trim();
    const cleanPassword = password;

    if (isRecovery) {
      if (!cleanPassword) {
        setError('Please enter a new password.');
        return;
      }
      if (cleanPassword.length < 8) {
        setError('Password must be at least 8 characters long.');
        return;
      }
      if (cleanPassword !== confirmPassword) {
        setError('Passwords do not match.');
        return;
      }

      setLoading(true);
      try {
        const { error: updateErr } = await supabase.auth.updateUser({ password: cleanPassword });
        if (updateErr) {
          setError(updateErr.message);
        } else {
          setInfo('Password updated successfully! Redirecting...');
          setTimeout(() => {
            setIsRecovery(false);
            navigate('/', { replace: true });
          }, 1500);
        }
      } catch (err) {
        setError(err?.message || 'Failed to update password.');
      } finally {
        setLoading(false);
      }
      return;
    }

    if (isForgotPassword) {
      if (!cleanEmail) {
        setError('Please enter your email address.');
        return;
      }
      if (!EMAIL_REGEX.test(cleanEmail)) {
        setError('Please enter a valid email address.');
        return;
      }
      setLoading(true);
      try {
        const redirectTo = Capacitor.isNativePlatform()
          ? 'https://habit-tracker-phi-six-20.vercel.app/login?mode=recovery'
          : `${window.location.origin}/login?mode=recovery`;
        const { error: resetErr } = await supabase.auth.resetPasswordForEmail(cleanEmail, {
          redirectTo
        });
        if (resetErr) {
          setError(resetErr.message);
        } else {
          setInfo('Password reset email sent! Please check your inbox for instructions.');
        }
      } catch (err) {
        setError(err?.message || 'Failed to send reset link.');
      } finally {
        setLoading(false);
      }
      return;
    }

    const validationErr = validateInputs();
    if (validationErr) {
      setError(validationErr);
      return;
    }

    setLoading(true);

    if (isSignUp) {
      const { data, error } = await supabase.auth.signUp({ email: cleanEmail, password: cleanPassword });
      if (error) {
        setError(error.message);
      } else if (data?.session) {
        navigate('/');
      } else {
        setInfo('Account created! Check your email inbox to confirm your account and sign in to HabiZ.');
        setIsSignUp(false);
        setPassword('');
      }
    } else {
      const { error } = await supabase.auth.signInWithPassword({ email: cleanEmail, password: cleanPassword });
      if (error) {
        setError(error.message);
      } else {
        navigate('/');
      }
    }
    setLoading(false);
  };

  const handleGoogle = async () => {
    setGoogleLoading(true);
    setError('');
    clearOauthError?.();
    try {
      const { error } = await signInWithGoogle();
      if (error) {
        setError(formatGoogleAuthError(error));
      }
    } catch (err) {
      setError(formatGoogleAuthError(err));
    } finally {
      setGoogleLoading(false);
    }
  };

  const switchMode = () => {
    setIsSignUp(!isSignUp);
    setIsForgotPassword(false);
    setIsRecovery(false);
    setError('');
    clearOauthError?.();
    setInfo('');
    setPassword('');
    setConfirmPassword('');
  };

  // Show nothing while auth state is being determined to prevent flash
  if (authLoading) return null;

  const isNative = typeof Capacitor?.isNativePlatform === 'function' ? Capacitor.isNativePlatform() : false;

  const handleFieldFocus = (e) => {
    const el = e?.currentTarget;
    if (el && typeof window !== 'undefined' && window.innerWidth < 1024) {
      setTimeout(() => {
        try {
          if (window.scrollY !== 0) {
            window.scrollTo(0, 0);
          }
          const container = scrollRef.current;
          if (!container) {
            el.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
            return;
          }
          const elRect = el.getBoundingClientRect();
          const cRect = container.getBoundingClientRect();
          if (elRect.bottom > cRect.bottom - 16) {
            container.scrollBy({ top: elRect.bottom - cRect.bottom + 20, behavior: 'smooth' });
          } else if (elRect.top < cRect.top + 16) {
            container.scrollBy({ top: elRect.top - cRect.top - 16, behavior: 'smooth' });
          }
        } catch {}
      }, 220);
    }
  };

  return (
    <div
      style={viewportBoxHeight ? { height: viewportBoxHeight, minHeight: viewportBoxHeight } : undefined}
      className="h-[calc(100dvh-var(--sat)-var(--sab))] min-h-0 lg:min-h-[100dvh] flex bg-gradient-to-br from-[#14181c] via-[#1c2734] to-[#1f3a3a] overflow-x-clip overflow-hidden"
    >
      {/* Left decorative panel — hidden on mobile */}
      <div className="hidden lg:flex flex-col justify-between w-1/2 p-12 relative overflow-hidden">
        {/* Background blobs */}
        <div className="absolute inset-0 overflow-hidden pointer-events-none">
          <div className="absolute -top-32 -left-32 w-96 h-96 bg-[#3d7a75]/15 rounded-full blur-3xl" />
          <div className="absolute top-1/2 -right-24 w-80 h-80 bg-[#2d3f56]/20 rounded-full blur-3xl" />
          <div className="absolute -bottom-24 left-1/3 w-72 h-72 bg-[#5fae9e]/10 rounded-full blur-3xl" />
        </div>

        {/* Logo */}
        <div className="flex items-center gap-3 relative">
          <div className="w-11 h-11 rounded-2xl flex items-center justify-center p-1.5 shadow-md ring-1 ring-[#2dd4bf]/25 bg-[#0b131a] relative overflow-hidden">
            <div className="absolute inset-0 bg-[#2dd4bf]/10 blur-sm" />
            <img src="/habiz-logo.png" alt="HabiZ" className="w-full h-full object-contain relative z-10 drop-shadow-[0_0_8px_rgba(45,212,191,0.5)]" />
          </div>
          <span className="text-white font-extrabold text-2xl tracking-tight">HabiZ</span>
        </div>

        {/* Hero copy */}
        <div className="relative space-y-6">
          <div className="inline-flex items-center gap-2 px-3 py-1.5 bg-teal-500/15 border border-teal-500/25 rounded-full">
            <Sparkles size={14} className="text-teal-300" />
            <span className="text-teal-300 text-xs font-semibold">Small habits. Big shifts.</span>
          </div>
          <h2 className="text-4xl font-black text-white leading-tight">
            Small habits,<br />
            <span className="text-transparent bg-clip-text bg-gradient-to-r from-[#2dd4bf] to-[#178274]">
              massive shifts.
            </span>
          </h2>
          <p className="text-slate-400 text-base leading-relaxed max-w-sm">
            Track daily rituals, master learning tracks, and turn consistency into second nature.
          </p>

          {/* Features list */}
          <ul className="space-y-3">
            {['Daily habit tracking with streaks', 'Full-screen alarms & smart pings', 'Learning Roadmaps & Goal progress'].map((f) => (
              <li key={f} className="flex items-center gap-3 text-slate-300 text-sm">
                <div className="w-5 h-5 rounded-full bg-teal-500/20 flex items-center justify-center flex-shrink-0">
                  <div className="w-2 h-2 rounded-full bg-teal-400" />
                </div>
                {f}
              </li>
            ))}
          </ul>
        </div>

        {/* Testimonial */}
        <div className="relative bg-white/[0.03] border border-white/[0.08] rounded-2xl p-5">
          <p className="text-slate-300 text-sm italic leading-relaxed">
            "HabiZ changed how I approach my daily routine. Progress isn't loud, it's consistent."
          </p>
          <div className="flex items-center gap-2 mt-3">
            <div className="w-7 h-7 rounded-full bg-teal-500/20 text-teal-300 flex items-center justify-center font-bold text-xs">
              H
            </div>
            <span className="text-slate-400 text-xs">HabiZ Member</span>
          </div>
        </div>
      </div>

      {/* Right form panel */}
      <div
        ref={scrollRef}
        className="flex-1 min-h-0 flex flex-col px-4 py-6 sm:py-8 lg:p-12 overflow-y-auto scroll-pb-16"
      >
        <div className="w-full max-w-md mx-auto my-auto">
          {/* Card */}
          <motion.div
            initial={{ opacity: 0, y: 22, scale: 0.98 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            transition={{ duration: 0.35, ease: 'easeOut' }}
            className="habiz-panel rounded-3xl p-5 sm:p-8 border border-white/[0.08] shadow-2xl"
          >
            {/* Mobile logo */}
            <div className="flex items-center gap-2 mb-4 lg:hidden">
              <div className="w-8 h-8 rounded-xl flex items-center justify-center p-1 shadow-md ring-1 ring-[#2dd4bf]/25 bg-[#0b131a] relative overflow-hidden">
                <div className="absolute inset-0 bg-[#2dd4bf]/10 blur-sm" />
                <img src="/habiz-logo.png" alt="HabiZ" className="w-full h-full object-contain relative z-10 drop-shadow-[0_0_6px_rgba(45,212,191,0.5)]" />
              </div>
              <span className="font-extrabold text-white text-lg sm:text-xl tracking-tight">HabiZ</span>
            </div>

            <PublicOfflineBanner className="mb-4" />

            {/* Framer Motion Segmented Auth Switcher Tabs */}
            {!isForgotPassword && !isRecovery && (
              <div className="flex bg-white/[0.04] p-1 rounded-2xl border border-white/[0.06] mb-5 sm:mb-6 relative select-none">
                <button
                  type="button"
                  onClick={() => { if (isSignUp) switchMode(); }}
                  className={`flex-1 py-2 text-xs font-bold rounded-xl relative transition-colors cursor-pointer text-center z-10 ${
                    !isSignUp ? 'text-teal-300' : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {!isSignUp && (
                    <motion.div
                      layoutId="activeAuthTab"
                      className="absolute inset-0 bg-[#122e2c] border border-teal-500/35 rounded-xl shadow-xs"
                      transition={{ type: 'spring', stiffness: 450, damping: 32 }}
                    />
                  )}
                  <span className="relative z-10 flex items-center justify-center gap-1.5">
                    <LogIn size={13} /> Sign In
                  </span>
                </button>

                <button
                  type="button"
                  onClick={() => { if (!isSignUp) switchMode(); }}
                  className={`flex-1 py-2 text-xs font-bold rounded-xl relative transition-colors cursor-pointer text-center z-10 ${
                    isSignUp ? 'text-teal-300' : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {isSignUp && (
                    <motion.div
                      layoutId="activeAuthTab"
                      className="absolute inset-0 bg-[#122e2c] border border-teal-500/35 rounded-xl shadow-xs"
                      transition={{ type: 'spring', stiffness: 450, damping: 32 }}
                    />
                  )}
                  <span className="relative z-10 flex items-center justify-center gap-1.5">
                    <UserPlus size={13} /> Create Account
                  </span>
                </button>
              </div>
            )}

            <h2 className="text-xl sm:text-2xl font-black text-white mb-1">
              {isRecovery
                ? 'Set new password'
                : isForgotPassword
                ? 'Reset password'
                : isSignUp
                ? 'Create account'
                : 'Welcome back'}
            </h2>
            <p className="text-slate-400 text-xs sm:text-sm mb-4 sm:mb-6">
              {isRecovery
                ? 'Enter your new password below to regain access to your account.'
                : isForgotPassword
                ? 'Enter your account email to receive a password recovery link.'
                : isSignUp
                ? 'Start your journey with HabiZ today.'
                : 'Sign in to continue your habit streak.'}
            </p>

            {/* Google Button */}
            {!isForgotPassword && !isRecovery && (
              <>
                <motion.button
                  whileHover={{ scale: 1.01 }}
                  whileTap={{ scale: 0.98 }}
                  onClick={handleGoogle}
                  disabled={googleLoading}
                  className="w-full min-h-[44px] flex items-center justify-center gap-3 border border-white/[0.1] hover:border-white/[0.2] bg-white/[0.04] hover:bg-white/[0.07] text-white py-2.5 sm:py-3 rounded-xl font-medium text-sm transition-colors mb-4 sm:mb-5 disabled:opacity-60 shadow-sm cursor-pointer"
                >
                  {googleLoading ? (
                    <div className="w-4 h-4 border-2 border-white/30 border-t-white rounded-full animate-spin" />
                  ) : (
                    <svg className="w-5 h-5" viewBox="0 0 24 24">
                      <path fill="#4285F4" d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92a5.06 5.06 0 0 1-2.2 3.32v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.1z" />
                      <path fill="#34A853" d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z" />
                      <path fill="#FBBC05" d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l2.85-2.22.81-.62z" />
                      <path fill="#EA4335" d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z" />
                    </svg>
                  )}
                  Continue with Google
                </motion.button>

                {/* Divider */}
                <div className="flex items-center gap-3 mb-4 sm:mb-5">
                  <div className="flex-1 h-px bg-white/[0.08]" />
                  <span className="text-xs text-slate-500 font-medium uppercase tracking-widest">or</span>
                  <div className="flex-1 h-px bg-white/[0.08]" />
                </div>
              </>
            )}

            {/* Email/Password Form */}
            <form onSubmit={handleSubmit} className="space-y-3.5 sm:space-y-4">
              {!isRecovery && (
                <div>
                  <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1.5">Email</label>
                  <div className="relative">
                    <Mail className="absolute left-3.5 top-1/2 -translate-y-1/2 text-gray-400" size={16} />
                    <input
                      type="email"
                      value={email}
                      onFocus={handleFieldFocus}
                      onBlur={handleEmailBlur}
                      onChange={(e) => {
                        setEmail(e.target.value);
                        if (emailError) setEmailError('');
                        if (error) setError('');
                      }}
                      className={`w-full min-h-[44px] pl-10 pr-4 py-2.5 sm:py-3 border ${
                        emailError ? 'border-red-400 focus:ring-red-500' : 'border-gray-200 dark:border-[#2a343d] focus:ring-[#3d7a75] focus:border-[#3d7a75]'
                      } rounded-xl focus:ring-2 outline-none text-sm transition-colors bg-gray-50 dark:bg-[#14181c] focus:bg-white dark:focus:bg-[#1a2129] text-gray-900 dark:text-white`}
                      placeholder="you@example.com"
                    />
                  </div>
                  {emailError && (
                    <p className="text-xs text-red-500 font-medium mt-1">{emailError}</p>
                  )}
                </div>
              )}

              {/* Password field for Recovery or Normal sign-in/sign-up */}
              {!isForgotPassword && (
                <div>
                  <div className="flex items-center justify-between mb-1.5">
                    <label className="block text-sm font-medium text-gray-700 dark:text-gray-300">
                      {isRecovery ? 'New Password' : 'Password'}
                    </label>
                    {!isSignUp && !isRecovery && (
                      <button
                        type="button"
                        onClick={() => { setIsForgotPassword(true); setError(''); setInfo(''); }}
                        className="text-xs text-teal-400 hover:underline cursor-pointer"
                      >
                        Forgot password?
                      </button>
                    )}
                  </div>
                  <div className="relative">
                    <Lock className="absolute left-3.5 top-1/2 -translate-y-1/2 text-gray-400" size={16} />
                    <input
                      type={showPass ? 'text' : 'password'}
                      required
                      value={password}
                      onFocus={handleFieldFocus}
                      onChange={(e) => setPassword(e.target.value)}
                      className="w-full min-h-[44px] pl-10 pr-12 py-2.5 sm:py-3 border border-gray-200 dark:border-[#2a343d] rounded-xl focus:ring-2 focus:ring-[#3d7a75] focus:border-[#3d7a75] outline-none text-sm transition-colors bg-gray-50 dark:bg-[#14181c] focus:bg-white dark:focus:bg-[#1a2129] text-gray-900 dark:text-white"
                      placeholder="••••••••"
                      minLength={isSignUp ? 8 : isRecovery ? 8 : undefined}
                    />
                    <button
                      type="button"
                      tabIndex={-1}
                      onClick={() => setShowPass(!showPass)}
                      aria-label={showPass ? 'Hide password' : 'Show password'}
                      className="w-10 h-10 flex items-center justify-center absolute right-1 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-600 cursor-pointer"
                    >
                      {showPass ? <EyeOff size={16} /> : <Eye size={16} />}
                    </button>
                  </div>
                  {(isSignUp || isRecovery) && (
                    <p className="text-xs text-gray-400 mt-1">Minimum 8 characters</p>
                  )}
                </div>
              )}

              {/* Confirm password in Recovery Mode */}
              {isRecovery && (
                <div>
                  <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1.5">
                    Confirm New Password
                  </label>
                  <div className="relative">
                    <Lock className="absolute left-3.5 top-1/2 -translate-y-1/2 text-gray-400" size={16} />
                    <input
                      type={showConfirmPass ? 'text' : 'password'}
                      required
                      value={confirmPassword}
                      onFocus={handleFieldFocus}
                      onChange={(e) => setConfirmPassword(e.target.value)}
                      className="w-full min-h-[44px] pl-10 pr-12 py-2.5 sm:py-3 border border-gray-200 dark:border-[#2a343d] rounded-xl focus:ring-2 focus:ring-[#3d7a75] focus:border-[#3d7a75] outline-none text-sm transition-colors bg-gray-50 dark:bg-[#14181c] focus:bg-white dark:focus:bg-[#1a2129] text-gray-900 dark:text-white"
                      placeholder="••••••••"
                      minLength={8}
                    />
                    <button
                      type="button"
                      tabIndex={-1}
                      onClick={() => setShowConfirmPass(!showConfirmPass)}
                      aria-label={showConfirmPass ? 'Hide password' : 'Show password'}
                      className="w-10 h-10 flex items-center justify-center absolute right-1 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-600 cursor-pointer"
                    >
                      {showConfirmPass ? <EyeOff size={16} /> : <Eye size={16} />}
                    </button>
                  </div>
                </div>
              )}

              <AnimatePresence>
                {error && (
                  <motion.div
                    initial={{ opacity: 0, y: -6, height: 0 }}
                    animate={{ opacity: 1, y: 0, height: 'auto' }}
                    exit={{ opacity: 0, y: -6, height: 0 }}
                    transition={{ duration: 0.2 }}
                    className="flex items-start gap-2 p-3 bg-red-500/10 border border-red-500/20 rounded-xl"
                  >
                    <div className="w-1.5 h-1.5 rounded-full bg-red-400 mt-1.5 flex-shrink-0" />
                    <p className="text-xs text-red-300">{error}</p>
                  </motion.div>
                )}
                {info && (
                  <motion.div
                    initial={{ opacity: 0, y: -6, height: 0 }}
                    animate={{ opacity: 1, y: 0, height: 'auto' }}
                    exit={{ opacity: 0, y: -6, height: 0 }}
                    transition={{ duration: 0.2 }}
                    className="flex items-start gap-2 p-3 bg-green-500/10 border border-green-500/20 rounded-xl"
                  >
                    <div className="w-1.5 h-1.5 rounded-full bg-green-400 mt-1.5 flex-shrink-0" />
                    <p className="text-xs text-green-300">{info}</p>
                  </motion.div>
                )}
              </AnimatePresence>

              <motion.button
                whileHover={{ scale: 1.01 }}
                whileTap={{ scale: 0.98 }}
                type="submit"
                disabled={loading}
                className="w-full min-h-[44px] flex items-center justify-center gap-2 bg-[#178274] hover:bg-[#136c60] text-white py-3 rounded-xl font-bold text-sm transition-colors shadow-md shadow-teal-950/40 disabled:opacity-60 mt-1 cursor-pointer"
              >
                {loading ? (
                  <div className="w-4 h-4 border-2 border-white/30 border-t-white rounded-full animate-spin" />
                ) : isRecovery ? (
                  <><KeyRound size={16} /> Update Password</>
                ) : isForgotPassword ? (
                  <><Mail size={16} /> Send Reset Link</>
                ) : isSignUp ? (
                  <><UserPlus size={16} /> Create Account</>
                ) : (
                  <><LogIn size={16} /> Sign In</>
                )}
              </motion.button>
            </form>

            {isRecovery ? (
              <p className="text-center text-sm text-slate-400 mt-5">
                Back to{' '}
                <button
                  onClick={() => {
                    setIsRecovery(false);
                    setError('');
                    setInfo('');
                    navigate('/login', { replace: true });
                  }}
                  className="text-teal-400 font-bold hover:underline cursor-pointer"
                >
                  Sign In
                </button>
              </p>
            ) : isForgotPassword ? (
              <p className="text-center text-sm text-slate-400 mt-5">
                Remembered your password?{' '}
                <button
                  onClick={() => { setIsForgotPassword(false); setError(''); setInfo(''); }}
                  className="text-teal-400 font-bold hover:underline cursor-pointer"
                >
                  Back to Sign In
                </button>
              </p>
            ) : (
              <p className="text-center text-sm text-slate-400 mt-5">
                {isSignUp ? 'Already have an account?' : "Don't have an account?"}{' '}
                <button
                  onClick={switchMode}
                  className="text-teal-400 font-bold hover:underline cursor-pointer"
                >
                  {isSignUp ? 'Sign In' : 'Sign Up'}
                </button>
              </p>
            )}

            {/* Legal Disclosures */}
            <div className="mt-5 sm:mt-8 pt-3.5 sm:pt-4 border-t border-white/[0.06] flex items-center justify-center gap-3 text-xs text-slate-500">
              <a href="/privacy" className="hover:text-slate-300 transition-colors">Privacy Policy</a>
              <span>•</span>
              <a href="/terms" className="hover:text-slate-300 transition-colors">Terms of Service</a>
            </div>
          </motion.div>

          {!isNative && (
            <div className="mt-4 flex justify-center">
              <a
                href="/downloads/HabiZ.apk"
                download="HabiZ.apk"
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-medium text-teal-300/90 hover:text-teal-200 bg-white/[0.03] hover:bg-white/[0.06] border border-white/[0.08] hover:border-teal-500/30 transition-colors"
              >
                <Download size={13} className="text-teal-400 flex-shrink-0" />
                <span>Download HabiZ for Android</span>
              </a>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}