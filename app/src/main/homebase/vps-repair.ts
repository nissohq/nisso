import { SERVER_ENV } from '../../shared/legacy-names'
import fs from 'node:fs'
import { join } from 'node:path'
import { waitForPing, type PingState } from '../../core/auth/ping'
import type { Exec } from '../../core/exec'
import type { SecretBox } from '../../core/host'
import { readHomeState, wireState, writeHomeState } from '../../core/homebase/state'
import type { SshTransport } from '../../core/ssh/transport'
import { newPairSecrets, readClientPair, writeClientPair, type ClientPair } from '../../core/sync/pair'
import { EDGE_BIN, originOf, parseEdgeProbe, EDGE_PROBE, type EdgeChoice } from '../../core/vps/edge'
import { edgeSteps } from '../../core/vps/install-plan'
import { BRAIN_CLI } from '../../core/vps/units'
import type { HomeState, Peer, VpsAddressResult } from '../../shared/homebase'
import { LocalizedError } from '../../shared/i18n/errors'
import { StateFile } from '../state-file'
import { addressOf, edgePlan, knownHostsFile, pairedRunner, pairMac, readVpsTarget, VPS_TARGET_FILE, type VpsTarget } from './add-vps'

/**
 * Spec https pairing phase 4: the owner's repairs of a paired VPS, over the SSH target recorded when it was added.
 * Every one of them checks the new address from this Mac before anything recorded here changes, so a failed repair
 * leaves the connection the Mac had.
 */
export interface VpsRepairDeps {
  ssh: SshTransport
  /** ssh-keyscan of a new address. */
  exec: Exec
  userData: string
  appId: string
  box: SecretBox
  self: { id: string; name: string }
  /** Installs the pinned server pack (`updateVps`): a VPS from before the edge has none. */
  update: () => Promise<void>
  resolve4?: (host: string) => Promise<string[]>
  waitPing?: (origin: string, o: { expectId: string; pin?: string | null }) => Promise<PingState>
  onStep?: (labelKey: string) => void
}

type Runner = ReturnType<typeof pairedRunner>

function paired(d: Pick<VpsRepairDeps, 'userData' | 'box'>): { st: HomeState; vps: Peer; pair: ClientPair } {
  const st = readHomeState(join(d.userData, 'homebase'))
  const target = readVpsTarget(d.userData)
  const vps = st?.peers.find((p) => p.kind === 'vps' && p.id === target?.peerId)
  // A VPS of its own cannot be rebuilt from this Mac: with the key file lost, a new device key is enough.
  const pair = readClientPair(d.userData, d.box) ?? (st?.separate && vps ? { ...newPairSecrets(), hubUrl: vps.url, hubId: vps.id } : null)
  if (!st || st.mode !== 'shared' || !vps || !pair) throw new LocalizedError('sync.notPaired')
  return { st, vps, pair }
}

/** Private, loopback, link-local and shared (100.64/10: CGNAT and the tailnet) ranges: not a public address. */
const PRIVATE4 = /^(10\.|127\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|0\.)/

async function publicIpOf(r: Runner): Promise<string> {
  const probe = parseEdgeProbe(await r.run(r.sudo(['sh', '-c', EDGE_PROBE])))
  const ip = probe?.ips.find((x) => !PRIVATE4.test(x))
  // Behind the provider's NAT no interface has it: the owner types it.
  if (!ip) throw new LocalizedError('homebase.edge.needPublicIp')
  return ip
}

const OWN_BRAIN = `if grep -q "^${SERVER_ENV.PUBLIC_ORIGINS}=" "$1" 2>/dev/null; then echo own; fi`

/** Sets up (or moves) the edge, checks it from here, then records it. `pairMac`: a new device key as well. */
async function setAddress(
  d: VpsRepairDeps,
  r: Runner,
  o: { publicHost: string; domain?: string; forwarded80?: boolean; keepPort?: number; newKey: boolean; target?: Partial<VpsTarget>; failCodes: { unreachable: string } }
): Promise<VpsAddressResult> {
  const { st, vps, pair } = paired(d)
  const ownBrain = (await r.run(r.sudo(['sh', '-c', OWN_BRAIN, 'sh', `/etc/default/${d.appId}-brain`]))).trim() === 'own'
  const edgeUnit = `${d.appId}-edge`
  // Our own edge must not count as "port taken"; it comes back at once if the check refuses.
  if (ownBrain) await r.run(r.sudo(['sh', '-c', 'systemctl stop "$1" 2>/dev/null || true', 'sh', edgeUnit]))
  let plan: { choice: EdgeChoice; host: string }
  try {
    plan = await edgePlan({ host: o.publicHost, domain: o.domain, forwarded80: o.forwarded80, keepPort: o.keepPort, ownBrain }, d, r.run, r.sudo)
  } catch (e) {
    if (ownBrain) await r.run(r.sudo(['sh', '-c', 'systemctl start "$1" 2>/dev/null || true', 'sh', edgeUnit])).catch(() => '')
    throw e
  }
  for (const step of edgeSteps({ appId: d.appId, choice: plan.choice, host: plan.host })) {
    d.onStep?.(step.label)
    await r.run(r.sudo(step.argv), step.stdin)
  }
  const origin = originOf(plan.host, plan.choice.port)
  let pin: string | undefined
  if (plan.choice.acme.mode === 'selfsigned') {
    pin = (JSON.parse(await r.run([BRAIN_CLI, 'edge', 'selfsign', plan.host])) as { pin?: string }).pin
    if (typeof pin !== 'string' || !pin) throw new LocalizedError('homebase.remoteFailed', { code: 0, reason: 'edge pin' })
  }
  const device = o.newKey || !pair.deviceId || !pair.deviceKey ? await pairMac(r.run, d.self) : { deviceId: pair.deviceId, deviceKey: pair.deviceKey }
  const reach = await (d.waitPing ?? ((x, y) => waitForPing(x, y)))(origin, { expectId: vps.id, pin: pin ?? null })
  if (reach === 'wrongId' || reach === 'notNisso') throw new LocalizedError('homebase.edge.wrongServer')
  if (reach !== 'ok') throw new LocalizedError(reach === 'noCert' ? 'homebase.edge.repairNoCert' : o.failCodes.unreachable, { port: String(plan.choice.port) })

  const next: HomeState = {
    ...st,
    peers: st.peers.map((p) => (p.id === vps.id ? { ...p, transport: 'https', url: origin, address: addressOf(plan.host, plan.choice.port, pin) } : p))
  }
  await r.run([BRAIN_CLI, 'move', 'state', JSON.stringify(wireState(next))])
  const dir = join(d.userData, 'homebase')
  writeHomeState(dir, next)
  if (o.target) {
    const { peerId, host, user, keyFile, altHost } = r.t
    new StateFile(join(dir, VPS_TARGET_FILE)).write({ peerId, host, user, keyFile, ...(altHost ? { altHost } : {}), ...o.target } satisfies VpsTarget, 0o600)
  }
  const { pin: _old, ...rest } = pair
  writeClientPair(d.userData, d.box, { ...rest, ...device, hubUrl: origin, hubId: vps.id, ...(pin ? { pin } : {}) })
  return { url: origin, changed: origin !== pair.hubUrl, phonesOk: !pin }
}

/** The checked ed25519 host keys of `known_hosts` (key material only). */
function knownKeys(file: string): string[] {
  try {
    return fs.readFileSync(file, 'utf8').split('\n').map((l) => l.trim().split(/\s+/)).filter((f) => f.length >= 3 && f[1] === 'ssh-ed25519').map((f) => f[2])
  } catch {
    return []
  }
}

/** §7.7: the new address must show the host key this Mac already trusts; then `known_hosts` knows it under both names. */
async function trustSameHost(d: Pick<VpsRepairDeps, 'exec' | 'userData'>, host: string): Promise<void> {
  const file = knownHostsFile(d.userData)
  const known = knownKeys(file)
  const scan = await d.exec('ssh-keyscan', ['-t', 'ed25519', host])
  const keys = scan.stdout.split('\n').map((l) => l.trim().split(/\s+/)).filter((f) => f.length >= 3 && f[1] === 'ssh-ed25519').map((f) => f[2])
  if (!keys.length) throw new LocalizedError('homebase.remoteFailed', { code: scan.code, reason: scan.stderr.trim().slice(0, 300) })
  const same = keys.find((k) => known.includes(k))
  if (!same) throw new LocalizedError('homebase.edge.hostKeyMismatch')
  const line = `${host} ssh-ed25519 ${same}`
  const text = fs.readFileSync(file, 'utf8')
  if (!text.split('\n').some((l) => l.trim() === line)) fs.writeFileSync(file, `${text.replace(/\n*$/, '\n')}${line}\n`, { mode: 0o600 })
}

const HOST = /^[A-Za-z0-9][A-Za-z0-9.:_-]*$/

/**
 * §8.7 "Also reach the VPS without Tailscale": the edge beside `tailscale serve`, checked over the public internet, and
 * only then used. Tailscale, its listener and the SSH target stay. `publicHost` only when it cannot be found (NAT).
 */
export async function publishVps(o: { publicHost?: string; domain?: string }, d: VpsRepairDeps): Promise<VpsAddressResult> {
  const { vps } = paired(d)
  if (vps.transport === 'https') throw new LocalizedError('homebase.edge.alreadyPublic')
  if (o.publicHost && !HOST.test(o.publicHost)) throw new LocalizedError('homebase.sshTarget')
  const r = pairedRunner(d)
  const has = (await r.run(r.sudo(['sh', '-c', 'test -x "$1" && echo yes || true', 'sh', EDGE_BIN]))).trim() === 'yes'
  if (!has) await d.update()
  const publicHost = o.publicHost || (await publicIpOf(r))
  // The public address shows the same host key: SSH can fall back to it when Tailscale is turned off later.
  const alt = await trustSameHost(d, publicHost).then(() => true, () => false)
  return setAddress(d, r, { publicHost, domain: o.domain, newKey: true, target: alt ? { altHost: publicHost } : undefined, failCodes: { unreachable: 'homebase.edge.publishUnreachable' } })
}

/** "Repair connection": a new device key for this Mac over SSH (it was revoked, or its key is gone). */
export async function repairConnection(d: VpsRepairDeps): Promise<void> {
  const { vps, pair } = paired(d)
  if (vps.transport !== 'https') throw new LocalizedError('homebase.edge.needsHttps')
  const r = pairedRunner(d)
  const info = JSON.parse((await r.run([BRAIN_CLI, 'move', 'info'])) || '{}') as { id?: string }
  if (info.id !== vps.id) throw new LocalizedError('homebase.edge.wrongServer')
  const device = await pairMac(r.run, d.self)
  const pin = vps.address?.pin ? (JSON.parse(await r.run([BRAIN_CLI, 'edge', 'selfsign', vps.address.host])) as { pin?: string }).pin : undefined
  const { pin: _old, ...rest } = pair
  if (pin && vps.address && pin !== vps.address.pin) {
    const dir = join(d.userData, 'homebase')
    const st = readHomeState(dir)!
    writeHomeState(dir, { ...st, peers: st.peers.map((p) => (p.id === vps.id ? { ...p, address: { ...p.address!, pin } } : p)) })
  }
  writeClientPair(d.userData, d.box, { ...rest, ...device, hubUrl: vps.url, hubId: vps.id, ...(pin ? { pin } : {}) })
}

/** §7.6: the coexistence check again and the edge written again (the certificate does not renew, a port was taken). */
export async function rechooseEdge(o: { forwarded80?: boolean }, d: VpsRepairDeps): Promise<VpsAddressResult> {
  const { vps } = paired(d)
  if (vps.transport !== 'https' || !vps.address) throw new LocalizedError('homebase.edge.needsHttps')
  const r = pairedRunner(d)
  const domain = vps.address.kind === 'domain' ? vps.address.host : undefined
  const publicHost = domain ? await (d.resolve4 ?? lookup4)(domain).then((a) => a[0] ?? domain, () => domain) : vps.address.host
  return setAddress(d, r, { publicHost, domain, forwarded80: o.forwarded80, keepPort: vps.address.port, newKey: false, failCodes: { unreachable: 'homebase.edge.repairUnreachable' } })
}

async function lookup4(host: string): Promise<string[]> {
  const dns = await import('node:dns/promises')
  return (await dns.lookup(host, { family: 4, all: true })).map((a) => a.address)
}

/** §7.7, D19: the VPS has a new IP. The SSH host key must be the known one; device keys stay, phones need a new QR. */
export async function changeVpsAddress(host: string, d: VpsRepairDeps): Promise<VpsAddressResult> {
  const { vps } = paired(d)
  if (!HOST.test(host)) throw new LocalizedError('homebase.sshTarget')
  if (vps.transport !== 'https' || !vps.address) throw new LocalizedError('homebase.edge.needsHttps')
  await trustSameHost(d, host)
  const old = pairedRunner(d)
  // SSH goes to the new address from here (the tailnet name of a migrated VPS stays first).
  const onTailnet = /\.ts\.net$/i.test(old.t.host)
  const { altHost: _alt, ...plain } = old.t
  const t = { ...plain, host }
  const run = async (argv: string[], stdin?: string): Promise<string> => {
    const res = await d.ssh.run(t, argv, stdin)
    if (res.code !== 0) throw new LocalizedError('homebase.remoteFailed', { code: res.code, reason: res.stderr.trim().slice(0, 300) })
    return res.stdout
  }
  const r: Runner = { ...old, run }
  const info = JSON.parse((await run([BRAIN_CLI, 'move', 'info'])) || '{}') as { id?: string }
  if (info.id !== vps.id) throw new LocalizedError('homebase.edge.wrongServer')
  return setAddress(d, r, {
    publicHost: host,
    domain: vps.address.kind === 'domain' ? vps.address.host : undefined,
    keepPort: vps.address.port,
    newKey: false,
    target: onTailnet ? { altHost: host } : { host },
    failCodes: { unreachable: 'homebase.edge.repairUnreachable' }
  })
}

/**
 * D26: after another Mac was removed, the sync token and key it also held are replaced. Both machines seal their
 * secrets again with the new key on the next pass (the key's fingerprints no longer match).
 */
export async function rotateSyncKey(d: Pick<VpsRepairDeps, 'ssh' | 'userData' | 'appId' | 'box' | 'self'>): Promise<void> {
  const { st, pair } = paired(d)
  // A VPS of its own has no sync to give a key to: this would pair the two.
  if (st.separate) throw new LocalizedError('homebase.ownVpsApart')
  const r = pairedRunner(d)
  const secrets = newPairSecrets()
  await r.run([BRAIN_CLI, 'sync', 'pair'], JSON.stringify({ macId: d.self.id, ...secrets }))
  // Recorded before the restart: from here on only the new pair is valid on the VPS.
  writeClientPair(d.userData, d.box, { ...pair, ...secrets })
  await r.run(r.sudo(['/usr/bin/systemctl', 'restart', `${d.appId}-brain`]))
}
