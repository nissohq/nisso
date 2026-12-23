import { BRAIN_CLI_NAME, SERVER_ENV_PREFIX } from '../../shared/legacy-names'
import { isIP } from 'node:net'
import { LocalizedError } from '../../shared/i18n/errors'
import { tunnelInstallerPath } from '../hands/tunnel'
import { BRAIN_CLI, brainEnv, brainEnvFile, checkAppId, VPS_PATHS, VPS_PORTS, VPS_USER } from './units'
import { edgeConfig, edgeConfigFile, edgeHostOk, HTTPS_FIREWALL, HTTPS_FIREWALL_AGAIN, originOf, PUBLIC_LISTENER_PORT, type EdgeChoice } from './edge'

/** One step, run as root over `sshTransport.run` when the user clicks (Task 13). */
export interface InstallStep {
  /** An i18n key (`homebase.install.*`). */
  label: string
  argv: string[]
  /** The Tailscale auth key goes to this step's stdin and is then dropped: never in argv or the process list. */
  stdinFrom?: 'tailscaleAuthKey'
  /** Non-secret stdin (the brain's environment file). */
  stdin?: string
  /** The optional last step the UI offers after success (Own decision). */
  closePublicSsh?: true
}

export const INSTALL_STEP_KEYS = {
  /** The Mac's own step before any install step: the server pack's download and check (add-vps). */
  download: 'homebase.install.download',
  check: 'homebase.install.check',
  user: 'homebase.install.user',
  tailscale: 'homebase.install.tailscale',
  tailscaleUp: 'homebase.install.tailscaleUp',
  firewall: 'homebase.install.firewall',
  unpack: 'homebase.install.unpack',
  units: 'homebase.install.units',
  serve: 'homebase.install.serve',
  handsKey: 'homebase.install.handsKey',
  sudoers: 'homebase.install.sudoers',
  closeSsh: 'homebase.install.closeSsh',
  /** Shared mode (spec 2026-12-12 §13.1): the Mac's bots are copied to the VPS once (add-vps). */
  seed: 'homebase.install.seed',
  /** Spec https pairing: the packages without Tailscale, the edge, and this Mac's device key. */
  packages: 'homebase.install.packages',
  edge: 'homebase.install.edge',
  device: 'homebase.install.device',
  reach: 'homebase.install.reach',
  /** Only with Hindsight: its pack, then the memories (core/memhome). */
  memoryPack: 'homebase.install.memoryPack',
  /** The VPS's own browser (core/vps/browser.ts). */
  browser: 'homebase.install.browser',
  memory: 'homebase.install.memory'
} as const

const HOSTNAME = /^[a-z0-9](?:[a-z0-9-]{0,40}[a-z0-9])?$/
const SAFE_PATH = /^\/[A-Za-z0-9._/-]+$/

const SHA256 = /^[0-9a-f]{64}$/

/**
 * Coexistence (the owner may already run their own engine, Tailscale and firewall on this VPS; nothing of theirs may
 * change). Read-only, before any change: refuses when `tailscale serve` already publishes HTTPS 443 for something else
 * (ours would replace it) or when one of our fixed loopback ports is taken. $1 = our bridge target, then the ports.
 */
export const COEXIST_CHECK =
  'set -u; ours="$1"; shift; ' +
  'if command -v tailscale >/dev/null 2>&1; then s=$(tailscale serve status --json 2>/dev/null || true); ' +
  'case "$s" in *\'"443"\'*|*\':443"\'*) case "$s" in *"$ours"*) ;; *) echo "tailscale serve already publishes HTTPS port 443 on this server; Nisso will not replace it" >&2; exit 3 ;; esac ;; esac; fi; ' +
  'if command -v ss >/dev/null 2>&1; then l=$(ss -Hltn 2>/dev/null | awk \'{print $4}\'); for p in "$@"; do ' +
  'if printf "%s\\n" "$l" | grep -Eq "[:.]$p\\$"; then echo "port $p is already in use on this server" >&2; exit 3; fi; done; fi'

/**
 * An install that was cut off, or one being made again: Nisso's own services stop first, so its own ports do not count as
 * taken and nothing runs while its files are replaced. $1 = the app id.
 */
export const STOP_OWN =
  'for u in edge gateway engine hindsight brain; do if [ -f "/etc/systemd/system/$1-$u.service" ]; then systemctl stop "$1-$u.service" || true; fi; done'
/** The VPS user, once. */
const ADD_USER = 'id -u "$1" >/dev/null 2>&1 || exec useradd --system --create-home "$1"'
/** The key of the Mac's hands, once. */
const HANDS_KEY = 'test -f "$1" || ssh-keygen -q -t ed25519 -N "" -f "$1"'

/** Spec https pairing §7.2: our fixed loopback ports must be free (no Tailscale check: nothing is published by serve). */
export const PORTS_CHECK =
  'set -u; if command -v ss >/dev/null 2>&1; then l=$(ss -Hltn 2>/dev/null | awk \'{print $4}\'); for p in "$@"; do ' +
  'if printf "%s\\n" "$l" | grep -Eq "[:.]$p\\$"; then echo "port $p is already in use on this server" >&2; exit 3; fi; done; fi'

/**
 * Tailscale: an existing install is kept as it is (the repo, the package version: `--no-upgrade`, and a node that is
 * already up: its name, tailnet and flags, e.g. Tailscale SSH). Only a fresh node joins with the one-time auth key.
 */
export const TAILSCALE_REPO =
  'command -v tailscale >/dev/null 2>&1 && exit 0; ' +
  '. /etc/os-release && install -d -m 0755 /usr/share/keyrings && ' +
  'curl -fsSL "https://pkgs.tailscale.com/stable/$ID/$VERSION_CODENAME.noarmor.gpg" -o /usr/share/keyrings/tailscale-archive-keyring.gpg && ' +
  'curl -fsSL "https://pkgs.tailscale.com/stable/$ID/$VERSION_CODENAME.tailscale-keyring.list" -o /etc/apt/sources.list.d/tailscale.list'
export const TAILSCALE_UP =
  'if tailscale status --json 2>/dev/null | grep -Eq \'"BackendState": *"Running"\'; then exit 0; fi; ' +
  'exec tailscale up --auth-key=file:/dev/stdin --hostname "$1"'

/**
 * The firewall, without touching the owner's own setup. ufw already active: only `allow in on tailscale0` is added (the
 * default policy and the owner's rules stay). ufw inactive and something besides SSH listens publicly (the owner's own
 * services): ufw stays off (every Nisso service binds 127.0.0.1 and is published only by `tailscale serve`). Otherwise
 * the spec's setup: deny incoming, allow tailscale0 and SSH from the installer's address, enable.
 * $1 = the installer's public IP.
 */
export const FIREWALL =
  'set -eu; from="$1"; ' +
  'if ufw status 2>/dev/null | grep -q "Status: active"; then exec ufw allow in on tailscale0; fi; ' +
  'if command -v ss >/dev/null 2>&1; then ' +
  'pub=$(ss -Hltn 2>/dev/null | awk \'{print $4}\' | grep -Ev \'^(127\\.|\\[::1\\]|\\[?::ffff:127\\.|100\\.|\\[fd7a:115c:a1e0:)\' | grep -Ev \'[:.]22$\' || true); ' +
  'if [ -n "$pub" ]; then echo "ufw left off: other services listen publicly on this server" >&2; exit 0; fi; fi; ' +
  'ufw default deny incoming; ufw allow in on tailscale0; ufw allow from "$from" to any port 22 proto tcp; ufw --force enable'

/**
 * The install, as data only (spec order). `packSha256` is the hash the Mac verified against the pack's ed25519
 * signature (I8f): root checks the pushed file against it before extracting anything.
 */
export function installPlan(o: {
  appId: string
  arch: 'x64' | 'arm64'
  hostname: string
  packFile: string
  packSha256: string
  publicSshFrom: string
  /** The tailnet transport's gate 1; absent for `https`. */
  ownerLogin?: string | null
  /** The memory backend (spec §12): Nisso memory by default; only Hindsight installs its pack and unit. */
  memory?: 'nisso' | 'hindsight' | 'none'
  /** Spec https pairing §7.1: `tailnet` = 0.3.0's steps exactly; `https` = the edge instead of Tailscale. Default tailnet. */
  transport?: 'tailnet' | 'https'
  /** `https`: the edge's port choice and the address it serves (the IP the Mac used for SSH, or the owner's domain). */
  edge?: { choice: EdgeChoice; host: string }
}): InstallStep[] {
  if ((o.transport ?? 'tailnet') === 'https') return httpsPlan(o)
  checkAppId(o.appId)
  if (
    !HOSTNAME.test(o.hostname) ||
    isIP(o.publicSshFrom) === 0 ||
    !SAFE_PATH.test(o.packFile) ||
    o.packFile.includes('..') ||
    !SHA256.test(o.packSha256) ||
    (o.arch !== 'x64' && o.arch !== 'arm64')
  ) {
    throw new LocalizedError('homebase.sshTarget')
  }
  if (!o.ownerLogin) throw new LocalizedError('homebase.sshTarget')
  const env = brainEnv({ appId: o.appId, ownerLogin: o.ownerLogin })
  const K = INSTALL_STEP_KEYS
  const ssh22 = ['from', o.publicSshFrom, 'to', 'any', 'port', '22', 'proto', 'tcp']
  const hindsight = o.memory === 'hindsight'
  const brainUnit = `${o.appId}-brain.service`
  const sudoersSrc = `${VPS_PATHS.units}/${o.appId}.sudoers`
  const asUser = (...argv: string[]) => ['runuser', '-u', VPS_USER, '--', ...argv]
  const bridge = `http://127.0.0.1:${VPS_PORTS.bridge}`
  return [
    { label: K.check, argv: ['sh', '-c', STOP_OWN, 'sh', o.appId] },
    { label: K.check, argv: ['sh', '-c', COEXIST_CHECK, 'sh', bridge, ...Object.values(VPS_PORTS).map(String)] },
    { label: K.user, argv: ['sh', '-c', ADD_USER, 'sh', VPS_USER] },
    // The official apt repository (https://pkgs.tailscale.com), for this distro and codename; skipped when Tailscale is there.
    { label: K.tailscale, argv: ['sh', '-c', TAILSCALE_REPO] },
    { label: K.tailscale, argv: ['apt-get', 'update'] },
    // libatomic1: the server pack's Node (the build the engine pins) links it; minimal Debian images lack it.
    { label: K.tailscale, argv: ['apt-get', 'install', '-y', '--no-upgrade', 'tailscale', 'ufw', 'zstd', 'libatomic1'] },
    { label: K.tailscaleUp, argv: ['sh', '-c', TAILSCALE_UP, 'sh', `${o.hostname}-home`], stdinFrom: 'tailscaleAuthKey' },
    { label: K.firewall, argv: ['sh', '-c', FIREWALL, 'sh', o.publicSshFrom] },
    // I8f: one root shell copies the pushed pack into a root-only mktemp dir, checks that copy against the hash the
    // Mac verified, and extracts exactly that copy (nothing can swap the file between check and tar).
    ...unpackSteps({ appId: o.appId, packFile: o.packFile, packSha256: o.packSha256, hindsight, env, extraUnits: [] }),
    { label: K.units, argv: ['systemctl', 'daemon-reload'] },
    // C2: only the brain is enabled; its ExecCondition keeps it (and the gateway) off until a move makes this the home.
    { label: K.units, argv: ['systemctl', 'enable', '--now', brainUnit] },
    // Only the bridge is published; the MCP serves the VPS's own bots on loopback.
    { label: K.serve, argv: ['tailscale', 'serve', '--bg', '--https=443', bridge] },
    { label: K.handsKey, argv: ['install', '-d', '-m', '0700', '-o', VPS_USER, '-g', VPS_USER, `${VPS_PATHS.root}/.ssh`] },
    { label: K.handsKey, argv: asUser('sh', '-c', HANDS_KEY, 'sh', VPS_PATHS.handsKey) },
    // Checked before it is installed: a bad drop-in never reaches /etc/sudoers.d.
    { label: K.sudoers, argv: ['visudo', '-cf', sudoersSrc] },
    { label: K.sudoers, argv: ['install', '-m', '0440', sudoersSrc, `/etc/sudoers.d/${o.appId}`] },
    { label: K.closeSsh, argv: ['ufw', 'delete', 'allow', ...ssh22], closePublicSsh: true }
  ]
}

/**
 * The top-level dirs the server pack owns under the VPS user's home (scripts/server/pack.mjs). An update replaces each
 * of them whole; nothing else there (brain/, edge-data/, .ssh/: the owner's data and keys) is ever touched.
 */
export const PACK_DIRS = ['brain-app', 'node', 'engine-pack', 'edge', 'units'] as const

/**
 * I8f + B2: one root shell copies the pushed pack into a root-only mktemp dir, checks that copy against the hash the Mac
 * verified, and extracts exactly that copy (nothing can swap the file between check and tar) into a staging dir next to
 * the pack dirs. Only then is each pack dir swapped for its new one (a rename on the same file system), so a file a newer
 * pack dropped does not survive. A failed check or extract leaves the old pack as it was; a run cut off mid-swap is put
 * right by the next run, which first moves back any old dir that is missing. $1 = sha256, $2 = the pushed file, $3 = the
 * home, then tar's excludes.
 */
const UNPACK =
  `set -eu; r="$3"; new="$r/.pack-new"; old="$r/.pack-old"; dirs="${PACK_DIRS.join(' ')}"; ` +
  'for x in $dirs; do if [ ! -e "$r/$x" ] && [ -e "$old/$x" ]; then mv "$old/$x" "$r/$x"; fi; done; rm -rf "$new" "$old"; ' +
  'd=$(mktemp -d); trap \'rm -rf "$d" "$new"\' EXIT; install -m 0600 -o root -g root "$2" "$d/pack"; ' +
  'printf "%s  %s\\n" "$1" "$d/pack" | sha256sum -c --status -; shift 3; mkdir -m 0700 "$new"; ' +
  'tar --zstd --no-same-owner "$@" -xf "$d/pack" -C "$new"; mkdir -m 0700 "$old"; ' +
  'for x in $dirs; do [ -e "$new/$x" ] || continue; if [ -e "$r/$x" ]; then mv "$r/$x" "$old/$x"; fi; mv "$new/$x" "$r/$x"; done; rm -rf "$old"'

/**
 * B1: serve's stable token (`VPS_PATHS.serveToken`, the engine unit's EnvironmentFile), made once and kept, 0600. Run as
 * the VPS user (review I2: root never writes in a dir that user owns, where a symlink could point anywhere): a new file
 * comes from mktemp in the same dir and is renamed over the old one, so a symlink there is replaced, never written
 * through. A good token stays (install and every update run this; retried safely). The token never reaches argv or
 * output: od writes it straight into the file. $1 = the file.
 */
export const SERVE_TOKEN_STEP =
  'set -eu; f="$1"; v=HERMES_DASHBOARD_SESSION_TOKEN; umask 077; mkdir -p "${f%/*}"; ' +
  'if [ -L "$f" ] || ! grep -Eqx "$v=[0-9a-f]{64}" "$f" 2>/dev/null; then t=$(mktemp "$f.XXXXXX"); ' +
  '{ printf "%s=" "$v"; od -An -N32 -tx1 /dev/urandom | tr -d " \\n"; echo; } > "$t"; mv -f "$t" "$f"; fi; chmod 0600 "$f"'

/** The unpack and units steps both transports share (I8f: root checks the pushed copy against the verified hash). */
function unpackSteps(o: { appId: string; packFile: string; packSha256: string; hindsight: boolean; env: string; extraUnits: string[]; edge?: boolean }): InstallStep[] {
  const K = INSTALL_STEP_KEYS
  const unitNames = [...(o.hindsight ? ['hindsight'] : []), 'engine', 'gateway', 'brain', ...o.extraUnits].map((s) => `${o.appId}-${s}.service`)
  const skipMemory = o.hindsight ? [] : ['--exclude=engine-pack/memory']
  const owned = ['brain-app', 'node', 'engine-pack', ...(o.edge ? ['edge'] : [])].map((d) => `${VPS_PATHS.root}/${d}`)
  return [
    {
      label: K.unpack,
      argv: [
        'sh',
        '-c',
        UNPACK,
        'sh',
        o.packSha256,
        o.packFile,
        VPS_PATHS.root,
        ...skipMemory
      ]
    },
    { label: K.unpack, argv: ['chown', '-R', `${VPS_USER}:${VPS_USER}`, ...owned] },
    { label: K.unpack, argv: ['install', '-d', '-m', '0700', '-o', VPS_USER, '-g', VPS_USER, VPS_PATHS.brainData] },
    { label: K.units, argv: ['runuser', '-u', VPS_USER, '--', 'sh', '-c', SERVE_TOKEN_STEP, 'sh', VPS_PATHS.serveToken] },
    ...unitNames.map((u) => ({ label: K.units, argv: ['install', '-m', '0644', `${VPS_PATHS.units}/${u}`, `/etc/systemd/system/${u}`] })),
    { label: K.units, argv: ['install', '-m', '0755', `${VPS_PATHS.units}/${BRAIN_CLI_NAME}`, BRAIN_CLI] },
    { label: K.units, argv: ['install', '-m', '0755', '-o', 'root', '-g', 'root', `${VPS_PATHS.units}/${o.appId}-hands-tunnel`, tunnelInstallerPath(o.appId)] },
    { label: K.units, argv: ['sh', '-c', 'umask 022; cat > "$1"', 'sh', brainEnvFile(o.appId)], stdin: o.env }
  ]
}

/**
 * Spec https pairing §7.1: a new VPS without Tailscale. No Tailscale steps, the edge from the pack (its Caddyfile
 * written by root from `edgeConfig`), the `https` firewall, no close-SSH step (D21). Self-signed mode (D17) makes the
 * certificate before the edge first starts.
 */
function httpsPlan(o: Parameters<typeof installPlan>[0]): InstallStep[] {
  checkAppId(o.appId)
  if (
    isIP(o.publicSshFrom) === 0 ||
    !SAFE_PATH.test(o.packFile) ||
    o.packFile.includes('..') ||
    !SHA256.test(o.packSha256) ||
    (o.arch !== 'x64' && o.arch !== 'arm64') ||
    !o.edge ||
    !edgeHostOk(o.edge.host)
  ) {
    throw new LocalizedError('homebase.sshTarget')
  }
  const K = INSTALL_STEP_KEYS
  const { choice, host } = o.edge
  const origin = originOf(host, choice.port)
  const caddyfile = edgeConfig({ choice, host })
  const env = brainEnv({ appId: o.appId, ownerLogin: o.ownerLogin ?? null, publicOrigins: [origin] })
  const hindsight = o.memory === 'hindsight'
  const sudoersSrc = `${VPS_PATHS.units}/${o.appId}.sudoers`
  const asUser = (...argv: string[]) => ['runuser', '-u', VPS_USER, '--', ...argv]
  const loopback = [...Object.values(VPS_PORTS), PUBLIC_LISTENER_PORT].map(String)
  return [
    { label: K.check, argv: ['sh', '-c', STOP_OWN, 'sh', o.appId] },
    { label: K.check, argv: ['sh', '-c', PORTS_CHECK, 'sh', ...loopback] },
    { label: K.user, argv: ['sh', '-c', ADD_USER, 'sh', VPS_USER] },
    { label: K.packages, argv: ['apt-get', 'update'] },
    // libatomic1: the server pack's Node links it; minimal Debian images lack it.
    { label: K.packages, argv: ['apt-get', 'install', '-y', '--no-upgrade', 'ufw', 'zstd', 'libatomic1'] },
    { label: K.firewall, argv: ['sh', '-c', HTTPS_FIREWALL, 'sh', String(choice.port), choice.needs80 ? '1' : '0'] },
    ...unpackSteps({ appId: o.appId, packFile: o.packFile, packSha256: o.packSha256, hindsight, env, extraUnits: ['edge'], edge: true }),
    { label: K.edge, argv: ['install', '-d', '-m', '0700', '-o', VPS_USER, '-g', VPS_USER, VPS_PATHS.edgeData] },
    { label: K.edge, argv: ['sh', '-c', 'umask 022; cat > "$1"', 'sh', edgeConfigFile(o.appId)], stdin: caddyfile },
    ...(choice.acme.mode === 'selfsigned' ? [{ label: K.edge, argv: [BRAIN_CLI, 'edge', 'selfsign', host] }] : []),
    { label: K.units, argv: ['systemctl', 'daemon-reload'] },
    { label: K.units, argv: ['systemctl', 'enable', '--now', `${o.appId}-brain.service`] },
    { label: K.edge, argv: ['systemctl', 'enable', '--now', `${o.appId}-edge.service`] },
    { label: K.handsKey, argv: ['install', '-d', '-m', '0700', '-o', VPS_USER, '-g', VPS_USER, `${VPS_PATHS.root}/.ssh`] },
    { label: K.handsKey, argv: asUser('sh', '-c', HANDS_KEY, 'sh', VPS_PATHS.handsKey) },
    { label: K.sudoers, argv: ['visudo', '-cf', sudoersSrc] },
    { label: K.sudoers, argv: ['install', '-m', '0440', sudoersSrc, `/etc/sudoers.d/${o.appId}`] }
  ]
}

/** Replaces the SERVER_ENV.PUBLIC_* lines of the brain's env (stdin = the new ones); every other line stays. $1 = the file. */
export const ENV_PUBLIC =
  `set -eu; f="$1"; t=$(mktemp); trap 'rm -f "$t"' EXIT; grep -v "^${SERVER_ENV_PREFIX}PUBLIC_" "$f" > "$t" || true; cat >> "$t"; cat "$t" > "$f"`

/**
 * Spec https pairing §7.6, §7.7, §8.7: the edge on an installed VPS, set up or moved. Nothing of Tailscale, the owner's
 * services or the rest of the env changes. The pack must already carry the edge (`updateVps` first on an old one).
 */
export function edgeSteps(o: { appId: string; choice: EdgeChoice; host: string }): InstallStep[] {
  checkAppId(o.appId)
  if (!edgeHostOk(o.host)) throw new LocalizedError('homebase.sshTarget')
  const K = INSTALL_STEP_KEYS
  const env = brainEnv({ appId: o.appId, publicOrigins: [originOf(o.host, o.choice.port)] })
    .split('\n')
    .filter((l) => l.startsWith(`${SERVER_ENV_PREFIX}PUBLIC_`))
    .join('\n')
  return [
    { label: K.firewall, argv: ['sh', '-c', HTTPS_FIREWALL_AGAIN, 'sh', String(o.choice.port), o.choice.needs80 ? '1' : '0'] },
    { label: K.edge, argv: ['chown', '-R', `${VPS_USER}:${VPS_USER}`, `${VPS_PATHS.root}/edge`] },
    { label: K.edge, argv: ['install', '-m', '0644', `${VPS_PATHS.units}/${o.appId}-edge.service`, `/etc/systemd/system/${o.appId}-edge.service`] },
    { label: K.edge, argv: ['install', '-d', '-m', '0700', '-o', VPS_USER, '-g', VPS_USER, VPS_PATHS.edgeData] },
    { label: K.edge, argv: ['sh', '-c', 'umask 022; cat > "$1"', 'sh', edgeConfigFile(o.appId)], stdin: edgeConfig({ choice: o.choice, host: o.host }) },
    { label: K.edge, argv: ['sh', '-c', ENV_PUBLIC, 'sh', brainEnvFile(o.appId)], stdin: `${env}\n` },
    ...(o.choice.acme.mode === 'selfsigned' ? [{ label: K.edge, argv: [BRAIN_CLI, 'edge', 'selfsign', o.host] }] : []),
    { label: K.units, argv: ['systemctl', 'daemon-reload'] },
    { label: K.units, argv: ['systemctl', 'restart', `${o.appId}-brain`] },
    { label: K.edge, argv: ['systemctl', 'enable', `${o.appId}-edge.service`] },
    { label: K.edge, argv: ['systemctl', 'restart', `${o.appId}-edge`] }
  ]
}

/** The steps that put a new pack on an install (Update the VPS): unpack (the pack dirs replaced whole) + units, keeping the install's env. */
export function updateSteps(o: { appId: string; packFile: string; packSha256: string; memory?: 'nisso' | 'hindsight' | 'none'; edge: boolean }): InstallStep[] {
  checkAppId(o.appId)
  if (!SAFE_PATH.test(o.packFile) || o.packFile.includes('..') || !SHA256.test(o.packSha256)) throw new LocalizedError('homebase.sshTarget')
  // The env file is not rewritten (its transport, owner login and origins stay as they are, D38).
  return unpackSteps({ appId: o.appId, packFile: o.packFile, packSha256: o.packSha256, hindsight: o.memory === 'hindsight', env: '', extraUnits: o.edge ? ['edge'] : [], edge: o.edge }).filter(
    (s) => !(s.argv[0] === 'sh' && s.argv.at(-1) === brainEnvFile(o.appId))
  )
}
