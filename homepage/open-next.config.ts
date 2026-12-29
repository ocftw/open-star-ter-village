import { defineCloudflareConfig } from '@opennextjs/cloudflare';
import staticAssetsIncrementalCache from '@opennextjs/cloudflare/overrides/incremental-cache/static-assets-incremental-cache';

// No ISR or revalidation: prerendered pages are served from static assets.
const config = defineCloudflareConfig({
  incrementalCache: staticAssetsIncrementalCache,
  enableCacheInterception: true,
});

// Generate the Worker route list even when running OpenNext directly.
config.buildCommand = 'pnpm build && node scripts/cf-routes.mjs';
export default config;
