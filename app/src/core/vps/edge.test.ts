// @vitest-environment node
import { X509Certificate } from 'node:crypto'
import fs from 'node:fs'
import https from 'node:https'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { pinnedFetch } from '../auth/pinned-fetch'
import { certNotAfter, pingVps, waitForPing } from '../auth/ping'
import { edgeSelfsign, edgeStatus, startCertWatch, type EdgeStatus } from '../../server/edge'
import { challengeForwardSnippets, chooseEdge, edgeConfig, edgeHostOk, HTTPS_FIREWALL, HTTPS_FIREWALL_AGAIN, isRefusal, originOf, parseEdgeProbe, type EdgeChoice, type EdgeProbe } from './edge'
import { makeSelfSigned, spkiPin } from './selfsigned'

const IP = '203.0.113.7'
const P: EdgeProbe = { p443: false, p80: false, ts443: false, p47843: false, p47805: false, p47880: false, ips: [IP], ufw: false, publicListeners: false, passwordAuth: false }
const pick = (p: Partial<EdgeProbe>, o: { forwarded80?: boolean; keepPort?: number; ownBrain?: boolean } = {}) => chooseEdge({ probe: { ...P, ...p }, publicIp: IP, ...o })

describe('chooseEdge (§7.2)', () => {
  it.each([
    ['443 and 80 free', {}, { port: 443, acme: { mode: 'acme', alpn: true, http: true }, needs80: true, note: 'free443' }],
    ['443 free, 80 taken', { p80: true }, { port: 443, acme: { mode: 'acme', alpn: true, http: false }, needs80: false, note: 'free443' }],
    ['443 taken, 80 free', { p443: true }, { port: 47843, acme: { mode: 'acme', alpn: false, http: true }, needs80: true, note: 'taken443' }],
    ['443 published by tailscale serve', { ts443: true }, { port: 47843, note: 'taken443' }],
    ['both taken', { p443: true, p80: true }, { port: 47843, acme: { mode: 'selfsigned' }, needs80: false, note: 'bothTaken' }]
  ])('%s', (_n, p, want) => {
    expect(pick(p as Partial<EdgeProbe>)).toMatchObject(want)
  })

  it('both taken and the owner forwards the challenge path: a public certificate on 47843', () => {
    expect(pick({ p443: true, p80: true }, { forwarded80: true })).toMatchObject({ port: 47843, acme: { mode: 'acme', alpn: false, http: true, altHttpPort: 47880 }, note: 'forwarded', needs80: false })
    expect(pick({ p443: true, p80: true, p47880: true }, { forwarded80: true })).toMatchObject({ acme: { mode: 'selfsigned' } })
  })

  it('refuses only when one of our own ports is taken', () => {
    expect(pick({ p47805: true })).toEqual({ refuse: 'port47805' })
    expect(pick({ p47805: true }, { ownBrain: true })).toMatchObject({ port: 443 })
    expect(pick({ p443: true, p47843: true })).toEqual({ refuse: 'port47843' })
    expect(isRefusal(pick({ p47843: true }))).toBe(false)
  })

  it('binds the public IP; all addresses only behind 1:1 NAT; a repair keeps a working port', () => {
    expect(pick({})).toMatchObject({ bind: IP, nat: false })
    expect(pick({ ips: ['10.0.0.5'] })).toMatchObject({ bind: '0.0.0.0', nat: true })
    expect(pick({}, { keepPort: 47843 })).toMatchObject({ port: 47843 })
    expect(pick({ p80: true }, { keepPort: 47843 })).toMatchObject({ port: 443 })
  })
})

describe('edgeConfig (§7.3)', () => {
  it('an IP on 443: the short-lived profile, stripped identity headers, the client IP set by the edge', () => {
    expect(edgeConfig({ choice: pick({}) as EdgeChoice, host: IP })).toMatchInlineSnapshot(`
      "# Written by Nisso (spec https pairing §7.3). Changes go by \`systemctl restart\`.
      {
      	admin off
      	storage file_system /home/hermesapp/edge-data
      	http_port 80
      	https_port 443
      	auto_https disable_redirects
      	servers {
      		timeouts {
      			read_header 10s
      			read_body 5m
      			write 5m
      			idle 2m
      		}
      		protocols h1 h2
      	}
      }
      https://203.0.113.7 {
      	bind 203.0.113.7
      	tls {
      		issuer acme {
      			dir https://acme-v02.api.letsencrypt.org/directory
      			profile shortlived
      		}
      	}
      	request_header -Tailscale-User-Login
      	request_header -Tailscale-User-Name
      	request_header -Tailscale-User-Profile-Pic
      	request_header -Tailscale-Headers-Info
      	request_header -X-Nisso-Client-IP
      	reverse_proxy 127.0.0.1:47805 {
      		header_up X-Nisso-Client-IP {remote_host}
      		flush_interval -1
      	}
      }
      "
    `)
  })

  it('443 taken, self-signed, domain, NAT and the forwarded challenge', () => {
    const taken = edgeConfig({ choice: pick({ p443: true }) as EdgeChoice, host: IP })
    expect(taken).toContain(`https://${IP}:47843 {`)
    expect(taken).toContain('disable_tlsalpn_challenge')
    const self = edgeConfig({ choice: pick({ p443: true, p80: true }) as EdgeChoice, host: IP })
    expect(self).toContain('tls /home/hermesapp/edge-data/selfsigned/cert.pem /home/hermesapp/edge-data/selfsigned/key.pem')
    expect(self).not.toContain('acme')
    const domain = edgeConfig({ choice: pick({}) as EdgeChoice, host: 'nisso.example.com' })
    expect(domain).toContain('https://nisso.example.com {')
    expect(domain).not.toContain('shortlived')
    expect(edgeConfig({ choice: pick({ ips: [] }) as EdgeChoice, host: IP })).toContain('bind 0.0.0.0')
    expect(edgeConfig({ choice: pick({ p443: true, p80: true }, { forwarded80: true }) as EdgeChoice, host: IP })).toContain('alt_http_port 47880')
  })

  it('refuses text that could add a directive', () => {
    for (const host of ['x {\n', 'a b', 'a.b\nimport /etc/passwd', '']) {
      expect(edgeHostOk(host)).toBe(false)
      expect(() => edgeConfig({ choice: pick({}) as EdgeChoice, host })).toThrow()
    }
    expect(originOf('2001:db8::1', 443)).toBe('https://[2001:db8::1]')
  })

  it('the forward snippets name the address the solver listens on', () => {
    expect(challengeForwardSnippets().nginx).toContain('proxy_pass http://127.0.0.1:47880;')
    expect(challengeForwardSnippets().caddy).toContain('reverse_proxy 127.0.0.1:47880')
    expect(edgeConfig({ choice: pick({ p443: true, p80: true }, { forwarded80: true }) as EdgeChoice, host: IP })).toContain(`bind 127.0.0.1 ${IP}\n`)
    expect(edgeConfig({ choice: pick({ p443: true, p80: true, ips: [] }, { forwarded80: true }) as EdgeChoice, host: IP })).toContain('bind 0.0.0.0\n')
  })

  it('the firewall only adds our commented rules to an active ufw, and rate-limits SSH on a fresh box', () => {
    expect(HTTPS_FIREWALL).toContain('comment nisso-edge')
    expect(HTTPS_FIREWALL).toContain('ufw limit 22/tcp')
    expect(HTTPS_FIREWALL.indexOf('Status: active')).toBeLessThan(HTTPS_FIREWALL.indexOf('ufw default deny incoming'))
  })

  it('a repair writes only our commented rules again and never turns ufw on (run with a fake ufw)', async () => {
    const { execFileSync } = await import('node:child_process')
    const d = fs.mkdtempSync(join(os.tmpdir(), 'ufw-'))
    try {
      const run = (active: boolean) => {
        fs.writeFileSync(join(d, 'log'), '')
        fs.writeFileSync(
          join(d, 'ufw'),
          `#!/bin/sh\nif [ "$1" = status ]; then\n${active ? "echo 'Status: active'; echo '[ 1] 22/tcp ALLOW IN Anywhere'; echo '[ 2] 443/tcp ALLOW IN Anywhere # nisso-edge'; echo '[10] 80/tcp ALLOW IN Anywhere # nisso-edge'" : "echo 'Status: inactive'"}\nexit 0; fi\necho "$*" >> ${join(d, 'log')}\n`,
          { mode: 0o755 }
        )
        execFileSync('/bin/sh', ['-c', HTTPS_FIREWALL_AGAIN, 'sh', '47843', '1'], { env: { PATH: `${d}:/usr/bin:/bin` } })
        return fs.readFileSync(join(d, 'log'), 'utf8').trim().split('\n').filter(Boolean)
      }
      expect(run(true)).toEqual(['--force delete 10', '--force delete 2', 'allow 47843/tcp comment nisso-edge', 'allow 80/tcp comment nisso-edge'])
      expect(run(false)).toEqual([])
    } finally {
      fs.rmSync(d, { recursive: true, force: true })
    }
  })

  it('a probe that is not the expected JSON is refused', () => {
    const j = { ...P, ips: '203.0.113.7 10.0.0.2' }
    expect(parseEdgeProbe(JSON.stringify(j))?.ips).toEqual([IP, '10.0.0.2'])
    expect(parseEdgeProbe('null')).toBeNull()
    expect(parseEdgeProbe('{}')).toBeNull()
    expect(parseEdgeProbe(JSON.stringify({ ...j, p80: 'no' }))).toBeNull()
  })
})

describe('the self-signed certificate and its pin (D17)', () => {
  const servers: https.Server[] = []
  afterEach(async () => {
    await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(r))))
  })
  const serve = async (cert: { certPem: string; keyPem: string }, body: unknown = { nisso: true, id: 'vps-1' }) => {
    const seen: string[] = []
    const s = https.createServer({ cert: cert.certPem, key: cert.keyPem }, (req, res) => {
      seen.push(`${req.method} ${req.url}`)
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify(body))
    })
    servers.push(s)
    await new Promise<void>((r) => s.listen(0, '127.0.0.1', r))
    return { origin: `https://127.0.0.1:${(s.address() as AddressInfo).port}`, seen }
  }

  it('is valid for exactly its address and pinned by its key', () => {
    const c = makeSelfSigned(IP)
    const x = new X509Certificate(c.certPem)
    expect(x.checkIP(IP)).toBe(IP)
    expect(x.checkIP('203.0.113.8')).toBeUndefined()
    expect(x.verify(x.publicKey)).toBe(true)
    expect(spkiPin(c.certPem)).toBe(c.pin)
  })

  it('the pinned fetch accepts the pinned key, and refuses another one before a byte is sent', async () => {
    const good = makeSelfSigned('127.0.0.1')
    const other = makeSelfSigned('127.0.0.1')
    const a = await serve(good)
    const res = await pinnedFetch(a.origin, good.pin)(`${a.origin}/api/ping`, { method: 'POST', body: '{"a":1}' })
    expect(await res.json()).toEqual({ nisso: true, id: 'vps-1' })
    const b = await serve(other)
    await expect(pinnedFetch(b.origin, good.pin)(`${b.origin}/api/ping`)).rejects.toThrow(/pin mismatch/)
    expect(b.seen).toEqual([])
    // and only that origin
    await expect(pinnedFetch(a.origin, good.pin)(`${b.origin}/x`)).rejects.toThrow()
  })

  it('the pinned fetch carries bytes both ways unchanged', async () => {
    const c = makeSelfSigned('127.0.0.1')
    const s = https.createServer({ cert: c.certPem, key: c.keyPem }, (req, res) => void req.pipe(res))
    servers.push(s)
    await new Promise<void>((r) => s.listen(0, '127.0.0.1', r))
    const origin = `https://127.0.0.1:${(s.address() as AddressInfo).port}`
    const data = Uint8Array.from({ length: 512 }, (_, i) => i % 256)
    const res = await pinnedFetch(origin, c.pin)(`${origin}/x`, { method: 'POST', body: data })
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(data)
  })

  it('the ping names what is wrong: the id, another program, the certificate, no answer', async () => {
    const c = makeSelfSigned('127.0.0.1')
    const a = await serve(c)
    expect(await pingVps(a.origin, { expectId: 'vps-1', pin: c.pin })).toBe('ok')
    expect(await pingVps(a.origin, { expectId: 'vps-2', pin: c.pin })).toBe('wrongId')
    // What a newer one says beside that changes nothing.
    expect(await pingVps((await serve(c, { nisso: true, id: 'vps-1', api: 2 })).origin, { expectId: 'vps-1', pin: c.pin })).toBe('ok')
    expect(await pingVps(a.origin, { expectId: 'vps-1' })).toBe('noCert')
    const b = await serve(c, { hello: 1 })
    expect(await pingVps(b.origin, { pin: c.pin })).toBe('notNisso')
    expect(await pingVps('https://127.0.0.1:1', { timeoutMs: 500 })).toBe('unreachable')
    expect(await waitForPing(a.origin, { expectId: 'vps-1', pin: c.pin })).toBe('ok')
    expect(Math.abs((await certNotAfter(a.origin))! - c.notAfter)).toBeLessThan(2000)
  })

  it('edge selfsign keeps a good certificate, and edge status reads what is served', async () => {
    const dir = fs.mkdtempSync(join(os.tmpdir(), 'edge-'))
    try {
      const one = edgeSelfsign({ host: '127.0.0.1', edgeData: dir })
      expect(edgeSelfsign({ host: '127.0.0.1', edgeData: dir })).toEqual(one)
      expect(fs.statSync(join(dir, 'selfsigned', 'key.pem')).mode & 0o777).toBe(0o600)
      expect(edgeSelfsign({ host: '127.0.0.2', edgeData: dir }).pin).not.toBe(one.pin)
      const c = makeSelfSigned('127.0.0.1')
      const s = await serve(c)
      expect(await edgeStatus({ env: { HERMESAPP_PUBLIC_ORIGINS: s.origin } })).toMatchObject({ origin: s.origin, up: true, pin: c.pin })
      expect(await edgeStatus({ env: {} })).toMatchObject({ origin: null, up: false })
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('certificate watch (§7.6, D18)', () => {
  const H = 3600_000
  it('warns under 48 h, clears after a renewal, and logs an outage once; a self-signed one never warns', async () => {
    const events: string[] = []
    const failing = vi.fn()
    let s: EdgeStatus = { origin: 'https://x', host: 'x', port: 443, mode: 'acme', up: true, notAfter: 100 * H, issuer: null, pin: null }
    const w = startCertWatch({ env: {}, log: { append: (e: { event: string }) => void events.push(e.event), read: () => [] } as never, onFailing: failing, status: async () => s, now: () => 0 })
    await w.check()
    expect(failing).toHaveBeenLastCalledWith(false)
    s = { ...s, notAfter: 40 * H }
    await w.check()
    expect(failing).toHaveBeenLastCalledWith(true)
    s = { ...s, up: false }
    await w.check()
    await w.check()
    s = { ...s, up: true, notAfter: 160 * H }
    await w.check()
    expect(failing).toHaveBeenLastCalledWith(false)
    s = { ...s, mode: 'selfsigned', notAfter: H }
    await w.check()
    expect(failing).toHaveBeenLastCalledWith(false)
    w.stop()
    expect(events).toEqual(['cert.failing', 'edge.down', 'cert.renewed'])
  })
})
