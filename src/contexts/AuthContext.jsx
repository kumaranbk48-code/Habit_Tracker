import { createContext, useContext, useState, useEffect, useCallback, useRef } from 'react';
import { Capacitor } from '@capacitor/core';
import { App } from '@capacitor/app';
import { Browser } from '@capacitor/browser';
import supabase from '../lib/supabase';
import { formatGoogleAuthError } from '../lib/googleAuth';
import { clearUserCache, reconcileSyncedActions, syncNativeQueueMirror } from '../lib/offlineDb';
import SignOutConfirmDialog from '../components/SignOutConfirmDialog';
import refreshSessionOnce from '../lib/refreshSessionOnce';
import {
  clearMirroredSyncConfig,
  mirrorSyncConfig,
  reconcileBackgroundSync,
} from '../lib/backgroundSync';
import { syncSessionTimeZone } from '../lib/timezoneSync';
import { setNativeAlarmAccount } from '../lib/nativeNotifications';

const NATIVE_OAUTH_CALLBACK_PREFIX = 'com.habiz.app://auth/callback';
const handledOAuthUrls = new Set();
const handledOAuthCodes = new Set();

const getApiBaseUrl = () => {
  const url = import.meta.env.VITE_API_URL || import.meta.env.VITE_API_BASE_URL;
  if (url) {
    return url.replace(/\/$/, '');
  }
  return '';
};

function isDefinitiveAuthFailure(error) {
  if (!error) return false;
  if (typeof navigator !== 'undefined' && !navigator.onLine) return false;
  if (error.name === 'AuthRetryableFetchError' || error.status === 0) return false;
  const status = error.status || error.code;
  if (status === 400 || status === 401 || status === 'invalid_grant') return true;
  const msg = (error.message || '').toLowerCase();
  if (msg.includes('invalid') || msg.includes('expired') || msg.includes('revoked') || msg.includes('not found')) {
    return true;
  }
  return false;
}

// Global fetch interceptor to handle expired/invalid tokens from the backend.
// On 401, attempts session refresh first instead of immediately wiping active state.
const originalFetch = window.fetch;
window.fetch = async (...args) => {
  let [resource, config] = args;
  let url = typeof resource === 'string' ? resource : resource?.url || '';

  const apiBase = getApiBaseUrl();
  if (apiBase && typeof resource === 'string') {
    if (resource.startsWith('/api/')) {
      resource = `${apiBase}${resource}`;
    }
    args[0] = resource;
    url = resource;
  }

  if (typeof url === 'string' && url.includes('/api/')) {
    config = config ? { ...config } : {};
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';

    if (config.headers instanceof Headers) {
      if (!config.headers.has('x-timezone')) config.headers.set('x-timezone', tz);
    } else if (Array.isArray(config.headers)) {
      if (!config.headers.some(([k]) => k.toLowerCase() === 'x-timezone')) {
        config.headers.push(['x-timezone', tz]);
      }
    } else {
      config.headers = {
        'x-timezone': tz,
        ...(config.headers || {}),
      };
    }
    args[1] = config;
  }

  const response = await originalFetch(...args);
  if (response.status === 401) {
    try {
      const headers = config?.headers;
      let hasAuth = false;
      if (headers) {
        if (typeof headers.get === 'function') {
          hasAuth = !!headers.get('Authorization');
        } else if (typeof headers === 'object') {
          hasAuth = !!(headers.Authorization || headers.authorization);
        }
      }
      if (hasAuth && url.includes('/api/')) {
        console.warn('[Auth] Backend returned 401 for', url, '— attempting shared token refresh...');
        refreshSessionOnce().then(({ session: newSession, error }) => {
          if (!newSession && isDefinitiveAuthFailure(error)) {
            console.warn('[Auth] Definitive token refresh failure after 401 — signing out...');
            supabase.auth.signOut().catch(() => {});
          } else if (error) {
            console.warn('[Auth] Transient refresh error — retaining session offline:', error.message);
          }
        }).catch(() => {});
      }
    } catch (e) {
      // Ignore parsing errors
    }
  }
  return response;
};

const AuthContext = createContext({
  user: null,
  session: null,
  loading: true,
  oauthError: '',
  clearOauthError: () => {},
  signOut: () => {},
  requestSignOut: () => {},
  signOutDirect: async () => {},
});

export function AuthProvider({ children }) {
  const [user, setUser] = useState(null);
  const [session, setSession] = useState(null);
  const [loading, setLoading] = useState(true);
  const [oauthError, setOauthError] = useState('');
  const [dialogState, setDialogState] = useState({ isOpen: false, triggerElement: null });
  const clearOauthError = useCallback(() => setOauthError(''), []);
  const tzSyncedRef = useRef(new Set());

  useEffect(() => {
    if (!session || !user?.id) return;
    syncSessionTimeZone({
      supabaseClient: supabase,
      user,
      syncedKeys: tzSyncedRef.current,
    });
  }, [session, user]);

  const purgeUserStorage = (currentUserId, { preserveQueue = true, preservePkce = false } = {}) => {
    try {
      if (currentUserId) {
        clearUserCache(currentUserId, { preserveQueue }).catch(() => {});
      }
      const userKeysToClear = [
        'habittracker_dismissed_alerts',
        'has_seen_learning_onboarding',
        'ht-selected-season'
      ];
      for (const k of userKeysToClear) {
        localStorage.removeItem(k);
      }
      for (let i = localStorage.length - 1; i >= 0; i--) {
        const key = localStorage.key(i);
        if (preservePkce && key?.endsWith('-code-verifier')) continue;
        if (key && (
          key.includes('sb-') ||
          key.includes('supabase') ||
          key.includes('auth') ||
          key.startsWith('habit_tracker_goals_meta')
        )) {
          localStorage.removeItem(key);
        }
      }
    } catch {}
  };

  // Direct sign out (used for session expiration, account deletion, or confirmed signout)
  const signOutDirect = async () => {
    const currentId = user?.id;
    try {
      await supabase.auth.signOut();
    } catch (e) {
      console.warn('[Auth] Error signing out:', e);
    } finally {
      setSession(null);
      setUser(null);
      clearMirroredSyncConfig({ clearQueue: true }).catch(() => {});
      setNativeAlarmAccount(null, { forceClear: true, reason: 'signout' }).catch(() => {});
      purgeUserStorage(currentId, { preserveQueue: false });
    }
  };

  // User-initiated sign out (opens accessible confirmation dialog)
  const requestSignOut = (triggerElement = null) => {
    setDialogState({
      isOpen: true,
      triggerElement: triggerElement || (typeof document !== 'undefined' ? document.activeElement : null),
    });
  };

  useEffect(() => {
    const authStartMs = Date.now();
    const slowAuthTimer = setTimeout(() => {
      console.debug(`[Auth] authLoading still pending after ${Date.now() - authStartMs}ms (>5s)`);
    }, 5000);

    const isNativeApp = Capacitor.isNativePlatform();
    let disposed = false;
    let appUrlListener = null;

    const initAuth = async () => {
      if (isNativeApp) {
        await reconcileBackgroundSync({
          supabaseClient: supabase,
          reconcileQueueFn: reconcileSyncedActions,
        }).catch(() => {});
      }

      const { data: { session } } = await supabase.auth.getSession();
      if (disposed) return;
      clearTimeout(slowAuthTimer);

      if (session) {
        setSession(session);
        setUser(session.user);
        setLoading(false);
        if (isNativeApp) {
          setNativeAlarmAccount(session.user?.id || null, { reason: 'auth_init' }).catch(() => {});
          mirrorSyncConfig(session).catch(() => {});
          syncNativeQueueMirror(session.user?.id).catch(() => {});
        }

        supabase.auth.getUser(session.access_token).then(({ data: userData, error }) => {
          if (disposed) return;
          if (error && error.status === 401 && error.message?.toLowerCase().includes('invalid')) {
            console.warn('[Auth] Session definitively invalid. Clearing session...');
            supabase.auth.signOut().catch(() => {});
            setSession(null);
            setUser(null);
            setNativeAlarmAccount(null, { forceClear: true, reason: 'session_invalid' }).catch(() => {});
            clearMirroredSyncConfig({ clearQueue: false }).catch(() => {});
            purgeUserStorage(session.user?.id, { preserveQueue: true });
          } else if (userData?.user) {
            setUser(userData.user);
          }
        }).catch(() => {
          // Keep active cached session on transient network error
        });
      } else {
        setLoading(false);
      }
    };

    initAuth().catch(() => {
      clearTimeout(slowAuthTimer);
      if (!disposed) setLoading(false);
    });

    const { data: { subscription } } = supabase.auth.onAuthStateChange((_event, session) => {
      setSession(session);
      setUser(session?.user ?? null);
      if (session) {
        setOauthError('');
        if (isNativeApp) {
          setNativeAlarmAccount(session.user?.id || null, { reason: _event || 'auth_change' }).catch(() => {});
          mirrorSyncConfig(session).catch(() => {});
          syncNativeQueueMirror(session.user?.id).catch(() => {});
        }
      } else {
        // Session expired/lost: preserve pending offline queue items and any in-flight PKCE verifier
        purgeUserStorage(user?.id, { preserveQueue: true, preservePkce: true });
        if (isNativeApp) {
          setNativeAlarmAccount(null, { forceClear: _event === 'SIGNED_OUT', reason: _event || 'session_cleared' }).catch(() => {});
          clearMirroredSyncConfig({ clearQueue: false }).catch(() => {});
        }
      }
    });

    const handleVisibilityReconcile = () => {
      if (!disposed && isNativeApp && typeof document !== 'undefined' && document.visibilityState === 'visible') {
        reconcileBackgroundSync({
          supabaseClient: supabase,
          reconcileQueueFn: reconcileSyncedActions,
        }).catch(() => {});
      }
    };
    if (isNativeApp && typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibilityReconcile);
    }

    const handleAuthDeepLink = async (rawUrl) => {
      if (typeof rawUrl !== 'string' || !rawUrl.startsWith(NATIVE_OAUTH_CALLBACK_PREFIX)) {
        return;
      }

      try {
        await Browser.close();
      } catch {
        // Throws if no custom tab / browser is currently open
      }

      if (handledOAuthUrls.has(rawUrl)) {
        return;
      }

      try {
        const parsed = new URL(rawUrl);
        const rawOauthError = parsed.searchParams.get('error');
        const rawOauthErrorDescription = parsed.searchParams.get('error_description');
        if (rawOauthError || rawOauthErrorDescription) {
          const formatted = formatGoogleAuthError(rawOauthError, rawOauthErrorDescription);
          console.error('[Auth] OAuth callback error:', rawOauthError, rawOauthErrorDescription);
          if (!disposed) setOauthError(formatted);
          return;
        }

        const code = parsed.searchParams.get('code');
        if (!code) {
          handledOAuthUrls.add(rawUrl);
          if (!disposed) {
            setOauthError('Google sign-in did not return an authorization code. Please try again.');
          }
          return;
        }
        if (handledOAuthCodes.has(code)) {
          handledOAuthUrls.add(rawUrl);
          return;
        }
        handledOAuthUrls.add(rawUrl);
        handledOAuthCodes.add(code);
        if (!disposed) setOauthError('');

        const { error: exchangeError } = await supabase.auth.exchangeCodeForSession(code);
        if (exchangeError) {
          console.error('[Auth] exchangeCodeForSession failed:', exchangeError.message);
          if (!disposed) setOauthError(formatGoogleAuthError(exchangeError));
        }
      } catch (err) {
        console.error('[Auth] Failed to handle OAuth callback URL:', err);
        if (!disposed) setOauthError(formatGoogleAuthError(err));
      }
    };

    if (Capacitor.isNativePlatform()) {
      App.addListener('appUrlOpen', async ({ url }) => {
        await handleAuthDeepLink(url);
      })
        .then((handle) => {
          if (disposed) {
            handle?.remove?.().catch(() => {});
          } else {
            appUrlListener = handle;
          }
        })
        .catch((err) => {
          console.warn('[Auth] Failed to attach appUrlOpen listener:', err);
        });

      App.getLaunchUrl()
        .then((result) => {
          if (!disposed && result?.url) {
            return handleAuthDeepLink(result.url);
          }
        })
        .catch((err) => {
          console.warn('[Auth] Failed to check initial launch URL:', err);
        });
    }

    return () => {
      disposed = true;
      clearTimeout(slowAuthTimer);
      subscription.unsubscribe();
      if (isNativeApp && typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibilityReconcile);
      }
      if (appUrlListener) {
        appUrlListener.remove().catch(() => {});
      }
    };
  }, []);

  return (
    <AuthContext.Provider
      value={{
        user,
        session,
        loading,
        oauthError,
        clearOauthError,
        signOut: requestSignOut,
        requestSignOut,
        signOutDirect,
      }}
    >
      {children}
      <SignOutConfirmDialog
        isOpen={dialogState.isOpen}
        onClose={() => setDialogState({ isOpen: false, triggerElement: null })}
        onConfirm={signOutDirect}
        userId={user?.id}
        accessToken={session?.access_token}
        triggerElement={dialogState.triggerElement}
      />
    </AuthContext.Provider>
  );
}

export const useAuth = () => useContext(AuthContext);
