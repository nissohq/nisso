/** Homebase: which machine is the one "home" that runs the engine and the brain (spec 30 §3). Shared with the UI. */

/** Where a peer is reached (spec https pairing §8.2). `nisso-name` is phase 6 (`<name>.nisso.cloud`). */
export interface PeerAddress {
  kind: 'ip' | 'domain' | 'nisso-name' | 'tailnet'
  /** "203.0.113.7", "nisso.example.com", "anna.nisso.cloud", or the tailnet DNS name. */
  host: string
  /** 443 or 47843. */
  port: number
  /** base64 SHA-256 of the certificate's SPKI, only in self-signed mode (D17). */
  pin?: string
}

export type PeerTransport = 'tailnet' | 'https'

export interface Peer {
  id: string
  kind: 'mac' | 'vps'
  name: string
  /** Schema 3: how the other machines reach this one. A schema 2 peer reads as 'tailnet' (`peerTransport`). */
  transport?: PeerTransport
  /** The origin clients use (https only); '' for a Mac in an https home (it sits behind NAT). */
  url: string
  /** Null for the Mac itself in an https home; absent in a schema 2 peer. */
  address?: PeerAddress | null
  /** Kept for 'tailnet' peers and for a VPS that also has Tailscale. */
  tailnetName?: string
}

export const peerTransport = (p: Pick<Peer, 'transport'>): PeerTransport => (p.transport === 'https' ? 'https' : 'tailnet')

/** The host to show for a peer (and its port when not 443), spec https pairing §8.2 (T13). */
export function peerHostLabel(p: Pick<Peer, 'address' | 'tailnetName'>): string {
  if (p.address) return p.address.port === 443 || p.address.kind === 'tailnet' ? p.address.host : `${p.address.host}:${p.address.port}`
  return p.tailnetName ?? ''
}

/**
 * How the paired machines work together (spec 2026-12-12 §11). `shared`: both run at once, bots are shared, runs stay
 * per machine. `move`: spec 30's one home at a time; only a home.json written before shared mode (schema v1, no
 * `mode`) reads as `move`.
 */
export type HomeMode = 'shared' | 'move'

export interface HomeState {
  /**
   * 2 for a home.json that carries `mode`; absent in a v1 file. 3 once a peer is reached over https (spec https
   * pairing §8.2); a home whose peers are all on the tailnet is still written as 2, so a 0.3.0 VPS can read it.
   */
  schema?: 2 | 3
  /** Absent in a v1 file, which reads as `move` (`homeMode`). */
  mode?: HomeMode
  /** One per installation (created with the first home.json); both machines of a pair carry the same one. */
  homeId: string
  /** Every move adds one; the higher generation wins. */
  generation: number
  /** The machine id (`machineId`) of the home. */
  home: string
  /** When this machine became home (ms since epoch). */
  since: number
  peers: Peer[]
  /**
   * The VPS has a Nisso of its own ("from scratch"): both machines run, and nothing is shared, neither the bots nor the
   * memory. The two are never paired for the sync, so there is no way for one to change the other. `memory`: what was
   * installed there, whatever this Mac uses.
   */
  separate?: { memory: import('./engine').MemoryBackend }
}

export type Role = 'home' | 'guest' | 'conflict'

/** The mode a state is in: a v1 file (no `mode`) is `move`. */
export const homeMode = (s: Pick<HomeState, 'mode'> | null | undefined): HomeMode => (s?.mode === 'shared' ? 'shared' : 'move')

/** Both machines run and hold the same bots and memory: what a sync, a copy or a rebuild needs. */
export const sharesBots = (s: Pick<HomeState, 'mode' | 'separate'> | null | undefined): boolean => homeMode(s) === 'shared' && !s?.separate

/** Settings › Home (Mac-only). External mode: everything null/empty (nothing is read). */
export interface HomebaseInfo {
  mode: import('./engine').EngineMode
  /** null in external mode. A builtin Mac without a home.json is 'home' (today). */
  role: Role | null
  home: Peer | null
  self: Peer | null
  peers: Peer[]
  resting: { path: string; since: number } | null
  moving: import('./move').MoveProgress | null
  /** home.json exists but does not parse (I7): the UI offers "this Mac is the home" behind a confirm. */
  corrupt: boolean
  /** `shared` once a VPS was added in shared mode; null without a home.json. */
  homeMode: HomeMode | null
  /** The VPS has bots, keys and a memory of its own. */
  separate?: boolean
}

/** "Add a VPS": the Tailscale auth key (tailnet only) goes to one install step's stdin and is then dropped. */
export interface AddVpsInput {
  host: string
  user: string
  /** A file path the user picks; the key itself is never read by the app. */
  keyFile: string
  /** Spec https pairing §7.1, D37: public HTTPS with device pairing by default; Tailscale under Advanced. */
  transport?: PeerTransport
  /** Required only for `tailnet`. */
  tailscaleAuthKey?: string
  /** §9.2: the owner's own domain (an A record to the VPS); optional, https only. */
  domain?: string
  name: string
  /**
   * Spec 2026-12-12 §13.1: the VPS already holds bots (a reinstall). Whose bots are kept: this Mac's (the VPS's
   * differing files go to its seed backup) or the VPS's (this Mac's differing files go to its own). Asked only then.
   */
  keep?: 'mac' | 'vps'
  /** The SSH host key fingerprint the owner compared and confirmed (`SHA256:…`); needed once per server. */
  hostKey?: string
  /** From scratch: the VPS gets a Nisso of its own instead of this Mac's bots, and stays apart from it. */
  fresh?: boolean
  /** Only with Hindsight: where the memory lives once both have it (default this Mac, where it is now). */
  memoryHome?: 'mac' | 'vps'
}

/**
 * The VPS's server parts against the ones this Mac carries. 'waiting': they go there by themselves once no bot works on it;
 * 'manual': an older server that cannot say so, the owner starts it; 'failed': it is tried again.
 */
export type VpsUpdateStatus = 'current' | 'waiting' | 'updating' | 'failed' | 'manual'

/** The Hindsight memory on two machines (core/memhome), for Settings › Home. */
export interface MemoryHomeStatus {
  /** null: the VPS has no copy yet. */
  home: 'mac' | 'vps' | null
  /** The connection between the two memories is up. */
  /** A switch was broken off: writes wait until the other machine is back, or the owner goes on without it. */
  held: boolean
  connected: boolean
  /** What is being done now: `homebase.memory.step.<step>`. */
  step: string | null
  /** Things said here that wait for the memory's home. */
  waiting: number
  behindBytes: number
  error: { code: string; params: Record<string, string | number> } | null
}

/** The SSH host key a server shows (spec https pairing §7.8); `known`: already accepted on this Mac. */
export interface VpsHostKey {
  fingerprint: string
  state: 'known' | 'new' | 'changed'
}

/** What the read-only check before an https install found (spec https pairing §7.2), for the plain-words line. */
export interface VpsProbeResult {
  /** `homebase.edge.<note>`: free443 | taken443 | bothTaken | forwarded. */
  note: 'free443' | 'taken443' | 'bothTaken' | 'forwarded'
  port: number
  /** The edge's ACME solver binds 80 (only when it was free). */
  uses80: boolean
  /** The public IP is not on an interface (1:1 NAT). */
  nat: boolean
  /** sshd allows password logins (a warning only). */
  passwordAuth: boolean
  /** The address the edge will serve (the SSH IP, or the domain). */
  host: string
}

/**
 * "Set up my VPS by chatting": a bot proposes a server, the owner confirms its fingerprint and starts the install with
 * two presses in the app. `confirm` and `ready` (and `keep`) wait for the owner; the last four are final.
 */
export type VpsSetupStage = 'confirm' | 'checking' | 'checkFailed' | 'ready' | 'keep' | 'installing' | 'done' | 'failed' | 'cancelled' | 'expired'

/** An error as a translation code (`errors.<code>`) with bounded params; never a server's raw output. */
export interface VpsSetupError {
  code: string
  params: Record<string, string | number>
}

/** Exactly what the card shows. The owner's press sends it back, and main compares it with what it is about to use. */
export interface VpsSetupShown {
  id: string
  host: string
  user: string
  /** '' without an own domain. */
  domain: string
  name: string
  keyFile: string
  fingerprint: string
  /** The bots that will be copied. */
  bots: string[]
}

export interface VpsSetupRequest extends VpsSetupShown {
  /** The bot (profile) that proposed it. */
  by: string
  stage: VpsSetupStage
  /** 'known': accepted on this Mac before; 'changed': refused here (Settings › Home can accept it). */
  hostKey: VpsHostKey['state']
  probe: VpsProbeResult | null
  /** Why it failed; with `done`, what is still missing (installed, the address does not answer yet). */
  error: VpsSetupError | null
  expiresAt: number
}

export interface VpsSetupState {
  request: VpsSetupRequest | null
  /** An install runs (from the card or the form): its step (`homebase.install.*`), '' before the first one. */
  installing: string | null
}

/** One device paired with the VPS (Settings › Home › Who has access). */
export interface VpsDevice {
  id: string
  name: string
  kind: 'mac' | 'phone' | 'view'
  createdAt: number
  lastSeenAt: number
  lastSeenIp?: string
  pushEnabled: boolean
  /** This Mac's own entry. */
  self: boolean
  /** A 0.3.0 phone with a long-lived token (tailnet only). */
  legacy?: boolean
}

export interface VpsAuthLogEntry {
  at: number
  event: string
  deviceId?: string
  name?: string
  kind?: string
  ip?: string
  reason?: string
  count?: number
}

/** A repair moved the VPS's public address (spec https pairing §7.6, §7.7). */
export interface VpsAddressResult {
  url: string
  /** The address changed: paired phones must pair again. */
  changed: boolean
  /** False with a self-signed certificate (D17): phones cannot connect. */
  phonesOk: boolean
}

/** The owner's repairs of a paired VPS (spec https pairing phase 4), all from Settings › Home. */
export type VpsRepairInput =
  | { action: 'connection' }
  | { action: 'rotateKey' }
  | { action: 'publish'; host?: string; domain?: string }
  | { action: 'rechoose'; forwarded80?: boolean }
  | { action: 'address'; host: string }

/** What the settings page shows about the VPS's public address. */
export interface VpsEdgeInfo {
  transport: PeerTransport
  host: string
  /** Both 80 and 443 were taken: the Mac pins the VPS's own certificate, phones cannot connect (D17). */
  selfsigned: boolean
  /** How the owner's web server can pass the certificate requests on (only then shown). */
  forward: { nginx: string; caddy: string } | null
}

/** A pairing code from the VPS, with the link a phone opens (the code rides in the fragment, never in a server log). */
export interface VpsPairingCode {
  code: string
  expiresAt: number
  url: string
  /** The link as a QR image (made on the Mac). */
  qrDataUrl?: string
}

export interface HandsStatus {
  /** Read-only probe of 127.0.0.1:22 (the app never switches Remote Login on). */
  remoteLogin: boolean
  /** Our marked line is in authorized_keys. */
  enabled: boolean
  /** The bots that work with the Mac's hands. */
  bots: string[]
}

/** One machine's `GET /api/home` answer. */
export interface HomeAnswer {
  home: string
  generation: number
  url: string
}
