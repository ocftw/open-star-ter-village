import { readFile, writeFile } from 'node:fs/promises';
import { defaultLocale } from '../src/lib/i18n.ts';

// Next records i18n pages under locale-prefixed keys, including the default
// locale (`/zh-Hant/cards`). The default locale is also served unprefixed, so
// add those aliases (`/cards`, `/`).
export const routesFromManifest = (manifest) => {
  const routes = new Set();
  for (const key of Object.keys(manifest.routes ?? {})) {
    const route = key.length > 1 ? key.replace(/\/+$/, '') : key;
    routes.add(route);
    const prefix = `/${defaultLocale}`;
    if (route === prefix) routes.add('/');
    else if (route.startsWith(`${prefix}/`))
      routes.add(route.slice(prefix.length));
  }
  return [...routes];
};

if (import.meta.main) {
  const manifest = JSON.parse(
    await readFile('.next/prerender-manifest.json', 'utf8'),
  );
  const routes = [...new Set([...routesFromManifest(manifest), '/404'])];
  await writeFile('.open-next/known-routes.json', JSON.stringify(routes));
}
