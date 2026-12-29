// Worker entry for Cloudflare Workers. Wraps the OpenNext handler so the
// Netlify-only pieces (OAuth functions, locale redirect) keep working and
// unknown paths return a real 404.
import auth from '../netlify/functions/auth.mjs';
import callback from '../netlify/functions/callback.mjs';
import openNext from './.open-next/worker.js';
import knownRoutes from './.open-next/known-routes.json';
import { route } from './worker-routes.mjs';

export default {
  async fetch(
    request: Request,
    env: unknown,
    ctx: ExecutionContext,
  ): Promise<Response> {
    const result = await route(request, { auth, callback, knownRoutes });
    if (result.type === 'response') return result.response;
    const page = await openNext.fetch(result.request, env, ctx);
    if (result.type === 'next') return page;

    // The prerendered page itself has a year-long shared cache lifetime.
    const headers = new Headers(page.headers);
    headers.set('Cache-Control', 'private, no-store');
    return new Response(page.body, { status: 404, headers });
  },
} satisfies ExportedHandler;
