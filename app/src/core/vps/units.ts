import { BRAIN_CLI_NAME, HOME_KIND_ENV, SERVER_ENV, VPS_USER } from '../../shared/legacy-names'
import { LocalizedError } from '../../shared/i18n/errors'
import { tunnelInstaller, tunnelInstallerPath } from '../hands/tunnel'
import { EDGE_BIN, EDGE_DATA, edgeConfigFile, PUBLIC_LISTENER_PORT } from './edge'

/**
 * The VPS layout under ~VPS_USER (our decision: on the VPS the engine runs under systemd, not under the app's
 * supervisor; 27's `builtin.ts` stays unchanged). engine-pack/ is the Linux core pack exactly as built
 * (scripts/engine/build-pack-linux.sh): its pack.json at the top and the engine payload under hermes/.
 */
export { VPS_USER }
export const VPS_PATHS = {
  root: `/home/${VPS_USER}`,
  brainData: `/home/${VPS_USER}/brain`,
  engineHome: `/home/${VPS_USER}/brain/engine/home`,
  /** The managed scope (HERMES_MANAGED_DIR): login opt-out and memory.provider, written by the brain at every start. */
  managedDir: `/home/${VPS_USER}/brain/engine/managed`,
  /** The Linux engine pack (its pack.json declares plugins.nissoMemory, checked by scripts/server/pack.mjs). */
  enginePack: `/home/${VPS_USER}/engine-pack`,
  /** The Linux Hindsight pack: beside the server pack, so an update of that does not touch it. */
  memoryPack: `/home/${VPS_USER}/memory-pack`,
  node: `/home/${VPS_USER}/node/bin/node`,
  brainApp: `/home/${VPS_USER}/brain-app/index.mjs`,
  engineBin: `/home/${VPS_USER}/engine-pack/hermes/bin/hermes`,
  /** The core pack's state dir siblings (main/engine/paths.ts builtinLayout of brainData), for the same env as the CLI. */
  gatewayLocks: `/home/${VPS_USER}/brain/engine/gateway-locks`,
  claudeConfig: `/home/${VPS_USER}/brain/engine/claude-config`,
  units: `/home/${VPS_USER}/units`,
  /**
   * B1: serve's stable token, `HERMES_DASHBOARD_SESSION_TOKEN=<64 hex>` (0600, the VPS user's): the engine unit reads it
   * as its EnvironmentFile, the brain (systemdEngine.serveAuth) as its static token. Inside the engine dir, like the
   * Mac's serve-token.bin: machine-local, never moved or synced.
   */
  serveToken: `/home/${VPS_USER}/brain/engine/serve-token.env`,
  /** The edge (Caddy) binary from the server pack, and its writable state (certificates, ACME account). */
  edge: `/home/${VPS_USER}/edge`,
  edgeData: EDGE_DATA,
  handsKey: `/home/${VPS_USER}/.ssh/hands`
} as const
/** The serve token file's name in the engine dir (`builtinLayout(brainData).root`). */
export const SERVE_TOKEN_FILE = 'serve-token.env'
/** Fixed loopback ports on the VPS (one app per machine). */
export const VPS_PORTS = {
  serve: 47801,
  hindsight: 47802,
  bridge: 47803,
  mcp: 47804,
  /** The memory (server/memory-daemon.ts): its Postgres, Hindsight behind the gate, the model bridge. */
  memoryPostgres: 47806,
  memoryInner: 47807,
  memoryBridge: 47808,
  /** The Mac's gate and Postgres, through the Mac's tunnel (core/memhome/tunnel.ts). */
  peerGate: 47809,
  peerPostgres: 47810
} as const

const APP_ID = /^[a-z][a-z0-9-]{0,40}$/
export function checkAppId(appId: string): void {
  if (!APP_ID.test(appId)) throw new LocalizedError('homebase.sshTarget')
}

const SYSTEMCTL = '/usr/bin/systemctl'

/** `/etc/default/<appId>-brain`: the brain's environment, shared by its unit and the CLI wrapper (root-owned, 0644). */
export const brainEnvFile = (appId: string): string => `/etc/default/${appId}-brain`

/**
 * C2: the gateway and the brain start only on the home. systemd runs this before ExecStart; exit 0 = home, 1 = skip
 * (the unit stays inactive, not failed). It reads home.json only (`brain-cli homebase is-home`).
 */
const IS_HOME = `ExecCondition=/usr/bin/env ${SERVER_ENV.DATA}=${VPS_PATHS.brainData} ${VPS_PATHS.node} ${VPS_PATHS.brainApp} homebase is-home`

/**
 * B3: Nisso has no messaging channels. Before every gateway start (an update's restart too, before the brain is up) the
 * bots' channel variables, platforms and pairings go (`brain-cli channels clean-files`, once per machine by its marker),
 * so no gateway ever reads them. `-`: a cleanup that fails does not keep the bots' jobs from running; the brain tries again.
 */
const CLEAN_CHANNELS = `ExecStartPre=-/usr/bin/env ${SERVER_ENV.DATA}=${VPS_PATHS.brainData} ${VPS_PATHS.node} ${VPS_PATHS.brainApp} channels clean-files`

/**
 * B7: before every gateway start, the runs the bots' jobs missed while this machine was away wait for the brain to hear
 * from the Mac (`brain-cli cron hold-missed`, `core/sync/cron-back-hold.ts`): the Mac may have offered them to the owner.
 * `-`: if it fails, the engine's own late / catch-up rule, as before.
 */
const HOLD_MISSED = `ExecStartPre=-/usr/bin/env ${SERVER_ENV.DATA}=${VPS_PATHS.brainData} ${VPS_PATHS.node} ${VPS_PATHS.brainApp} cron hold-missed`

/**
 * The app's model providers go into every bot's home before the engine starts: it reads them then. An update restarts the
 * engine before the brain, which would lay them down too late. `-`: a failure leaves only that provider out. The unit's own
 * HERMES_HOME is not for this step: the app takes that variable for the home of the user's other engine, which it never writes.
 */
const PROVIDERS = `ExecStartPre=-/usr/bin/env -u HERMES_HOME ${SERVER_ENV.DATA}=${VPS_PATHS.brainData} ${VPS_PATHS.node} ${VPS_PATHS.brainApp} engine providers`

function unit(o: {
  description: string
  after?: string[]
  extraUnit?: string[]
  extraService?: string[]
  env: Record<string, string>
  exec: string
  /** Enabled at boot: only the brain (it starts the rest through systemdEngine, by the start plan). */
  install?: boolean
}): string {
  return [
    '[Unit]',
    `Description=${o.description}`,
    `After=${['network-online.target', ...(o.after ?? [])].join(' ')}`,
    ...(o.extraUnit ?? []),
    '',
    '[Service]',
    `User=${VPS_USER}`,
    `Group=${VPS_USER}`,
    ...(o.extraService ?? []),
    ...Object.entries(o.env).map(([k, v]) => `Environment=${k}=${v}`),
    `ExecStart=${o.exec}`,
    'Restart=on-failure',
    'RestartSec=5',
    '',
    ...(o.install ? ['[Install]', 'WantedBy=multi-user.target', ''] : [])
  ].join('\n')
}

/**
 * The edge (spec https pairing §7.3): Caddy from the server pack as the VPS user, allowed to bind low ports and nothing
 * else (no new privileges, the whole file system read-only but its own state dir). Enabled at boot with the brain,
 * also in move mode (a guest still answers /api/ping); restarts always.
 */
export function edgeUnit(appId: string): string {
  checkAppId(appId)
  return [
    '[Unit]',
    `Description=${appId} edge (HTTPS)`,
    'After=network-online.target',
    'Wants=network-online.target',
    '',
    '[Service]',
    `User=${VPS_USER}`,
    `Group=${VPS_USER}`,
    'AmbientCapabilities=CAP_NET_BIND_SERVICE',
    'CapabilityBoundingSet=CAP_NET_BIND_SERVICE',
    'NoNewPrivileges=yes',
    'ProtectSystem=strict',
    'ProtectHome=read-only',
    `ReadWritePaths=${EDGE_DATA}`,
    'PrivateTmp=yes',
    'PrivateDevices=yes',
    'ProtectKernelTunables=yes',
    'ProtectKernelModules=yes',
    'ProtectControlGroups=yes',
    'RestrictSUIDSGID=yes',
    'LockPersonality=yes',
    `Environment=HOME=${EDGE_DATA}`,
    `Environment=XDG_CONFIG_HOME=${EDGE_DATA}/config`,
    `Environment=XDG_DATA_HOME=${EDGE_DATA}/data`,
    `ExecStart=${EDGE_BIN} run --config ${edgeConfigFile(appId)} --adapter caddyfile`,
    'Restart=always',
    'RestartSec=5',
    'LimitNOFILE=65536',
    '',
    '[Install]',
    'WantedBy=multi-user.target',
    ''
  ].join('\n')
}

/**
 * The systemd units; every service binds 127.0.0.1 only (published by `tailscale serve`, or by the edge). Only the brain is enabled;
 * engine, Hindsight and gateway have no [Install] section and start only when the brain (as home) or a move asks.
 */
export function units(appId: string, o: { hindsight?: boolean } = {}): Record<string, string> {
  checkAppId(appId)
  const n = (s: string) => `${appId}-${s}.service`
  // spec §4: bots learn where they are from HOME_KIND_ENV; the engine config's path fields stay as they are.
  // HERMES_MANAGED_DIR (review I1): the same managed scope as the Mac's built-in engine, so memory.provider applies.
  // HERMES_GATEWAY_LOCK_DIR and CLAUDE_CONFIG_DIR as childEnv sets them for the brain's own `hermes` CLI calls: one lock
  // dir for the unit's gateway and the CLI, inside the engine dir (never a shared ~/.local/state/hermes).
  const engineEnv = {
    HERMES_HOME: VPS_PATHS.engineHome,
    HERMES_MANAGED_DIR: VPS_PATHS.managedDir,
    HERMES_GATEWAY_LOCK_DIR: VPS_PATHS.gatewayLocks,
    CLAUDE_CONFIG_DIR: VPS_PATHS.claudeConfig,
    [HOME_KIND_ENV]: 'vps',
    HOME: VPS_PATHS.root,
    // The official `claude` is installed there for this user: a sign-in made on the server counts without a restart.
    PATH: `${VPS_PATHS.root}/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`
  }
  // Nisso memory by default (spec §12): the Hindsight unit exists only when Hindsight is chosen.
  return {
    ...(o.hindsight
      ? {
          [n('hindsight')]: unit({
            description: `${appId} memory (Hindsight)`,
            // The service stops its Postgres itself, last: systemd signals only it, and waits.
            extraService: [`EnvironmentFile=${brainEnvFile(appId)}`, 'KillMode=mixed', 'TimeoutStopSec=150', 'OOMPolicy=continue'],
            env: {},
            exec: `${VPS_PATHS.node} ${VPS_PATHS.brainApp} memory run`
          })
        }
      : {}),
    [n('engine')]: unit({
      description: `${appId} engine (hermes serve)`,
      ...(o.hindsight ? { after: [n('hindsight')] } : {}),
      // B1: serve's token from a file (never in the unit text, argv or the journal); the gateway does not get it.
      extraService: [`EnvironmentFile=${VPS_PATHS.serveToken}`, PROVIDERS],
      env: engineEnv,
      exec: `${VPS_PATHS.engineBin} serve --host 127.0.0.1 --port ${VPS_PORTS.serve}`
    }),
    [n('gateway')]: unit({
      description: `${appId} engine gateway`,
      after: [n('engine')],
      extraUnit: [`PartOf=${n('engine')}`],
      extraService: [IS_HOME, CLEAN_CHANNELS, HOLD_MISSED],
      env: engineEnv,
      exec: `${VPS_PATHS.engineBin} gateway run --external-supervisor`
    }),
    [n('brain')]: unit({
      description: `${appId} brain (bridge, push, MCP)`,
      after: ['tailscaled.service'],
      // The dictation worker is its child and may be killed for memory: systemd's default would stop the brain for that.
      extraService: [`EnvironmentFile=${brainEnvFile(appId)}`, IS_HOME, 'OOMPolicy=continue'],
      env: {},
      exec: `${VPS_PATHS.node} ${VPS_PATHS.brainApp} serve`,
      install: true
    }),
    [n('edge')]: edgeUnit(appId)
  }
}

/** The exact systemctl argv the brain and the move CLI run (through `sudo -n`); the sudoers drop-in allows only these. */
export function engineSystemctl(appId: string, o: { hindsight?: boolean } = {}) {
  checkAppId(appId)
  const [engine, hindsight, gateway, brain] = ['engine', 'hindsight', 'gateway', 'brain'].map((s) => `${appId}-${s}`)
  // Nisso memory needs no unit of its own (it lives in the engine); Hindsight's unit joins only when chosen.
  const hs = o.hindsight ? [hindsight] : []
  return {
    /** A move's trial: no gateway. */
    startCore: [SYSTEMCTL, 'start', engine, ...hs],
    start: [SYSTEMCTL, 'start', engine, ...hs, gateway],
    stop: [SYSTEMCTL, 'stop', gateway, engine, ...hs],
    // Not the memory: it has its own service, and a restart in the middle of a copy or a switch would cut that off.
    restart: [SYSTEMCTL, 'restart', engine, gateway],
    stopBrain: [SYSTEMCTL, 'stop', brain],
    restartBrain: [SYSTEMCTL, 'restart', brain]
  }
}

/**
 * `/etc/sudoers.d/<appId>`: exactly the systemctl calls of `engineSystemctl`, nothing else. Both memory variants are
 * allowed, so a later switch to or from Hindsight needs no new drop-in.
 */
export function sudoersDropIn(appId: string): string {
  const lines = [engineSystemctl(appId), engineSystemctl(appId, { hindsight: true })].flatMap((c) => Object.values(c).map((argv) => argv.join(' ')))
  return [
    `# ${appId}: the brain may start, stop and restart its engine and itself; nothing else.`,
    ...[...new Set(lines)].map((l) => `${VPS_USER} ALL=(root) NOPASSWD: ${l}`),
    ''
  ].join('\n')
}

const LOGIN = /^[A-Za-z0-9._%+@:-]{1,200}$/

/** `https://<host>[:port]` origins only (no path, no credentials). */
function originsOk(list: string[]): boolean {
  return list.every((s) => {
    try {
      const u = new URL(s)
      return u.protocol === 'https:' && u.origin === s && !/[\s,]/.test(s)
    } catch {
      return false
    }
  })
}

/**
 * The brain's environment file: the data dir, the systemd engine, the ports, the owner's Tailscale login (gate 1 of
 * the tailnet listener; only for a `tailnet` install, spec https pairing §7.5) and the public origins (the public
 * listener runs only when they are set).
 */
export function brainEnv(o: { appId: string; ownerLogin?: string | null; publicOrigins?: string[] }): string {
  checkAppId(o.appId)
  const origins = o.publicOrigins ?? []
  if (o.ownerLogin != null && !LOGIN.test(o.ownerLogin)) throw new LocalizedError('homebase.sshTarget')
  if (o.ownerLogin == null && !origins.length) throw new LocalizedError('homebase.sshTarget')
  if (!originsOk(origins)) throw new LocalizedError('homebase.sshTarget')
  const vars: Record<string, string> = {
    [SERVER_ENV.DATA]: VPS_PATHS.brainData,
    [SERVER_ENV.ENGINE]: 'systemd',
    [SERVER_ENV.APP_ID]: o.appId,
    [SERVER_ENV.BRIDGE_PORT]: String(VPS_PORTS.bridge),
    [SERVER_ENV.MCP_PORT]: String(VPS_PORTS.mcp),
    ...(o.ownerLogin != null ? { [SERVER_ENV.OWNER_LOGIN]: o.ownerLogin } : {}),
    ...(origins.length ? { [SERVER_ENV.PUBLIC_PORT]: String(PUBLIC_LISTENER_PORT), [SERVER_ENV.PUBLIC_ORIGINS]: origins.join(',') } : {})
  }
  return Object.entries(vars).map(([k, v]) => `${k}=${v}\n`).join('')
}

/** The brain CLI on the VPS for the Mac's SSH steps (`move …`, `hands …`, `homebase …`), always as the VPS user. */
export const BRAIN_CLI = `/usr/local/bin/${BRAIN_CLI_NAME}`

/**
 * `BRAIN_CLI`: a non-root SSH user goes through sudo first; then the VPS user runs the CLI with the
 * brain unit's own environment file (C2: the same engine, app id and ports as the running brain).
 */
export function brainWrapper(appId: string, o: { envFile?: string; node?: string; brainApp?: string; runAs?: string } = {}): string {
  checkAppId(appId)
  const envFile = o.envFile ?? brainEnvFile(appId)
  const inner = `set -a; . ${envFile}; set +a; exec ${o.node ?? VPS_PATHS.node} ${o.brainApp ?? VPS_PATHS.brainApp} "$@"`
  return [
    '#!/bin/sh',
    'if [ "$(id -u)" != 0 ]; then exec sudo -n "$0" "$@"; fi',
    `exec ${o.runAs ?? `runuser -u ${VPS_USER} --`} /bin/sh -c '${inner}' ${BRAIN_CLI_NAME} "$@"`,
    ''
  ].join('\n')
}

/** Every file of the server pack's `units/` dir (Task 15 lays them out; the install plan installs them as root). */
export function serverPackUnits(appId: string): Record<string, string> {
  return {
    // The Hindsight unit file ships in the pack; the install plan installs it only when Hindsight is chosen.
    ...units(appId, { hindsight: true }),
    [BRAIN_CLI_NAME]: brainWrapper(appId),
    [`${appId}.sudoers`]: sudoersDropIn(appId),
    [tunnelInstallerPath(appId).split('/').pop()!]: tunnelInstaller(appId)
  }
}
