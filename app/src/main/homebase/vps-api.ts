import { join } from 'node:path'
import { AuthRefused, AuthUnreachable, withSession } from '../../core/auth/session-client'
import type { SecretBox } from '../../core/host'
import { readHomeState } from '../../core/homebase/state'
import { readClientPair } from '../../core/sync/pair'
import type { VpsAuthLogEntry, VpsDevice, VpsPairingCode } from '../../shared/homebase'
import { decodeError, LocalizedError } from '../../shared/i18n/errors'
import { readMachineState, type MachineState } from '../../shared/machines-inbox'
import { vpsNet } from '../sync/vps-net'

/**
 * The Mac's own calls to the VPS's `/api/auth/*` (spec https pairing §6.3, §6.5, §6.9) with its device session (scope
 * `admin`): pairing codes, the device list, revoke, the audit log.
 */
export interface VpsApi {
  /** `view`: for this Mac's own view of the VPS, which may do there what the Mac's window may do here. */
  pairingCode(o?: { view?: boolean }): Promise<VpsPairingCode>
  devices(): Promise<VpsDevice[]>
  revoke(id: string): Promise<void>
  log(limit: number): Promise<VpsAuthLogEntry[]>
  /** What waits there and whether a bot is at work. Null: an older server, which does not say. */
  machine(): Promise<MachineState | null>
}

const TIMEOUT_MS = 10_000

export function vpsApi(o: { userData: string; box: SecretBox; fetch?: typeof fetch }): VpsApi {
  async function call<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<{ data: T; origin: string; deviceId: string }> {
    const st = readHomeState(join(o.userData, 'homebase'))
    const pair = readClientPair(o.userData, o.box)
    const vps = st?.peers.find((p) => p.id === pair?.hubId) ?? null
    if (!pair || !vps) throw new LocalizedError('sync.notPaired')
    const net = vpsNet(pair, vps, o.fetch)
    if (!net.auth || !pair.deviceId) throw new LocalizedError('homebase.edge.needsHttps')
    let res: Response
    try {
      res = await withSession(net.auth, (bearer) =>
        net.fetch(`${net.origin}${path}`, {
          method,
          redirect: 'error',
          headers: { authorization: `Bearer ${bearer}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(TIMEOUT_MS)
        })
      )
    } catch (e) {
      if (e instanceof AuthRefused) throw new LocalizedError('homebase.edge.macRevoked')
      if (e instanceof AuthUnreachable || e instanceof Error) throw new LocalizedError('homebase.edge.vpsDown')
      throw e
    }
    if (res.status === 401 || res.status === 403) throw new LocalizedError('homebase.edge.macRevoked')
    if (!res.ok) throw new LocalizedError('homebase.remoteFailed', { code: res.status, reason: path })
    return { data: (await res.json()) as T, origin: net.origin, deviceId: pair.deviceId }
  }

  return {
    async pairingCode(o = {}) {
      const { data, origin } = await call<{ code?: unknown; expiresAt?: unknown }>('POST', '/api/auth/pairing/start', o.view ? { view: true } : {})
      if (typeof data.code !== 'string' || typeof data.expiresAt !== 'number') throw new LocalizedError('homebase.edge.vpsDown')
      // The code rides in the fragment: it never reaches a server log (§6.3).
      return { code: data.code, expiresAt: data.expiresAt, url: `${origin}/pair#code=${encodeURIComponent(data.code)}` }
    },
    async devices() {
      const { data, deviceId } = await call<{ devices?: Omit<VpsDevice, 'self'>[] }>('GET', '/api/auth/devices')
      return (data.devices ?? []).map((d) => ({ ...d, self: d.id === deviceId }))
    },
    async revoke(id) {
      await call('POST', '/api/auth/devices/revoke', { id })
    },
    async log(limit) {
      const { data } = await call<{ entries?: VpsAuthLogEntry[] }>('GET', `/api/auth/log?limit=${limit}`)
      return data.entries ?? []
    },
    async machine() {
      try {
        return readMachineState((await call<unknown>('GET', '/api/auth/machine')).data)
      } catch (e) {
        const known = decodeError(e)
        if (known?.code === 'homebase.remoteFailed' && Number(known.params?.code) === 404) return null
        throw e
      }
    }
  }
}
