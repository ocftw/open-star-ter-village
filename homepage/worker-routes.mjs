import localeRedirect, {
  config as localeRedirectConfig,
} from '../netlify/edge-functions/locale-redirect.mjs';
import { locales } from './src/lib/i18n.ts';

export const AUTH_PATH = '/.netlify/functions/auth';
export const CALLBACK_PATH = '/.netlify/functions/callback';

// Same rules as the Netlify edge function's `config.excludedPath`, which
// Netlify evaluates before invoking the function. Workers has no such layer,
// so the Worker applies them itself (a drift test compares both).
export const isExcludedFromLocaleRedirect = (pathname) =>
  pathname === '/' ||
  pathname === '/admin' ||
  pathname.startsWith('/admin/') ||
  pathname.startsWith('/_next/') ||
  pathname.startsWith('/.netlify/') ||
  locales.some(
    (locale) => pathname === `/${locale}` || pathname.startsWith(`/${locale}/`),
  );

export const excludedPathGlobs = localeRedirectConfig.excludedPath;

const canonicalizeLocale = (url) => {
  const parts = url.pathname.split('/');
  const prefix = parts[1].toLowerCase();
  const locale = locales.find(
    (candidate) => candidate.toLowerCase() === prefix,
  );
  if (locale) {
    parts[1] = locale;
    url.pathname = parts.join('/');
  }
  return locale;
};

/** Paths that are neither static files nor prerendered pages get a real 404. */
export const isKnownRoute = (pathname, knownRoutes) => {
  if (pathname.startsWith('/_next/') || pathname.startsWith('/.netlify/')) {
    return true;
  }
  const key = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname;
  return knownRoutes.includes(key);
};

/**
 * Decide what to do with a request before it reaches OpenNext.
 * Returns `{ type: 'response', response }`, `{ type: 'not-found', request }`
 * or `{ type: 'next', request }`.
 */
export const route = async (request, { auth, callback, knownRoutes }) => {
  const url = new URL(request.url);
  const { pathname } = url;

  if (pathname === AUTH_PATH) {
    return { type: 'response', response: await auth(request) };
  }
  if (pathname === CALLBACK_PATH) {
    return { type: 'response', response: await callback(request) };
  }

  if (!isExcludedFromLocaleRedirect(pathname)) {
    const redirect = await localeRedirect(request);
    if (redirect) return { type: 'response', response: redirect };
  }

  // OpenNext also looks up prerendered pages by their canonical locale.
  const locale = canonicalizeLocale(url);
  if (!isKnownRoute(url.pathname, knownRoutes)) {
    url.pathname = locale ? `/${locale}/404/` : '/404/';
    url.search = '';
    return {
      type: 'not-found',
      request: new Request(url, { headers: request.headers }),
    };
  }
  return {
    type: 'next',
    request: url.pathname === pathname ? request : new Request(url, request),
  };
};
