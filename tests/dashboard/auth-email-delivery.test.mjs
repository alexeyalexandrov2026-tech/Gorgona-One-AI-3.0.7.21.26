import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  authEmailHandlers,
  resetAuthEmailRateLimitForTests
} from '../../lib/server/authEmailHandler.mjs';
import { completeAuthCallback } from '../../lib/authCallback.mjs';

const PROD_ENV = {
  APP_ENV: 'production',
  NEXT_PUBLIC_SUPABASE_URL: 'https://demo.supabase.co',
  NEXT_PUBLIC_SUPABASE_ANON_KEY: 'sb_publishable_demo',
  SUPABASE_SERVICE_ROLE_KEY: 'sb_secret_service_role_demo',
  RESEND_API_KEY: 're_demo_key',
  NOTIFICATIONS_FROM_EMAIL: 'Miami Elio <noreply@gorgona-one.com>'
};

function makeRequest(body, { origin = 'https://gorgona-one.com', ip = '203.0.113.10', secFetchSite = 'same-origin' } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (origin) headers.origin = origin;
  if (ip) headers['cf-connecting-ip'] = ip;
  if (secFetchSite) headers['sec-fetch-site'] = secFetchSite;
  return new Request('https://gorgona-one.com/api/auth/email', {
    method: 'POST',
    headers,
    body: JSON.stringify(body)
  });
}

test('authEmailHandler returns 503 fallback when server Resend/service secrets are unset', async () => {
  resetAuthEmailRateLimitForTests();
  const handler = authEmailHandlers({ APP_ENV: 'development' }, async () => {
    throw new Error('must not call network');
  });
  const res = await handler.send(makeRequest({ action: 'magiclink', email: 'guest@example.com' }));
  assert.equal(res.status, 503);
  assert.deepEqual(await res.json(), { sent: false, fallback: true });
});

test('authEmailHandler rejects cross-origin requests and invalid emails', async () => {
  resetAuthEmailRateLimitForTests();
  const handler = authEmailHandlers(PROD_ENV, async () => {
    throw new Error('must not call network');
  });

  const crossOrigin = await handler.send(makeRequest(
    { action: 'magiclink', email: 'guest@example.com' },
    { origin: 'https://evil.example', secFetchSite: 'cross-site' }
  ));
  assert.equal(crossOrigin.status, 403);

  const badEmail = await handler.send(makeRequest({ action: 'magiclink', email: 'not-an-email' }));
  assert.equal(badEmail.status, 400);
  assert.deepEqual(await badEmail.json(), { code: 'email_address_invalid' });
});

test('authEmailHandler sends branded Russian Magic Link via Supabase generate_link + Resend without leaking token', async () => {
  resetAuthEmailRateLimitForTests();
  let now = 1_700_000_000_000;
  const calls = [];
  const fetcher = async (url, init) => {
    calls.push({ url: String(url), method: init.method, body: init.body ? JSON.parse(init.body) : null, headers: init.headers });
    if (String(url).endsWith('/rest/v1/rpc/dashboard_reserve_email')) {
      return Response.json(true);
    }
    if (String(url).endsWith('/auth/v1/admin/generate_link')) {
      return Response.json({
        id: 'user-1',
        email: 'guest@example.com',
        hashed_token: 'secret-token-hash-123',
        verification_type: 'magiclink',
        action_link: 'https://demo.supabase.co/auth/v1/verify?token=raw&type=magiclink'
      });
    }
    if (String(url) === 'https://api.resend.com/emails') {
      return Response.json({ id: 'resend-msg-1' });
    }
    throw new Error('Unexpected URL: ' + url);
  };

  const handler = authEmailHandlers(PROD_ENV, fetcher, () => now);
  const res = await handler.send(makeRequest({
    action: 'magiclink',
    email: 'Guest@Example.com',
    locale: 'ru',
    next: '/trip'
  }));
  assert.equal(res.status, 200);
  const jsonBody = await res.json();
  assert.deepEqual(jsonBody, { sent: true });
  assert.equal(JSON.stringify(jsonBody).includes('secret-token-hash-123'), false);

  const adminCall = calls.find((c) => c.url.endsWith('/auth/v1/admin/generate_link'));
  assert.equal(adminCall.body.type, 'magiclink');
  assert.equal(adminCall.body.email, 'guest@example.com');
  assert.equal(adminCall.body.redirect_to, 'https://gorgona-one.com/auth/callback?next=%2Ftrip');

  const resendCall = calls.find((c) => c.url === 'https://api.resend.com/emails');
  assert.equal(resendCall.body.from, PROD_ENV.NOTIFICATIONS_FROM_EMAIL);
  assert.equal(resendCall.body.to, 'guest@example.com');
  assert.match(resendCall.body.subject, /Miami Elio/);
  assert.match(resendCall.body.html, /https:\/\/gorgona-one\.com\/auth\/callback\?token_hash=secret-token-hash-123&amp;type=magiclink&amp;next=%2Ftrip/);
  assert.equal(/concierge|консьерж/i.test(resendCall.body.html + resendCall.body.text), false);

  // Per-email 60s cooldown blocks immediate resend
  const tooSoon = await handler.send(makeRequest({ action: 'magiclink', email: 'guest@example.com' }));
  assert.equal(tooSoon.status, 429);
  assert.deepEqual(await tooSoon.json(), { code: 'over_email_send_rate_limit' });
});

test('authEmailHandler signup enforces non-admin role, cleans up orphan user if Resend fails, and maps duplicates', async () => {
  resetAuthEmailRateLimitForTests();
  let resendOk = false;
  const deletedUsers = [];
  let lastAdminBody = null;
  let duplicate = false;

  const fetcher = async (url, init) => {
    const s = String(url);
    if (s.endsWith('/rest/v1/rpc/dashboard_reserve_email')) return Response.json(true);
    if (s.endsWith('/auth/v1/admin/generate_link')) {
      lastAdminBody = JSON.parse(init.body);
      if (duplicate) return Response.json({ error_code: 'email_exists', msg: 'User already registered' }, { status: 422 });
      return Response.json({
        id: 'orphan-user-42',
        email: lastAdminBody.email,
        hashed_token: 'signup-hash-42',
        verification_type: 'signup'
      });
    }
    if (s === 'https://api.resend.com/emails') {
      if (!resendOk) return Response.json({ message: 'Resend error' }, { status: 500 });
      return Response.json({ id: 'resend-signup-1' });
    }
    if (s.includes('/auth/v1/admin/users/') && init.method === 'DELETE') {
      deletedUsers.push(s);
      return Response.json({});
    }
    throw new Error('Unexpected URL: ' + s);
  };

  const handler = authEmailHandlers(PROD_ENV, fetcher, () => 1_700_000_000_000);

  // Attempt admin role escalation -> forced to 'user' + orphan cleanup on Resend 500
  const failedRes = await handler.send(makeRequest({
    action: 'signup',
    email: 'new1@example.com',
    password: 'StrongPassword2026!',
    name: 'VIP Guest',
    role: 'admin',
    next: '//evil.example/steal'
  }, { ip: '203.0.113.11' }));
  assert.equal(failedRes.status, 502);
  assert.equal(lastAdminBody.data.role, 'user');
  assert.equal(lastAdminBody.redirect_to, 'https://gorgona-one.com/auth/callback?next=%2Fprofile');
  assert.equal(deletedUsers.length, 1);
  assert.match(deletedUsers[0], /orphan-user-42/);

  // Valid partner signup succeeds
  resendOk = true;
  const partnerRes = await handler.send(makeRequest({
    action: 'signup',
    email: 'partner@example.com',
    password: 'StrongPassword2026!',
    name: 'Partner Rep',
    role: 'partner',
    companyName: 'Miami Yachts LLC',
    metadata: { agreementAccepted: true, companyCategory: 'Yachts' }
  }, { ip: '203.0.113.12' }));
  assert.equal(partnerRes.status, 200);
  const partnerJson = await partnerRes.json();
  assert.equal(partnerJson.requiresEmailConfirmation, true);
  assert.equal(lastAdminBody.data.role, 'partner');
  assert.equal(lastAdminBody.data.company_name, 'Miami Yachts LLC');
  assert.equal(lastAdminBody.redirect_to, 'https://gorgona-one.com/auth/callback?next=%2Fpartner');

  // Duplicate email returns 422 user_already_exists
  duplicate = true;
  const dupRes = await handler.send(makeRequest({
    action: 'signup',
    email: 'dup@example.com',
    password: 'StrongPassword2026!'
  }, { ip: '203.0.113.13' }));
  assert.equal(dupRes.status, 422);
  assert.deepEqual(await dupRes.json(), { code: 'user_already_exists' });
});

test('authEmailHandler recovery hides unknown emails (zero enumeration) and verifyOtp works even with existing session', async () => {
  resetAuthEmailRateLimitForTests();
  let resendCalled = false;
  const fetcher = async (url) => {
    const s = String(url);
    if (s.endsWith('/rest/v1/rpc/dashboard_reserve_email')) return Response.json(true);
    if (s.endsWith('/auth/v1/admin/generate_link')) {
      return Response.json({ error_code: 'user_not_found', msg: 'User not found' }, { status: 404 });
    }
    if (s === 'https://api.resend.com/emails') {
      resendCalled = true;
      return Response.json({ id: 'should-not-happen' });
    }
    throw new Error('Unexpected URL: ' + s);
  };

  const handler = authEmailHandlers(PROD_ENV, fetcher, () => 1_700_000_000_000);
  const res = await handler.send(makeRequest({ action: 'recovery', email: 'missing@example.com' }, { ip: '203.0.113.14' }));
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { sent: true });
  assert.equal(resendCalled, false);

  // Even if another session is already in localStorage, a recovery token_hash link still calls verifyOtp
  let verified = null;
  const cb = await completeAuthCallback({
    client: {
      auth: {
        getSession: async () => ({ data: { session: { access_token: 'old-session' } }, error: null }),
        verifyOtp: async (payload) => {
          verified = payload;
          return { data: { session: { access_token: 'recovery-session' } }, error: null };
        }
      }
    },
    readSession: async () => ({ id: 'u1', role: 'user', email: 'u@example.com' }),
    url: 'https://gorgona-one.com/auth/callback?token_hash=rec-hash-1&type=recovery',
    sleep: async () => {}
  });
  assert.equal(cb.ok, true);
  assert.deepEqual(verified, { token_hash: 'rec-hash-1', type: 'recovery' });
  assert.equal(cb.redirectTo, '/account/setup');
});
