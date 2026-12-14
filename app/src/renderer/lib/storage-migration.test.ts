import { beforeEach, describe, expect, it } from 'vitest'
import { migrateStorage } from './storage-migration'

/** A Storage that holds at most `room` characters of keys and values. */
function tight(room: number, start: Record<string, string>): Storage {
  const m = new Map(Object.entries(start))
  const size = (): number => [...m].reduce((n, [k, v]) => n + k.length + v.length, 0)
  return {
    get length() {
      return m.size
    },
    key: (i) => [...m.keys()][i] ?? null,
    getItem: (k) => m.get(k) ?? null,
    removeItem: (k) => void m.delete(k),
    clear: () => m.clear(),
    setItem: (k, v) => {
      const had = m.get(k)
      m.set(k, v)
      if (size() <= room) return
      if (had === undefined) m.delete(k)
      else m.set(k, had)
      throw new DOMException('full', 'QuotaExceededError')
    }
  }
}

const s = window.localStorage
beforeEach(() => s.clear())

describe('migrateStorage', () => {
  it('what 0.4.0 stored is found under the new names, unchanged', () => {
    const old: Record<string, string> = {
      'hermes.pane.v1': '{"tabs":[]}',
      'hermes.sessionFolders': '{"folders":[{"id":"f1"}]}',
      'hermes.unread.v2': '{"a":1}',
      'hermes.chatFontSize': '15',
      'hermes.docs.meta.v1': '{}',
      'hermes.mobile.lang': 'hu'
    }
    for (const [k, v] of Object.entries(old)) s.setItem(k, v)
    s.setItem('other', 'x')
    migrateStorage(s)
    for (const [k, v] of Object.entries(old)) expect(s.getItem(k.replace('hermes.', 'nisso.'))).toBe(v)
    expect(s.getItem('other')).toBe('x')
  })

  it('a later start brings nothing back', () => {
    s.setItem('hermes.tasks.botOnce', 'sage')
    s.setItem('hermes.sessionFolders', 'old')
    migrateStorage(s)
    s.removeItem('nisso.tasks.botOnce')
    s.setItem('nisso.sessionFolders', 'new')
    migrateStorage(s)
    expect(s.getItem('nisso.tasks.botOnce')).toBeNull()
    expect(s.getItem('nisso.sessionFolders')).toBe('new')
  })

  it('an older version started in between neither loses its state nor overwrites the newer one', () => {
    s.setItem('hermes.sessionFolders', 'a')
    migrateStorage(s)
    s.setItem('nisso.sessionFolders', 'b')
    expect(s.getItem('hermes.sessionFolders')).toBe('a')
    s.setItem('hermes.sessionFolders', 'written by the older one')
    migrateStorage(s)
    expect(s.getItem('nisso.sessionFolders')).toBe('b')
  })

  it('the tab of the settings gets its id', () => {
    for (const [was, is] of [['Általános', 'general'], ['Beállítások', 'general'], ['Skillek', 'skills'], ['Vault', 'vault'], ['?', 'skills']]) {
      s.clear()
      s.setItem('hermes.hermesTab', was)
      migrateStorage(s)
      expect(s.getItem('nisso.settingsTab')).toBe(is)
    }
  })

  it('the token of a paired phone moves, and no copy stays', () => {
    s.setItem('hermes.mobile.token', 'tok')
    migrateStorage(s)
    expect(s.getItem('nisso.mobile.token')).toBe('tok')
    expect(s.getItem('hermes.mobile.token')).toBeNull()
    // Unpaired, then paired again by a page of the older version that was still open.
    s.removeItem('nisso.mobile.token')
    migrateStorage(s)
    expect(s.getItem('nisso.mobile.token')).toBeNull()
    s.setItem('hermes.mobile.token', 'tok2')
    migrateStorage(s)
    expect(s.getItem('nisso.mobile.token')).toBe('tok2')
  })

  it('storage too full for two copies: the value survives under one name', () => {
    const big = 'x'.repeat(100)
    const t = tight(150, { 'hermes.docs.meta.v1': big })
    migrateStorage(t)
    expect(t.getItem('nisso.docs.meta.v1')).toBe(big)
    const full = tight(19 + 100, { 'hermes.docs.meta.v1': big })
    expect(() => migrateStorage(full)).not.toThrow()
    expect(full.getItem('nisso.docs.meta.v1') ?? full.getItem('hermes.docs.meta.v1')).toBe(big)
  })

  it('no storage is no error', () => expect(() => migrateStorage(null)).not.toThrow())
})
