// ===========================================================================
// Server-side transactional Auth email delivery (Magic Link, Email Signup
// Confirmation, Password Recovery) using official Supabase Auth Admin
// `/auth/v1/admin/generate_link` + Resend REST API (`api.resend.com/emails`).
//
// Security invariants:
// - Strict same-origin check (Origin + Sec-Fetch-Site)
// - Canonical production site origin (immune to Host-header poisoning)
// - Strict per-IP (5 / 15m) + per-email (1 / 60s) rate limits + shared DB email cap
// - Zero account enumeration on password recovery
// - Role strictly limited to 'user' or validated 'partner' (never 'admin')
// - Never returns action_link, hashed_token, or email_otp in any HTTP response
// - Orphan signup cleanup if Resend delivery fails
// ===========================================================================

import { database, digest, json, readBody, RequestError, failure } from './dashboardCore.mjs';
import { safeNextPath } from '../postLoginPath.mjs';
import { normalizeLocale } from '../ai/locale.js';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/;
const VALID_ACTIONS = new Set(['magiclink', 'signup', 'recovery']);
const VALID_VERIFY_TYPES = new Set(['magiclink', 'signup', 'recovery', 'email']);

const IP_WINDOW_MS = 15 * 60 * 1000;
const MAX_PER_IP_WINDOW = 5;
const EMAIL_COOLDOWN_MS = 60 * 1000;

const recentByIp = new Map();
const lastByEmail = new Map();

const EMAIL_COPY = {
  en: {
    magiclink: {
      subject: 'Your Miami Elio 1-tap sign-in link',
      heading: 'Sign in to Miami Elio',
      body: 'Click the button below to access your Miami Elio account securely without a password. This link expires in 1 hour.',
      cta: 'Sign in now',
      footer: 'If you did not request this link, you can safely ignore this email.'
    },
    signup: {
      subject: 'Confirm your Miami Elio account',
      heading: 'Welcome to Miami Elio',
      body: 'Click the button below to confirm your email address and activate your Miami Elio account.',
      cta: 'Confirm email address',
      footer: 'If you did not create an account on Miami Elio, you can safely ignore this email.'
    },
    recovery: {
      subject: 'Reset your Miami Elio password',
      heading: 'Reset your password',
      body: 'Click the button below to choose a new password for your Miami Elio account. This link expires in 1 hour.',
      cta: 'Set new password',
      footer: 'If you did not request a password reset, you can safely ignore this email.'
    }
  },
  ru: {
    magiclink: {
      subject: 'Ваша ссылка для входа в Miami Elio',
      heading: 'Вход в Miami Elio',
      body: 'Нажмите кнопку ниже, чтобы безопасно войти в аккаунт Miami Elio без пароля. Ссылка действует 1 час.',
      cta: 'Войти в аккаунт',
      footer: 'Если вы не запрашивали эту ссылку, просто проигнорируйте письмо.'
    },
    signup: {
      subject: 'Подтвердите аккаунт Miami Elio',
      heading: 'Добро пожаловать в Miami Elio',
      body: 'Нажмите кнопку ниже, чтобы подтвердить ваш email и активировать аккаунт Miami Elio.',
      cta: 'Подтвердить email',
      footer: 'Если вы не регистрировались в Miami Elio, просто проигнорируйте письмо.'
    },
    recovery: {
      subject: 'Сброс пароля Miami Elio',
      heading: 'Сброс пароля',
      body: 'Нажмите кнопку ниже, чтобы задать новый пароль для вашего аккаунта Miami Elio. Ссылка действует 1 час.',
      cta: 'Задать новый пароль',
      footer: 'Если вы не запрашивали сброс пароля, просто проигнорируйте письмо.'
    }
  },
  es: {
    magiclink: {
      subject: 'Tu enlace de acceso rápido a Miami Elio',
      heading: 'Inicia sesión en Miami Elio',
      body: 'Haz clic en el botón de abajo para acceder de forma segura a tu cuenta de Miami Elio sin contraseña. Este enlace caduca en 1 hora.',
      cta: 'Iniciar sesión',
      footer: 'Si no solicitaste este enlace, puedes ignorar este correo.'
    },
    signup: {
      subject: 'Confirma tu cuenta de Miami Elio',
      heading: 'Bienvenido a Miami Elio',
      body: 'Haz clic en el botón de abajo para confirmar tu correo electrónico y activar tu cuenta de Miami Elio.',
      cta: 'Confirmar correo',
      footer: 'Si no creaste una cuenta en Miami Elio, puedes ignorar este correo.'
    },
    recovery: {
      subject: 'Restablece tu contraseña de Miami Elio',
      heading: 'Restablecer contraseña',
      body: 'Haz clic en el botón de abajo para elegir una nueva contraseña para tu cuenta de Miami Elio. Este enlace caduca en 1 hora.',
      cta: 'Crear nueva contraseña',
      footer: 'Si no solicitaste restablecer tu contraseña, puedes ignorar este correo.'
    }
  }
};

function allowedOrigin(request, env) {
  const origin = request.headers.get('origin');
  const fetchSite = request.headers.get('sec-fetch-site');
  if (fetchSite && !['same-origin', 'none'].includes(fetchSite)) return false;
  if (!origin) return env.APP_ENV !== 'production';
  try {
    const parsed = new URL(origin);
    if (env.APP_ENV !== 'production' && ['localhost', '127.0.0.1'].includes(parsed.hostname)) return true;
    const reqUrl = new URL(request.url);
    if (parsed.origin === reqUrl.origin) return true;
    const allowed = new Set([
      'https://gorgona-one.com',
      'https://www.gorgona-one.com',
      'https://miamielio.com',
      'https://www.miamielio.com',
      ...String(env.PUBLIC_SITE_ORIGIN || '').split(',').map((s) => s.trim().replace(/\/$/, '')).filter(Boolean)
    ]);
    return allowed.has(parsed.origin);
  } catch {
    return false;
  }
}

function resolveSiteOrigin(request, env) {
  if (env.APP_ENV === 'production') return 'https://gorgona-one.com';
  const configured = String(env.PUBLIC_SITE_ORIGIN || '').split(',')[0]?.trim().replace(/\/$/, '');
  if (configured && /^https?:\/\//i.test(configured)) return configured;
  try {
    const u = new URL(request.url);
    if (u.protocol === 'http:' || u.protocol === 'https:') return u.origin;
  } catch {
    // fallback below
  }
  return 'https://gorgona-one.com';
}

function escapeHtml(value) {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function hitIpRateLimit(key, now) {
  const cutoff = now - IP_WINDOW_MS;
  const list = (recentByIp.get(key) || []).filter((ts) => ts > cutoff);
  if (list.length >= MAX_PER_IP_WINDOW) {
    recentByIp.set(key, list);
    return true;
  }
  list.push(now);
  recentByIp.set(key, list);
  if (recentByIp.size > 500) {
    for (const [k, v] of recentByIp.entries()) {
      if (!v.some((ts) => ts > cutoff)) recentByIp.delete(k);
    }
  }
  return false;
}

function hitEmailCooldown(emailKey, now) {
  const previous = lastByEmail.get(emailKey) || 0;
  if (now - previous < EMAIL_COOLDOWN_MS) return true;
  lastByEmail.set(emailKey, now);
  if (lastByEmail.size > 500) {
    for (const [k, ts] of lastByEmail.entries()) {
      if (now - ts >= EMAIL_COOLDOWN_MS) lastByEmail.delete(k);
    }
  }
  return false;
}

function sanitizeMetadata(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const clean = {};
  let keys = 0;
  for (const [key, value] of Object.entries(raw)) {
    if (keys >= 10) break;
    if (typeof key !== 'string' || !/^[a-zA-Z0-9_]{1,40}$/.test(key)) continue;
    if (typeof value === 'string') {
      clean[key] = value.replace(CONTROL_RE, '').trim().slice(0, 160);
      keys += 1;
    } else if (typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) {
      clean[key] = value;
      keys += 1;
    }
  }
  return clean;
}

function mapSupabaseAdminError(status, payload) {
  const rawCode = String(payload?.error_code || payload?.code || '').toLowerCase();
  const rawMsg = String(payload?.msg || payload?.message || '').toLowerCase();

  if (rawCode === 'user_not_found' || rawCode === 'email_not_found' || status === 404) {
    return { status: 404, code: 'user_not_found' };
  }
  if (rawCode === 'email_exists' || rawCode === 'user_already_exists' || /already been registered|already exists/i.test(rawMsg)) {
    return { status: 422, code: 'user_already_exists' };
  }
  if (rawCode === 'weak_password' || /password/i.test(rawMsg)) {
    return { status: 422, code: 'weak_password' };
  }
  if (rawCode === 'signup_disabled') {
    return { status: 403, code: 'signup_disabled' };
  }
  if (rawCode === 'email_address_invalid' || /invalid email/i.test(rawMsg)) {
    return { status: 400, code: 'email_address_invalid' };
  }
  if (status === 429 || rawCode === 'over_request_rate_limit' || rawCode === 'over_email_send_rate_limit') {
    return { status: 429, code: 'over_email_send_rate_limit' };
  }
  return { status: 502, code: 'failed' };
}

function buildAuthEmail({ action, locale, verifyUrl }) {
  const pack = EMAIL_COPY[locale] || EMAIL_COPY.en;
  const copy = pack[action] || EMAIL_COPY.en.magiclink;
  const safeHref = escapeHtml(verifyUrl);
  const text = `${copy.heading}\n\n${copy.body}\n\n${copy.cta}: ${verifyUrl}\n\n${copy.footer}\n\nMIAMI ELIO · https://gorgona-one.com`;
  const html = `<!doctype html><html><body style="margin:0;padding:24px;background:#01212c;color:#f5f2eb;font-family:Inter,Arial,sans-serif;">
    <div style="max-width:560px;margin:0 auto;border:1px solid rgba(212,175,55,0.35);border-radius:20px;background:#07151e;padding:32px;">
      <p style="margin:0 0 12px;font-size:11px;letter-spacing:0.24em;text-transform:uppercase;color:#d4af37;">MIAMI ELIO</p>
      <h1 style="margin:0 0 16px;font-size:24px;font-weight:600;color:#ffffff;line-height:1.25;">${escapeHtml(copy.heading)}</h1>
      <p style="margin:0 0 24px;font-size:15px;line-height:1.6;color:#d4dde0;">${escapeHtml(copy.body)}</p>
      <p style="margin:0 0 24px;">
        <a href="${safeHref}" style="display:inline-block;padding:13px 28px;border-radius:999px;background:#d4af37;color:#050b0e;font-size:14px;font-weight:600;text-decoration:none;">${escapeHtml(copy.cta)}</a>
      </p>
      <p style="margin:0 0 16px;font-size:12px;line-height:1.5;color:#93a3aa;word-break:break-all;">${safeHref}</p>
      <hr style="border:none;border-top:1px solid rgba(255,255,255,0.12);margin:20px 0;" />
      <p style="margin:0;font-size:12px;line-height:1.5;color:#8b9ca3;">${escapeHtml(copy.footer)}</p>
    </div>
  </body></html>`;

  return { subject: copy.subject, text, html };
}

export function resetAuthEmailRateLimitForTests() {
  recentByIp.clear();
  lastByEmail.clear();
}

export function authEmailHandlers(env = process.env, fetcher = fetch, clock = () => Date.now()) {
  return {
    send: async (request) => {
      try {
        if (!allowedOrigin(request, env)) throw new RequestError(403, 'Forbidden');

        const base = String(env.NEXT_PUBLIC_SUPABASE_URL || env.SUPABASE_URL || '').trim().replace(/\/$/, '');
        const serviceKey = String(env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
        const resendKey = String(env.RESEND_API_KEY || '').trim();
        const fromEmail = String(env.NOTIFICATIONS_FROM_EMAIL || '').trim();

        if (!base || base.includes('placeholder.supabase.co') || !serviceKey || !resendKey || !fromEmail) {
          return json({ sent: false, fallback: true }, 503);
        }

        const body = await readBody(request, 8192);
        const action = typeof body.action === 'string' ? body.action.trim().toLowerCase() : '';
        if (!VALID_ACTIONS.has(action)) {
          return json({ code: 'failed' }, 400);
        }

        const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
        if (!email || email.length > 254 || !EMAIL_RE.test(email) || CONTROL_RE.test(email)) {
          return json({ code: 'email_address_invalid' }, 400);
        }

        const locale = normalizeLocale(body.locale || 'en');
        const safeNext = safeNextPath(body.next);

        let signupPayload = null;
        if (action === 'signup') {
          const password = typeof body.password === 'string' ? body.password : '';
          if (password.length < 6 || password.length > 128) {
            return json({ code: 'weak_password' }, 400);
          }
          const safeName = (typeof body.name === 'string' ? body.name.replace(CONTROL_RE, '').trim().slice(0, 120) : '')
            || email.split('@')[0];
          const safeMetadata = sanitizeMetadata(body.metadata);
          const companyName = typeof body.companyName === 'string'
            ? body.companyName.replace(CONTROL_RE, '').trim().slice(0, 160)
            : '';
          const wantsPartner = body.role === 'partner' && Boolean(companyName) && safeMetadata.agreementAccepted === true;
          const userData = {
            name: safeName,
            role: wantsPartner ? 'partner' : 'user',
            ...(wantsPartner ? { company_name: companyName } : {}),
            metadata: safeMetadata
          };
          signupPayload = { password, userData, safeName, wantsPartner };
        }

        const rawIp = request.headers.get('cf-connecting-ip');
        const validIp = Boolean(rawIp && /^[a-f0-9:.]{3,64}$/i.test(rawIp));
        if (!validIp && env.APP_ENV === 'production') {
          throw new RequestError(503, 'Service unavailable');
        }
        const now = clock();
        const ipKey = await digest(`auth-email:${validIp ? rawIp : 'local'}`);
        if (hitIpRateLimit(ipKey, now)) {
          return json({ code: 'over_request_rate_limit' }, 429);
        }

        const emailKey = await digest(`auth-email-addr:${action}:${email}`);
        if (hitEmailCooldown(emailKey, now)) {
          return json({ code: 'over_email_send_rate_limit' }, 429);
        }

        if (env.NEXT_PUBLIC_SUPABASE_URL && env.NEXT_PUBLIC_SUPABASE_ANON_KEY) {
          const db = database(env, fetcher);
          const reserved = await db.rpc('dashboard_reserve_email', {});
          if (!reserved) {
            return json({ code: 'over_email_send_rate_limit' }, 429);
          }
        }

        const siteOrigin = resolveSiteOrigin(request, env);
        const defaultNext = action === 'signup'
          ? (signupPayload.wantsPartner ? '/partner' : '/profile')
          : '';
        const targetNext = safeNext || defaultNext;

        const callbackRedirect = new URL('/auth/callback', siteOrigin);
        if (targetNext && action !== 'recovery') {
          callbackRedirect.searchParams.set('next', targetNext);
        }

        const generateBody = action === 'signup'
          ? {
            type: 'signup',
            email,
            password: signupPayload.password,
            data: signupPayload.userData,
            redirect_to: callbackRedirect.href
          }
          : action === 'recovery'
            ? {
              type: 'recovery',
              email,
              redirect_to: new URL('/account/setup', siteOrigin).href
            }
            : {
              type: 'magiclink',
              email,
              redirect_to: callbackRedirect.href
            };

        const adminRes = await fetcher(`${base}/auth/v1/admin/generate_link`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            apikey: serviceKey,
            Authorization: `Bearer ${serviceKey}`
          },
          body: JSON.stringify(generateBody),
          signal: AbortSignal.timeout(10000)
        });
        const generated = await adminRes.json().catch(() => ({}));

        if (!adminRes.ok) {
          const mapped = mapSupabaseAdminError(adminRes.status, generated);
          if (action === 'recovery' && mapped.code === 'user_not_found') {
            return json({ sent: true }, 200);
          }
          return json({ code: mapped.code }, mapped.status);
        }

        const hashedToken = String(generated?.hashed_token || generated?.properties?.hashed_token || '').trim();
        const rawVerifyType = String(generated?.verification_type || generated?.properties?.verification_type || '').toLowerCase();
        const verifyType = VALID_VERIFY_TYPES.has(rawVerifyType) ? rawVerifyType : action;
        const actionLink = String(generated?.action_link || generated?.properties?.action_link || '').trim();
        const createdUserId = String(generated?.id || generated?.user?.id || '').trim();

        let verifyUrl = '';
        if (hashedToken) {
          const branded = new URL('/auth/callback', siteOrigin);
          branded.searchParams.set('token_hash', hashedToken);
          branded.searchParams.set('type', verifyType);
          if (targetNext && action !== 'recovery') {
            branded.searchParams.set('next', targetNext);
          }
          verifyUrl = branded.href;
        } else if (actionLink && /^https:\/\//i.test(actionLink)) {
          verifyUrl = actionLink;
        }

        if (!verifyUrl) {
          return json({ code: 'failed' }, 502);
        }

        const message = buildAuthEmail({ action, locale, verifyUrl });
        const idempotencyKey = `auth-email/${action}/` + (await digest(`${action}|${email}|${Math.floor(now / EMAIL_COOLDOWN_MS)}`)).slice(0, 32);

        const resendRes = await fetcher('https://api.resend.com/emails', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${resendKey}`,
            'Idempotency-Key': idempotencyKey
          },
          body: JSON.stringify({
            from: fromEmail,
            to: email,
            subject: message.subject,
            text: message.text,
            html: message.html
          }),
          signal: AbortSignal.timeout(10000)
        });
        const resendJson = await resendRes.json().catch(() => ({}));

        if (!resendRes.ok || typeof resendJson?.id !== 'string') {
          if (action === 'signup' && createdUserId) {
            await fetcher(`${base}/auth/v1/admin/users/${encodeURIComponent(createdUserId)}`, {
              method: 'DELETE',
              headers: {
                apikey: serviceKey,
                Authorization: `Bearer ${serviceKey}`
              },
              signal: AbortSignal.timeout(5000)
            }).catch(() => {});
          }
          return json({ code: 'failed' }, 502);
        }

        if (action === 'signup') {
          return json({
            sent: true,
            name: signupPayload.safeName,
            email,
            requiresEmailConfirmation: true
          }, 200);
        }

        return json({ sent: true }, 200);
      } catch (error) {
        return failure(error);
      }
    }
  };
}
