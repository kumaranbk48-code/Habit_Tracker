import { Capacitor } from '@capacitor/core';
import supabase from './supabase.js';

/**
 * Convert raw Supabase / OAuth error objects or query parameters into a
 * clear, user-facing error message for the Login screen.
 */
export function formatGoogleAuthError(errorOrCode, description = '') {
  const rawMessage =
    (typeof errorOrCode === 'string' ? errorOrCode : errorOrCode?.message) || '';
  const cleanDesc = typeof description === 'string'
    ? description.replace(/\+/g, ' ').trim()
    : '';
  const combined = `${rawMessage} ${cleanDesc}`.trim().toLowerCase();

  if (
    combined.includes('failed to fetch') ||
    combined.includes('network') ||
    combined.includes('err_internet_disconnected') ||
    combined.includes('load failed') ||
    combined.includes('timeout')
  ) {
    return 'Google sign-in failed: Please check your internet connection and try again.';
  }

  if (
    combined.includes('access_denied') ||
    combined.includes('user denied') ||
    combined.includes('cancelled') ||
    combined.includes('canceled')
  ) {
    return 'Google sign-in was cancelled before completion. Please try again.';
  }

  if (
    combined.includes('unsupported provider') ||
    combined.includes('provider is not enabled')
  ) {
    return 'Google sign-in is not enabled on the authentication server right now. Please sign in with your email and password.';
  }

  if (
    combined.includes('redirect') ||
    combined.includes('uri_mismatch') ||
    combined.includes('bad_oauth_callback')
  ) {
    return 'Google sign-in could not return to the app due to a redirect configuration mismatch. Please contact support or use email sign-in.';
  }

  if (
    combined.includes('code verifier') ||
    combined.includes('invalid_grant') ||
    combined.includes('expired')
  ) {
    return 'Google sign-in session expired before completion. Please tap Continue with Google and try again.';
  }

  if (
    combined.includes('activitynotfound') ||
    combined.includes('no browser') ||
    combined.includes('unable to open url')
  ) {
    return 'Google sign-in failed because no system browser could be opened. Please install or enable Chrome and try again.';
  }

  if (cleanDesc) {
    return cleanDesc.toLowerCase().startsWith('google sign-in')
      ? cleanDesc
      : `Google sign-in failed: ${cleanDesc}`;
  }

  if (rawMessage) {
    const cleanRaw = rawMessage.replace(/\+/g, ' ').trim();
    return cleanRaw.toLowerCase().startsWith('google sign-in')
      ? cleanRaw
      : `Google sign-in failed: ${cleanRaw}`;
  }

  return 'Google sign-in failed. Please try again or use your email and password.';
}

/**
 * Sign in with Google using Supabase's built-in OAuth flow.
 * On native Android (Capacitor), opens the system browser using PKCE and
 * redirects back to com.habiz.app://auth/callback.
 * On web, redirects in-tab back to window.location.origin.
 */
export async function signInWithGoogle({ capacitor = Capacitor, browser = null, auth = supabase.auth } = {}) {
  const isNative = Boolean(capacitor?.isNativePlatform?.());

  try {
    if (isNative) {
      const browserImpl = browser || (await import('@capacitor/browser')).Browser;
      const { data, error } = await auth.signInWithOAuth({
        provider: 'google',
        options: {
          redirectTo: 'com.habiz.app://auth/callback',
          skipBrowserRedirect: true,
          queryParams: {
            prompt: 'select_account',
          },
        },
      });
      if (error) {
        console.error('[google-auth] Native signInWithOAuth failed:', error.message);
        return { data: null, error: new Error(formatGoogleAuthError(error)) };
      }
      if (!data?.url) {
        console.error('[google-auth] Native signInWithOAuth missing url');
        return { data: null, error: new Error(formatGoogleAuthError('No sign-in URL returned by Supabase.')) };
      }
      await browserImpl.open({ url: data.url });
      return { data, error: null };
    }

    const { data, error } = await auth.signInWithOAuth({
      provider: 'google',
      options: {
        redirectTo: window.location.origin,
        queryParams: {
          prompt: 'select_account',
        },
      },
    });
    if (error) {
      console.error('[google-auth] signInWithOAuth failed:', error.message);
      return { data, error: new Error(formatGoogleAuthError(error)) };
    }
    return { data, error };
  } catch (err) {
    console.error('[google-auth] Google sign-in unexpected error:', err);
    return { data: null, error: new Error(formatGoogleAuthError(err)) };
  }
}

export async function handleGoogleRedirect() {
  // Supabase handles the OAuth redirect automatically via onAuthStateChange
  // in AuthContext (and via App appUrlOpen deep-link exchange on native).
}
