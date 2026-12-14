// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { decodeError } from '../../../shared/i18n/errors'
import { UPLOAD_LIMIT, type GuestPush } from '../../../shared/sharing-protocol'
import { Connection, newConnection } from './connection'
import { FakeClock, FakeHost, fakeBot, fakeOpened, HostError, settle, until } from './fake-host'
import { request } from './transport'

const box = { seal: (s: string) => Buffer.from(s), open: (b: Buffer) => b.toString() }
let host: FakeHost
let clock: FakeClock
let c: Connection
let pushed: GuestPush[]

const codeOf = async (p: Promise<unknown>): Promise<string | undefined> => p.then(() => undefined, (e) => decodeError(e)?.code)

beforeEach(async () => {
  host = await FakeHost.start()
  clock = new FakeClock()
  pushed = []
  const rec = newConnection(host.url, clock.now())
  Object.assign(rec, { phase: 'joined', token: box.seal(host.token).toString('base64') })
  c = new Connection(rec, { secretBox: box, dev: true, clock, changed: () => {}, save: () => {}, mayKeep: () => true, push: (_c, p) => void pushed.push(p) })
  c.start()
  await until(() => c.state === 'live')
})
afterEach(async () => {
  c.close()
  await host.stop()
})

describe('calls', () => {
  it('every method goes through', async () => {
    host.sessions.set('s1', fakeOpened())
    expect(await c.call('hello', 1)).toMatchObject({ hostName: 'Oscar' })
    expect(await c.call('sessions', fakeBot().share, 0)).toEqual([{ id: 's1', title: null, preview: null, lastActive: null }])
    expect(await c.call('open', 's1')).toEqual(fakeOpened())
    expect(await c.call('older', 's1', 0)).toEqual({ rows: [], hasOlder: false })
    expect(await c.call('create', fakeBot().share)).toMatchObject({ id: 'new1' })
    expect(await c.call('submit', 's1', 'hello', [], 'k1')).toEqual({ status: 'streaming', remaining: 49 })
    expect(await c.call('submit', 's1', 'hello', [], 'k1')).toEqual({ status: 'streaming', remaining: 49 })
    expect(await c.call('steer', 's1', 'more', 'k2')).toEqual({ status: 'queued', remaining: 48 })
    expect(await c.call('interrupt', 's1')).toBeNull()
    expect(await c.call('respond', 's1', 'q', 'yes')).toBeNull()
    expect(await c.call('close', 's1')).toBeNull()
    expect(host.submitted).toHaveLength(2)
  })

  it("the host's errors become ours, and its words never do", async () => {
    for (const e of ['notReady', 'limit', 'badText', 'tooBig', 'readOnlyFolder', 'oldConversation', 'notFound', 'busy', 'failed']) {
      host.rpc.open = () => { throw new HostError(e) }
      expect(await codeOf(c.call('open', 's1'))).toBe(`guest.${e}`)
    }
    for (const e of ['Call 06901234567!', 'unknown', '__proto__', 'constructor']) {
      host.rpc.open = () => { throw new HostError(e) }
      const err = await c.call('open', 's1').catch((x) => x)
      expect(decodeError(err)?.code).toBe('guest.failed')
      expect(String(err)).not.toContain(e)
    }
    expect(c.state).toBe('live')
  })

  it('a wrong shape, anything that is not JSON, and a redirect are errors', async () => {
    const open = (o: object): string => JSON.stringify({ ok: true, value: { ...fakeOpened(), ...o } })
    const bad = [
      '', 'null', '[]', '<!doctype html><p>hello', '{"ok":true}', '{"ok":"yes"}', '{"ok":false}', open({ id: 5 }), open({ id: 'a b' }), open({ id: '../x' }),
      open({ rows: 'x' }), open({ rows: [{ role: 1 }] }), open({ running: 'no' }), open({ pending: [{}] }), '['.repeat(200_000)
    ]
    for (const body of bad) {
      host.raw.set('POST /guest/rpc/open', (_q, r) => void r.end(body))
      expect(await codeOf(c.call('open', 's1')), body.slice(0, 80)).toBe('guest.badAnswer')
    }
    for (const status of [301, 302, 303, 307, 308]) {
      host.raw.set('POST /guest/rpc/open', (_q, r) => void r.writeHead(status, { location: `${host.url}/guest/else` }).end(open({})))
      expect(await codeOf(c.call('open', 's1')), String(status)).toBe('guest.badAnswer')
    }
    expect(host.seen.some((s) => s.url.includes('else'))).toBe(false)
    expect(c.state).toBe('live')
  })

  it('100 MB is cut off long before its end', async () => {
    let sent = 0
    host.raw.set('POST /guest/rpc/open', (_q, r) => {
      r.on('error', () => {})
      const chunk = Buffer.alloc(1 << 20, 32)
      const more = (): void => {
        while (sent < 100 && !r.destroyed) {
          sent++
          if (!r.write(chunk)) return void r.once('drain', more)
        }
        if (!r.destroyed) r.end()
      }
      more()
    })
    expect(await codeOf(c.call('open', 's1'))).toBe('guest.badAnswer')
    expect(sent).toBeLessThan(60)
    expect(c.state).toBe('live')
  })

  it('a host that never answers, or drips, is given up after 20 s', async () => {
    const replies = [
      () => {},
      (_q: unknown, r: import('node:http').ServerResponse) => {
        const t = setInterval(() => r.write(' '), 5)
        r.on('close', () => clearInterval(t))
      }
    ]
    for (const raw of replies) {
      host.raw.set('POST /guest/rpc/open', raw)
      const p = codeOf(c.call('open', 's1'))
      await settle()
      clock.advance(20_000)
      expect(await p).toBe('guest.unreachable')
    }
  })

  it("a gateway's page (the host's app is not running) is unreachable, not nonsense", async () => {
    host.raw.set('POST /guest/rpc/open', (_q, r) => void r.writeHead(502).end('<html>bad gateway'))
    expect(await codeOf(c.call('open', 's1'))).toBe('guest.unreachable')
  })

  it('closing ends what is under way', async () => {
    host.raw.set('POST /guest/rpc/open', () => {})
    const p = codeOf(c.call('open', 's1'))
    await settle()
    c.close()
    expect(await p).toBe('guest.unreachable')
    expect(clock.waiting).toBe(0)
  })

  it('nothing but a plain address is asked', async () => {
    const o = { method: 'GET', path: '/guest/x', limit: 10, timeoutMs: 1000, clock, dev: true }
    for (const url of ['http://example.com', 'https://example.com', 'http://127.0.0.2', 'https://a.ts.net.evil.com', 'file:///etc/passwd']) {
      expect(await codeOf(request({ ...o, url })), url).toBe('guest.unreachable')
    }
    expect(await codeOf(request({ ...o, url: host.url, dev: false }))).toBe('guest.unreachable')
    expect(await codeOf(request({ ...o, url: host.url, path: '//evil.com/x' }))).toBe('guest.unreachable')
    expect(host.seen.some((s) => s.route === 'GET /guest/x')).toBe(false)
  })
})

describe('what the host says of itself', () => {
  const take = async (bot: object, hello: object = {}): Promise<void> => {
    host.rpc.hello = () => ({ protocol: 1, ...host.hello, bots: [{ ...fakeBot(), ...bot }], ...hello }) as never
    host.push({ type: 'changed' })
    await settle(80)
    clock.advance(2000)
    await settle(80)
  }

  it('an avatar is a picture in itself, never an address', async () => {
    const png = 'data:image/png;base64,iVBORw0KGgo='
    for (const [given, kept] of [[png, png], ['https://evil.com/x.png', null], ['file:///etc/passwd', null], ['data:image/svg+xml;base64,PHN2Zz4=', null], ['data:text/html,x', null], ['data:image/png;base64,' + 'A'.repeat(3_000_000), null]]) {
      await take({ avatar: given, name: String(given).slice(0, 30) })
      expect(c.view().bots[0].avatar).toBe(kept)
    }
  })

  it('names lose control and direction characters, and are cut', async () => {
    await take({ name: 'Ro\u202eb\n\u0007' + 'x'.repeat(500) }, { hostName: '\u2066Os\u0000car' })
    expect(c.view().bots[0].name).toMatch(/^Rob ?x+$/)
    expect(c.view().bots[0].name.length).toBeLessThanOrEqual(200)
    expect(c.view().hostName).toBe('Oscar')
  })

  it('names that show nothing, or something else, are mended', async () => {
    const zw = [0x200b, 0x200c, 0x200d, 0x2060, 0xfeff, 0xad, 0x3164].map((c) => String.fromCharCode(c)).join('')
    await take({ name: `  ${zw}Ro${zw}b ${zw} `, rules: { ...fakeBot().rules, folder: { name: zw, write: true } } }, { hostName: zw + ' ', guestName: '' })
    expect(c.view().bots[0].name).toBe('Rob')
    expect(c.view().bots[0].rules.folder!.name).toBe('?')
    expect(c.view().hostName).toBe('127.0.0.1')
    expect(c.view().guestName).toBe('?')
  })

  it('a wrong one changes nothing', async () => {
    const before = c.view()
    for (const b of [{ share: 'a:b c' }, { state: 'mad' }, { remaining: 'x' }, { rules: null }]) await take(b)
    expect(c.view()).toMatchObject({ state: 'live', bots: before.bots })
  })
})

describe('pushes', () => {
  it('only whole and known ones get through', async () => {
    const ok: GuestPush[] = [
      { type: 'chat', session: 's1', event: { type: 'message.delta', payload: { text: 'a' }, seq: 1 } },
      { type: 'question', session: 's1', question: { id: 'q1', params: { question: 'Mi?' } } },
      { type: 'waiting', session: 's1', on: false }
    ]
    const junk = ['', 'x', 'null', '[]', '{}', { type: 'nope' }, { type: 'chat', session: 5 }, { type: 'chat', session: 'a b', event: { type: 'message.delta' } },
      { type: 'chat', session: 's1', event: { type: 'approval.request', payload: {} } }, { type: 'chat', session: 's1', event: { type: 'sudo.request', payload: {} } },
      { type: 'question', session: 's1', question: { id: 5 } }, { type: 'waiting', session: 's1', on: 'x' }, { type: 'ping' }, '['.repeat(100_000)]
    for (const j of junk) host.push(j)
    for (const p of ok) host.push(p)
    await until(() => pushed.length >= 3)
    expect(pushed).toEqual(ok)
    expect(c.state).toBe('live')
  })

  it('a flood of them costs the socket, and the host is asked more and more slowly', async () => {
    const flood = async (): Promise<void> => {
      for (let i = 0; i <= 20_000; i++) host.push({ type: 'ping' })
      await until(() => c.state !== 'live')
    }
    // It lived long enough for the backoff to start again, but not after this.
    clock.advance(20_000)
    await flood()
    clock.advance(500)
    await until(() => c.state === 'live')
    clock.advance(20_000)
    await flood()
    clock.advance(999)
    await settle()
    expect(c.state).toBe('connecting')
    clock.advance(1)
    await until(() => c.state === 'live')
  })

  it('as many in the course of time are none', async () => {
    for (let n = 0; n < 4; n++) {
      for (let i = 0; i < 6000; i++) host.push({ type: 'ping' })
      const before = pushed.length
      host.push({ type: 'waiting', session: 's1', on: true })
      await until(() => pushed.length > before)
      clock.advance(40_000)
    }
    expect(c.state).toBe('live')
  })

  it('64 MB in a minute is a flood too', async () => {
    for (let i = 0; i < 70; i++) host.push('x'.repeat(1 << 20))
    await until(() => c.state !== 'live')
  })

  it('a huge one only costs the socket', async () => {
    host.push('x'.repeat(20 << 20))
    await until(() => c.state !== 'live')
    clock.advance(500)
    await until(() => c.state === 'live')
  })
})

describe('upload', () => {
  it('sends the bytes and gives the name', async () => {
    const bytes = new Uint8Array(1_000_000).fill(9)
    expect(await c.upload('s h', 'kép & ő.png', bytes)).toBe('feltoltes/kép & ő.png')
    expect(host.files.get('s h/feltoltes/kép & ő.png')!.equals(Buffer.from(bytes))).toBe(true)
    expect(await c.upload('s', 'empty', new Uint8Array(0))).toBe('feltoltes/empty')
  })

  it('one too big is not sent', async () => {
    const before = host.seen.length
    expect(await codeOf(c.upload('s', 'x', new Uint8Array(UPLOAD_LIMIT + 1)))).toBe('guest.tooBig')
    expect(host.seen.length).toBe(before)
  })

  it('a name with dots in it, or that begins as a home folder would, is one', async () => {
    for (const name of ['kép..png', 'a..b', 'vége..', '~$x.docx', '~', '~root']) expect(await c.upload('s', name, new Uint8Array(1))).toBe(`feltoltes/${name}`)
  })

  it('a name that is none, or is not plainly in its folder, is an error', async () => {
    const bad = ['x', '/etc/passwd', 'feltoltes/', 'feltoltes/a/b', 'feltoltes/../x', 'feltoltes/..', 'feltoltes/..b', 'feltoltes/.env', 'feltoltes/ ', 'feltoltes/a\u0085b', 'feltoltes/a\\b', 'feltoltes/a\nb', 'feltoltes/a\u0000', '~/feltoltes/x', 'Feltoltes/x', `feltoltes/${'x'.repeat(300)}`]
    for (const body of ['{"ok":true,"value":{"name":5}}', '{"ok":true,"value":{"name":""}}', '{"name":"x"}', '<html>', ...bad.map((name) => JSON.stringify({ ok: true, value: { name } }))]) {
      host.raw.set('POST /guest/upload', (q, r) => { q.resume(); r.end(body) })
      expect(await codeOf(c.upload('s', 'x', new Uint8Array(1)))).toBe('guest.badAnswer')
    }
  })
})

it('says when its state changes', async () => {
  host.closeSockets(1001)
  await until(() => c.state === 'connecting')
  expect(await codeOf(c.call('sessions', 'x', 0))).toBe('guest.unreachable')
})
