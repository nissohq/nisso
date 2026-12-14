import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { CuaStatus, ScreenHoldInfo, WorkPlace } from '../../../../shared/screen'
import { notifyPlaceChanged } from '../placeEvents'
import { translateLive } from '../../../../shared/i18n/errors'
import { errorText } from '../../../ui/errorText'

/** "Where it works" of one bot. A failed write puts the old value back and says so (`error`). */
export function usePlace(profile: string): { place: WorkPlace | null; error: string | null; set: (p: WorkPlace) => Promise<void>; clearError: () => void } {
  const [place, setPlace] = useState<WorkPlace | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    let live = true
    setPlace(null)
    window.nisso
      .screenGetPlace(profile)
      .then((p) => live && setPlace(p))
      .catch(() => live && setError(translateLive('screen.placeUnreadable')))
    return () => {
      live = false
    }
  }, [profile])
  const set = useCallback(
    async (next: WorkPlace) => {
      const before = place
      setPlace(next)
      setError(null)
      try {
        setPlace(await window.nisso.screenSetPlace(profile, next))
        notifyPlaceChanged(profile)
      } catch (e) {
        setPlace(before)
        window.nisso.screenGetPlace(profile).then(setPlace, () => {})
        setError(errorText(e) || translateLive('screen.setFailed'))
      }
    },
    [place, profile]
  )
  return { place, error, set, clearError: () => setError(null) }
}

/** macOS permissions (accessibility, screen recording); re-read on demand and whenever the window regains focus (back from System Settings). */
export function useCuaStatus(active: boolean): { status: CuaStatus | null; checking: boolean; recheck: () => void } {
  const [status, setStatus] = useState<CuaStatus | null>(null)
  const [checking, setChecking] = useState(false)
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])
  const recheck = useCallback(() => {
    setChecking(true)
    window.nisso
      .screenStatus()
      .then((s) => alive.current && setStatus(s))
      .catch(() => {})
      .finally(() => alive.current && setChecking(false))
  }, [])
  useEffect(() => {
    if (!active) return
    recheck()
    const onFocus = () => recheck()
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [active, recheck])
  return { status, checking, recheck }
}

// Take over lives in main (it refuses the profile's computer_use approvals and ends by itself after 5 min idle or 2 min
// after the window closed); every window follows main's pushed state.
let holds: Record<string, ScreenHoldInfo> = {}
let started = false
const listeners = new Set<() => void>()
const emit = () => listeners.forEach((l) => l())
const apply = (next: Record<string, ScreenHoldInfo>) => {
  holds = next && typeof next === 'object' ? next : {}
  emit()
}
const subscribe = (cb: () => void) => {
  if (!started) {
    started = true
    const api = window.nisso
    api.screenHoldState?.().then(apply, () => {})
    api.onScreenHoldChanged?.(apply)
  }
  listeners.add(cb)
  return () => void listeners.delete(cb)
}

/** The Screen hold of one bot (undefined: the bot works). */
export function useScreenHold(profile: string): ScreenHoldInfo | undefined {
  return useSyncExternalStore(subscribe, () => holds[profile])
}

/** Take over / Hand back of one bot. */
export function useHold(profile: string): { held: boolean; info: ScreenHoldInfo | undefined; setHeld: (on: boolean) => Promise<void> } {
  const info = useScreenHold(profile)
  const setHeld = useCallback(
    async (next: boolean) => {
      await window.nisso.screenHold(profile, next)
      // Until main's push arrives (and where there is none, as in tests).
      const copy = { ...holds }
      if (next) copy[profile] = holds[profile] ?? { endsAt: Date.now() + 300_000, refused: 0 }
      else delete copy[profile]
      apply(copy)
    },
    [profile]
  )
  return { held: !!info, info, setHeld }
}

/** Test hook: forget every hold (module state). */
export function resetHoldState(): void {
  holds = {}
  started = false
  emit()
}
