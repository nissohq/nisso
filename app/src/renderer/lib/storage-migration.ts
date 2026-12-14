import { OLD_PHONE_TOKEN_KEY, OLD_SETTINGS_TAB_KEY, OLD_STORAGE_PREFIX } from '../../shared/legacy-names'

/** Set once the old keys were copied: later starts must not bring back what the user has changed or removed since. */
const DONE_KEY = 'nisso.storageMigrated'
const PREFIX = 'nisso.'
const PHONE_TOKEN_KEY = 'nisso.mobile.token'
const SETTINGS_TAB_KEY = 'nisso.settingsTab'

/** The tabs of the phone's settings were stored by their Hungarian labels; now by these ids. */
const TAB_IDS: Record<string, string> = {
  Skillek: 'skills',
  MCP: 'mcp',
  Memory: 'memory',
  Vault: 'vault',
  Általános: 'general',
  Beállítások: 'general'
}

/**
 * Local storage of 0.4.0 and older (`hermes.*` keys) becomes `nisso.*`. The old entries are copied, not moved: going
 * back to an older version keeps its state, and coming forward again never overwrites the newer one. Only the phone's
 * token is moved, so that unpairing leaves no copy behind; that is looked at on every start, because an older page of
 * the same server may still have been open and paired since.
 */
export function migrateStorage(s: Storage | null): void {
  if (!s) return
  try {
    const token = s.getItem(OLD_PHONE_TOKEN_KEY)
    if (token !== null) {
      // Removed first: the two together may not fit, and one of them must always be there.
      s.removeItem(OLD_PHONE_TOKEN_KEY)
      if (s.getItem(PHONE_TOKEN_KEY) === null) put(s, PHONE_TOKEN_KEY, token, OLD_PHONE_TOKEN_KEY)
    }
    if (s.getItem(DONE_KEY) !== null) return
    const old = Array.from({ length: s.length }, (_, i) => s.key(i)).filter((k): k is string => !!k?.startsWith(OLD_STORAGE_PREFIX))
    for (const k of old) {
      const v = s.getItem(k)
      if (v === null || k === OLD_PHONE_TOKEN_KEY) continue
      const tab = k === OLD_SETTINGS_TAB_KEY
      const to = tab ? SETTINGS_TAB_KEY : PREFIX + k.slice(OLD_STORAGE_PREFIX.length)
      if (s.getItem(to) !== null) continue
      // No room for two copies: then the old one goes.
      put(s, to, tab ? (TAB_IDS[v] ?? 'skills') : v, k, v)
    }
    s.setItem(DONE_KEY, '1')
  } catch {
    /* no storage, or none that can be written: the app starts with its defaults */
  }
}

function put(s: Storage, key: string, value: string, oldKey: string, oldValue = value): void {
  try {
    s.setItem(key, value)
  } catch {
    s.removeItem(oldKey)
    try {
      s.setItem(key, value)
    } catch {
      s.setItem(oldKey, oldValue)
    }
  }
}
