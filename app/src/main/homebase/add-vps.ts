import { VPS_USER } from '../../shared/legacy-names'
import { NotIdle } from './auto-update'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import { isIP } from 'node:net'
import { join } from 'node:path'
import type { Exec } from '../../core/exec'
import { readHomeState, wireState, writeHomeState } from '../../core/homebase/state'
import { newMacDeviceKey } from '../../core/auth/keys'
import { waitForPing, type PingState } from '../../core/auth/ping'
import { chooseEdge, EDGE_PROBE, edgeHostOk, isRefusal, originOf, parseEdgeProbe, type EdgeChoice } from '../../core/vps/edge'
import type { SecretBox } from '../../core/host'
import { HUB_PAIR_FILE, newPairSecrets, readClientPair, writeClientPair, type ClientPair } from '../../core/sync/pair'
import { SYNC_DIR } from '../../core/sync/hub-store'
import { seedCounts, type SeedCounts, type SeedManifest } from '../../core/sync/seed'
import type { SshTarget, SshTransport } from '../../core/ssh/transport'
import { INSTALL_STEP_KEYS, installPlan, updateSteps } from '../../core/vps/install-plan'
import { parsePreflight, PREFLIGHT_CMDS } from '../../core/vps/preflight'
import { browserStep } from '../../core/vps/browser'
import { BRAIN_CLI, VPS_PATHS } from '../../core/vps/units'
import { ENGINE_RELEASE_PUBLIC_KEY, requireReleaseKey } from '../engine/release-key'
import { sha256File, verifyPackSignature } from '../engine/verify'
import { sharesBots, type AddVpsInput, type HomeState, type Peer, type PeerAddress, type PeerTransport, type VpsProbeResult } from '../../shared/homebase'
import { LocalizedError } from '../../shared/i18n/errors'
import { StateFile } from '../state-file'
import { knownHostsFile, rememberHostKey, trustHostKey } from './host-key'

/** `<userData>/homebase/vps.json`: how to reach the VPS over SSH (no secret: the key is a path the user picked). */
export const VPS_TARGET_FILE = 'vps.json'
const REMOTE_PACK_DIR = `/var/tmp/${VPS_USER}-pack`
export const ENSURE_RSYNC = 'command -v rsync >/dev/null 2>&1 || { apt-get update && apt-get install -y --no-upgrade rsync; }'
const HOST = /^[A-Za-z0-9][A-Za-z0-9.:_-]*$/

export interface VpsTarget {
  peerId: string
  host: string
  user: string
  keyFile: string
  /** A VPS added over Tailscale that also got its public address (spec https pairing §8.7): SSH when the tailnet name fails. */
  altHost?: string
}

export { knownHostsFile }

export function readVpsTarget(userData: string): (SshTarget & { peerId: string; altHost?: string }) | null {
  const v = new StateFile(join(userData, 'homebase', VPS_TARGET_FILE)).read<Partial<VpsTarget> | null>(null)
  if (!v || typeof v.host !== 'string' || typeof v.user !== 'string' || typeof v.keyFile !== 'string' || typeof v.peerId !== 'string') return null
  return { host: v.host, user: v.user, keyFile: v.keyFile, peerId: v.peerId, knownHostsFile: knownHostsFile(userData), ...(typeof v.altHost === 'string' ? { altHost: v.altHost } : {}) }
}

/** ssh's own connect errors only: the command never started there, so running it again elsewhere is safe. */
const NO_ROUTE = /ssh: (could not resolve hostname|connect to host)/i

/** §8.7: the same call on the VPS's public host when its tailnet name does not resolve or answer (Tailscale is off). */
export function withAltHost(ssh: SshTransport): SshTransport {
  const alt = (t: SshTarget): SshTarget | null => {
    const h = (t as { altHost?: unknown }).altHost
    return typeof h === 'string' && h && h !== t.host ? { ...t, host: h } : null
  }
  const copy = async (go: (t: SshTarget) => Promise<void>, t: SshTarget): Promise<void> => {
    try {
      await go(t)
    } catch (e) {
      const a = alt(t)
      if (!a || !NO_ROUTE.test(e instanceof Error ? e.message : String(e))) throw e
      await go(a)
    }
  }
  return {
    async run(t, argv, stdin, o) {
      const r = await ssh.run(t, argv, stdin, o)
      const a = alt(t)
      return r.code === 255 && a && NO_ROUTE.test(r.stderr) ? ssh.run(a, argv, stdin, o) : r
    },
    push: (t, l, r) => copy((x) => ssh.push(x, l, r), t),
    pull: (t, r, l) => copy((x) => ssh.pull(x, r, l), t)
  }
}

export interface AddVpsDeps {
  ssh: SshTransport
  /** Local commands (ssh-keyscan: the host key is checked before the first command, host-key.ts). */
  exec: Exec
  userData: string
  appId: string
  /**
   * The server pack on this Mac for the VPS's arch: the pinned release asset, downloaded and verified into userData
   * (server-pack.ts), or a local dir in development. Its dir is pushed to the VPS whole.
   */
  pack: (arch: 'x64' | 'arm64') => { dir: string; file: string } | Promise<{ dir: string; file: string }>
  /** This Mac's own peer for the transport (an https home: no URL, no address; spec https pairing §8.2). */
  selfPeer: (transport?: PeerTransport) => Peer
  /** This Mac's Tailscale login: the VPS bridge's gate 1 accepts only it (I8a). Tailnet only. */
  ownerLogin: () => string
  /** The IPv4 a host name resolves to on this Mac (spec https pairing §7.2: the address used for SSH); default DNS. */
  resolve4?: (host: string) => Promise<string[]>
  /** §8.1 step 6: waits for the edge's `/api/ping` with the VPS's id (up to 120 s); injectable for tests. */
  waitPing?: (origin: string, o: { expectId: string; pin?: string | null }) => Promise<PingState>
  /** This Mac's memory backend: the VPS installs Hindsight's pack and unit only for Hindsight (default Nisso memory). */
  memory?: () => 'nisso' | 'hindsight' | 'none'
  /** The Linux Hindsight pack for the VPS (its own signed asset); null when none is pinned. */
  memoryPack?: (arch: 'x64' | 'arm64') => Promise<{ dir: string; file: string } | null>
  /** The release key that signs the server pack (`<file>.sig`); default the engine release key (I8f). */
  publicKey?: string | null
  now?: () => number
  onStep?: (labelKey: string) => void
  /**
   * Spec 2026-12-12: the VPS joins in shared mode (both machines run; bots are shared). It is paired for the sync
   * (token + key; `box` seals the Mac's copy) and seeded once with this Mac's bots (`seed` collects them into a dir).
   * The app always passes this; without it the old one-home pairing is written (kept only for its tests).
   */
  shared?: {
    box: SecretBox
    /** Collects this Mac's shared set into `outDir`; `botsToo: false` lists only the messaging bots it runs. */
    seed: (outDir: string, opts?: { botsToo: boolean }) => Promise<SeedManifest>
    /** Lays a seed dir from the VPS down on this Mac (the "keep the VPS's bots" choice); differing files are kept aside. */
    applyHere?: (dir: string) => Promise<SeedCounts>
  }
  /** From scratch (`fresh`): all that the VPS gets of this Mac. */
  owner?: () => { owner: string; language: string }
}

/** A VPS that shares its bots with a Mac: whatever is made there would go over to that Mac. */
const SHARES = `if [ -e "${VPS_PATHS.brainData}/${SYNC_DIR}/${HUB_PAIR_FILE}" ]; then echo yes; fi`

/** A root shell's look at the brain's engine home: own bots, and the main bot's soul. Fresh installs print "0 0". */
export const HOME_PROBE =
  `h=/home/${VPS_USER}/brain/engine/home; n=0; if [ -d "$h/profiles" ]; then n=$(ls -A "$h/profiles" | grep -v "^default$" | grep -vc "^\\." || true); fi; ` +
  's=0; if [ -s "$h/SOUL.md" ] || [ -s "$h/memories/MEMORY.md" ]; then s=1; fi; echo "$n $s"'

/** The bots a VPS already holds (§13.1 reinstall), or 0. */
async function vpsBots(run: (argv: string[]) => Promise<string>, sudo: (argv: string[]) => string[]): Promise<number> {
  const [n, s] = (await run(sudo(['sh', '-c', HOME_PROBE]))).trim().split(/\s+/).map((x) => Number.parseInt(x, 10) || 0)
  return (n ?? 0) + (s ?? 0)
}

const SEED_STAGE = `/var/tmp/${VPS_USER}-seed`

/**
 * §13.1 reinstall, "keep the VPS's bots": the VPS collects its shared set into a brain scratch dir, root hands a copy
 * to the SSH user's staging dir, this Mac pulls it and lays it down (its own differing files kept aside), and the
 * counts on both sides must match.
 */
async function takeVpsBots(o: {
  outDir: string
  run: (argv: string[], stdin?: string) => Promise<string>
  sudo: (argv: string[]) => string[]
  user: string
  keepVps: { applyHere: (dir: string) => Promise<SeedCounts>; pull: (remoteDir: string, localDir: string) => Promise<void> }
}): Promise<void> {
  const scratch = (JSON.parse(await o.run([BRAIN_CLI, 'move', 'scratch', `collect-${Date.now()}`])) as { dir?: string }).dir
  if (typeof scratch !== 'string' || !scratch.startsWith(`/home/${VPS_USER}/`)) throw new LocalizedError('homebase.remoteFailed', { code: 0, reason: 'collect scratch' })
  await o.run([BRAIN_CLI, 'sync', 'collect', scratch])
  await o.run(o.sudo(['sh', '-c', 'rm -rf "$1" && mkdir -m 700 "$1" && cp -R "$2"/. "$1"/ && chown -R "$3" "$1" && rm -rf "$2"', 'sh', SEED_STAGE, scratch, o.user]))
  const local = `${o.outDir}-from-vps`
  try {
    await o.keepVps.pull(SEED_STAGE, local)
    await o.run(o.sudo(['rm', '-rf', SEED_STAGE]))
    const want = seedCounts(JSON.parse(fs.readFileSync(join(local, 'seed.json'), 'utf8')) as SeedManifest)
    const got = await o.keepVps.applyHere(local)
    if (got.bots !== want.bots || got.skills !== want.skills || got.memories !== want.memories) {
      throw new LocalizedError('homebase.seedMismatch', { mac: `${got.bots}/${got.skills}/${got.memories}`, vps: `${want.bots}/${want.skills}/${want.memories}` })
    }
  } finally {
    fs.rmSync(local, { recursive: true, force: true })
  }
}

/**
 * §13.1: the Mac's shared set goes to the VPS once. It is pushed into a staging dir as the SSH user, handed to
 * the VPS user by root (a scratch dir of the brain), laid down by `brain-cli sync seed`, and the counts on both
 * sides are compared (bots, skills, memories).
 */
async function seedVps(o: {
  seed: (outDir: string, opts?: { botsToo: boolean }) => Promise<SeedManifest>
  /** §13.1 reinstall: keep the VPS's bots; this Mac takes them (applyHere) and sends only its messaging bots. */
  keepVps?: { applyHere: (dir: string) => Promise<SeedCounts>; pull: (remoteDir: string, localDir: string) => Promise<void> }
  outDir: string
  run: (argv: string[], stdin?: string) => Promise<string>
  sudo: (argv: string[]) => string[]
  push: (localDir: string, remoteDir: string) => Promise<void>
  /** The SSH user: the staging dir is theirs (rsync runs as them), and only theirs. */
  user: string
}): Promise<void> {
  try {
    if (o.keepVps) await takeVpsBots({ ...o, keepVps: o.keepVps })
    const manifest = await o.seed(o.outDir, { botsToo: !o.keepVps })
    const scratch = (JSON.parse(await o.run([BRAIN_CLI, 'move', 'scratch', `seed-${Date.now()}`])) as { dir?: string }).dir
    if (typeof scratch !== 'string' || !scratch.startsWith(`/home/${VPS_USER}/`)) throw new LocalizedError('homebase.remoteFailed', { code: 0, reason: 'seed scratch' })
    await o.run(o.sudo(['sh', '-c', 'rm -rf "$1" && mkdir -m 700 "$1" && chown "$2" "$1"', 'sh', SEED_STAGE, o.user]))
    await o.push(o.outDir, SEED_STAGE)
    await o.run(o.sudo(['sh', '-c', `cp -R "$1"/. "$2"/ && chown -R ${VPS_USER}:${VPS_USER} "$2" && rm -rf "$1"`, 'sh', SEED_STAGE, scratch]))
    const r = JSON.parse(await o.run([BRAIN_CLI, 'sync', 'seed', scratch])) as { counts?: { bots?: number; skills?: number; memories?: number } }
    if (o.keepVps) return
    const want = seedCounts(manifest)
    const got = { bots: r.counts?.bots ?? -1, skills: r.counts?.skills ?? -1, memories: r.counts?.memories ?? -1 }
    if (got.bots !== want.bots || got.skills !== want.skills || got.memories !== want.memories) {
      throw new LocalizedError('homebase.seedMismatch', { mac: `${want.bots}/${want.skills}/${want.memories}`, vps: `${got.bots}/${got.skills}/${got.memories}` })
    }
  } finally {
    fs.rmSync(o.outDir, { recursive: true, force: true })
  }
}

/** A tailnet DNS name as `tailscale status` reports it (no IP, no trailing dot, at least two labels). */
const DNS = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i

/** I8f: the server pack's sha256, once its ed25519 signature checks out (the same rule as engine packs). */
export async function verifyServerPack(file: string, publicKey: string | null): Promise<string> {
  const key = requireReleaseKey(publicKey)
  let sig: string
  try {
    sig = fs.readFileSync(`${file}.sig`, 'utf8')
  } catch {
    throw new LocalizedError('engine.packSignature')
  }
  const sha = await sha256File(file)
  if (!verifyPackSignature(sha, sig, key)) throw new LocalizedError('engine.packSignature')
  return sha
}

/** The VPS's own browser. A server that cannot get it now goes without: the next update brings it. */
async function installBrowser(o: { appId: string; run: (argv: string[]) => Promise<string>; sudo: (argv: string[]) => string[]; onStep?: (labelKey: string) => void }, arch: 'x64' | 'arm64'): Promise<void> {
  o.onStep?.(INSTALL_STEP_KEYS.browser)
  await o.run(o.sudo(browserStep(o.appId, arch))).catch((e) => console.error("The VPS's browser could not be installed:", e instanceof Error ? e.message : e))
}

const REMOTE_MEMORY_DIR = `/var/tmp/${VPS_USER}-memory-pack`

/** As the server pack's UNPACK (install-plan.ts): root checks its own copy, unpacks beside, then swaps. $1 = sha256, $2 = the pushed file, $3 = the pack's dir, $4 = its owner. */
export const UNPACK_MEMORY =
  'set -eu; r="$3"; command -v xz >/dev/null 2>&1 || { apt-get update && apt-get install -y --no-upgrade xz-utils; }; ' +
  'if [ ! -e "$r" ] && [ -e "$r.old" ]; then mv "$r.old" "$r"; fi; rm -rf "$r.new" "$r.old"; ' +
  'd=$(mktemp -d /var/tmp/pack.XXXXXX); trap \'rm -rf "$d" "$r.new"\' EXIT; install -m 0600 -o root -g root "$2" "$d/pack"; ' +
  'printf "%s  %s\\n" "$1" "$d/pack" | sha256sum -c --status -; mkdir -m 0755 "$r.new"; tar -xJ --no-same-owner -f "$d/pack" -C "$r.new"; ' +
  'printf "%s\\n" "$1" > "$r.new/.sha256"; chown -R "$4:$4" "$r.new"; if [ -e "$r" ]; then mv "$r" "$r.old"; fi; mv "$r.new" "$r"; rm -rf "$r.old"'

/** The Linux Hindsight pack on the VPS; nothing is sent when it is there already. */
async function installMemoryPack(o: {
  ssh: SshTransport
  target: SshTarget
  run: (argv: string[], stdin?: string) => Promise<string>
  sudo: (argv: string[]) => string[]
  pack: { dir: string; file: string }
  publicKey?: string | null
  onStep?: (labelKey: string) => void
}): Promise<void> {
  o.onStep?.(INSTALL_STEP_KEYS.memoryPack)
  const sha = await verifyServerPack(join(o.pack.dir, o.pack.file), o.publicKey === undefined ? ENGINE_RELEASE_PUBLIC_KEY : o.publicKey)
  const has = await o.run(o.sudo(['sh', '-c', 'cat "$1/.sha256" 2>/dev/null || true', 'sh', VPS_PATHS.memoryPack]))
  if (has.trim() === sha) return
  await o.ssh.push(o.target, o.pack.dir, REMOTE_MEMORY_DIR)
  await o.run(o.sudo(['sh', '-c', UNPACK_MEMORY, 'sh', sha, `${REMOTE_MEMORY_DIR}/${o.pack.file}`, VPS_PATHS.memoryPack, VPS_USER]))
  await o.run(o.sudo(['rm', '-rf', REMOTE_MEMORY_DIR]))
}

const slug = (name: string): string =>
  name
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 30) || VPS_USER

/** §6.3: this Mac's new device key, registered over the SSH session (stdin only; the private half never leaves this Mac). */
export async function pairMac(run: (argv: string[], stdin?: string) => Promise<string>, self: { id: string; name: string }): Promise<{ deviceId: string; deviceKey: string }> {
  const key = newMacDeviceKey()
  const added = JSON.parse(await run([BRAIN_CLI, 'devices', 'add'], JSON.stringify({ name: self.name, kind: 'mac', machineId: self.id, alg: key.alg, publicKey: key.publicKey }))) as { deviceId?: string }
  if (typeof added.deviceId !== 'string' || !/^[0-9a-f]{16}$/.test(added.deviceId)) throw new LocalizedError('homebase.remoteFailed', { code: 0, reason: 'devices add' })
  return { deviceId: added.deviceId, deviceKey: key.privateKey }
}

export const addressOf = (host: string, port: number, pin?: string): PeerAddress => ({ kind: isIP(host) ? 'ip' : 'domain', host, port, ...(pin ? { pin } : {}) })

async function defaultResolve4(host: string): Promise<string[]> {
  const dns = await import('node:dns/promises')
  return (await dns.lookup(host, { family: 4, all: true })).map((a) => a.address)
}

/**
 * Spec https pairing §7.2, §9.2: the address the edge will serve and its port choice, from the read-only probe. The
 * public IPv4 is the one this Mac used for SSH; an own domain must resolve to it.
 */
export async function edgePlan(o: { host: string; domain?: string; forwarded80?: boolean; keepPort?: number; ownBrain?: boolean }, d: { resolve4?: (h: string) => Promise<string[]> }, run: (argv: string[]) => Promise<string>, sudo: (argv: string[]) => string[]): Promise<{ choice: EdgeChoice; host: string; publicIp: string; passwordAuth: boolean }> {
  const resolve4 = d.resolve4 ?? defaultResolve4
  const publicIp = isIP(o.host) === 4 ? o.host : ((await resolve4(o.host).catch(() => []))[0] ?? '')
  if (isIP(publicIp) !== 4) throw new LocalizedError('homebase.edge.noIpv4')
  const domain = o.domain?.trim().toLowerCase() || ''
  if (domain) {
    if (isIP(domain) !== 0 || !edgeHostOk(domain)) throw new LocalizedError('homebase.edge.badDomain')
    const ips: string[] = await resolve4(domain).catch(() => [])
    if (!ips.includes(publicIp)) throw new LocalizedError('homebase.edge.domainMismatch', { domain, ip: publicIp })
  }
  const probe = parseEdgeProbe(await run(sudo(['sh', '-c', EDGE_PROBE])))
  if (!probe) throw new LocalizedError('homebase.remoteFailed', { code: 0, reason: 'edge probe' })
  const choice = chooseEdge({ probe, publicIp, forwarded80: o.forwarded80, keepPort: o.keepPort, ownBrain: o.ownBrain })
  if (isRefusal(choice)) throw new LocalizedError(choice.refuse === 'port47805' ? 'homebase.edge.port47805' : 'homebase.edge.port47843')
  return { choice, host: domain || publicIp, publicIp, passwordAuth: probe.passwordAuth }
}

/** The plain-words result before an https install (spec https pairing §7.2): the same checks as `addVps`, nothing changed. */
export async function probeVps(o: Pick<AddVpsInput, 'host' | 'user' | 'keyFile' | 'domain' | 'hostKey'>, d: Pick<AddVpsDeps, 'ssh' | 'exec' | 'userData' | 'resolve4'>): Promise<VpsProbeResult> {
  if (!HOST.test(o.host) || typeof o.keyFile !== 'string') throw new LocalizedError('homebase.sshTarget')
  const target: SshTarget = { host: o.host, user: o.user, keyFile: o.keyFile, knownHostsFile: knownHostsFile(d.userData) }
  await trustHostKey(o.host, o.hostKey, d)
  const sudo = (argv: string[]): string[] => (o.user === 'root' ? argv : ['sudo', '-n', ...argv])
  const run = async (argv: string[]): Promise<string> => {
    const r = await d.ssh.run(target, argv)
    if (r.code !== 0) throw new LocalizedError('homebase.remoteFailed', { code: r.code, reason: r.stderr.trim().slice(0, 300) })
    return r.stdout
  }
  const e = await edgePlan(o, d, run, sudo)
  return { note: e.choice.note, port: e.choice.port, uses80: e.choice.needs80, nat: e.choice.nat, passwordAuth: e.passwordAuth, host: e.host }
}

/**
 * "Add a VPS": known host, preflight, the install plan (Task 12), then the VPS joins this home's peers.
 * The Tailscale auth key reaches only the `tailscale up` step's stdin; it is never in argv, a log, an error or a file.
 */
export async function addVps(o: AddVpsInput, d: AddVpsDeps): Promise<void> {
  const authKey = String(o.tailscaleAuthKey ?? '')
  // D37: https is the default; Tailscale only when asked for (a caller that names no transport but gives its key asks).
  const transport: PeerTransport = o.transport ?? (authKey ? 'tailnet' : 'https')
  const clean = (s: string): string => (authKey ? s.split(authKey).join('***') : s).trim().slice(0, 300)
  const name = String(o.name ?? '').trim().slice(0, 60)
  if (!HOST.test(o.host) || !name || (transport === 'tailnet' && !authKey) || typeof o.keyFile !== 'string') throw new LocalizedError('homebase.sshTarget')
  // Before any remote step: a Hindsight home would land on a VPS whose pack has no Hindsight (a broken unit, a failing move).
  const memory = d.memory?.() ?? 'nisso'
  if (memory === 'hindsight' && !d.memoryPack) throw new LocalizedError('homebase.vps.noHindsight')
  // The pairing is sealed at the very end. macOS may ask for the Keychain password first: now, while the owner is still
  // here, not after minutes of copying, when the app would stand still until somebody answers.
  d.shared?.box.seal('ready')
  const target: SshTarget = { host: o.host, user: o.user, keyFile: o.keyFile, knownHostsFile: knownHostsFile(d.userData) }
  const sudo = (argv: string[]): string[] => (o.user === 'root' ? argv : ['sudo', '-n', ...argv])
  const run = async (argv: string[], stdin?: string): Promise<string> => {
    const r = await d.ssh.run(target, argv, stdin)
    if (r.code !== 0) throw new LocalizedError('homebase.remoteFailed', { code: r.code, reason: clean(r.stderr) })
    return r.stdout
  }

  // Nothing runs on the server before its host key is the one the owner confirmed (the app's own known_hosts, never the
  // user's ~/.ssh/known_hosts).
  const hostKey = await trustHostKey(o.host, o.hostKey, d)

  const out = {
    osRelease: await run(['sh', '-c', PREFLIGHT_CMDS.osRelease]),
    unameM: await run(['sh', '-c', PREFLIGHT_CMDS.unameM]),
    memBytes: await run(['sh', '-c', PREFLIGHT_CMDS.memBytes]),
    diskFreeBytes: await run(['sh', '-c', PREFLIGHT_CMDS.diskFreeBytes])
  }
  const pre = parsePreflight(out)
  if (!pre.ok || !pre.arch) {
    const p = pre.problems[0]
    throw new LocalizedError(p?.code ?? 'homebase.vps.os', p?.params ?? {})
  }
  // The installer's public IP, as the VPS sees it: the only public address that keeps SSH until the user closes it.
  const from = (await run(['sh', '-c', 'echo $SSH_CLIENT'])).trim().split(/\s+/)[0] ?? ''
  if (isIP(from) === 0) throw new LocalizedError('homebase.sshTarget')
  // §13.1: a VPS that already holds bots (a reinstall): the owner picks whose bots stay, before anything changes.
  const fresh = o.fresh === true && !!d.shared
  if (fresh && (await run(sudo(['sh', '-c', SHARES]))).trim() === 'yes') throw new LocalizedError('homebase.ownVpsPaired')
  if (d.shared && !o.keep && !fresh) {
    const count = await vpsBots(run, sudo)
    if (count > 0) throw new LocalizedError('homebase.vpsHasBots', { count: String(count) })
  }
  // Spec https pairing §7.2: read-only, before any change; refuses only on our own loopback port being taken.
  const edge = transport === 'https' ? await edgePlan(o, d, run, sudo) : null

  d.onStep?.(INSTALL_STEP_KEYS.download)
  const pack = await d.pack(pre.arch)
  const memoryPack = memory === 'hindsight' ? await d.memoryPack!(pre.arch) : null
  if (memory === 'hindsight' && !memoryPack) throw new LocalizedError('homebase.vps.noHindsight')
  // The server pack is not in the DMG (spec 30 §1: a separate release asset, far over the 150 MB budget). Without a pin
  // or a local pack, say so plainly instead of an unlocalized ENOENT from the hash.
  if (!fs.existsSync(join(pack.dir, pack.file))) throw new LocalizedError('homebase.vps.noServerPack', { file: pack.file })
  // Verified here before a byte goes out; root re-checks the pushed file against this hash before extracting it.
  const packSha256 = await verifyServerPack(join(pack.dir, pack.file), d.publicKey === undefined ? ENGINE_RELEASE_PUBLIC_KEY : d.publicKey)
  // rsync carries the pack (ssh.push); a minimal Debian/Ubuntu image may not have it yet (kept as is when present).
  await run(sudo(['sh', '-c', ENSURE_RSYNC]))
  await d.ssh.push(target, pack.dir, REMOTE_PACK_DIR)
  const plan = installPlan({
    appId: d.appId,
    arch: pre.arch,
    hostname: slug(name),
    packFile: `${REMOTE_PACK_DIR}/${pack.file}`,
    packSha256,
    publicSshFrom: from,
    ownerLogin: transport === 'tailnet' ? d.ownerLogin() : null,
    memory,
    transport,
    ...(edge ? { edge: { choice: edge.choice, host: edge.host } } : {})
  })
  for (const step of plan) {
    if (step.closePublicSsh) continue // offered by the UI after success
    d.onStep?.(step.label)
    await run(sudo(step.argv), step.stdinFrom === 'tailscaleAuthKey' ? authKey : step.stdin)
  }

  if (memoryPack) await installMemoryPack({ ...d, target, run, sudo, pack: memoryPack })
  await installBrowser({ ...d, run, sudo }, pre.arch)

  const self = d.selfPeer(transport)
  const info = JSON.parse((await run([BRAIN_CLI, 'move', 'info'])) || '{}') as { id?: string }
  if (typeof info.id !== 'string' || !/^[0-9a-f-]{36}$/.test(info.id)) throw new LocalizedError('homebase.remoteFailed', { code: 0, reason: 'move info' })
  let vps: Peer
  let dns = ''
  /** https: this Mac's device key (§6.3: paired over this SSH session, no code), the pin in self-signed mode. */
  let device: Pick<ClientPair, 'deviceId' | 'deviceKey' | 'pin'> = {}
  if (edge) {
    const origin = originOf(edge.host, edge.choice.port)
    const pin = edge.choice.acme.mode === 'selfsigned' ? (JSON.parse(await run([BRAIN_CLI, 'edge', 'selfsign', edge.host])) as { pin?: string }).pin : undefined
    if (edge.choice.acme.mode === 'selfsigned' && (typeof pin !== 'string' || !pin)) throw new LocalizedError('homebase.remoteFailed', { code: 0, reason: 'edge pin' })
    d.onStep?.(INSTALL_STEP_KEYS.device)
    device = { ...(await pairMac(run, self)), ...(pin ? { pin } : {}) }
    vps = { id: info.id, kind: 'vps', name, transport: 'https', url: origin, address: addressOf(edge.host, edge.choice.port, pin) }
  } else {
    const status = JSON.parse((await run(sudo(['tailscale', 'status', '--json']))) || '{}') as { Self?: { DNSName?: string } }
    dns = String(status.Self?.DNSName ?? '').replace(/\.$/, '').toLowerCase()
    if (!DNS.test(dns) || isIP(dns) !== 0) throw new LocalizedError('homebase.remoteFailed', { code: 0, reason: 'tailscale status / move info' })
    vps = { id: info.id, kind: 'vps', name, tailnetName: dns, url: `https://${dns}` }
  }
  const dir = join(d.userData, 'homebase')
  const cur = readHomeState(dir)
  const base: HomeState = cur
    ? { ...cur, peers: [...cur.peers.filter((p) => p.id !== vps.id), vps] }
    : { homeId: randomUUID(), generation: 1, home: self.id, since: (d.now ?? Date.now)(), peers: [self, vps] }
  const { separate: _was, ...plain } = base
  const next: HomeState = d.shared ? { ...plain, schema: 2, mode: 'shared', ...(fresh ? { separate: { memory } } : {}) } : base
  let secrets: ReturnType<typeof newPairSecrets> | null = null
  if (fresh) {
    // No sync pairing and no seed: without them there is no way for the bots of one machine to reach the other. The secrets
    // stay here, unused; the pairing file also holds this Mac's key to the VPS.
    secrets = newPairSecrets()
    await run([BRAIN_CLI, 'own', 'init'], JSON.stringify({ ...d.owner?.(), memory }))
  } else if (d.shared) {
    // The sync pairing first (stdin only), then the seed: the VPS records the Mac as the owner of every messaging bot
    // it runs, before the VPS's own gateway ever starts.
    secrets = newPairSecrets()
    await run([BRAIN_CLI, 'sync', 'pair'], JSON.stringify({ macId: self.id, ...secrets }))
    d.onStep?.(INSTALL_STEP_KEYS.seed)
    await seedVps({
      seed: d.shared.seed,
      outDir: join(d.userData, 'sync', `seed-${(d.now ?? Date.now)()}`),
      run,
      sudo,
      push: (local, remote) => d.ssh.push(target, local, remote),
      user: target.user,
      keepVps: o.keep === 'vps' ? keepVpsDeps(d.shared, (r, l) => d.ssh.pull(target, r, l)) : undefined
    })
  }
  // C1: the VPS learns its state before this Mac records anything (move mode: that it is a guest).
  await run([BRAIN_CLI, 'move', 'state', JSON.stringify(wireState(next))])
  // Its bots wait for the memory instead of starting an empty one of their own.
  if (memoryPack && !fresh) await run([BRAIN_CLI, 'memory', 'expect-copy'])
  // Shared mode: the VPS runs from now on (its units' is-home check reads the new state).
  if (d.shared) await run(sudo(['/usr/bin/systemctl', 'restart', `${d.appId}-brain`]))
  let reach: PingState = 'ok'
  if (transport === 'tailnet') {
    // I8c: from now on the VPS is reached over the tailnet by name; its host key is the one already checked above.
    rememberHostKey(dns, hostKey, d)
  } else {
    // §8.1 step 6: the edge answers from the internet with this VPS's id (the first certificate may take a while).
    d.onStep?.(INSTALL_STEP_KEYS.reach)
    reach = await (d.waitPing ?? ((origin, x) => waitForPing(origin, x)))(vps.url, { expectId: vps.id, pin: device.pin ?? null })
    // Another machine answers at this address: nothing is recorded (D33).
    if (reach === 'wrongId' || reach === 'notNisso') throw new LocalizedError('homebase.edge.wrongServer')
  }
  writeHomeState(dir, next)
  // https: SSH stays on the public host the user gave (§8.1 step 8).
  new StateFile(join(dir, VPS_TARGET_FILE)).write({ peerId: vps.id, host: transport === 'tailnet' ? dns : o.host, user: o.user, keyFile: o.keyFile } satisfies VpsTarget, 0o600)
  if (d.shared && secrets) writeClientPair(d.userData, d.shared.box, { ...secrets, hubUrl: vps.url, hubId: vps.id, ...device })
  // Installed and recorded; the sync keeps trying. The owner is told which fix applies.
  if (reach === 'noCert') throw new LocalizedError('homebase.edge.noCertYet')
  if (reach === 'unreachable') throw new LocalizedError('homebase.edge.unreachable', { port: String(edge?.choice.port ?? 443) })
}

function keepVpsDeps(shared: NonNullable<AddVpsDeps['shared']>, pull: (remoteDir: string, localDir: string) => Promise<void>) {
  if (!shared.applyHere) throw new LocalizedError('homebase.sshTarget')
  return { applyHere: shared.applyHere, pull }
}

const archOf = (unameM: string): 'x64' | 'arm64' | null => {
  const m = unameM.trim()
  return m === 'x86_64' || m === 'amd64' ? 'x64' : m === 'aarch64' || m === 'arm64' ? 'arm64' : null
}

/** An SSH runner on the paired VPS (vps.json: its tailnet name and the key the owner picked). */
export function pairedRunner(d: { ssh: SshTransport; userData: string }) {
  const t = readVpsTarget(d.userData)
  if (!t) throw new LocalizedError('homebase.sshTarget')
  const sudo = (argv: string[]): string[] => (t.user === 'root' ? argv : ['sudo', '-n', ...argv])
  const run = async (argv: string[], stdin?: string): Promise<string> => {
    const r = await d.ssh.run(t, argv, stdin)
    if (r.code !== 0) throw new LocalizedError('homebase.remoteFailed', { code: r.code, reason: r.stderr.trim().slice(0, 300) })
    return r.stdout
  }
  return { t, sudo, run }
}

/**
 * Spec 2026-12-12 §12: "Update the VPS". The server pack this Mac's lock pins (same core pack, same sync protocol)
 * is verified, pushed and unpacked exactly as the install does it (its unpack and units steps: the pack dirs are
 * replaced whole, B2), then the VPS's units restart. Nothing of the VPS's data dir is touched.
 */
export async function updateVps(d: Pick<AddVpsDeps, 'ssh' | 'userData' | 'appId' | 'pack' | 'memoryPack' | 'ownerLogin' | 'memory' | 'publicKey' | 'onStep'> & { /** Asked when everything is over there, before anything is replaced: false ends it (`NotIdle`). */ idle?: () => Promise<boolean> }): Promise<void> {
  const { t, sudo, run } = pairedRunner(d)
  const arch = archOf(await run(['uname', '-m']))
  if (!arch) throw new LocalizedError('homebase.vps.os', {})
  d.onStep?.(INSTALL_STEP_KEYS.download)
  const pack = await d.pack(arch)
  if (!fs.existsSync(join(pack.dir, pack.file))) throw new LocalizedError('homebase.vps.noServerPack', { file: pack.file })
  const packSha256 = await verifyServerPack(join(pack.dir, pack.file), d.publicKey === undefined ? ENGINE_RELEASE_PUBLIC_KEY : d.publicKey)
  await run(sudo(['sh', '-c', ENSURE_RSYNC]))
  await d.ssh.push(t, pack.dir, REMOTE_PACK_DIR)
  // D38: the transport the VPS has stays. An https VPS keeps its env, edge config and firewall; only the binaries change.
  const https = readHomeState(join(d.userData, 'homebase'))?.peers.find((p) => p.id === t.peerId)?.transport === 'https'
  const packFile = `${REMOTE_PACK_DIR}/${pack.file}`
  // A Nisso of its own keeps the memory it was installed with, and is no copy of this Mac's.
  const own = readHomeState(join(d.userData, 'homebase'))?.separate
  const memory = own ? own.memory : (d.memory?.() ?? 'nisso')
  const memoryPack = memory === 'hindsight' ? ((await d.memoryPack?.(arch)) ?? null) : null
  if (memory === 'hindsight' && !memoryPack) throw new LocalizedError('homebase.vps.noHindsight')
  const plan = https
    ? updateSteps({ appId: d.appId, packFile, packSha256, memory, edge: true })
    : await tailnetUpdate(packFile, packSha256)
  if (d.idle && !(await d.idle())) throw new NotIdle()
  for (const step of plan) {
    d.onStep?.(step.label)
    await run(sudo(step.argv), step.stdin)
  }
  if (https || memoryPack) await run(sudo(['/usr/bin/systemctl', 'daemon-reload']))
  await installBrowser({ ...d, run, sudo }, arch)
  if (memoryPack) {
    await installMemoryPack({ ...d, target: t, run, sudo, pack: memoryPack })
    if (!own) await run([BRAIN_CLI, 'memory', 'expect-copy'])
    await run(sudo(['/usr/bin/systemctl', 'restart', `${d.appId}-hindsight`]))
  }
  await run(sudo(['/usr/bin/systemctl', 'restart', `${d.appId}-engine`, `${d.appId}-gateway`]))
  await run(sudo(['/usr/bin/systemctl', 'restart', `${d.appId}-brain`]))
  if (https) await run(sudo(['/usr/bin/systemctl', 'restart', `${d.appId}-edge`]))

  /** 0.3.0's update steps, unchanged (the env is written again with the same owner login). */
  async function tailnetUpdate(packFile: string, packSha256: string) {
    const from = (await run(['sh', '-c', 'echo $SSH_CLIENT'])).trim().split(/\s+/)[0] ?? ''
    return installPlan({
      appId: d.appId,
      arch: arch!,
      hostname: 'nisso',
      packFile,
      packSha256,
      publicSshFrom: isIP(from) ? from : '127.0.0.1',
      ownerLogin: d.ownerLogin(),
      memory: d.memory?.() ?? 'nisso'
    }).filter((s) => s.label === INSTALL_STEP_KEYS.unpack || s.label === INSTALL_STEP_KEYS.units)
  }
}

/**
 * Spec 2026-12-12 §10.1 / §12 "Hub store lost": "Rebuild the VPS from this Mac". The VPS is paired again (new sync
 * token and key) and seeded again with this Mac's bots, as when it was added; files the VPS had and that differ are
 * kept in its seed backup dir, never deleted. Its chats, cron jobs and run history stay as they are.
 */
export async function rebuildVps(
  d: Pick<AddVpsDeps, 'ssh' | 'userData' | 'appId' | 'onStep'> & { shared: NonNullable<AddVpsDeps['shared']>; selfId: string; selfName?: string; keep?: 'mac' | 'vps' }
): Promise<void> {
  const { t, sudo, run } = pairedRunner(d)
  const st = readHomeState(join(d.userData, 'homebase'))
  const vps = st?.peers.find((p) => p.kind === 'vps' && p.id === t.peerId)
  if (!st || st.mode !== 'shared' || !vps) throw new LocalizedError('homebase.sshTarget')
  if (!sharesBots(st)) throw new LocalizedError('homebase.ownVpsApart')
  // Before anything changes on the VPS: a Keychain that refuses must not leave it paired with a key nobody has.
  d.shared.box.seal('ready')
  const secrets = newPairSecrets()
  await run([BRAIN_CLI, 'sync', 'pair'], JSON.stringify({ macId: d.selfId, ...secrets }))
  d.onStep?.(INSTALL_STEP_KEYS.seed)
  await seedVps({
    seed: d.shared.seed,
    outDir: join(d.userData, 'sync', `seed-${Date.now()}`),
    run,
    sudo,
    push: (local, remote) => d.ssh.push(t, local, remote),
    user: t.user,
    keepVps: d.keep === 'vps' ? keepVpsDeps(d.shared, (r, l) => d.ssh.pull(t, r, l)) : undefined
  })
  await run([BRAIN_CLI, 'move', 'state', JSON.stringify(wireState(st))])
  await run(sudo(['/usr/bin/systemctl', 'restart', `${d.appId}-brain`]))
  // The device key and pin stay (spec https pairing: a new sync pairing is not a new device).
  const old = readClientPair(d.userData, d.shared.box)
  const kept = old?.deviceId && old.deviceKey ? { deviceId: old.deviceId, deviceKey: old.deviceKey } : null
  // The pairing file is lost (the Keychain refused when the VPS was added): over https nothing gets in without a device key.
  const device = kept ?? (vps.transport === 'https' ? await pairMac(run, { id: d.selfId, name: d.selfName ?? d.selfId }) : {})
  const pin = old?.pin ?? vps.address?.pin
  writeClientPair(d.userData, d.shared.box, { ...secrets, hubUrl: vps.url, hubId: vps.id, ...device, ...(pin ? { pin } : {}) })
}
