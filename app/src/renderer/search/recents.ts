import type { SearchItem } from './types'

const KEY = 'nisso.search.recent'
export const MAX_RECENT = 8

export function readRecents(): SearchItem[] {
  try {
    const v = JSON.parse(window.localStorage.getItem(KEY) ?? '[]')
    return Array.isArray(v) ? v.filter((i): i is SearchItem => !!i && typeof i.key === 'string' && typeof i.title === 'string' && !!i.target).slice(0, MAX_RECENT) : []
  } catch {
    return []
  }
}

/** Puts the item first (once), keeping the latest MAX_RECENT. */
export function pushRecent(item: SearchItem): void {
  try {
    const next = [item, ...readRecents().filter((i) => i.key !== item.key)].slice(0, MAX_RECENT)
    window.localStorage.setItem(KEY, JSON.stringify(next))
  } catch {
    /* storage unavailable: recents just are not kept */
  }
}
