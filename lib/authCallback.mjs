import { postLoginPath } from './postLoginPath.mjs';
import { isTemporarySessionError } from './authSession.mjs';

const VALID_OTP_TYPES = new Set(['magiclink', 'email', 'signup', 'recovery', 'invite', 'email_change']);
const PROFILE_RETRY_DELAYS_MS = [250, 500, 900];
const SESSION_SETTLE_DELAYS_MS = [150, 300, 500];

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function parseCallbackParams(href) {
  const url = new URL(href || '/auth/callback', 'https://miami-elio.invalid');
  const search = url.searchParams;
  const rawHash = url.hash.startsWith('#') ? url.hash.slice(1) : url.hash;
  const hash = new URLSearchParams(rawHash);

  return {
    code: search.get('code') || '',
    tokenHash: search.get('token_hash') || '',
    type: (search.get('type') || '').toLowerCase(),
    accessToken: hash.get('access_token') || '',
    refreshToken: hash.get('refresh_token') || '',
    hashType: (hash.get('type') || '').toLowerCase(),
    error: search.get('error') || hash.get('error') || '',
    errorCode: search.get('error_code') || hash.get('error_code') || '',
    errorDescription: search.get('error_description') || hash.get('error_description') || '',
    next: search.get('next') || ''
  };
}

function isRetryableProfileError(error) {
  if (!error) return true;
  if (isTemporarySessionError(error)) return true;
  const code = String(error.code || '');
  const status = Number(error.status || 0);
  // Newly created OAuth / Magic Link accounts can briefly hit PGRST116 / 406
  // while the database trigger commits the initial profile row.
  return code === 'PGRST116' || status === 406;
}

async function readLocalSession(client) {
  const { data, error } = await client.auth.getSession();
  if (error) return { session: null, error };
  return { session: data?.session || null, error: null };
}

export async function completeAuthCallback({
  client,
  readSession,
  url,
  sleep = defaultSleep,
  maxProfileAttempts = 4
}) {
  const parsed = parseCallbackParams(url);

  if (parsed.error || parsed.errorCode || parsed.errorDescription) {
    return {
      ok: false,
      error: {
        code: parsed.errorCode || parsed.error || 'callback_failed',
        message: parsed.errorDescription || parsed.error || 'Callback failed'
      }
    };
  }

  let { session: localSession } = await readLocalSession(client);

  if (!localSession) {
    if (parsed.code) {
      const { error } = await client.auth.exchangeCodeForSession(parsed.code);
      if (error) {
        const retryCheck = await readLocalSession(client);
        localSession = retryCheck.session;
        if (!localSession) {
          return { ok: false, error };
        }
      }
    } else if (parsed.tokenHash && VALID_OTP_TYPES.has(parsed.type)) {
      const { error } = await client.auth.verifyOtp({
        token_hash: parsed.tokenHash,
        type: parsed.type
      });
      if (error) {
        const retryCheck = await readLocalSession(client);
        localSession = retryCheck.session;
        if (!localSession) {
          return { ok: false, error };
        }
      }
    } else if (parsed.accessToken && parsed.refreshToken) {
      const { error } = await client.auth.setSession({
        access_token: parsed.accessToken,
        refresh_token: parsed.refreshToken
      });
      if (error) {
        const retryCheck = await readLocalSession(client);
        localSession = retryCheck.session;
        if (!localSession) {
          return { ok: false, error };
        }
      }
    } else {
      for (const delay of SESSION_SETTLE_DELAYS_MS) {
        await sleep(delay);
        const settled = await readLocalSession(client);
        if (settled.session) {
          localSession = settled.session;
          break;
        }
      }
    }
  }

  let verifiedSession = null;
  let lastError = null;
  const attempts = Math.max(1, maxProfileAttempts);

  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const session = await readSession();
      if (session) {
        verifiedSession = session;
        break;
      }
      lastError = null;
    } catch (err) {
      lastError = err;
      if (!isRetryableProfileError(err)) {
        return { ok: false, error: err };
      }
    }
    if (attempt < attempts - 1) {
      const delay = PROFILE_RETRY_DELAYS_MS[Math.min(attempt, PROFILE_RETRY_DELAYS_MS.length - 1)];
      await sleep(delay);
    }
  }

  if (!verifiedSession) {
    return {
      ok: false,
      error: lastError || new Error('Callback session unavailable')
    };
  }

  const isRecovery = parsed.type === 'recovery' || parsed.hashType === 'recovery';
  const redirectTo = isRecovery ? '/account/setup' : postLoginPath(verifiedSession.role, parsed.next);

  return {
    ok: true,
    session: verifiedSession,
    redirectTo
  };
}
