import { join } from 'node:path'
import { AUTH_LOG_FILE, authLog } from '../core/auth/audit'
import { isKeyAlg } from '../core/auth/keys'
import { DeviceStore } from '../main/mobile/devices'
import { StateFile } from '../main/state-file'

const ID = /^[0-9a-f]{16}$/

/**
 * `brain-cli devices …` (spec https pairing §6.3, §6.5): the installing Mac pairs over SSH (`add`, stdin JSON),
 * and break-glass without a Mac (`list`, `revoke <id>`, `revoke-all`, `pair-code`). The running brain re-reads the
 * device file on its next request, so a revoke here closes that device's sessions and sockets there too.
 */
export async function devicesCommand(o: { dataDir: string; stdin: () => Promise<string> }, sub: string, args: string[]): Promise<unknown | null> {
  const devices = new DeviceStore(new StateFile(join(o.dataDir, 'mobile-devices.json')))
  const log = authLog(join(o.dataDir, AUTH_LOG_FILE))
  if (sub === 'add' && !args.length) {
    const p = JSON.parse(await o.stdin()) as { name?: unknown; kind?: unknown; machineId?: unknown; alg?: unknown; publicKey?: unknown }
    // Over SSH only a Mac pairs this way; phones and views pair with a code.
    if (p.kind !== 'mac' || !isKeyAlg(p.alg) || typeof p.publicKey !== 'string' || typeof p.machineId !== 'string') throw new Error('devices add: bad input')
    const d = devices.addKeyDevice({ name: typeof p.name === 'string' ? p.name : 'Mac', kind: 'mac', machineId: p.machineId, alg: p.alg, publicKey: p.publicKey })
    log.append({ event: 'pair', deviceId: d.id, name: d.name, kind: d.kind, reason: 'ssh' })
    return { deviceId: d.id }
  }
  if (sub === 'list' && !args.length) return { devices: devices.list() }
  if (sub === 'revoke' && args.length === 1 && ID.test(args[0])) {
    const d = devices.get(args[0])
    if (!d || !devices.revoke(d.id)) throw new Error('devices revoke: no such device')
    log.append({ event: 'revoke', deviceId: d.id, name: d.name, kind: d.kind, reason: 'ssh' })
    return { ok: true }
  }
  if (sub === 'revoke-all' && !args.length) {
    const ids = devices.revokeAll()
    log.append({ event: 'revoke', reason: 'ssh all', count: ids.length })
    return { revoked: ids.length }
  }
  // The code goes to the SSH user's terminal only (never a log line).
  if (sub === 'pair-code' && !args.length) return devices.startPairing()
  return null
}
