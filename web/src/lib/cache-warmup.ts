import { isConstrainedConnection, WARM_DEFERRED_CACHE_MESSAGE } from '@/sw-deferred-precache'

/**
 * When the service worker may download the rest of the cabinet.
 *
 * The worker's install caches only the shell the sign-in page needs
 * (`sw-deferred-precache.ts`); everything else waits for this message. It is
 * sent at the FIRST of:
 *
 *   1. ~5 s after the sign-in page has rendered, at the next idle moment —
 *      the visitor is typing (or the browser is filling in) the credentials;
 *   2. the sign-in form's submit;
 *   3. ~5 s after the cabinet shell mounted for a visitor who is already
 *      signed in, at the next idle moment.
 *
 * Once per page load. Never on Save-Data or a 2G-class connection. The worker
 * fetches at low priority, a few files at a time, and skips what it already
 * has, so a repeat message is cheap anyway.
 */

const DEFAULT_DELAY_MS = 5000

let requested = false
let scheduled = false

type NavigatorWithConnection = Navigator & {
  connection?: { saveData?: boolean; effectiveType?: string }
}

function constrained(): boolean {
  try {
    return isConstrainedConnection((navigator as NavigatorWithConnection).connection)
  } catch {
    return false
  }
}

/** Ask the worker to warm its deferred cache now (once per page load). */
export function requestDeferredCacheWarmup(reason: string): void {
  try {
    if (requested) return
    if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return
    if (constrained()) return
    requested = true
    navigator.serviceWorker.ready
      .then((registration) => {
        const target = navigator.serviceWorker.controller ?? registration.active
        if (!target) {
          requested = false
          return
        }
        target.postMessage({ type: WARM_DEFERRED_CACHE_MESSAGE, reason })
      })
      .catch(() => {
        requested = false
      })
  } catch {
    // a warm-up is an optimisation; it must never break the page
  }
}

/** The same, `delayMs` from now and then at the next idle moment. */
export function scheduleDeferredCacheWarmup(reason: string, delayMs: number = DEFAULT_DELAY_MS): void {
  if (requested || scheduled) return
  scheduled = true
  setTimeout(() => {
    const run = () => requestDeferredCacheWarmup(reason)
    if (typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function') {
      window.requestIdleCallback(run, { timeout: 2000 })
    } else {
      setTimeout(run, 0)
    }
  }, delayMs)
}

/** Test seam. */
export function resetCacheWarmupForTests(): void {
  requested = false
  scheduled = false
}
