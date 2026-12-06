import { NextResponse } from 'next/server';
import { discoverWorkingOAuthProviders } from '../../../../lib/authProviders.mjs';

export const dynamic = 'force-dynamic';

export async function GET(request) {
  let origin = 'https://gorgona-one.com';
  try {
    origin = new URL(request.url).origin;
  } catch {
    // keep canonical production origin fallback
  }

  const result = await discoverWorkingOAuthProviders(process.env, fetch, { origin });
  return NextResponse.json(
    {
      providers: result.providers,
      magicLink: result.magicLink
    },
    {
      headers: {
        'Cache-Control': 'public, max-age=60, s-maxage=300'
      }
    }
  );
}
