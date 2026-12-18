// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import { pushMovedNotice } from './moved-push'

describe('moved push', () => {
  it('move pushes the moved notice from the new home', async () => {
    const sent: { endpoint: string; payload: { title: string } }[] = []
    const devices = {
      pushTargets: () => [
        { id: 'p1', push: { endpoint: 'https://push.example/1', keys: { p256dh: 'a', auth: 'b' } } },
        { id: 'p2', push: { endpoint: 'https://push.example/2', keys: { p256dh: 'a', auth: 'b' } } }
      ]
    }
    const n = await pushMovedNotice({
      devices,
      expo: { send: async () => 'failed' },
      vapid: { publicKey: 'pub', privateKey: 'priv' },
      send: async (sub, payload) => void sent.push({ endpoint: sub.endpoint, payload: JSON.parse(payload) })
    })
    expect(n).toBe(2)
    expect(sent.map((s) => s.endpoint)).toEqual(['https://push.example/1', 'https://push.example/2'])
    for (const s of sent) expect(s.payload.title).toBe('The home has moved')
  })

  it('the iPhone app gets it too, with the general sentence around it', async () => {
    const phone = { kind: 'expo' as const, token: 'ExponentPushToken[abcdefghij]', key: 'k' }
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const expo = { send: vi.fn(async () => 'ok' as 'ok' | 'failed') }
    const send = vi.fn(async () => undefined)
    const o = { devices: { pushTargets: () => [{ id: 'p1', push: phone }] }, vapid: { publicKey: 'pub', privateKey: 'priv' }, send, expo }
    expect(await pushMovedNotice(o)).toBe(1)
    expect(send).not.toHaveBeenCalled()
    expect(expo.send).toHaveBeenCalledWith(phone, { title: 'The home has moved', body: '', url: '/#/', badge: 0, tag: 'homebase-moved' }, { title: 'Nisso', body: 'Something needs you' })
    expo.send.mockResolvedValueOnce('failed')
    expect(await pushMovedNotice(o)).toBe(0)
    expect(JSON.stringify(spy.mock.calls)).not.toContain('PushToken')
    spy.mockRestore()
  })
})
