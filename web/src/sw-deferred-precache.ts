/**
 * Deferred precache: which build files the service worker caches at install,
 * and which it leaves for a later, low-priority warm-up.
 *
 * Until this split the worker precached the whole build at install — some 360
 * files, ~2.4 MB — on the visitor's first page load, competing with the very
 * chunks the sign-in page needed on a slow phone. Now the install caches only
 * the SHELL (index.html, the classic boot scripts, icons, the entry chunk with
 * its static imports and CSS, and the `/` and `/sign-in` route chunks), and the
 * rest of the cabinet is fetched later, when the app posts
 * `{ type: WARM_DEFERRED_CACHE_MESSAGE }` (see `lib/cache-warmup.ts` for when).
 *
 * The split is decided at BUILD time (`vite.config.ts`, from the Rollup chunk
 * graph) and carried to the worker inside the one manifest Workbox injects:
 * a deferred entry has its `revision` set to `DEFERRED_REVISION`. Nothing ever
 * hands such an entry to Workbox's precache — `splitPrecacheManifest` takes them
 * out first — so the marker never becomes a cache key.
 *
 * Side-effect free on purpose: imported by `sw.ts`, by `vite.config.ts` and by
 * the tests, none of which can share a browser runtime.
 */

export const DEFERRED_REVISION = 'reiwa-deferred'
export const WARM_DEFERRED_CACHE_MESSAGE = 'WARM_DEFERRED_CACHE'
/** How many deferred files are fetched at once. */
export const WARM_CONCURRENCY = 4

export interface PrecacheEntryLike {
  url: string
  revision?: string | null
  integrity?: string
}

export function splitPrecacheManifest<T extends PrecacheEntryLike | string>(
  entries: readonly T[] | undefined,
): { shell: T[]; deferred: string[] } {
  const shell: T[] = []
  const deferred: string[] = []
  // Undefined only where nothing injected a manifest (unit tests that import
  // the worker module directly).
  for (const entry of entries ?? []) {
    if (typeof entry !== 'string' && entry.revision === DEFERRED_REVISION) {
      deferred.push(entry.url)
    } else {
      shell.push(entry)
    }
  }
  return { shell, deferred }
}

/**
 * Build side: mark every `assets/` file that is not in `shellFiles` as
 * deferred. An empty `shellFiles` (the chunk graph was not seen, e.g. a dev
 * build) marks nothing — the old precache-everything behaviour, never a worker
 * without its shell.
 */
export function markDeferredEntries<T extends PrecacheEntryLike>(
  entries: readonly T[],
  shellFiles: ReadonlySet<string>,
): T[] {
  if (shellFiles.size === 0) return [...entries]
  return entries.map((entry) => {
    const url = entry.url.replace(/^\//, '')
    if (!url.startsWith('assets/') || shellFiles.has(url)) return entry
    return { ...entry, revision: DEFERRED_REVISION }
  })
}

interface OutputChunkLike {
  type: 'chunk' | 'asset'
  fileName: string
  isEntry?: boolean
  facadeModuleId?: string | null
  imports?: readonly string[]
  viteMetadata?: { importedCss?: ReadonlySet<string> }
}

/**
 * The files the first screen cannot start without: every entry chunk, the
 * chunks whose module matches `routeModule` (the sign-in route pages), and,
 * transitively, their static imports and the CSS Vite attached to each.
 */
export function collectShellFiles(
  bundle: Record<string, OutputChunkLike>,
  routeModule: (moduleId: string) => boolean,
): Set<string> {
  const out = new Set<string>()
  const queue: string[] = []
  for (const item of Object.values(bundle)) {
    if (item.type !== 'chunk') continue
    if (item.isEntry || (item.facadeModuleId && routeModule(item.facadeModuleId))) queue.push(item.fileName)
  }
  while (queue.length > 0) {
    const fileName = queue.pop() as string
    if (out.has(fileName)) continue
    out.add(fileName)
    const chunk = bundle[fileName]
    if (!chunk || chunk.type !== 'chunk') continue
    for (const css of chunk.viteMetadata?.importedCss ?? []) out.add(css)
    for (const dep of chunk.imports ?? []) queue.push(dep)
  }
  return out
}

interface ConnectionLike {
  saveData?: boolean
  effectiveType?: string
}

/** Save-Data on, or a 2G-class link: no warm-up at all. */
export function isConstrainedConnection(connection: ConnectionLike | undefined | null): boolean {
  if (!connection) return false
  if (connection.saveData === true) return true
  return connection.effectiveType === '2g' || connection.effectiveType === 'slow-2g'
}

/**
 * Run `worker` over `items`, at most `concurrency` at a time, and stop handing
 * out new items once `shouldStop()` says so (offline, too many failures).
 */
export async function runBatched<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<void>,
  shouldStop: () => boolean = () => false,
): Promise<void> {
  let next = 0
  const lanes = Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, async () => {
    while (next < items.length && !shouldStop()) {
      const item = items[next]
      next += 1
      await worker(item)
    }
  })
  await Promise.all(lanes)
}
