import { createClient } from '@supabase/supabase-js';

export const supabaseUrl = (typeof process !== 'undefined' && process.env.NEXT_PUBLIC_SUPABASE_URL) || '';
export const supabaseAnonKey = (typeof process !== 'undefined' && process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY) || '';

// If Supabase ever falls back to the root Site URL ("/") for an OAuth or Magic Link
// callback, forward the payload to /auth/callback before the SDK consumes the hash.
if (typeof window !== 'undefined' && window.location.pathname === '/') {
  const searchParams = new URLSearchParams(window.location.search);
  const hashParams = new URLSearchParams(window.location.hash.slice(1));
  const isHashRecovery = hashParams.get('type') === 'recovery';
  const hasSearchAuthError = searchParams.has('error') && (searchParams.has('error_code') || searchParams.has('error_description'));
  const hasHashAuthError = hashParams.has('error') && (hashParams.has('error_code') || hashParams.has('error_description'));
  const hasCallbackPayload =
    searchParams.has('token_hash') ||
    (!isHashRecovery && (
      searchParams.has('code') ||
      hashParams.has('access_token') ||
      hasSearchAuthError ||
      hasHashAuthError
    ));
  if (hasCallbackPayload) {
    window.location.replace('/auth/callback' + window.location.search + window.location.hash);
  }
}

// Create a single supabase client for interacting with your database
export const supabase = createClient(supabaseUrl || 'https://placeholder.supabase.co', supabaseAnonKey || 'placeholder', {
  auth: {
    persistSession: true,
    autoRefreshToken: true,
    detectSessionInUrl: true,
  }
});

// A Supabase project can send a valid recovery callback to its default Site URL.
// Once the SDK has verified the callback, open password setup on this same site.
if (typeof window !== 'undefined' && window.location.pathname !== '/account/setup' &&
    new URLSearchParams(window.location.hash.slice(1)).get('type') === 'recovery') {
  supabase.auth.onAuthStateChange(event => {
    if (event === 'PASSWORD_RECOVERY') window.location.replace('/account/setup');
  });
}
