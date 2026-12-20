// @vitest-environment node
import { describe, expect, it } from 'vitest'
import type { InboxItem } from '../../shared/inbox'
import { clearHomebaseItem, clearRetiredHomebaseItems, HOMEBASE_ITEM_KEY, raiseHomebaseItem, syncConflictItem } from './items'

function fakeInbox() {
  let items: InboxItem[] = []
  let writes = 0
  return {
    items: () => items,
    upsertExternal: (i: InboxItem) => {
      writes++
      const isNew = !items.some((x) => x.key === i.key)
      items = [...items.filter((x) => x.key !== i.key), i]
      return isNew
    },
    resolve: (key: string) => {
      writes++
      items = items.filter((x) => x.key !== key)
    },
    get writes() {
      return writes
    }
  }
}

describe('homebase inbox items', () => {
  it('conflict starts nothing and raises the item: one item, idempotent', () => {
    const inbox = fakeInbox()
    expect(raiseHomebaseItem(inbox, 'conflict', 100)).toBe(true)
    expect(raiseHomebaseItem(inbox, 'conflict', 200)).toBe(false)
    expect(inbox.items()).toHaveLength(1)
    const item = inbox.items()[0]
    expect(item).toMatchObject({
      key: HOMEBASE_ITEM_KEY.conflict,
      kind: 'homebase',
      titleKey: 'homebase.conflict.title',
      title: 'Conflict: two homes. Choose the real one.',
      at: 100
    })
    expect(inbox.writes).toBe(1)
  })

  it('the conflict title is translated in both languages', async () => {
    const { tMain } = await import('../../main/i18n')
    expect(tMain('homebase.conflict.title', { lng: 'en' })).toBe('Conflict: two homes. Choose the real one.')
    expect(tMain('homebase.conflict.title', { lng: 'hu' })).toBe('Ütközés: két otthon. Válaszd ki, melyik az igazi.')
  })

  it('clears only its own item, and only when present', () => {
    const inbox = fakeInbox()
    inbox.upsertExternal({ key: 'engine:degraded', kind: 'engine', title: 'x', who: 'engine', at: 1 })
    raiseHomebaseItem(inbox, 'resting', 1)
    raiseHomebaseItem(inbox, 'macOffline', 1)
    const w = inbox.writes
    clearHomebaseItem(inbox, 'conflict') // not present: no write
    expect(inbox.writes).toBe(w)
    clearHomebaseItem(inbox, 'resting')
    expect(inbox.items().map((i) => i.key).sort()).toEqual(['engine:degraded', HOMEBASE_ITEM_KEY.macOffline])
  })

  it('syncConflictItem follows the plan and never writes for a plan without conflict and no item', () => {
    const inbox = fakeInbox()
    syncConflictItem(inbox, false, 1)
    expect(inbox.writes).toBe(0)
    syncConflictItem(inbox, true, 1)
    expect(inbox.items().map((i) => i.key)).toEqual([HOMEBASE_ITEM_KEY.conflict])
    syncConflictItem(inbox, false, 2)
    expect(inbox.items()).toEqual([])
  })

  it('the messaging bot conflict item of an older Nisso is cleared once; nothing is written when it is not there', () => {
    const inbox = fakeInbox()
    clearRetiredHomebaseItems(inbox)
    expect(inbox.writes).toBe(0)
    inbox.upsertExternal({ key: 'homebase:gatewayOther', kind: 'homebase', title: 'x', titleKey: 'homebase.gatewayOther.title', who: 'homebase', at: 1 })
    raiseHomebaseItem(inbox, 'resting', 1)
    clearRetiredHomebaseItems(inbox)
    expect(inbox.items().map((i) => i.key)).toEqual([HOMEBASE_ITEM_KEY.resting])
    expect('gatewayOther' in HOMEBASE_ITEM_KEY).toBe(false)
  })
})
