// Worker entry for Cloudflare Workers. Wraps the OpenNext handler so the
// Netlify-only pieces (OAuth functions, locale redirect) keep working and
// unknown paths return a real 404.
import auth from '../netlify/functions/auth.mjs';
import callback from '../netlify/functions/callback.mjs';
import openNext from './.open-next/worker.js';
import knownRoutes from './.open-next/known-routes.json';
import { route } from './worker-routes.mjs';

const notFound = async (
  request: Request,
  env: unknown,
  ctx: ExecutionContext,
): Promise<Response> => {
  const url = new URL(request.url);
  url.pathname = '/404/';
  url.search = '';
  const page = await openNext.fetch(
    new Request(url, { headers: request.headers }),
    env,
    ctx,
  );
  return new Response(page.body, {
    status: 404,
    headers: page.headers,
  });
};

export default {
  async fetch(
    request: Request,
    env: unknown,
    ctx: ExecutionContext,
  ): Promise<Response> {
    const result = await route(request, { auth, callback, knownRoutes });
    if (result.type === 'response') return result.response;
    if (result.type === 'not-found') return notFound(request, env, ctx);
    return openNext.fetch(result.request, env, ctx);
  },
} satisfies ExportedHandler;
