// @vitest-environment node
import { expect, it } from 'vitest'
import { foreignRequest } from './web-guard'

const HOST = 'mac.tail1234.ts.net:19105'
const req = (headers: Record<string, string | undefined>, method = 'POST') => ({ method, headers: { host: HOST, ...headers } })

it('real clients pass: the paired phone, the guest view, another Nisso and older clients without any browser header', () => {
  for (const h of [
    {}, // Node's and old clients
    { host: undefined }, // no browser leaves it out
    { 'sec-fetch-site': 'none' }, // Electron's net.fetch
    { origin: `https://${HOST}`, 'sec-fetch-site': 'same-origin' }, // the phone's page
    { origin: `https://${HOST}` }, // its WebSocket, and Safari before 16.4
    { origin: 'null' }, { origin: 'null', 'sec-fetch-site': 'same-origin' }, // a no-referrer page in some browsers
    { host: 'mac.tail1234.ts.net', origin: 'https://mac.tail1234.ts.net' },
    { host: 'MAC.tail1234.ts.net:443', origin: 'https://mac.tail1234.ts.net' },
    { host: '127.0.0.1:9781' }, { host: 'localhost:9781', origin: 'http://localhost:9781' }, { host: '[::1]:9781' }
  ]) expect(foreignRequest(req(h), false), JSON.stringify(h)).toBe(false)
})

it('a Host that is neither this machine nor a tailnet name is refused, whatever the method (DNS rebinding)', () => {
  for (const host of ['evil.example', 'evil.example:9781', 'ts.net.evil.example', 'evilts.net', '127.0.0.1.nip.io:9781', 'localhost.evil.example', '127.0.0.1@evil.example', ''])
    for (const method of ['GET', 'POST']) expect(foreignRequest(req({ host }, method), false), `${method} ${host}`).toBe(true)
})

it('another site cannot post or open a socket; it can still link here', () => {
  for (const h of [
    { origin: 'https://evil.example' }, { origin: 'https://other.tail1234.ts.net' }, { origin: `https://mac.tail1234.ts.net` }, { origin: 'not a url' },
    { host: undefined, origin: 'https://evil.example' }, { 'sec-fetch-site': 'cross-site' }, { 'sec-fetch-site': 'same-site' }, { origin: 'null', 'sec-fetch-site': 'cross-site' },
    { host: '127.0.0.1:9781', origin: 'http://127.0.0.1:9782' } // a published app on this Mac
  ]) {
    expect(foreignRequest(req(h), false), JSON.stringify(h)).toBe(true)
    expect(foreignRequest(req(h, 'DELETE'), false), JSON.stringify(h)).toBe(true)
    expect(foreignRequest(req(h, 'GET'), true), JSON.stringify(h)).toBe(true)
    expect(foreignRequest(req(h, 'GET'), false), JSON.stringify(h)).toBe(false)
  }
})
