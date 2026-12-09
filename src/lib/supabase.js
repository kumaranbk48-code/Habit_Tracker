import { Capacitor } from '@capacitor/core';
import { createClient } from '@supabase/supabase-js';
import {
  patchStoredSupabaseSession,
  peekNativeRefreshedTokens,
  readStoredSupabaseSession,
  shouldAdoptWorkerTokens,
  waitForWorkerLeaseToFinish,
} from './backgroundSync.js';

const supabaseUrl =
  (import.meta.env ? import.meta.env.VITE_SUPABASE_URL : undefined) ||
  'https://unconfigured.supabase.co';
const supabaseAnonKey =
  (import.meta.env ? import.meta.env.VITE_SUPABASE_ANON_KEY : undefined) ||
  'unconfigured-anon-key';

const isNative = typeof Capacitor?.isNativePlatform === 'function' && Capacitor.isNativePlatform();

export function createNativeAuthStorage(options = {}) {
  let checkInFlight = null;
  const waitFn = options.waitForWorkerLeaseToFinish || waitForWorkerLeaseToFinish;
  const peekFn = options.peekNativeRefreshedTokens || peekNativeRefreshedTokens;
  const storageProvider = () => options.storage || (typeof window !== 'undefined' ? window.localStorage : null);

  return {
    getItem: async (key) => {
      const storage = storageProvider();
      if (!storage) return null;
      if (typeof key === 'string' && key.startsWith('sb-') && key.endsWith('-auth-token')) {
        if (!checkInFlight) {
          checkInFlight = (async () => {
            await waitFn({ timeoutMs: 5000 });
            const rt = await peekFn();
            if (rt) {
              const currentStored = readStoredSupabaseSession(storage);
              if (shouldAdoptWorkerTokens(rt, currentStored)) {
                patchStoredSupabaseSession(rt, storage);
              }
            }
          })()
            .catch(() => {})
            .finally(() => {
              checkInFlight = null;
            });
        }
        await checkInFlight;
      }
      return storage.getItem(key);
    },
    setItem: (key, value) => {
      const storage = storageProvider();
      if (storage) {
        storage.setItem(key, value);
      }
    },
    removeItem: (key) => {
      const storage = storageProvider();
      if (storage) {
        storage.removeItem(key);
      }
    },
  };
}

const supabase = isNative
  ? createClient(supabaseUrl, supabaseAnonKey, { auth: { flowType: 'pkce', storage: createNativeAuthStorage() } })
  : createClient(supabaseUrl, supabaseAnonKey);

export default supabase;
