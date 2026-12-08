import { Capacitor } from '@capacitor/core';
import { createClient } from '@supabase/supabase-js';
import { patchStoredSupabaseSession, peekNativeRefreshedTokens } from './backgroundSync.js';

const supabaseUrl =
  (import.meta.env ? import.meta.env.VITE_SUPABASE_URL : undefined) ||
  'https://unconfigured.supabase.co';
const supabaseAnonKey =
  (import.meta.env ? import.meta.env.VITE_SUPABASE_ANON_KEY : undefined) ||
  'unconfigured-anon-key';

const isNative = typeof Capacitor?.isNativePlatform === 'function' && Capacitor.isNativePlatform();

function createNativeAuthStorage() {
  let peekPromise = null;
  return {
    getItem: async (key) => {
      if (typeof window === 'undefined' || !window.localStorage) return null;
      if (!peekPromise && typeof key === 'string' && key.startsWith('sb-') && key.endsWith('-auth-token')) {
        peekPromise = (async () => {
          const rt = await peekNativeRefreshedTokens();
          if (rt) {
            patchStoredSupabaseSession(rt, window.localStorage);
          }
        })().catch(() => {});
      }
      if (peekPromise) {
        await peekPromise;
      }
      return window.localStorage.getItem(key);
    },
    setItem: (key, value) => {
      if (typeof window !== 'undefined' && window.localStorage) {
        window.localStorage.setItem(key, value);
      }
    },
    removeItem: (key) => {
      if (typeof window !== 'undefined' && window.localStorage) {
        window.localStorage.removeItem(key);
      }
    },
  };
}

const supabase = isNative
  ? createClient(supabaseUrl, supabaseAnonKey, { auth: { flowType: 'pkce', storage: createNativeAuthStorage() } })
  : createClient(supabaseUrl, supabaseAnonKey);

export default supabase;
