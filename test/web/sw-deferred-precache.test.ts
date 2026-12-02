import { readFileSync } from 'node:fs';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  collectShellFiles,
  DEFERRED_REVISION,
  isConstrainedConnection,
  markDeferredEntries,
  runBatched,
  splitPrecacheManifest,
  WARM_DEFERRED_CACHE_MESSAGE,
} from '@/sw-deferred-precache';
import { requestDeferredCacheWarmup, resetCacheWarmupForTests, scheduleDeferredCacheWarmup } from '@/lib/cache-warmup';

/**
 * The service worker precaches only the first screen at install; the rest of
 * the build is warmed later, when the app asks. See `web/src/sw-deferred-precache.ts`.
 */

const SW_SOURCE = readFileSync(new URL('../../web/src/sw.ts', import.meta.url), 'utf8');
const SIGN_IN_SOURCE = readFileSync(new URL('../../web/src/features/auth/sign-in-page.tsx', import.meta.url), 'utf8');
const LAYOUT_SOURCE = readFileSync(new URL('../../web/src/components/layout/stealth-layout.tsx', import.meta.url), 'utf8');

describe('deferred precache: build-time split', () => {
  const chunk = (fileName: string, extra: Record<string, unknown> = {}) => ({ type: 'chunk' as const, fileName, ...extra });
  const bundle = {
    'index.html': { type: 'asset' as const, fileName: 'index.html' },
    'assets/index-A.js': chunk('assets/index-A.js', {
      isEntry: true,
      imports: ['assets/react-vendor-B.js'],
      viteMetadata: { importedCss: new Set(['assets/index-C.css']) },
    }),
    'assets/react-vendor-B.js': chunk('assets/react-vendor-B.js'),
    'assets/sign-in-page-D.js': chunk('assets/sign-in-page-D.js', {
      facadeModuleId: '/x/web/src/features/auth/sign-in-page.tsx',
      imports: ['assets/crypto-E.js', 'assets/react-vendor-B.js'],
    }),
    'assets/crypto-E.js': chunk('assets/crypto-E.js'),
    'assets/dashboard-page-F.js': chunk('assets/dashboard-page-F.js', {
      facadeModuleId: '/x/web/src/features/dashboard/dashboard-page.tsx',
      imports: ['assets/three-G.js'],
    }),
    'assets/three-G.js': chunk('assets/three-G.js'),
  };

  it('keeps the entry, its static imports and CSS, and the sign-in route chunks in the shell', () => {
    const shell = collectShellFiles(bundle, (id) => id.endsWith('/features/auth/sign-in-page.tsx'));
    expect([...shell].sort()).toEqual([
      'assets/crypto-E.js',
      'assets/index-A.js',
      'assets/index-C.css',
      'assets/react-vendor-B.js',
      'assets/sign-in-page-D.js',
    ]);
  });

  it('marks only non-shell assets/ files deferred; public files always stay in the shell', () => {
    const shell = new Set(['assets/index-A.js']);
    const marked = markDeferredEntries(
      [
        { url: 'index.html', revision: 'abc' },
        { url: 'boot-guard.js', revision: 'def' },
        { url: 'icons/icon-192x192.png', revision: '1' },
        { url: 'assets/index-A.js', revision: null },
        { url: 'assets/dashboard-page-F.js', revision: null },
      ],
      shell,
    );
    expect(marked.map((e) => [e.url, e.revision])).toEqual([
      ['index.html', 'abc'],
      ['boot-guard.js', 'def'],
      ['icons/icon-192x192.png', '1'],
      ['assets/index-A.js', null],
      ['assets/dashboard-page-F.js', DEFERRED_REVISION],
    ]);
  });

  it('marks nothing when the chunk graph was not seen (never a worker without its shell)', () => {
    const entries = [{ url: 'assets/x.js', revision: null }];
    expect(markDeferredEntries(entries, new Set())).toEqual(entries);
  });

  it('splits the injected manifest: shell to precache(), deferred to a URL list', () => {
    const { shell, deferred } = splitPrecacheManifest([
      { url: 'index.html', revision: 'abc' },
      { url: 'assets/index-A.js', revision: null },
      { url: 'assets/dashboard-page-F.js', revision: DEFERRED_REVISION },
      'legacy-string-entry.js',
    ]);
    expect(shell).toEqual([{ url: 'index.html', revision: 'abc' }, { url: 'assets/index-A.js', revision: null }, 'legacy-string-entry.js']);
    expect(deferred).toEqual(['assets/dashboard-page-F.js']);
  });
});

describe('deferred precache: warm-up', () => {
  it('skips Save-Data and 2G-class connections only', () => {
    expect(isConstrainedConnection(undefined)).toBe(false);
    expect(isConstrainedConnection({ effectiveType: '4g' })).toBe(false);
    expect(isConstrainedConnection({ effectiveType: '3g' })).toBe(false);
    expect(isConstrainedConnection({ effectiveType: '2g' })).toBe(true);
    expect(isConstrainedConnection({ effectiveType: 'slow-2g' })).toBe(true);
    expect(isConstrainedConnection({ saveData: true, effectiveType: '4g' })).toBe(true);
  });

  it('runs at most N at a time, visits every item once, and stops handing out work on demand', async () => {
    let active = 0;
    let peak = 0;
    const seen: number[] = [];
    await runBatched(
      Array.from({ length: 20 }, (_, i) => i),
      4,
      async (i) => {
        active += 1;
        peak = Math.max(peak, active);
        await new Promise((r) => setTimeout(r, 1));
        seen.push(i);
        active -= 1;
      },
    );
    expect(peak).toBe(4);
    expect(seen.sort((a, b) => a - b)).toEqual(Array.from({ length: 20 }, (_, i) => i));

    let done = 0;
    await runBatched(
      Array.from({ length: 50 }, (_, i) => i),
      4,
      async () => {
        done += 1;
      },
      () => done >= 6,
    );
    expect(done).toBeLessThan(10);
  });

  it('the worker precaches only the shell and serves deferred files from their own pruned cache', () => {
    expect(SW_SOURCE).toContain('precache(SHELL_MANIFEST)');
    expect(SW_SOURCE).not.toContain('precache(self.__WB_MANIFEST)');
    expect(SW_SOURCE).toContain('WARM_DEFERRED_CACHE_MESSAGE');
    expect(SW_SOURCE).toContain("'deferred-assets-'");
    expect(SW_SOURCE).toContain('await pruneDeferredCache()');
    // The deferred route sits before the generic static route.
    expect(SW_SOURCE.indexOf('registerRoute(deferredAssetsRoute)')).toBeLessThan(SW_SOURCE.indexOf('registerRoute(staticAssetsRoute)'));
    // Navigations keep their network-first cache generation.
    expect(SW_SOURCE).toContain("const NAV_CACHE = 'navigations-v2'");
  });

  it('is triggered by the sign-in page (idle timer and submit) and by the signed-in cabinet shell', () => {
    expect(SIGN_IN_SOURCE).toContain("scheduleDeferredCacheWarmup('sign-in-idle')");
    expect(SIGN_IN_SOURCE).toContain("requestDeferredCacheWarmup('sign-in-submit')");
    expect(LAYOUT_SOURCE).toContain('scheduleDeferredCacheWarmup("cabinet-mounted")');
  });
});

describe('cache-warmup (app side)', () => {
  const original = { navigator: globalThis.navigator, window: (globalThis as { window?: unknown }).window };

  function stubNavigator(connection?: Record<string, unknown>) {
    const postMessage = vi.fn();
    const sw = {
      controller: { postMessage },
      ready: Promise.resolve({ active: null }),
    };
    Object.defineProperty(globalThis, 'navigator', {
      value: { serviceWorker: sw, connection },
      configurable: true,
    });
    return postMessage;
  }

  afterEach(() => {
    Object.defineProperty(globalThis, 'navigator', { value: original.navigator, configurable: true });
    (globalThis as { window?: unknown }).window = original.window;
    resetCacheWarmupForTests();
    vi.useRealTimers();
  });

  it('posts the warm-up message once per page load', async () => {
    const postMessage = stubNavigator({ effectiveType: '4g' });
    requestDeferredCacheWarmup('sign-in-submit');
    requestDeferredCacheWarmup('sign-in-submit');
    await Promise.resolve();
    await Promise.resolve();
    expect(postMessage).toHaveBeenCalledTimes(1);
    expect(postMessage).toHaveBeenCalledWith({ type: WARM_DEFERRED_CACHE_MESSAGE, reason: 'sign-in-submit' });
  });

  it('never posts on Save-Data or 2G', async () => {
    const postMessage = stubNavigator({ saveData: true });
    requestDeferredCacheWarmup('sign-in-submit');
    await Promise.resolve();
    expect(postMessage).not.toHaveBeenCalled();
    resetCacheWarmupForTests();
    const second = stubNavigator({ effectiveType: '2g' });
    requestDeferredCacheWarmup('sign-in-submit');
    await Promise.resolve();
    expect(second).not.toHaveBeenCalled();
  });

  it('the idle trigger waits ~5 s and then an idle callback; submit first wins and it is not sent twice', async () => {
    vi.useFakeTimers();
    const postMessage = stubNavigator({ effectiveType: '4g' });
    const idle: Array<() => void> = [];
    (globalThis as { window?: unknown }).window = { requestIdleCallback: (cb: () => void) => idle.push(cb) };

    scheduleDeferredCacheWarmup('sign-in-idle');
    vi.advanceTimersByTime(4900);
    expect(idle).toHaveLength(0);
    vi.advanceTimersByTime(200);
    expect(idle).toHaveLength(1);
    idle[0]();
    await Promise.resolve();
    await Promise.resolve();
    expect(postMessage).toHaveBeenCalledWith({ type: WARM_DEFERRED_CACHE_MESSAGE, reason: 'sign-in-idle' });

    resetCacheWarmupForTests();
    const again = stubNavigator({ effectiveType: '4g' });
    scheduleDeferredCacheWarmup('sign-in-idle');
    requestDeferredCacheWarmup('sign-in-submit');
    vi.advanceTimersByTime(6000);
    for (const cb of idle.splice(0)) cb();
    await Promise.resolve();
    await Promise.resolve();
    expect(again).toHaveBeenCalledTimes(1);
    expect(again).toHaveBeenCalledWith({ type: WARM_DEFERRED_CACHE_MESSAGE, reason: 'sign-in-submit' });
  });
});
