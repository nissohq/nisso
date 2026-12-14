import type { IncomingMessage } from 'node:http'

// The doors behind `tailscale serve` listen on 127.0.0.1, where a web page open on this Mac can reach them too: by a name
// it rebinds to 127.0.0.1 (then it may even send the Tailscale header itself), or with a plain cross-site request. The
// phone's page, a guest and another Nisso never look like that.

/** This machine by its loopback address, or its tailnet name: `tailscale serve` (https) passes on the Host it was asked for. */
const OWN_HOST = /^(127\.0\.0\.1|localhost|\[::1\]|[a-z0-9-]+(\.[a-z0-9-]+)*\.ts\.net)(:\d{1,5})?$/i

/**
 * True for a request some other web page makes. `upgrade`: a WebSocket, judged like a POST though it is a GET. Clients that
 * are no browsers send neither Origin nor Sec-Fetch-Site, so a missing header never refuses.
 */
export function foreignRequest(req: Pick<IncomingMessage, 'method' | 'headers'>, upgrade: boolean): boolean {
  const host = req.headers.host
  if (host !== undefined && !OWN_HOST.test(host)) return true
  if (!upgrade && (req.method === 'GET' || req.method === 'HEAD')) return false
  const site = req.headers['sec-fetch-site']
  if (site !== undefined && site !== 'same-origin' && site !== 'none') return true
  const origin = req.headers.origin
  // `null`: some browsers send it for our own page, which has `Referrer-Policy: no-referrer`. It tells nothing.
  if (origin === undefined || origin === 'null') return false
  try {
    const u = new URL(origin)
    return u.host !== new URL(`${u.protocol}//${host ?? ''}`).host
  } catch {
    return true
  }
}
