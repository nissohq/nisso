import { randomBytes } from 'node:crypto'
import { Resolver, promises as dns } from 'node:dns'
import http from 'node:http'
import https from 'node:https'
import { isIP } from 'node:net'
import { PING_HEADER } from '../../shared/sharing-protocol'

// Whether the public door is open, seen from the internet. This Mac's own resolver will not do: inside the tailnet it
// gives the address there, and it remembers that a name was not known a minute ago. So the name is asked for where it is
// kept, and the address it has there is asked, with the usual checks of the certificate.

const ASK_MS = 10_000
const LIMIT = 4096

type Lookup = (name: string) => Promise<string[]>

/** The addresses of a name under ts.net, from the name servers of ts.net. */
export const publicAddresses: Lookup = async (name) => {
  const servers = (await Promise.all((await dns.resolveNs('ts.net')).map((ns) => dns.resolve4(ns).catch(() => [])))).flat()
  if (servers.length === 0) return []
  const resolver = new Resolver({ timeout: 3000, tries: 2 })
  resolver.setServers(servers)
  const ask = (how: 'resolve4' | 'resolve6'): Promise<string[]> =>
    new Promise((resolve) => resolver[how](name, (e: Error | null, all: string[]) => resolve(e ? [] : all)))
  return [...(await ask('resolve4')), ...(await ask('resolve6'))]
}

/** Asks the door at this address for an echo; true only when that came back. Never throws. */
export async function reachable(origin: string, o: { signal?: AbortSignal; lookup?: Lookup } = {}): Promise<boolean> {
  try {
    const u = new URL('/guest/ping', origin)
    // A run from the sources has its door on this machine.
    const all = isIP(u.hostname) ? [u.hostname] : await (o.lookup ?? publicAddresses)(u.hostname)
    // One is enough: the guest's Mac chooses among them too.
    for (const address of all.slice(0, 4)) {
      if (o.signal?.aborted) return false
      if (await echoes(u, address, o.signal)) return true
    }
  } catch {
    // not yet
  }
  return false
}

function echoes(u: URL, address: string, signal?: AbortSignal): Promise<boolean> {
  const ping = randomBytes(16).toString('hex')
  return new Promise((resolve) => {
    const secure = u.protocol === 'https:'
    const req = (secure ? https : http).request({
      host: address, port: u.port || (secure ? 443 : 80), path: u.pathname, agent: false, signal: AbortSignal.any([AbortSignal.timeout(ASK_MS), ...(signal ? [signal] : [])]),
      headers: { Host: u.host, [PING_HEADER]: ping }, ...(secure ? { servername: u.hostname, rejectUnauthorized: true } : {})
    })
    const no = (): void => {
      resolve(false)
      req.destroy()
    }
    req.on('error', no)
    req.on('response', (res) => {
      let text = ''
      res.on('error', no)
      res.on('data', (d) => {
        text += d
        if (text.length > LIMIT) no()
      })
      res.on('end', () => {
        try {
          resolve(res.statusCode === 200 && (JSON.parse(text) as { ping?: unknown } | null)?.ping === ping)
        } catch {
          resolve(false)
        }
      })
    })
    req.end()
  })
}
