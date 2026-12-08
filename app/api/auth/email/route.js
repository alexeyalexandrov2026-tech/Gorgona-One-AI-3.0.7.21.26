import { authEmailHandlers } from '../../../../lib/server/authEmailHandler.mjs';

export const dynamic = 'force-dynamic';

export async function POST(request) {
  return authEmailHandlers(process.env).send(request);
}
