import { useCallback, useEffect, useRef, useState } from 'react'
import type { AuthState } from '../../shared/ipc'
import { rowsToMessages } from '../chat/model'
import { extractArtifacts, type Artifact } from './extract'

const TTL_MS = 60_000
const cache = new Map<string, { at: number; items: Artifact[] }>()

/** Test hook: the per-profile cache lives at module level. */
export const clearArtifactsCache = (): void => cache.clear()

/** Called by the app on every auth state: a sign-out drops what the previous sign-in loaded. */
export function noteAuthState(auth: AuthState): void {
  if (auth === 'signed-out') cache.clear()
}

export interface ArtifactsState {
  /** The artifacts of the profile's recent sessions; null while loading (or when it failed). */
  items: Artifact[] | null
  failed: boolean
}

/** What the bots' recent sessions produced, newest first (cached per profile for 60 s); each artifact carries its bot. */
export function useArtifacts(profiles: string[]): ArtifactsState & { /** Reads them again, also those in the cache. */ reload(): void } {
  const key = profiles.join('\n')
  const [state, setState] = useState<{ key: string; items: Artifact[] | null; failed: boolean } | null>(null)
  const gen = useRef(0)
  const [again, setAgain] = useState(0)

  useEffect(() => {
    const g = ++gen.current
    const names = key ? key.split('\n') : []
    const finish = (items: Artifact[] | null, failed: boolean) => {
      if (g === gen.current) setState({ key, items, failed })
    }
    const merge = (lists: Artifact[][]) => lists.flat().sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))
    const cached = names.map((n) => cache.get(n)).filter((h): h is { at: number; items: Artifact[] } => !!h && Date.now() - h.at < TTL_MS)
    if (names.length > 0 && cached.length === names.length) {
      finish(merge(cached.map((h) => h.items)), false)
      return
    }
    // Read again, the old ones stay meanwhile.
    setState((s) => (s?.key === key ? s : null))
    Promise.allSettled(
      names.map(async (profile): Promise<Artifact[] | null> => {
        const hit = cache.get(profile)
        if (hit && Date.now() - hit.at < TTL_MS) return hit.items
        const sources = await window.nisso.adminRecentArtifactsSource(undefined, profile)
        if (sources === null) {
          // Fallback handlers (startup failed): unavailable, and nothing loaded earlier is trusted.
          cache.clear()
          return null
        }
        const items = sources.flatMap((s) =>
          extractArtifacts(rowsToMessages(s.rows)).map((a) => ({
            ...a,
            profile: s.session.profile || profile,
            sessionId: s.session.id,
            sessionOrigin: s.session.origin,
            sessionTitle: s.session.title ?? undefined
          }))
        )
        cache.set(profile, { at: Date.now(), items })
        return items
      })
    ).then((res) => {
      const ok = res.flatMap((r) => (r.status === 'fulfilled' && r.value ? [r.value] : []))
      if (ok.length === 0) finish(res.some((r) => r.status === 'rejected') ? [] : null, true)
      else finish(merge(ok), false)
    })
  }, [key, again])

  const reload = useCallback(() => {
    for (const n of key.split('\n')) cache.delete(n)
    setAgain((n) => n + 1)
  }, [key])

  const cur = state?.key === key ? state : null
  return { items: cur?.items ?? null, failed: cur?.failed ?? false, reload }
}
