"use client";

import { useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { supabase } from '../../../lib/supabase';
import { getSession } from '../../../lib/auth';
import { completeAuthCallback } from '../../../lib/authCallback.mjs';
import { AUTH_MESSAGES, authErrorSource } from '../../../lib/authMessages';
import { useAuth } from '../../components/AuthProvider';
import { useLocale } from '../../components/LocaleProvider';
import { useSavedText } from '../../components/LocalizedText';
import { getSocialAuthCopy } from '../../../lib/socialAuthCopy.mjs';

export default function AuthCallbackPage() {
  const router = useRouter();
  const auth = useAuth();
  const locale = useLocale();
  const msg = useSavedText();
  const copy = getSocialAuthCopy(locale);
  const [errorText, setErrorText] = useState('');

  const copyRef = useRef(copy);
  copyRef.current = copy;
  const msgRef = useRef(msg);
  msgRef.current = msg;
  const authRef = useRef(auth);
  authRef.current = auth;
  const routerRef = useRef(router);
  routerRef.current = router;
  const callbackPromiseRef = useRef(null);

  useEffect(() => {
    let active = true;
    if (!callbackPromiseRef.current) {
      callbackPromiseRef.current = completeAuthCallback({
        client: supabase,
        readSession: getSession,
        url: window.location.href
      });
    }

    callbackPromiseRef.current
      .then(async (result) => {
        if (!active) return;
        if (!result.ok) {
          const mapped = authErrorSource(result.error);
          setErrorText(mapped !== AUTH_MESSAGES.failed ? msgRef.current(mapped) : copyRef.current.callbackError);
          return;
        }
        try {
          window.history.replaceState(null, '', '/auth/callback');
        } catch {
          // ignore history errors in restricted WebViews
        }
        await Promise.race([
          Promise.resolve(authRef.current?.refresh?.()).catch(() => {}),
          new Promise((resolve) => setTimeout(resolve, 1500))
        ]);
        if (!active) return;
        routerRef.current.replace(result.redirectTo);
      })
      .catch(() => {
        if (active) setErrorText(copyRef.current.callbackError);
      });

    return () => {
      active = false;
    };
  }, []);

  return (
    <main className="flex flex-1 items-center justify-center py-20">
      <div className="w-full max-w-md rounded-3xl border border-white/10 bg-white/5 p-8 text-center shadow-premium backdrop-blur-md">
        {errorText ? (
          <div className="grid gap-4">
            <p role="alert" className="text-sm text-red-300">{errorText}</p>
            <Link href="/login" className="inline-flex justify-center rounded-full bg-brand-gold px-5 py-2.5 text-sm font-medium text-black">
              {copy.backToLogin}
            </Link>
          </div>
        ) : (
          <p role="status" className="text-sm text-zinc-300">{copy.callbackLoading}</p>
        )}
      </div>
    </main>
  );
}
