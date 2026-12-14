import supabase from './db-client.js';

/**
 * Validate a Supabase access token locally via cached JWKS signature
 * verification (`supabase.auth.getClaims`), avoiding a round-trip to Auth on
 * every API request once signing keys are cached.
 *
 * Decoding a JWT without verification is never trusted: `getClaims()` checks
 * `exp` and verifies the cryptographic signature against the project's JWKS
 * (or falls back to Auth when symmetric signing is used). Sensitive account
 * routes that require `last_sign_in_at` / `created_at` pass `{ requireFullUser: true }`.
 */
export async function verifyUserToken(token, { requireFullUser = false, allowPendingDeletion = false } = {}) {
  if (!token || typeof token !== 'string') {
    return { user: null, error: 'No token provided' };
  }

  try {
    if (requireFullUser) {
      const { data, error } = await supabase.auth.getUser(token);
      if (error || !data?.user) {
        return {
          user: null,
          error: error?.message || 'Invalid or expired token',
        };
      }
      const delStatus = data.user.app_metadata?.deletion_status;
      if (!allowPendingDeletion && (delStatus === 'deleting' || delStatus === 'pending_auth_delete')) {
        return {
          user: null,
          status: 409,
          error: 'Account deletion is in progress for this account.',
        };
      }
      return { user: data.user, error: null };
    }

    const { data, error } = await supabase.auth.getClaims(token);
    const claims = data?.claims;
    if (error || !claims?.sub) {
      return {
        user: null,
        error: error?.message || 'Invalid or expired token',
      };
    }

    const delStatus = claims.app_metadata?.deletion_status || claims.deletion_status || null;
    if (!allowPendingDeletion && (delStatus === 'deleting' || delStatus === 'pending_auth_delete')) {
      return {
        user: null,
        status: 409,
        error: 'Account deletion is in progress for this account.',
      };
    }

    return {
      user: {
        ...claims,
        id: claims.sub,
        email: claims.email || null,
        user_metadata: claims.user_metadata || {},
        app_metadata: claims.app_metadata || {},
      },
      error: null,
    };
  } catch (err) {
    // Do not expose tokens, claims, or secret configuration in logs.
    return {
      user: null,
      error: err?.message || 'Authentication error',
    };
  }
}
