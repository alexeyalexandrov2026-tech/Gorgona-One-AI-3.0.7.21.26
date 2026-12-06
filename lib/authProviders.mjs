export const OAUTH_PROVIDERS = Object.freeze(['apple', 'google', 'facebook', 'azure']);
export const DEFAULT_OAUTH_PROVIDERS = Object.freeze(['google']);

const PLACEHOLDER_CLIENT_RE = /^(placeholder|changeme|your[_-]|test[_-]|gorgona-one-claude)$/i;
const LIVE_CACHE_TTL_MS = 5 * 60 * 1000;
const FALLBACK_CACHE_TTL_MS = 30 * 1000;

const discoveryCache = new Map();

export function parseConfiguredProviders(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  const seen = new Set();
  const out = [];
  for (const part of raw.split(',')) {
    const provider = part.trim().toLowerCase();
    if (OAUTH_PROVIDERS.includes(provider) && !seen.has(provider)) {
      seen.add(provider);
      out.push(provider);
    }
  }
  return out;
}

export function isValidOAuthRedirect(provider, locationHeader) {
  if (!OAUTH_PROVIDERS.includes(provider) || typeof locationHeader !== 'string' || !locationHeader.trim()) {
    return false;
  }
  let parsed;
  try {
    parsed = new URL(locationHeader);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:') return false;

  const host = parsed.hostname.toLowerCase();
  const clientId = (parsed.searchParams.get('client_id') || '').trim();
  if (!clientId || /\s/.test(clientId) || PLACEHOLDER_CLIENT_RE.test(clientId)) {
    return false;
  }

  switch (provider) {
    case 'google':
      return host === 'accounts.google.com' && clientId.length >= 12;
    case 'facebook':
      return (host === 'www.facebook.com' || host === 'facebook.com' || host.endsWith('.facebook.com')) && /^\d{8,}$/.test(clientId);
    case 'apple':
      return host === 'appleid.apple.com' && clientId.length >= 3;
    case 'azure':
      return (host.endsWith('.microsoftonline.com') || host === 'login.microsoftonline.com' || host === 'login.live.com') && /^[0-9a-f-]{16,}$/i.test(clientId);
    default:
      return false;
  }
}

export async function discoverWorkingOAuthProviders(env = {}, fetcher = fetch, options = {}) {
  const configured = parseConfiguredProviders(env?.NEXT_PUBLIC_OAUTH_PROVIDERS);
  if (configured.length > 0) {
    return { providers: configured, magicLink: true, source: 'env' };
  }

  const base = String(env?.NEXT_PUBLIC_SUPABASE_URL || env?.SUPABASE_URL || '').trim().replace(/\/$/, '');
  const anonKey = String(env?.NEXT_PUBLIC_SUPABASE_ANON_KEY || env?.SUPABASE_ANON_KEY || '').trim();
  if (!base || base.includes('placeholder.supabase.co') || !anonKey || anonKey === 'placeholder') {
    return { providers: [...DEFAULT_OAUTH_PROVIDERS], magicLink: true, source: 'default' };
  }

  const now = typeof options.now === 'number' ? options.now : Date.now();
  const cached = !options.bypassCache ? discoveryCache.get(base) : null;
  if (cached && cached.expiresAt > now) {
    return cached.value;
  }

  const callbackOrigin = String(options.origin || 'https://gorgona-one.com').replace(/\/$/, '');
  const callbackUrl = `${callbackOrigin}/auth/callback`;

  try {
    const settingsRes = await fetcher(`${base}/auth/v1/settings`, {
      headers: { apikey: anonKey },
      cache: 'no-store',
      signal: AbortSignal.timeout(5000)
    });
    if (!settingsRes.ok) {
      throw new Error(`Supabase settings HTTP ${settingsRes.status}`);
    }
    const settings = await settingsRes.json();
    const external = settings?.external && typeof settings.external === 'object' ? settings.external : {};
    const magicLink = external.email !== false;
    const enabledCandidates = OAUTH_PROVIDERS.filter((provider) => external[provider] === true);

    const checks = await Promise.all(
      enabledCandidates.map(async (provider) => {
        try {
          const authUrl = `${base}/auth/v1/authorize?provider=${encodeURIComponent(provider)}&redirect_to=${encodeURIComponent(callbackUrl)}`;
          const res = await fetcher(authUrl, {
            redirect: 'manual',
            headers: { apikey: anonKey },
            cache: 'no-store',
            signal: AbortSignal.timeout(5000)
          });
          if (res.status < 300 || res.status >= 400) return null;
          const location = res.headers?.get?.('location') || '';
          return isValidOAuthRedirect(provider, location) ? provider : null;
        } catch {
          return null;
        }
      })
    );

    const value = {
      providers: checks.filter(Boolean),
      magicLink,
      source: 'live'
    };
    discoveryCache.set(base, { value, expiresAt: now + LIVE_CACHE_TTL_MS });
    return value;
  } catch {
    const value = { providers: [...DEFAULT_OAUTH_PROVIDERS], magicLink: true, source: 'fallback' };
    discoveryCache.set(base, { value, expiresAt: now + FALLBACK_CACHE_TTL_MS });
    return value;
  }
}

export function clearProviderDiscoveryCache() {
  discoveryCache.clear();
}
