import { expect, type Page, type Request } from '@playwright/test';

export const publicRoutes = [
  {
    name: 'zh-home',
    path: '/',
    text: '開源星手村',
    status: 200,
    locale: 'zh-Hant',
  },
  {
    name: 'zh-cards',
    path: '/cards/',
    text: '卡片介紹',
    status: 200,
    locale: 'zh-Hant',
  },
  {
    name: 'zh-resource',
    path: '/resource/',
    text: '資源分享',
    status: 200,
    locale: 'zh-Hant',
  },
  {
    name: 'zh-not-found',
    path: '/missing-page/',
    text: 'NOT FOUND',
    status: 404,
    locale: 'zh-Hant',
  },
  {
    name: 'en-home',
    path: '/en/',
    text: 'Open StarTer Village',
    status: 200,
    locale: 'en',
  },
  {
    name: 'en-cards',
    path: '/en/cards/',
    text: 'Talent, Event & Project Cards',
    status: 200,
    locale: 'en',
  },
  {
    name: 'en-resource',
    path: '/en/resource/',
    text: 'Resource Sharing',
    status: 200,
    locale: 'en',
  },
  {
    name: 'en-not-found',
    path: '/en/missing-page/',
    text: 'NOT FOUND',
    status: 404,
    locale: 'en',
  },
];

const imageRequests = new WeakMap<
  Page,
  { pending: Set<Request>; failures: Map<string, string> }
>();

const imageSource = (request: Request): string => {
  const original = request.redirectedFrom();
  return original ? imageSource(original) : request.url();
};

export const installDeterministicRendering = async (page: Page) => {
  const pending = new Set<Request>();
  const failures = new Map<string, string>();
  imageRequests.set(page, { pending, failures });

  page.on('request', (request) => {
    if (
      request.resourceType() === 'image' &&
      !request.url().startsWith('https://www.googletagmanager.com/')
    ) {
      pending.add(request);
    }
  });
  page.on('response', (response) => {
    if (!pending.has(response.request())) return;
    const src = imageSource(response.request());
    if (response.status() >= 400) {
      failures.set(src, `HTTP ${response.status()}`);
    } else if (response.ok() && failures.get(src) === 'net::ERR_ABORTED') {
      // Chromium can cancel and restart a request. Preserve other failures
      // even if the separate background decode probe succeeds.
      failures.delete(src);
    }
  });
  page.on('requestfinished', (request) => pending.delete(request));
  page.on('requestfailed', (request) => {
    if (!pending.delete(request)) return;
    const src = imageSource(request);
    const reason = request.failure()?.errorText ?? 'request failed';
    if (reason !== 'net::ERR_ABORTED' || !failures.has(src)) {
      failures.set(src, reason);
    }
  });

  await page.route('https://www.googletagmanager.com/**', (route) =>
    route.abort(),
  );
};

export const waitForStablePage = async (page: Page) => {
  const requests = imageRequests.get(page);
  try {
    await page.waitForLoadState('load', { timeout: 15_000 });
  } catch (error) {
    const pending = await page.evaluate(() =>
      [...document.images]
        .filter(
          (image) =>
            !image.complete &&
            image.checkVisibility({ visibilityProperty: true }),
        )
        .map((image) => image.currentSrc || image.src),
    );
    const urls = new Set(pending);
    for (const request of requests?.pending ?? []) urls.add(request.url());
    throw new Error(
      `Page load failed. Pending images: ${[...urls].join(', ')}. ${error}`,
    );
  }
  // Next's Pages Router mounts this portal in a client-side effect after hydration.
  await page
    .locator('next-route-announcer')
    .waitFor({ state: 'attached', timeout: 15_000 });
  await page.addStyleTag({
    content: `
      *, *::before, *::after {
        animation-delay: 0s !important;
        animation-duration: 0s !important;
        caret-color: transparent !important;
        transition: none !important;
      }
    `,
  });
  const { visibleSources, broken } = await page.evaluate(async () => {
    await document.fonts.ready;

    const nextFrame = () => new Promise(requestAnimationFrame);
    try {
      const height = document.documentElement.scrollHeight;
      for (let top = 0; top < height; top += window.innerHeight) {
        window.scrollTo({ top, behavior: 'instant' });
        await nextFrame();
      }

      const backgrounds = new Map<string, HTMLImageElement>();
      const decoded = new Map<HTMLImageElement, string>();
      const decodeErrors = new Map<HTMLImageElement, unknown>();
      const deadline = performance.now() + 10_000;

      // Re-scan after each batch so new nodes and changed sources are checked too.
      while (true) {
        await nextFrame();
        const images = new Set<HTMLImageElement>();
        for (const element of document.querySelectorAll('*')) {
          if (!element.checkVisibility({ visibilityProperty: true })) continue;

          if (element instanceof HTMLImageElement) {
            if (!element.complete && element.loading === 'lazy') {
              element.loading = 'eager';
            }
            images.add(element);
          }

          const { backgroundImage } = getComputedStyle(element);
          for (const [, url] of backgroundImage.matchAll(/url\("([^"]+)"\)/g)) {
            let image = backgrounds.get(url);
            if (!image) {
              image = new Image();
              image.src = url;
              backgrounds.set(url, image);
            }
            images.add(image);
          }
        }

        const pending = [...images].filter(
          (image) =>
            !image.complete ||
            decoded.get(image) !== (image.currentSrc || image.src),
        );
        const failed = pending.find(
          (image) => image.complete && !image.naturalWidth,
        );
        if (failed || !pending.length) {
          return {
            visibleSources: [...images].map(
              (image) => image.currentSrc || image.src,
            ),
            broken:
              failed &&
              (failed.currentSrc || failed.src || failed.alt || 'missing src'),
          };
        }

        await Promise.all(
          pending.map(async (image) => {
            const src =
              image.currentSrc || image.src || image.alt || 'missing src';

            const timeoutError = () => {
              const action = image.complete ? 'decoding' : 'loading';
              const cause = decodeErrors.get(image);
              return new Error(
                `Timed out ${action} image ${src} after 10 seconds${cause ? `: ${cause}` : ''}`,
              );
            };
            const remaining = deadline - performance.now();
            if (remaining <= 0) throw timeoutError();
            if (!image.complete) return;

            let timer: number | undefined;
            try {
              await Promise.race([
                // Chromium can reject a loaded JPEG for several frames. Only
                // mark it decoded on success so the next scan tries again.
                image.decode().then(
                  () => decoded.set(image, src),
                  (error) => decodeErrors.set(image, error),
                ),
                new Promise<never>((_, reject) => {
                  timer = window.setTimeout(
                    () => reject(timeoutError()),
                    remaining,
                  );
                }),
              ]);
            } finally {
              window.clearTimeout(timer);
            }
          }),
        );
      }
    } finally {
      window.scrollTo({ top: 0, left: 0, behavior: 'instant' });
    }
  });

  for (const src of visibleSources) {
    const failure = requests?.failures.get(src.split('#')[0]);
    if (failure) throw new Error(`Failed to load image ${src}: ${failure}`);
  }

  if (broken) throw new Error(`Failed to load image ${broken}`);

  await expect(page.locator('body')).toBeVisible();
};
