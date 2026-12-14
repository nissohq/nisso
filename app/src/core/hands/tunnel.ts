import { VPS_USER } from '../../shared/legacy-names'
import { LocalizedError } from '../../shared/i18n/errors'

/**
 * The VPS → Mac hands tunnel, kept alive by systemd. Every forward binds 127.0.0.1 on the VPS and reaches
 * 127.0.0.1 on the Mac (the Mac's `permitopen` allows only those), so nothing new listens on a public address.
 */
export interface TunnelOptions {
  appId: string
  user: typeof VPS_USER
  keyFile: string
  macUser: string
  macHost: string
  forwards: { local: number; remote: number }[]
}

const APP_ID = /^[a-z][a-z0-9-]{0,40}$/
const HOST = /^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/
const USER = /^[a-z_][a-z0-9_.-]{0,31}$/i
const SAFE_PATH = /^\/[A-Za-z0-9._/-]+$/
const port = (n: number): boolean => Number.isInteger(n) && n > 0 && n < 65536

export const tunnelUnitName = (appId: string): string => `${appId}-hands-tunnel.service`

export function tunnelUnit(o: TunnelOptions): string {
  const ok =
    APP_ID.test(o.appId) &&
    o.user === VPS_USER &&
    SAFE_PATH.test(o.keyFile) &&
    !o.keyFile.includes('..') &&
    USER.test(o.macUser) &&
    HOST.test(o.macHost) &&
    o.forwards.length > 0 &&
    o.forwards.every((f) => port(f.local) && port(f.remote))
  if (!ok) throw new LocalizedError('homebase.sshTarget')
  const forwards = o.forwards.map((f) => `-L 127.0.0.1:${f.local}:127.0.0.1:${f.remote}`).join(' ')
  return [
    '[Unit]',
    `Description=${o.appId} hands tunnel to the Mac`,
    'After=network-online.target tailscaled.service',
    'Wants=network-online.target',
    '',
    '[Service]',
    `User=${o.user}`,
    `ExecStart=/usr/bin/ssh -N -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 -o BatchMode=yes -i ${o.keyFile} ${forwards} ${o.macUser}@${o.macHost}`,
    'Restart=always',
    'RestartSec=30',
    '',
    '[Install]',
    'WantedBy=multi-user.target',
    ''
  ].join('\n')
}

/** Where the root-owned tunnel installer lives on the VPS (installed from the verified server pack). */
export const tunnelInstallerPath = (appId: string): string => `/usr/local/sbin/${appId}-hands-tunnel`

/**
 * I4: the root side of the hands tunnel. A root-owned sh script with the unit as a fixed template: the Mac calls it
 * (as root) with `on <macUser> <macHost> <port>...` or `off`; it checks every parameter itself and writes exactly what
 * `tunnelUnit` would. Nothing the VPS user returns is ever installed as root. `unitDir`/`systemctl` are for tests.
 */
export function tunnelInstaller(appId: string, o: { unitDir?: string; systemctl?: string } = {}): string {
  if (!APP_ID.test(appId)) throw new LocalizedError('homebase.sshTarget')
  const keyFile = `/home/${VPS_USER}/.ssh/hands`
  return [
    '#!/bin/sh',
    `# ${appId}: writes the hands tunnel unit from this fixed template (root side). Usage: on <macUser> <macHost> <port>... | off`,
    'set -eu',
    `UNIT_DIR=${o.unitDir ?? '/etc/systemd/system'}`,
    `SYSTEMCTL=${o.systemctl ?? '/usr/bin/systemctl'}`,
    `NAME=${tunnelUnitName(appId)}`,
    'case "${1:-}" in',
    '  off)',
    '    $SYSTEMCTL disable --now "$NAME" >/dev/null 2>&1 || true',
    '    rm -f "$UNIT_DIR/$NAME"',
    '    $SYSTEMCTL daemon-reload',
    '    exit 0 ;;',
    '  on) shift ;;',
    '  *) echo "usage: $0 on <macUser> <macHost> <port>... | off" >&2; exit 2 ;;',
    'esac',
    '[ $# -ge 3 ] && [ $# -le 6 ] || exit 2',
    'user=$1; host=$2; shift 2',
    "case \"$user\" in ''|[!A-Za-z_]*|*[!A-Za-z0-9_.-]*) exit 2 ;; esac",
    '[ ${#user} -le 32 ] || exit 2',
    "case \"$host\" in ''|[!A-Za-z0-9]*|*[!A-Za-z0-9.-]*|*[.-]) exit 2 ;; esac",
    '[ ${#host} -le 253 ] || exit 2',
    'fwd=',
    'for p in "$@"; do',
    "  case \"$p\" in ''|0*|*[!0-9]*) exit 2 ;; esac",
    '  [ ${#p} -le 5 ] && [ "$p" -le 65535 ] || exit 2',
    '  fwd="$fwd -L 127.0.0.1:$p:127.0.0.1:$p"',
    'done',
    'tmp=$(mktemp "$UNIT_DIR/.$NAME.XXXXXX")',
    'cat > "$tmp" <<UNIT',
    '[Unit]',
    `Description=${appId} hands tunnel to the Mac`,
    'After=network-online.target tailscaled.service',
    'Wants=network-online.target',
    '',
    '[Service]',
    `User=${VPS_USER}`,
    `ExecStart=/usr/bin/ssh -N -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 -o BatchMode=yes -i ${keyFile}$fwd $user@$host`,
    'Restart=always',
    'RestartSec=30',
    '',
    '[Install]',
    'WantedBy=multi-user.target',
    'UNIT',
    'chmod 0644 "$tmp"',
    'mv -f "$tmp" "$UNIT_DIR/$NAME"',
    '$SYSTEMCTL daemon-reload',
    '$SYSTEMCTL enable "$NAME"',
    '$SYSTEMCTL restart "$NAME"',
    ''
  ].join('\n')
}
