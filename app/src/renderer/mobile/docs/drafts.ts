// The phone's document drafts: what was typed and could not be saved yet, kept in the page's storage with the hash it
// was based on (useDocFile sends it when the link is back). They stay on the phone, and go when they are saved, when
// the owner drops them, and when the phone is unpaired.
import { DRAFT_PREFIX as PREFIX } from '../../../shared/docs'
import type { Draft, DraftStore } from '../../docs/useDocFile'

/** At most this many drafts… */
export const MAX_DRAFTS = 20
/** …and this many bytes of them (the storage keeps UTF-16: two bytes a character). The oldest goes first. */
export const MAX_DRAFT_BYTES = 4 * 1024 * 1024

export type DraftStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem' | 'key' | 'length'>

interface Entry {
  at: number
  size: number
}
/** The drafts' index per storage: the stores of one page share it. */
const indexes = new WeakMap<DraftStorage, Map<string, Entry>>()

const bytes = (key: string, value: string): number => (key.length + value.length) * 2

function parse(raw: string | null): Draft | null {
  if (!raw) return null
  try {
    const d = JSON.parse(raw) as Partial<Draft> | null
    if (d && typeof d.text === 'string' && typeof d.baseHash === 'string' && typeof d.at === 'number') return { text: d.text, baseHash: d.baseHash, at: d.at }
  } catch {
    /* not one of ours */
  }
  return null
}

/**
 * Drafts in `storage` under `nisso.draft.<path>`. `put` makes room by dropping the oldest other drafts (never the one
 * being put: that is the open document's); when there is still no room it throws, and the text stays on screen.
 */
export function localDrafts(storage: DraftStorage | null): DraftStore {
  const keys = (): string[] => {
    const out: string[] = []
    try {
      for (let i = 0; i < storage!.length; i++) {
        const k = storage!.key(i)
        if (k?.startsWith(PREFIX)) out.push(k)
      }
    } catch {
      /* no storage */
    }
    return out
  }
  /** Every draft's age and size, read (and parsed) once per storage, then kept up to date by put and drop. */
  const index = (): Map<string, Entry> => {
    let ix = indexes.get(storage!)
    if (!ix) {
      ix = new Map()
      for (const k of keys()) {
        const raw = storage!.getItem(k) ?? ''
        ix.set(k, { at: parse(raw)?.at ?? 0, size: bytes(k, raw) })
      }
      indexes.set(storage!, ix)
    }
    return ix
  }
  /** The other drafts, oldest first, with their size. */
  const others = (except: string): ({ key: string } & Entry)[] =>
    [...index()]
      .filter(([k]) => k !== except)
      .map(([key, e]) => ({ key, ...e }))
      .sort((a, b) => a.at - b.at)
  const remove = (key: string) => {
    storage!.removeItem(key)
    indexes.get(storage!)?.delete(key)
  }

  return {
    get(path) {
      try {
        return parse(storage?.getItem(PREFIX + path) ?? null)
      } catch {
        return null
      }
    },
    put(path, d) {
      if (!storage) throw new Error('no storage')
      const key = PREFIX + path
      const value = JSON.stringify(d)
      const rest = others(key)
      let total = rest.reduce((n, o) => n + o.size, 0) + bytes(key, value)
      // Within the limits first: the oldest others go.
      while (rest.length && (rest.length + 1 > MAX_DRAFTS || total > MAX_DRAFT_BYTES)) {
        const old = rest.shift()!
        remove(old.key)
        total -= old.size
      }
      for (;;) {
        try {
          storage.setItem(key, value)
          index().set(key, { at: d.at, size: bytes(key, value) })
          return
        } catch (e) {
          // The storage itself is full: another old one goes, while there is one.
          const old = rest.shift()
          if (!old) throw e
          remove(old.key)
        }
      }
    },
    drop(path) {
      try {
        if (storage) remove(PREFIX + path)
      } catch {
        /* nothing to drop */
      }
    },
    clear() {
      for (const k of keys()) {
        try {
          storage?.removeItem(k)
        } catch {
          /* gone already */
        }
      }
      if (storage) indexes.delete(storage)
    }
  }
}

/** The page's own drafts (its localStorage); null storage when the page may not keep anything. */
export function pageDrafts(): DraftStore {
  let storage: DraftStorage | null = null
  try {
    storage = window.localStorage
  } catch {
    /* no storage */
  }
  return localDrafts(storage)
}
