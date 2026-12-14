import { useSyncExternalStore } from 'react'
import { DEFAULT_SECTION, isSectionId, type SectionId } from './sections'

const KEY = 'nisso.settingsSection'
const listeners = new Set<() => void>()

function read(): SectionId {
  try {
    const v = window.localStorage.getItem(KEY)
    if (isSectionId(v)) return v
  } catch {
    /* no storage */
  }
  return DEFAULT_SECTION
}

let current: SectionId | null = null

export const getSettingsSection = (): SectionId => (current ??= read())

export function setSettingsSection(id: SectionId): void {
  current = id
  try {
    window.localStorage.setItem(KEY, id)
  } catch {
    /* not remembered */
  }
  for (const l of listeners) l()
}

const subscribe = (l: () => void) => {
  listeners.add(l)
  return () => void listeners.delete(l)
}

export function useSettingsSection(): [SectionId, (id: SectionId) => void] {
  const id = useSyncExternalStore(subscribe, getSettingsSection)
  return [id, setSettingsSection]
}

/** Test hook: forget the cached section so the next read hits storage again. */
export const resetSettingsSectionCache = (): void => {
  current = null
}

/**
 * Open Settings on a given section from anywhere (e.g. `openSettings(nav, 'usage')`):
 * remembers the section, then navigates to the settings route.
 */
export function openSettings(nav: { navigate(route: 'settings'): void }, section: SectionId = getSettingsSection()): void {
  setSettingsSection(section)
  nav.navigate('settings')
}
