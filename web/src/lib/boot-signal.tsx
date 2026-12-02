import { useEffect } from 'react'

/**
 * The cabinet's half of the boot guard (`web/public/boot-guard.js`).
 *
 * The guard is a classic script that runs before this bundle. It reports a
 * boot that never completes and, after fifteen seconds (from navigation start) without the signal below,
 * covers the white screen with a plain-HTML retry card. It watches two window
 * globals, both written here:
 *
 *   - `__reiwaBootStage`: `entry` (every module of the entry graph evaluated
 *     and `main.tsx` is running), `render` (about to call `createRoot().render`),
 *     `mounted` (first commit done). The stage rides along in every report, so
 *     "the bundle never evaluated" and "it evaluated and then threw" read
 *     differently in the server log.
 *   - `__reiwaBooted`: true once the first commit has run. If the card is
 *     already up the guard takes it down and reports `boot.late`.
 *
 * Both are plain property writes that never throw: this runs on the boot path
 * of every visitor and must not become the thing that breaks it.
 */
type BootWindow = Window & {
  __reiwaBootStage?: string
  __reiwaBooted?: boolean
  __reiwaBootTimes?: Record<string, number>
}

export function markBootStage(stage: 'entry' | 'render' | 'mounted'): void {
  try {
    if (typeof window === 'undefined') return
    const w = window as BootWindow
    w.__reiwaBootStage = stage
    // When each stage was reached (ms since navigation start), for the guard's
    // `boot.slow` report.
    const times = w.__reiwaBootTimes ?? (w.__reiwaBootTimes = {})
    if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
      times[stage] = Math.round(performance.now())
    }
  } catch {
    // a frozen window object is not a reason to stop booting
  }
}

/**
 * Rendered outside every provider and error boundary, so a crash INSIDE them
 * (an uncaught render error unmounts the whole root and this effect never
 * runs) leaves the flag unset — which is exactly the case the guard exists for.
 * A crash an error boundary catches still counts as booted: the visitor sees
 * the boundary's own screen, not a white page.
 */
export function BootSignal(): null {
  useEffect(() => {
    markBootStage('mounted')
    try {
      ;(window as BootWindow).__reiwaBooted = true
    } catch {
      // see markBootStage
    }
  }, [])
  return null
}
