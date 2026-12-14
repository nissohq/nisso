// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { pushMovedNotice } from './moved-push'

describe('moved push', () => {
  it('move pushes the moved notice from the new home', async () => {
    const sent: { endpoint: string; payload: { title: string } }[] = []
    const devices = {
      pushTargets: () => [
        { id: 'p1', push: { endpoint: 'https://push.example/1', keys: { p256dh: 'a', auth: 'b' } } },
        { id: 'p2', push: { endpoint: 'https://push.example/2', keys: { p256dh: 'a', auth: 'b' } } }
      ],
      setPush: () => true
    }
    const n = await pushMovedNotice({
      devices,
      vapid: { publicKey: 'pub', privateKey: 'priv' },
      send: async (sub, payload) => void sent.push({ endpoint: sub.endpoint, payload: JSON.parse(payload) })
    })
    expect(n).toBe(2)
    expect(sent.map((s) => s.endpoint)).toEqual(['https://push.example/1', 'https://push.example/2'])
    for (const s of sent) expect(s.payload.title).toBe('The home has moved')
  })
})
