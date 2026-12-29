import type { NextRequest } from 'next/server';
import { memberEntry, type SignInError } from '@/lib/memberCallback';
import { currentMember, handlers, memberErrorType } from '@/server/members/auth';
import { MemberDatabaseWakingError, memberFeaturesEnabled } from '@/server/members/database';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * A provider callback is a full page load, so it must end on a page. The
 * relative Location keeps the public origin behind a proxy; /sign-in reads the
 * return path from its own cookie.
 */
function backToSignIn(error: SignInError): Response {
  return new Response(null, { status: 303, headers: { Location: memberEntry('/sign-in', '/lobby', error) } });
}

async function handle(request: NextRequest): Promise<Response> {
  if (!memberFeaturesEnabled() || !process.env.AUTH_SECRET) return new Response(null, { status: 503 });
  const isCallback = request.nextUrl.pathname.startsWith('/api/auth/callback/');
  try {
    // Auth.js otherwise links a new OAuth account to the currently signed-in user.
    if (isCallback && await currentMember()) {
      console.warn('Member sign-in callback refused', { type: 'AlreadySignedIn' });
      return backToSignIn('signed-in');
    }
    return await (request.method === 'GET' ? handlers.GET(request) : handlers.POST(request));
  } catch (error) {
    console.error('Member authentication request failed', { type: memberErrorType(error) });
    if (isCallback) return backToSignIn(error instanceof MemberDatabaseWakingError ? 'waking' : 'retry');
    return new Response(null, { status: 503 });
  }
}

export { handle as GET, handle as POST };
