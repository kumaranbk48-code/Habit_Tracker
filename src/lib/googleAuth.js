import { Capacitor } from '@capacitor/core';
import { Browser } from '@capacitor/browser';
import supabase from './supabase.js';

/**
 * Sign in with Google using Supabase's built-in OAuth flow.
 * On native Android (Capacitor), opens the system browser using PKCE and
 * redirects back to com.habiz.app://auth/callback.
 * On web, redirects in-tab back to window.location.origin.
 */
export async function signInWithGoogle({ capacitor = Capacitor, browser = Browser, auth = supabase.auth } = {}) {
  if (capacitor.isNativePlatform()) {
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
      return { data: null, error };
    }
    if (!data?.url) {
      const missingErr = new Error('Google sign-in did not return an authorization URL.');
      console.error('[google-auth] Native signInWithOAuth missing url');
      return { data: null, error: missingErr };
    }
    await browser.open({ url: data.url });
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
  }
  return { data, error };
}

export async function handleGoogleRedirect() {
  // Supabase handles the OAuth redirect automatically via onAuthStateChange
  // in AuthContext. No manual token extraction needed.
}
