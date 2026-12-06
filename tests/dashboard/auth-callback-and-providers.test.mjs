import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_OAUTH_PROVIDERS,
  clearProviderDiscoveryCache,
  discoverWorkingOAuthProviders,
  isValidOAuthRedirect,
  parseConfiguredProviders
} from '../../lib/authProviders.mjs';
import { completeAuthCallback, parseCallbackParams } from '../../lib/authCallback.mjs';
import { AUTH_MESSAGES, authErrorSource } from '../../lib/authMessages.js';

const noSleep = async () => {};

test('authProviders validates redirect client_ids and filters broken providers', () => {
  assert.deepEqual(DEFAULT_OAUTH_PROVIDERS, ['google']);
  assert.deepEqual(parseConfiguredProviders(' google, apple , unknown, google '), ['google', 'apple']);

  assert.equal(
    isValidOAuthRedirect('google', 'https://accounts.google.com/o/oauth2/v2/auth?client_id=1056197306992-abc.apps.googleusercontent.com'),
    true
  );
  assert.equal(
    isValidOAuthRedirect('facebook', 'https://www.facebook.com/dialog/oauth?client_id=Gorgona-one-claude'),
    false,
    'non-numeric project name must be rejected for Facebook'
  );
  assert.equal(
    isValidOAuthRedirect('facebook', 'https://www.facebook.com/dialog/oauth?client_id=123456789012345'),
    true
  );
  assert.equal(
    isValidOAuthRedirect('apple', 'https://appleid.apple.com/auth/authorize?client_id=com.miamielio.web'),
    true
  );
  assert.equal(
    isValidOAuthRedirect('azure', 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize?client_id=11111111-2222-3333-4444-555555555555'),
    true
  );
  assert.equal(
    isValidOAuthRedirect('google', 'http://accounts.google.com/o/oauth2/v2/auth?client_id=1056197306992-abc.apps.googleusercontent.com'),
    false,
    'non-HTTPS redirects must be rejected'
  );
});

test('discoverWorkingOAuthProviders keeps only working Supabase OAuth providers and auto-enables new ones', async () => {
  clearProviderDiscoveryCache();
  const env = {
    NEXT_PUBLIC_SUPABASE_URL: 'https://demo.supabase.co',
    NEXT_PUBLIC_SUPABASE_ANON_KEY: 'sb_publishable_demo_key'
  };

  const liveBrokenFacebookFetch = async (url) => {
    const u = new URL(url);
    if (u.pathname === '/auth/v1/settings') {
      return Response.json({
        external: { email: true, google: true, facebook: true, apple: false, azure: false }
      });
    }
    const provider = u.searchParams.get('provider');
    if (provider === 'google') {
      return new Response(null, {
        status: 302,
        headers: { location: 'https://accounts.google.com/o/oauth2/v2/auth?client_id=1056197306992-valid.apps.googleusercontent.com' }
      });
    }
    if (provider === 'facebook') {
      return new Response(null, {
        status: 302,
        headers: { location: 'https://www.facebook.com/dialog/oauth?client_id=Gorgona-one-claude' }
      });
    }
    return Response.json({ msg: 'Unsupported provider' }, { status: 400 });
  };

  const discovered = await discoverWorkingOAuthProviders(env, liveBrokenFacebookFetch, { bypassCache: true });
  assert.deepEqual(discovered, { providers: ['google'], magicLink: true, source: 'live' });

  const allValidFetch = async (url) => {
    const u = new URL(url);
    if (u.pathname === '/auth/v1/settings') {
      return Response.json({
        external: { email: true, google: true, facebook: false, apple: true, azure: true }
      });
    }
    const provider = u.searchParams.get('provider');
    const locations = {
      apple: 'https://appleid.apple.com/auth/authorize?client_id=com.miamielio.service',
      google: 'https://accounts.google.com/o/oauth2/v2/auth?client_id=1056197306992-valid.apps.googleusercontent.com',
      azure: 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize?client_id=11111111-2222-3333-4444-555555555555'
    };
    return new Response(null, { status: 302, headers: { location: locations[provider] } });
  };

  const expanded = await discoverWorkingOAuthProviders(env, allValidFetch, { bypassCache: true });
  assert.deepEqual(expanded, { providers: ['apple', 'google', 'azure'], magicLink: true, source: 'live' });

  const fallback = await discoverWorkingOAuthProviders({}, async () => { throw new Error('must not fetch'); });
  assert.deepEqual(fallback, { providers: ['google'], magicLink: true, source: 'default' });
});

test('completeAuthCallback handles PKCE, implicit hash, Magic Link OTP, retries, and errors', async () => {
  // 1. Query/hash error stops immediately
  const errResult = await completeAuthCallback({
    client: { auth: { getSession: async () => { throw new Error('must not call'); } } },
    readSession: async () => { throw new Error('must not call'); },
    url: 'https://gorgona-one.com/auth/callback#error=access_denied&error_code=otp_expired&error_description=Link+expired',
    sleep: noSleep
  });
  assert.equal(errResult.ok, false);
  assert.equal(errResult.error.code, 'otp_expired');

  // 2. PKCE exchanges code once and retries temporary PGRST116 profile trigger delay
  let exchanges = 0;
  let profileReads = 0;
  const pkceResult = await completeAuthCallback({
    client: {
      auth: {
        getSession: async () => ({ data: { session: null }, error: null }),
        exchangeCodeForSession: async (code) => {
          exchanges++;
          assert.equal(code, 'pkce-code-123');
          return { data: { session: { access_token: 't' } }, error: null };
        }
      }
    },
    readSession: async () => {
      profileReads++;
      if (profileReads === 1) {
        throw Object.assign(new Error('No rows'), { code: 'PGRST116', status: 406 });
      }
      return { id: 'u1', role: 'partner', email: 'p@example.com' };
    },
    url: 'https://gorgona-one.com/auth/callback?code=pkce-code-123',
    sleep: noSleep
  });
  assert.equal(pkceResult.ok, true);
  assert.equal(exchanges, 1);
  assert.equal(profileReads, 2);
  assert.equal(pkceResult.redirectTo, '/partner');

  // 3. Already-exchanged PKCE session skips redundant exchangeCodeForSession call
  let doubleExchangeCalled = false;
  const alreadySettled = await completeAuthCallback({
    client: {
      auth: {
        getSession: async () => ({ data: { session: { access_token: 'already-set' } }, error: null }),
        exchangeCodeForSession: async () => {
          doubleExchangeCalled = true;
          return { error: new Error('invalid_grant') };
        }
      }
    },
    readSession: async () => ({ id: 'u2', role: 'user', email: 'u@example.com' }),
    url: 'https://gorgona-one.com/auth/callback?code=used-code&next=/yachts',
    sleep: noSleep
  });
  assert.equal(alreadySettled.ok, true);
  assert.equal(doubleExchangeCalled, false);
  assert.equal(alreadySettled.redirectTo, '/yachts');

  // 4. Token-hash Magic Link calls verifyOtp
  let verifiedPayload = null;
  const otpResult = await completeAuthCallback({
    client: {
      auth: {
        getSession: async () => ({ data: { session: null }, error: null }),
        verifyOtp: async (payload) => {
          verifiedPayload = payload;
          return { data: { session: { access_token: 'otp' } }, error: null };
        }
      }
    },
    readSession: async () => ({ id: 'u3', role: 'user', email: 'm@example.com' }),
    url: 'https://gorgona-one.com/auth/callback?token_hash=hash-xyz&type=magiclink',
    sleep: noSleep
  });
  assert.equal(otpResult.ok, true);
  assert.deepEqual(verifiedPayload, { token_hash: 'hash-xyz', type: 'magiclink' });
  assert.equal(otpResult.redirectTo, '/profile');

  // 5. Implicit hash sets session when SDK has not parsed it yet
  let setSessionArgs = null;
  const implicitResult = await completeAuthCallback({
    client: {
      auth: {
        getSession: async () => ({ data: { session: null }, error: null }),
        setSession: async (payload) => {
          setSessionArgs = payload;
          return { data: { session: { access_token: payload.access_token } }, error: null };
        }
      }
    },
    readSession: async () => ({ id: 'u4', role: 'user', email: 'g@example.com' }),
    url: 'https://gorgona-one.com/auth/callback#access_token=acc-1&refresh_token=ref-1&type=magiclink',
    sleep: noSleep
  });
  assert.equal(implicitResult.ok, true);
  assert.deepEqual(setSessionArgs, { access_token: 'acc-1', refresh_token: 'ref-1' });
  assert.equal(implicitResult.redirectTo, '/profile');

  // 6. Rate-limit HTTP 429 maps cleanly
  assert.equal(authErrorSource({ status: 429, message: 'Too fast' }), AUTH_MESSAGES.rate);
  assert.equal(parseCallbackParams('https://gorgona-one.com/auth/callback?next=/trip').next, '/trip');
});
