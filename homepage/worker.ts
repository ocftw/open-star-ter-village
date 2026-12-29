// Worker entry for Cloudflare Workers. Wraps the OpenNext handler so the
// Netlify-only pieces (OAuth functions, locale redirect) keep working and
// unknown paths return a real 404.
import auth from '../netlify/functions/auth.mjs';
import callback from '../netlify/functions/callback.mjs';
import openNext from './.open-next/worker.js';
import build from './.open-next/cf-target.json';
import knownRoutes from './.open-next/known-routes.json';
import { finishResponse, route } from './worker-routes.mjs';

export default {
  async fetch(
    request: Request,
    env: unknown,
    ctx: ExecutionContext,
  ): Promise<Response> {
    const result = await route(request, { auth, callback, knownRoutes });
    const response =
      result.type === 'response'
        ? result.response
        : await openNext.fetch(result.request, env, ctx);
    return finishResponse(response, build.target, result.type === 'not-found');
  },
} satisfies ExportedHandler;
