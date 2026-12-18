// @vitest-environment node
import { beforeEach, describe, expect, it } from 'vitest'
import { FakeTailscaleCli } from './fake-funnel'
import { createFunnel, createLoopbackFunnel, FunnelError } from './funnel'
import { createTailscale } from './tailscale'

const OURS = 23538
let cli: FakeTailscaleCli
const funnel = () => createFunnel(cli.exec, 'ts', 50)
const problem = async (p: Promise<unknown>): Promise<FunnelError> => {
  const e = await p.then(() => null, (x: unknown) => x)
  if (!(e instanceof FunnelError)) throw new Error(`no FunnelError: ${String(e)}`)
  return e
}
beforeEach(() => {
  cli = new FakeTailscaleCli()
})

describe('the port', () => {
  it('is the first one on which nothing is served', async () => {
    expect(await funnel().choose()).toBe(443)
    cli.serve(443, 'http://127.0.0.1:3000', '/some/path')
    expect(await funnel().choose()).toBe(8443)
    // Also ours, another host's, plain TCP, and what runs in a terminal.
    cli.serve(8443, `http://127.0.0.1:${OURS}`)
    expect(await funnel().choose()).toBe(10000)
    cli.foreground = { s1: { TCP: { 10000: { HTTPS: true } } } }
    expect(await problem(funnel().choose())).toMatchObject({ problem: 'noFreePort', ports: [443, 8443, 10000] })
  })

  it('is one that the tailnet allows', async () => {
    cli.ports = '8000-9000'
    expect(await funnel().choose()).toBe(8443)
    cli.ports = '443'
    cli.tcp = { 443: { TCPForward: '127.0.0.1:22' } }
    expect(await problem(funnel().choose())).toMatchObject({ problem: 'noFreePort', ports: [443] })
  })

  it('leaves what another door has stored', async () => {
    expect(await funnel().choose({ avoid: [443] })).toBe(8443)
    expect(await problem(funnel().choose({ avoid: [443, 8443, 10000] }))).toMatchObject({ problem: 'noFreePort' })
    cli.serve(8443, 'http://127.0.0.1:3000') // the owner's
    expect(await funnel().choose({ avoid: [443] })).toBe(10000)
  })

  it('tells the ports that only another door of ours has from those where something else is', async () => {
    cli.serve(443, 'http://127.0.0.1:3000')
    cli.ports = '443,8443'
    expect(await problem(funnel().choose({ avoid: [8443, 10000] }))).toMatchObject({ problem: 'noFreePort', ports: [443, 8443], reserved: [8443] })
    expect(await problem(funnel().choose({ avoid: [443, 8443] }))).toMatchObject({ reserved: [443, 8443] })
    cli.serve(8443, 'http://127.0.0.1:3000')
    expect((await problem(funnel().choose())).reserved).toBeUndefined()
    expect(await problem(createLoopbackFunnel().choose({ avoid: [443, 8443, 10000] }))).toMatchObject({ reserved: [443, 8443, 10000] })
  })

  it('cannot be told without Tailscale, or while it is off', async () => {
    cli.running = false
    expect((await problem(funnel().choose())).problem).toBe('tailscaleOff')
    const none = createFunnel(async () => { throw Object.assign(new Error('spawn'), { code: 'ENOENT' }) }, 'ts', 50)
    expect((await problem(none.choose())).problem).toBe('noTailscale')
  })
})

describe('publishing', () => {
  it('leads the address from the internet to our port, and back off', async () => {
    cli.serve(19530, 'http://127.0.0.1:19538')
    const before = JSON.stringify(cli.config())
    const f = funnel()
    expect(await f.publish(443, OURS)).toBe('https://mac.tail.ts.net')
    expect(cli.changes).toEqual([['funnel', '--bg', '--https=443', `http://127.0.0.1:${OURS}`]])
    expect(await f.serves(443, OURS)).toBe(true)
    expect(await f.publish(443, OURS)).toBe('https://mac.tail.ts.net') // again is no harm
    expect(await f.takeBack(443, OURS)).toBe('gone')
    expect(JSON.stringify(cli.config())).toBe(before)
    expect(await f.takeBack(443, OURS)).toBe('none')
  })

  it("leaves the owner's own page on 443 alone, from start to end", async () => {
    cli.serve(443, 'http://127.0.0.1:3000')
    const before = JSON.stringify(cli.config())
    const f = funnel()
    expect(await f.publish(await f.choose(), OURS)).toBe('https://mac.tail.ts.net:8443')
    expect(await f.takeBack(8443, OURS)).toBe('gone')
    expect(JSON.stringify(cli.config())).toBe(before)
    expect(cli.changes.every((c) => c.includes('--https=8443'))).toBe(true)
  })

  it('changes nothing where something else is, or when that cannot be told', async () => {
    cli.serve(443, `http://127.0.0.1:${OURS}`)
    cli.serve(443, 'http://127.0.0.1:3000', '/mine')
    expect(await problem(funnel().publish(443, OURS))).toMatchObject({ problem: 'portTaken', ports: [443] })
    expect(await funnel().takeBack(443, OURS)).toBe('left')
    cli.serve(8443, 'http://127.0.0.1:3000')
    expect(await funnel().takeBack(8443, OURS)).toBe('none')
    cli.unreadable = true
    expect((await problem(funnel().publish(10000, OURS))).problem).toBe('failed')
    expect((await problem(funnel().takeBack(443, OURS))).problem).toBe('failed')
    expect(cli.changes).toEqual([])
  })

  it('counts only when it is open to the internet', async () => {
    cli.serve(443, `http://127.0.0.1:${OURS}`)
    expect(await funnel().serves(443, OURS)).toBe(false)
    cli.funnel['mac.tail.ts.net:443'] = true
    expect(await funnel().serves(443, OURS)).toBe(true)
    expect(await funnel().serves(443, OURS + 1)).toBe(false)
    cli.name = 'renamed.tail.ts.net'
    expect(await funnel().serves(443, OURS)).toBe(false)
  })

  it('says where Funnel is allowed, and when it is', async () => {
    cli.ports = null
    expect(await funnel().allowed()).toBe(false)
    expect(await funnel().choose()).toBe(443)
    expect(await problem(funnel().publish(443, OURS))).toMatchObject({ problem: 'notAllowed', link: cli.link })
    cli.ports = '443'
    cli.certs = false
    expect(await funnel().allowed()).toBe(true)
    expect((await problem(funnel().publish(443, OURS))).problem).toBe('noCerts')
  })

  it("is never at the same time as a change of the phone's", async () => {
    const phone = createTailscale(cli.exec, 'ts', 50)
    await Promise.all([phone.publish(1), funnel().publish(443, OURS), phone.unpublish(1), funnel().takeBack(443, OURS)])
    expect(cli.changes).toHaveLength(4)
    expect(cli.most).toBe(1)
  })

  it('the one of a run from the sources says too when every port is kept for another door', async () => {
    const f = createLoopbackFunnel()
    expect(await f.choose({ avoid: [443] })).toBe(8443)
    expect(await problem(f.choose({ avoid: [443, 8443, 10000] }))).toMatchObject({ problem: 'noFreePort', ports: [443, 8443, 10000] })
  })
})
