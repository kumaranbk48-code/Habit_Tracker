/**
 * Release / startup environment validation helper.
 * Validates presence and shape of required config without returning secret values.
 */
export function validateReleaseEnv(env = process.env, { target = 'production' } = {}) {
  const missing = [];
  const invalid = [];

  const supabaseUrl = env.NEXT_PUBLIC_SUPABASE_URL || env.VITE_SUPABASE_URL || '';
  if (!supabaseUrl) {
    missing.push('NEXT_PUBLIC_SUPABASE_URL / VITE_SUPABASE_URL');
  } else if (!/^https:\/\//i.test(supabaseUrl) || supabaseUrl.includes('example.invalid') || supabaseUrl.includes('unconfigured')) {
    invalid.push('SUPABASE_URL must be an HTTPS project endpoint');
  }

  if (!env.VITE_SUPABASE_ANON_KEY && !env.NEXT_PUBLIC_SUPABASE_ANON_KEY) {
    missing.push('VITE_SUPABASE_ANON_KEY');
  }

  if (!env.SUPABASE_SERVICE_ROLE_KEY || env.SUPABASE_SERVICE_ROLE_KEY.includes('unconfigured')) {
    missing.push('SUPABASE_SERVICE_ROLE_KEY');
  }

  if (!env.CRON_SECRET || env.CRON_SECRET.includes('your_') || String(env.CRON_SECRET).length < 16) {
    if (!env.CRON_SECRET || env.CRON_SECRET.includes('your_')) missing.push('CRON_SECRET');
    else invalid.push('CRON_SECRET should be at least 16 characters');
  }

  if (target === 'production') {
    const prodOrigin = env.PRODUCTION_APP_URL || env.APP_URL || env.VITE_APP_URL || '';
    if (!prodOrigin) {
      missing.push('PRODUCTION_APP_URL / VITE_APP_URL');
    } else if (!/^https:\/\//i.test(prodOrigin)) {
      invalid.push('PRODUCTION_APP_URL must start with https://');
    }
  }

  return {
    ok: missing.length === 0 && invalid.length === 0,
    missing,
    invalid,
  };
}
