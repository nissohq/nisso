// @vitest-environment node
import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PushSubscriptionData, PushWhen } from '../../shared/mobile'
import { wireBackground } from '../background-wiring'
import { ChatService } from '../chat/service'
import { InboxStore } from '../inbox/store'
import { InboxTimers } from '../inbox/timers'
import { createNotifyFanout } from '../notify-fanout'
import type { PlannedNotification } from '../notify-policy'
import type { StateFile } from '../state-file'
import { DeviceStore } from './devices'
import { createPusher } from './push'

const memory = (): StateFile => {
  let data: unknown = null
  return { read: (fallback: unknown) => (data === null ? fallback : structuredClone(data)), write: (v: unknown) => void (data = structuredClone(v)) } as unknown as StateFile
}

class Socket extends EventEmitter {
  open: object[] = []
  call = vi.fn(async (method: string, p: { session_id?: string }) =>
    method === 'session.resume' ? { session_id: `rt-${p.session_id}`, session_key: p.session_id, running: true, open_requests: this.open } : {}
  )
  reply = vi.fn()
  replyError = vi.fn()
  whenReady = async () => undefined
  start = async () => undefined
  stop = () => undefined
}
class Idle extends EventEmitter {
  pollOnce = async () => []
  start = async () => undefined
  stop = () => undefined
  addBoard = () => undefined
  removeBoard = () => undefined
}

const stops: (() => void)[] = []
afterEach(() => { for (const s of stops.splice(0)) s() })

/** A bot's request all the way from the engine's socket to the phones, as main/background.ts and server/index.ts wire it. */
async function machine(kind: 'mac' | 'vps', phones: Record<string, PushWhen | undefined>, o: { focused?: boolean; away?: boolean; screen?: string[]; guest?: boolean } = {}) {
  const at = { focused: false, away: false, screen: [] as string[], now: 1_000_000, ...o }
  const devices = new DeviceStore(memory())
  const names = new Map<string, string>()
  for (const [name, when] of Object.entries(phones)) {
    const id = devices.exchange(devices.startPairing().code, name)!.deviceId
    names.set(id, name)
    devices.setPush(id, { endpoint: `https://web.push.apple.com/${name}`, keys: { p256dh: 'p', auth: 'a' } })
    if (when) devices.setPushWhen(id, when)
  }
  const visible = () => new Set([...names].filter(([, n]) => at.screen.includes(n)).map(([id]) => id))
  const told: string[] = []
  const send = vi.fn(async (sub: PushSubscriptionData) => void told.push(sub.endpoint.split('/').at(-1)!))
  const inbox = new InboxStore(memory(), () => at.now)
  const pusher = createPusher({
    devices, send, vapid: { publicKey: 'x', privateKey: 'y' }, expo: { send: async () => 'ok', prune() {}, stop() {} },
    choices: kind === 'mac' ? ['away', 'always', 'never'] : ['always', 'never'],
    items: () => inbox.items(), isEnabled: () => true, isAway: () => kind === 'vps' || at.away, visibleDeviceIds: visible
  })
  const popups: string[] = []
  const notify = kind === 'vps'
    ? (plans: PlannedNotification[]) => pusher.notify(plans)
    : createNotifyFanout({ phone: () => pusher.notify, macEnabled: () => true, showMac: (plans) => void popups.push(...plans.map((p) => p.title)) })
  const http = { get: vi.fn(async (p: string) => (p.endsWith('/boards') ? { boards: [] } : { id: 's1', title: 'T', source: 'gui' })), send: vi.fn() }
  const chat = new ChatService(http as never, inbox, {
    mediaNote: false,
    isRendererAttentive: () => (kind === 'mac' && at.focused) || visible().size > 0,
    profileDir: (p) => `/p/${p}`,
    share: () => (o.guest ? { guestName: 'Anna', botName: 'Kira' } : null)
  })
  const sock = new Socket()
  const wiring = wireBackground({
    auth: Object.assign(new EventEmitter(), { state: 'signed-in', forceRefresh: async () => undefined }) as never,
    http: http as never, store: inbox, createFeed: () => new Idle() as never, createPoller: () => new Idle(), notify, createChatSocket: () => sock as never, chat
  })
  stops.push(() => (wiring.stop(), pusher.dispose()))
  const profile = o.guest ? 'share-0123456789abcdef' : 'default'
  await chat.open('s1', profile)
  const request = (id: string, method = 'approval') => ({ id, method, params: { session_id: 'rt-s1', command: 'ls', choices: ['once', 'deny'], questions: [] } })
  const ask = async (id = 'srq-1', method = 'approval') => {
    sock.emit('request', request(id, method))
    await new Promise((r) => setTimeout(r, 0))
  }
  const reclaimed = async (id = 'srq-1') => {
    sock.open = [request(id)]
    sock.emit('event', { type: 'session.reclaimed', session_id: '', payload: { session_id: 'rt-s1', stored_session_id: 's1' } })
    await vi.waitFor(() => expect(inbox.items()).toHaveLength(1))
    await new Promise((r) => setTimeout(r, 0))
  }
  return { at, ask, reclaimed, told, popups, inbox, chat, notify, send }
}

describe("a bot's request in a conversation that is open", () => {
  it.each(['approval', 'clarify'])("on the Mac's screen: only 'always' is told, and the Mac shows nothing (%s)", async (method) => {
    const m = await machine('mac', { a: 'away', b: 'always', c: 'never' }, { focused: true })
    await m.ask('srq-1', method)
    expect(m.told).toEqual(['b'])
    expect(m.popups).toEqual([])
  })

  it("the owner walked off with it in front: 'always' is told, 'away' as before not", async () => {
    const m = await machine('mac', { a: 'away', b: 'always' }, { focused: true, away: true })
    await m.ask()
    expect(m.told).toEqual(['b'])
  })

  it('with nobody looking all but never are told, and the Mac shows it', async () => {
    const m = await machine('mac', { a: 'away', b: 'always', c: 'never' }, { away: true })
    await m.ask()
    expect(m.told).toEqual(['a', 'b'])
    expect(m.popups).toHaveLength(1)
  })

  it("on the Mac a phone on screen does not silence the others that are 'always'", async () => {
    const m = await machine('mac', { a: 'always', b: 'always', c: 'away' }, { away: true, screen: ['a'] })
    await m.ask()
    expect(m.told).toEqual(['b'])
    expect(m.popups).toEqual([])
  })

  it("on a VPS a phone on screen does not silence the others, for which 'always' is the default", async () => {
    const m = await machine('vps', { a: undefined, b: undefined, c: 'never', d: 'away' }, { screen: ['a'] })
    await m.ask()
    expect(m.told).toEqual(['b', 'd'])
  })

  it('each phone is told of a request once, also when the engine lists it again', async () => {
    const m = await machine('mac', { a: 'away', b: 'always' }, { focused: true, away: true })
    await m.ask()
    await m.reclaimed()
    expect(m.told).toEqual(['b'])
    // Now nobody looks: the one that was not told of it is.
    m.at.focused = false
    await m.reclaimed()
    expect(m.told).toEqual(['b', 'a'])
    await m.reclaimed()
    expect(m.told).toEqual(['b', 'a'])
    await m.ask('srq-2')
    expect(m.told).toEqual(['b', 'a', 'a', 'b'])
  })

  it('one that could not be sent is sent when the request comes again', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const m = await machine('mac', { b: 'always' }, { focused: true })
    m.send.mockRejectedValueOnce(new Error('offline'))
    await m.ask()
    expect(m.told).toEqual([])
    await m.reclaimed()
    expect(m.told).toEqual(['b'])
    vi.restoreAllMocks()
  })

  it('the reminder a day later still comes', async () => {
    const m = await machine('mac', { b: 'always' }, { focused: true })
    await m.ask()
    m.at.now = Math.floor(Date.now() / 1000) + 25 * 3600
    await new InboxTimers(m.inbox, m.notify, () => m.at.now).tick()
    expect(m.told).toEqual(['b', 'b'])
  })

  it("a guest's approval is told to all but never, with the conversation open too", async () => {
    const m = await machine('mac', { a: 'away', b: 'always', c: 'never' }, { focused: true, guest: true })
    await m.ask()
    expect(m.told).toEqual(['a', 'b'])
    expect(m.popups).toHaveLength(1)
  })
})
