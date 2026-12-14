import { useSyncExternalStore } from 'react'

// The pattern behind Home and the conversations: a per-machine preference kept in localStorage, like the chat font.
export const BACKGROUNDS = ['rings', 'mosaic', 'ringMosaic', 'ringGrid', 'plain'] as const
export type BackgroundId = (typeof BACKGROUNDS)[number]

export const DEFAULT_BACKGROUND: BackgroundId = 'rings'
const KEY = 'nisso.background'

const listeners = new Set<() => void>()
let unsaved: BackgroundId | null = null

const isBackground = (v: unknown): v is BackgroundId => BACKGROUNDS.some((b) => b === v)

export function loadBackground(): BackgroundId {
  if (unsaved) return unsaved
  try {
    const v = window.localStorage.getItem(KEY)
    if (isBackground(v)) return v
  } catch {
    /* no storage */
  }
  return DEFAULT_BACKGROUND
}

export function saveBackground(id: BackgroundId): void {
  try {
    window.localStorage.setItem(KEY, id)
    unsaved = null
  } catch {
    unsaved = id // no storage: the pick lasts until the app closes
  }
  for (const fn of listeners) fn()
}

/** The chosen pattern; every open view follows a change at once. */
export function useBackground(): BackgroundId {
  return useSyncExternalStore((fn) => {
    listeners.add(fn)
    return () => void listeners.delete(fn)
  }, loadBackground)
}
