import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, expect } from '@playwright/test';

const origin = 'http://127.0.0.1:3048';
const server = spawn(process.execPath, ['node_modules/next/dist/bin/next', 'start', '--hostname', '127.0.0.1', '--port', '3048'], {
  env: { ...process.env, NEXT_TELEMETRY_DISABLED: '1' },
  stdio: 'inherit',
});
const user = { id: 'e874fc3c-c32b-41dd-a39c-0f54baa6f9c9', email: 'customer@example.com',
  aud: 'authenticated', role: 'authenticated', user_metadata: { name: 'Customer Fixture' } };
const expires = Math.floor(Date.now() / 1000) + 3600;
const claims = value => Buffer.from(JSON.stringify(value)).toString('base64url');
const accessToken = [claims({ alg: 'HS256', typ: 'JWT' }),
  claims({ sub: user.id, aud: 'authenticated', exp: expires }), 'fixture'].join('.');
const session = { user, access_token: accessToken, refresh_token: 'fixture', token_type: 'bearer', expires_in: 3600 };
const testPassword = 'FixturePassword2026!';
const redirectRequests = [];
let passwordUpdates = 0;
let refreshes = 0;
let pkceExchanges = 0;
let otpRequests = 0;
let otpVerifications = 0;
let otpStatus = 200;
let profileStatus = 200;
let profileChecks = 0;
let profileRole = 'user';
let browser;
try {
  for (let attempt = 0; ; attempt++) {
    const ready = await fetch(origin + '/login', { signal: AbortSignal.timeout(1500) }).then(r => r.ok, () => false);
    if (ready) break;
    if (attempt === 60 || server.exitCode !== null) throw new Error('Account browser test server failed to start');
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  const executablePath = process.env.I18N_BROWSER_EXECUTABLE;
  const options = { headless: true, ...(executablePath ? { executablePath } : {}) };
  browser = await chromium.launch(options);

  async function openContext(profile) {
    const viewport = { locale: 'en-US', viewport: { width: 390, height: 844 } };
    const context = profile
      ? await chromium.launchPersistentContext(profile, { ...options, ...viewport })
      : await browser.newContext(viewport);
    await context.addInitScript((appOrigin) => {
      if (location.origin === appOrigin) localStorage.setItem('gorgona-locale', 'en');
    }, origin);
    await context.route(url => url.hostname === 'placeholder.supabase.co', async route => {
      const request = route.request();
      const url = new URL(request.url());
      const body = request.postDataJSON();
      const respond = (json, status = 200) => route.fulfill({ status, json, headers: { 'access-control-allow-origin': '*' } });
      switch (url.pathname) {
        case '/auth/v1/signup':
          redirectRequests.push(url.searchParams.get('redirect_to'));
          return respond(body.email.startsWith('confirm') ? { ...user, email: body.email, identities: [] } : session);
        case '/auth/v1/recover':
          redirectRequests.push(url.searchParams.get('redirect_to'));
          return respond({});
        case '/auth/v1/otp':
          otpRequests++;
          redirectRequests.push(url.searchParams.get('redirect_to'));
          if (otpStatus !== 200) {
            return respond({ error_code: 'over_email_send_rate_limit', message: 'Email rate limit exceeded' }, otpStatus);
          }
          return respond({});
        case '/auth/v1/verify':
          otpVerifications++;
          return respond(session);
        case '/auth/v1/token':
          if (url.searchParams.get('grant_type') === 'pkce') {
            pkceExchanges++;
            return respond(session);
          }
          if (url.searchParams.get('grant_type') === 'refresh_token') {
            refreshes++;
            expect(body.refresh_token).toBe(session.refresh_token);
            return respond({ ...session, refresh_token: 'refreshed-fixture' });
          }
          if (body.password !== testPassword) {
            return respond({ error_code: 'invalid_credentials', message: 'Invalid login credentials' }, 400);
          }
          return respond(session);
        case '/auth/v1/user':
          if (request.method() === 'PUT') {
            expect(body.password).toBe(testPassword);
            expect(request.headers().authorization).toBe('Bearer ' + accessToken);
            passwordUpdates++;
          }
          return respond(user);
        case '/rest/v1/profiles':
          profileChecks++;
          if (profileStatus !== 200) return respond({ message: 'Fixture profile lookup failed' }, profileStatus);
          return respond({ id: user.id, name: 'Customer Fixture', email: user.email, role: profileRole, metadata: {} });
        default:
          return respond([]);
      }
    });
    return context;
  }

  async function test(name, run) {
    const context = await openContext();
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    try {
      await run(page);
      expect(errors).toEqual([]);
      console.log('PASS ' + name);
    } finally {
      await context.close();
    }
  }

  async function register(page, email) {
    await page.goto(origin + '/register');
    await page.getByLabel('Your Name', { exact: true }).fill('Customer Fixture');
    await page.getByLabel('Email Address', { exact: true }).fill(email);
    await page.getByLabel('Password', { exact: true }).fill(testPassword);
    await page.getByLabel('Confirm Password', { exact: true }).fill(testPassword);
    await page.getByRole('button', { name: 'Sign Up', exact: true }).click();
    await expect.poll(() => redirectRequests.at(-1)).toBe(origin + '/profile');
  }

  await test('signup waits for email confirmation without a session', async page => {
    await register(page, 'confirm@example.com');
    await expect(page.getByText('Check your email for a confirmation link.')).toBeVisible();
    await expect(page).toHaveURL(origin + '/register');
  });

  await test('signup with a verified session opens the personal account', async page => {
    await register(page, user.email);
    await expect(page).toHaveURL(origin + '/profile');
    await expect(page.locator('main').getByText(/Customer Fixture/)).toBeVisible();
    // The favourites block sits on the light parchment while the site theme is dark.
    const heading = page.locator('#my-miami-saved');
    await expect(heading).toBeVisible();
    const ratio = await heading.evaluate(el => {
      const rgb = c => c.match(/[\d.]+/g).slice(0, 3).map(Number);
      const lum = ([r, g, b]) => { const f = v => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };
      let bg = el; while (bg && getComputedStyle(bg).backgroundColor.replace(/\s/g, '').match(/rgba\(0,0,0,0\)|transparent/)) bg = bg.parentElement;
      const a = lum(rgb(getComputedStyle(el).color)), b = lum(rgb(getComputedStyle(bg || document.body).backgroundColor));
      return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
    });
    expect(ratio).toBeGreaterThan(4.5);
  });

  await test('sign-in opens the workspace of the verified role and honours a same-site next', async page => {
    const signIn = async path => {
      await page.goto(origin + path);
      const form = page.locator('main form');
      await form.getByLabel('Email Address', { exact: true }).fill(user.email);
      await form.getByLabel('Password', { exact: true }).fill(testPassword);
      await form.getByRole('button', { name: 'Sign In', exact: true }).click();
    };
    try {
      for (const [role, landing] of [['partner', '/partner'], ['admin', '/admin']]) {
        profileRole = role;
        await page.evaluate(() => localStorage.clear()).catch(() => {});
        await signIn('/login');
        await expect(page).toHaveURL(origin + landing);
      }
      profileRole = 'user';
      await page.evaluate(() => localStorage.clear());
      await signIn('/login?next=' + encodeURIComponent('//evil.example/x'));
      await expect(page).toHaveURL(origin + '/profile');
      await page.evaluate(() => localStorage.clear());
      await signIn('/login?next=/yachts');
      await expect(page).toHaveURL(origin + '/yachts');
    } finally {
      profileRole = 'user';
    }
  });

  await test('sign-in displays invalid credentials and opens the verified account on retry', async page => {
    await page.goto(origin + '/login');
    const form = page.locator('main form');
    await form.getByLabel('Email Address', { exact: true }).fill(user.email);
    await form.getByLabel('Password', { exact: true }).fill('bad-password');
    await form.getByRole('button', { name: 'Sign In', exact: true }).click();
    await expect(form.getByRole('alert')).toHaveText('The email or password is incorrect.');
    await form.getByLabel('Password', { exact: true }).fill(testPassword);
    await form.getByRole('button', { name: 'Sign In', exact: true }).click();
    await expect(page).toHaveURL(origin + '/profile');
    await expect(page.locator('main').getByText(/Customer Fixture/)).toBeVisible();
  });

  await test('password recovery requests email and updates the authenticated account', async page => {
    await page.goto(origin + '/login');
    await page.getByRole('link', { name: 'Forgot your password?' }).click();
    await expect(page).toHaveURL(origin + '/forgot-password');
    await page.getByLabel('Email Address', { exact: true }).fill(user.email);
    await page.getByRole('button', { name: 'Request a reset link' }).click();
    await expect(page.getByText('If an account exists for this email, we’ll send a password reset link.')).toBeVisible();
    expect(redirectRequests.at(-1)).toBe(origin + '/account/setup');
    await page.goto(origin + '/profile#' + new URLSearchParams({
      access_token: accessToken, refresh_token: 'fixture', expires_in: '3600', token_type: 'bearer', type: 'recovery',
    }));
    await expect(page).toHaveURL(origin + '/account/setup');
    const form = page.locator('main form');
    await form.locator('input[type=password]').nth(0).fill(testPassword);
    await expect.poll(() => new URL(page.url()).hash).toBe('');
    await form.locator('input[type=password]').nth(1).fill(testPassword);
    await form.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page).toHaveURL(origin + '/profile');
    expect(passwordUpdates).toBe(1);
  });

  const profile = await mkdtemp(join(tmpdir(), 'miami-account-'));
  try {
    const first = await openContext(profile);
    try {
      const page = first.pages()[0] ?? await first.newPage();
      await register(page, user.email);
      await expect(page.locator('main').getByText(/Customer Fixture/)).toBeVisible();
      await page.reload();
      await expect(page.locator('main').getByText(/Customer Fixture/)).toBeVisible();
      await page.evaluate(() => {
        const key = 'sb-placeholder-auth-token';
        const session = JSON.parse(localStorage.getItem(key));
        session.expires_at = Math.floor(Date.now() / 1000) - 10;
        localStorage.setItem(key, JSON.stringify(session));
      });
    } finally {
      await first.close();
    }
    const reopened = await openContext(profile);
    try {
      const page = reopened.pages()[0] ?? await reopened.newPage();
      await page.goto(origin + '/profile');
      await expect(page.locator('main').getByText(/Customer Fixture/)).toBeVisible();
      expect(refreshes).toBeGreaterThan(0);
      const account = page.locator('main').getByText(/Customer Fixture/);

      for (const status of [503, 403]) {
        const before = profileChecks;
        profileStatus = status;
        await page.evaluate(() => window.dispatchEvent(new Event('online')));
        await expect.poll(() => profileChecks).toBeGreaterThan(before);
        if (status === 503) await expect(account).toBeVisible();
        else await expect(account).toHaveCount(0);
      }
      console.log('PASS browser restart refreshes an expired token and preserves only verified sessions');
    } finally {
      profileStatus = 200;
      await reopened.close();
    }
  } finally {
    await rm(profile, { recursive: true, force: true, maxRetries: 6, retryDelay: 200 }).catch(() => {});
  }

  await test('expired recovery link offers a fresh link', async page => {
    await page.goto(origin + '/account/setup#error=access_denied&error_code=otp_expired');
    await expect(page.getByRole('link', { name: 'Request a reset link' })).toHaveAttribute('href', '/forgot-password');
    await expect(page.locator('main form')).toHaveCount(0);
  });

  await test('login and register hide disabled OAuth providers and support Magic Link with clear errors', async page => {
    for (const path of ['/login', '/register']) {
      await page.goto(origin + path);
      await expect(page.locator('[data-oauth-provider="google"]')).toBeVisible();
      await expect(page.locator('[data-oauth-provider="apple"]')).toHaveCount(0);
      await expect(page.locator('[data-oauth-provider="facebook"]')).toHaveCount(0);
      await expect(page.locator('[data-oauth-provider="azure"]')).toHaveCount(0);
      await expect(page.locator('[data-magic-link-toggle="true"]')).toBeVisible();
    }

    await page.goto(origin + '/login');
    await page.locator('[data-magic-link-toggle="true"]').click();
    const magicForm = page.locator('[data-social-auth="true"] form');
    await magicForm.getByLabel('Email Address', { exact: true }).fill(user.email);

    try {
      otpStatus = 429;
      await magicForm.getByRole('button', { name: 'Send 1-Tap Magic Link' }).click();
      await expect(page.locator('[data-social-auth="true"] [role="alert"]')).toHaveText('Too many attempts. Please wait and try again.');

      otpStatus = 200;
      const beforeOtp = otpRequests;
      await magicForm.getByRole('button', { name: 'Send 1-Tap Magic Link' }).click();
      await expect.poll(() => otpRequests).toBe(beforeOtp + 1);
      await expect(page.locator('[data-social-auth="true"] [role="status"]')).toContainText('Magic Link sent');
      expect(redirectRequests.at(-1)).toBe(origin + '/auth/callback');
    } finally {
      otpStatus = 200;
    }
  });

  await test('auth callback completes implicit hash, PKCE code, token_hash OTP, root fallback, and shows errors', async page => {
    // 1. Implicit OAuth / Magic Link hash callback (must not race with AuthProvider hydration)
    await page.goto(origin + '/auth/callback#' + new URLSearchParams({
      access_token: accessToken, refresh_token: 'fixture', expires_in: '3600', token_type: 'bearer', type: 'magiclink',
    }));
    await expect(page).toHaveURL(origin + '/profile');
    await expect(page.locator('main').getByText(/Customer Fixture/)).toBeVisible();

    // 2. PKCE callback exchanges code exactly once and honors safe ?next=
    await page.evaluate(() => localStorage.clear());
    const beforePkce = pkceExchanges;
    await page.goto(origin + '/auth/callback?code=fixture-pkce-code&next=/account/delete');
    await expect(page).toHaveURL(origin + '/account/delete');
    expect(pkceExchanges).toBe(beforePkce + 1);

    // 3. Magic Link token_hash OTP callback verifies and opens /profile
    await page.evaluate(() => localStorage.clear());
    const beforeVerify = otpVerifications;
    await page.goto(origin + '/auth/callback?token_hash=fixture-hash&type=magiclink');
    await expect(page).toHaveURL(origin + '/profile');
    expect(otpVerifications).toBe(beforeVerify + 1);

    // 4. Root "/" fallback forwards implicit Magic Link payload to /auth/callback -> /profile
    await page.evaluate(() => localStorage.clear());
    await page.goto(origin + '/#' + new URLSearchParams({
      access_token: accessToken, refresh_token: 'fixture', expires_in: '3600', token_type: 'bearer', type: 'magiclink',
    }));
    await expect(page).toHaveURL(origin + '/profile');
    await expect(page.locator('main').getByText(/Customer Fixture/)).toBeVisible();

    // 5. Error callback displays alert and return link
    await page.evaluate(() => localStorage.clear());
    await page.goto(origin + '/auth/callback?error=access_denied&error_code=otp_expired');
    await expect(page.locator('main [role="alert"]')).toBeVisible();
    await expect(page.getByRole('link', { name: 'Back to Sign In' })).toHaveAttribute('href', '/login');
  });

  await test('server /api/auth/email route handles Magic Link and signup when enabled', async page => {
    const sentPayloads = [];
    await page.route(origin + '/api/auth/email', async route => {
      sentPayloads.push(route.request().postDataJSON());
      await route.fulfill({
        status: 200,
        json: { sent: true, requiresEmailConfirmation: true, name: 'VIP Client', email: 'vip@example.com' }
      });
    });

    await page.goto(origin + '/login');
    await page.locator('[data-magic-link-toggle="true"]').click();
    const magicForm = page.locator('[data-social-auth="true"] form');
    await magicForm.getByLabel('Email Address', { exact: true }).fill('vip@example.com');
    await magicForm.getByRole('button', { name: 'Send 1-Tap Magic Link' }).click();
    await expect(page.locator('[data-social-auth="true"] [role="status"]')).toContainText('Magic Link sent');
    expect(sentPayloads.at(-1)?.action).toBe('magiclink');
    expect(sentPayloads.at(-1)?.email).toBe('vip@example.com');

    await page.goto(origin + '/register');
    await page.getByLabel('Your Name', { exact: true }).fill('VIP Client');
    await page.getByLabel('Email Address', { exact: true }).fill('vip@example.com');
    await page.getByLabel('Password', { exact: true }).fill(testPassword);
    await page.getByLabel('Confirm Password', { exact: true }).fill(testPassword);
    await page.getByRole('button', { name: 'Sign Up', exact: true }).click();
    await expect(page.getByText('Check your email for a confirmation link.')).toBeVisible();
    expect(sentPayloads.at(-1)?.action).toBe('signup');
  });
} finally {
  await browser?.close();
  if (server.exitCode === null && server.signalCode === null) {
    const stopped = once(server, 'exit');
    server.kill();
    await stopped;
  }
}
