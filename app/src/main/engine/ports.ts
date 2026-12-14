import net from 'node:net'
import { LocalizedError } from '../../shared/i18n/errors'

/** The user's own engine dashboard, Hindsight and gateway ports: the built-in engine never binds them. */
export const RESERVED_PORTS = [9119, 8888, 9999] as const

const MAX_TRIES = 20

/** Bind `port` (0 = any) on 127.0.0.1, then release it; resolves the bound port, rejects when taken. */
export function listenOnce(port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer()
    s.unref()
    s.once('error', reject)
    s.listen({ port, host: '127.0.0.1', exclusive: true }, () => {
      const bound = (s.address() as net.AddressInfo).port
      s.close(() => resolve(bound))
    })
  })
}

/** `preferred` when it is free and not reserved; otherwise an OS-assigned free port that is not reserved. */
export async function pickPort(
  preferred: number | null,
  o: { reserved?: readonly number[]; listen?: (port: number) => Promise<number> } = {}
): Promise<number> {
  const reserved = o.reserved ?? RESERVED_PORTS
  const listen = o.listen ?? listenOnce
  if (preferred !== null && preferred > 0 && !reserved.includes(preferred)) {
    try {
      return await listen(preferred)
    } catch {
      /* taken: pick another */
    }
  }
  for (let i = 0; i < MAX_TRIES; i++) {
    let p: number
    try {
      p = await listen(0)
    } catch {
      continue
    }
    if (p > 0 && !reserved.includes(p)) return p
  }
  throw new LocalizedError('engine.noFreePort')
}
