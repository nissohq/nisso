// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest'
import { decodeError } from '../shared/i18n/errors'
import type { Share } from '../shared/sharing'
import { assertBotNotShared, assertNoShares, setShareLookup } from './share-lock'

const share = (o: Partial<Share>): Share => ({
  id: '0123456789abcdef', guestId: 'g', sourceProfile: 'kira', profile: 'share-0123456789abcdef', revision: 1, state: 'ready', reason: null,
  memory: 'own', guestMcp: false, folder: null, terminal: false, webSearch: false, mcp: [], dailyLimit: 50, guestName: 'Anna', ...o
})
const code = (f: () => void) => {
  try {
    f()
  } catch (e) {
    return decodeError(e)
  }
  return null
}
afterEach(() => setShareLookup(null))

describe('share lock', () => {
  it('refuses until a lookup was set (a forgotten wiring never allows)', () => {
    expect(code(() => assertBotNotShared('kira'))).toMatchObject({ code: 'sharing.storeBroken' })
    expect(code(() => assertNoShares())).toMatchObject({ code: 'sharing.storeBroken' })
  })
  it('allows everything when there are no shares', () => {
    setShareLookup(() => [])
    expect(code(() => assertBotNotShared('kira'))).toBeNull()
    expect(code(() => assertNoShares())).toBeNull()
  })
  it('refuses a source bot, stopped shares too, and names the guests', () => {
    setShareLookup(() => [share({ state: 'stopped', guestName: 'Anna' }), share({ id: 'fedcba9876543210', profile: 'share-fedcba9876543210', guestName: 'Bob' }), share({ id: 'aaaaaaaaaaaaaaaa', profile: 'share-aaaaaaaaaaaaaaaa', sourceProfile: 'other' })])
    expect(code(() => assertBotNotShared('kira'))).toEqual({ code: 'sharing.botShared', params: { guests: 'Anna, Bob' } })
    expect(code(() => assertBotNotShared('other'))).toMatchObject({ code: 'sharing.botShared' })
    expect(code(() => assertBotNotShared('mira'))).toBeNull()
  })
  it('refuses moving while any share is stored', () => {
    setShareLookup(() => [share({ state: 'stopped' })])
    expect(code(() => assertNoShares())).toEqual({ code: 'sharing.homeShared', params: { guests: 'Anna' } })
  })
  it('refuses moving while there is a guest, and names each once', () => {
    setShareLookup(() => [], () => ['Bob'])
    expect(code(() => assertNoShares())).toEqual({ code: 'sharing.homeShared', params: { guests: 'Bob' } })
    expect(code(() => assertBotNotShared('kira'))).toBeNull()
    setShareLookup(() => [share({})], () => ['Anna', 'Bob'])
    expect(code(() => assertNoShares())).toEqual({ code: 'sharing.homeShared', params: { guests: 'Anna, Bob' } })
    setShareLookup(() => [], () => { throw new Error('x') })
    expect(code(() => assertNoShares())).toMatchObject({ code: 'sharing.storeBroken' })
  })
  it('refuses with the store reason when the store is broken', () => {
    setShareLookup(() => {
      throw new Error('⟦sharing.storeBroken⟧{}')
    })
    expect(code(() => assertBotNotShared('kira'))).toMatchObject({ code: 'sharing.storeBroken' })
    expect(code(() => assertNoShares())).toMatchObject({ code: 'sharing.storeBroken' })
  })
})
