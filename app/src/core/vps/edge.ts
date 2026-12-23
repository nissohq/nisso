import { VPS_USER } from '../../shared/legacy-names'
import { isIP } from 'node:net'

/**
 * The edge (spec https pairing §7.2–§7.4): Caddy from the signed server pack, in front of the brain's public listener.
 * Pure functions only: the port choice from the read-only probe, the Caddyfile, the firewall script. The Mac runs the
 * probe over SSH, decides here and hands root the text to write. Which ACME client issues the certificate is hidden
 * behind `edgeConfig` (Caddy today; lego is the documented fallback, §7.3).
 */
export const EDGE_ALT_PORT = 47843
/** The brain's public listener (loopback), the edge's only upstream. */
export const PUBLIC_LISTENER_PORT = 47805
/** The http-01 solver's port when the owner's port-80 server forwards `/.well-known/acme-challenge/` to it (D17). */
export const EDGE_SOLVER_PORT = 47880
export const EDGE_ROOT = `/home/${VPS_USER}`
export const EDGE_DATA = `${EDGE_ROOT}/edge-data`
export const EDGE_BIN = `${EDGE_ROOT}/edge/caddy`
export const SELFSIGNED_DIR = `${EDGE_DATA}/selfsigned`
export const LETSENCRYPT_DIR = 'https://acme-v02.api.letsencrypt.org/directory'
/** The rules' comment: uninstall and switching back delete only these (§7.4). */
export const UFW_COMMENT = 'nisso-edge'

/** `/etc/<appId>-edge.caddyfile`: root writes it from `edgeConfig`; the unit reads it. */
export const edgeConfigFile = (appId: string): string => `/etc/${appId}-edge.caddyfile`

/** What the read-only probe reports (EDGE_PROBE, JSON on stdout). */
export interface EdgeProbe {
  /** A listener on TCP 443 / 80 on any address (incl. one bound only to the tailnet address). */
  p443: boolean
  p80: boolean
  /** `tailscale serve` publishes 443. */
  ts443: boolean
  p47843: boolean
  p47805: boolean
  p47880: boolean
  /** IPv4 addresses on local interfaces. */
  ips: string[]
  /** The owner's ufw is active. */
  ufw: boolean
  /** Something besides SSH already listens publicly (an owner's service). */
  publicListeners: boolean
  /** sshd allows password logins (a warning, never a refusal, D21). */
  passwordAuth: boolean
}

export type EdgeAcme =
  /** ACME (Let's Encrypt). `alpn`: tls-alpn-01 on 443; `http`: http-01 on 80, or on `altHttpPort` behind a forward. */
  | { mode: 'acme'; alpn: boolean; http: boolean; altHttpPort?: number }
  /** D17: no challenge can reach this box; a self-signed certificate the Mac pins. */
  | { mode: 'selfsigned' }

export interface EdgeChoice {
  port: number
  acme: EdgeAcme
  /** The address the edge binds: the public IP, or 0.0.0.0 only under 1:1 NAT (D16). */
  bind: string
  /** The public IP is not on a local interface (1:1 NAT). */
  nat: boolean
  /** The edge needs port 80 open in the firewall (its http-01 solver). */
  needs80: boolean
  /** The plain-words line the UI shows before installing (an i18n key under `homebase.edge.*`). */
  note: 'free443' | 'taken443' | 'bothTaken' | 'forwarded'
}

export type EdgeRefusal = { refuse: 'port47805' | 'port47843' }

/**
 * §7.2, D14, D15, D17: 443 when it is free (tls-alpn-01, plus http-01 when 80 is free); else 47843 with http-01 on
 * 80; with both taken, 47843 self-signed, or http-01 through the owner's forward to 47880 once they set it up.
 */
export function chooseEdge(o: {
  probe: EdgeProbe
  publicIp: string
  forwarded80?: boolean
  /** A repair (§7.6): the port in use stays when a public certificate can still be had there (the phones' address). */
  keepPort?: number
  /** Nisso's own brain already runs here: 47805 in use is ours. */
  ownBrain?: boolean
}): EdgeChoice | EdgeRefusal {
  const p = o.probe
  if (p.p47805 && !o.ownBrain) return { refuse: 'port47805' }
  const nat = !p.ips.includes(o.publicIp)
  const bind = nat ? '0.0.0.0' : o.publicIp
  const taken443 = p.p443 || p.ts443
  const keepAlt = o.keepPort === EDGE_ALT_PORT && !p.p47843 && !p.p80
  if (!taken443 && !keepAlt) return { port: 443, acme: { mode: 'acme', alpn: true, http: !p.p80 }, bind, nat, needs80: !p.p80, note: 'free443' }
  if (p.p47843) return { refuse: 'port47843' }
  if (!p.p80) return { port: EDGE_ALT_PORT, acme: { mode: 'acme', alpn: false, http: true }, bind, nat, needs80: true, note: 'taken443' }
  if (o.forwarded80 && !p.p47880) {
    return { port: EDGE_ALT_PORT, acme: { mode: 'acme', alpn: false, http: true, altHttpPort: EDGE_SOLVER_PORT }, bind, nat, needs80: false, note: 'forwarded' }
  }
  return { port: EDGE_ALT_PORT, acme: { mode: 'selfsigned' }, bind, nat, needs80: false, note: 'bothTaken' }
}

export const isRefusal = (c: EdgeChoice | EdgeRefusal): c is EdgeRefusal => 'refuse' in c

/** `https://<host>[:port]` (IPv6 in brackets; :443 left out). */
export function originOf(host: string, port: number): string {
  const h = isIP(host) === 6 ? `[${host}]` : host
  return port === 443 ? `https://${h}` : `https://${h}:${port}`
}

const DOMAIN = /^(?=.{1,253}$)(?!-)[a-z0-9-]{1,63}(?<!-)(\.(?!-)[a-z0-9-]{1,63}(?<!-))+$/

/** A host the edge may serve: an IP, or a DNS name (own domain, §9.2). */
export function edgeHostOk(host: string): boolean {
  return isIP(host) !== 0 || DOMAIN.test(host.toLowerCase())
}

/**
 * The Caddyfile (§7.3), golden-tested. `admin off` (no clash with an owner's Caddy on :2019; changes go by restart),
 * no redirects (nothing is served on 80 but the challenge), explicit timeouts, h1/h2. The request headers a client
 * could use to look like the tailnet or another client IP are stripped; the client IP the brain rate-limits on is set
 * here, overwriting any incoming one.
 */
export function edgeConfig(o: { choice: EdgeChoice; host: string; root?: string; email?: string }): string {
  const c = o.choice
  if (!edgeHostOk(o.host) || !Number.isInteger(c.port) || c.port < 1 || c.port > 65535 || (isIP(c.bind) === 0)) throw new Error('edge: bad config input')
  const root = o.root ?? EDGE_ROOT
  const ip = isIP(o.host) !== 0
  const site = originOf(o.host, c.port)
  const tls: string[] = []
  if (c.acme.mode === 'selfsigned') {
    tls.push(`\ttls ${root}/edge-data/selfsigned/cert.pem ${root}/edge-data/selfsigned/key.pem`)
  } else {
    tls.push('\ttls {', '\t\tissuer acme {', `\t\t\tdir ${LETSENCRYPT_DIR}`)
    // Let's Encrypt issues IP certificates only with the short-lived profile (160 h); a domain gets the default 90 days.
    if (ip) tls.push('\t\t\tprofile shortlived')
    if (!c.acme.alpn) tls.push('\t\t\tdisable_tlsalpn_challenge')
    if (!c.acme.http) tls.push('\t\t\tdisable_http_challenge')
    if (c.acme.http && c.acme.altHttpPort) tls.push(`\t\t\talt_http_port ${c.acme.altHttpPort}`)
    tls.push('\t\t}', '\t}')
  }
  return [
    '# Written by Nisso (spec https pairing §7.3). Changes go by `systemctl restart`.',
    '{',
    '\tadmin off',
    `\tstorage file_system ${root}/edge-data`,
    '\thttp_port 80',
    `\thttps_port ${c.port}`,
    '\tauto_https disable_redirects',
    '\tservers {',
    '\t\ttimeouts {',
    '\t\t\tread_header 10s',
    '\t\t\tread_body 5m',
    '\t\t\twrite 5m',
    '\t\t\tidle 2m',
    '\t\t}',
    '\t\tprotocols h1 h2',
    '\t}',
    '}',
    `${site} {`,
    // Behind the owner's port-80 forward the solver answers on loopback (Caddy gives its challenge servers the first bind).
    `\tbind ${c.acme.mode === 'acme' && c.acme.altHttpPort && c.bind !== '0.0.0.0' ? `127.0.0.1 ${c.bind}` : c.bind}`,
    ...tls,
    '\trequest_header -Tailscale-User-Login',
    '\trequest_header -Tailscale-User-Name',
    '\trequest_header -Tailscale-User-Profile-Pic',
    '\trequest_header -Tailscale-Headers-Info',
    '\trequest_header -X-Nisso-Client-IP',
    `\treverse_proxy 127.0.0.1:${PUBLIC_LISTENER_PORT} {`,
    '\t\theader_up X-Nisso-Client-IP {remote_host}',
    '\t\tflush_interval -1',
    '\t}',
    '}',
    ''
  ].join('\n')
}

/**
 * Read-only probe (root, before any change): the listeners on 443/80/47843/47805/47880 (any address), whether
 * `tailscale serve` publishes 443, the local IPv4 addresses, ufw, other public listeners, sshd password logins.
 * JSON on stdout; it refuses nothing (the Mac decides with `chooseEdge`).
 */
export const EDGE_PROBE =
  // Nisso's own services (an install made again) are not in its way: ss names the unit a listener belongs to.
  `set -u; l=$(ss -Hltne 2>/dev/null | grep -v "cgroup:/system.slice/${VPS_USER}-" | awk '{print $4}' || true); ` +
  'has() { if printf "%s\\n" "$l" | grep -Eq "[:.]$1\\$"; then echo true; else echo false; fi; }; ' +
  'ts=false; if command -v tailscale >/dev/null 2>&1; then s=$(tailscale serve status --json 2>/dev/null || true); case "$s" in *\'"443"\'*|*\':443"\'*) ts=true ;; esac; fi; ' +
  'ips=$(ip -4 -o addr show 2>/dev/null | awk \'{print $4}\' | cut -d/ -f1 | grep -Ev "^127\\." | tr "\\n" " " | sed "s/ *$//"); ' +
  'ufw=false; if ufw status 2>/dev/null | grep -q "Status: active"; then ufw=true; fi; ' +
  'pub=$(printf "%s\\n" "$l" | grep -Ev \'^(127\\.|\\[::1\\]|\\[?::ffff:127\\.|100\\.|\\[fd7a:115c:a1e0:)\' | grep -Ev \'[:.](22|47805)$\' | grep -v "^$" || true); ' +
  'pubs=false; if [ -n "$pub" ]; then pubs=true; fi; ' +
  'pw=false; if sshd -T 2>/dev/null | grep -qi "^passwordauthentication yes"; then pw=true; fi; ' +
  'printf \'{"p443":%s,"p80":%s,"ts443":%s,"p47843":%s,"p47805":%s,"p47880":%s,"ufw":%s,"publicListeners":%s,"passwordAuth":%s,"ips":"%s"}\\n\' ' +
  '"$(has 443)" "$(has 80)" "$ts" "$(has 47843)" "$(has 47805)" "$(has 47880)" "$ufw" "$pubs" "$pw" "$ips"'

const IPV4 = /^(?:\d{1,3}\.){3}\d{1,3}$/

/** The probe's JSON, checked field by field; null when it does not parse. */
export function parseEdgeProbe(stdout: string): EdgeProbe | null {
  try {
    const j = JSON.parse(stdout.trim()) as Record<string, unknown>
    const b = (k: string): boolean | null => (typeof j[k] === 'boolean' ? (j[k] as boolean) : null)
    const keys = ['p443', 'p80', 'ts443', 'p47843', 'p47805', 'p47880', 'ufw', 'publicListeners', 'passwordAuth'] as const
    const vals = Object.fromEntries(keys.map((k) => [k, b(k)])) as Record<(typeof keys)[number], boolean | null>
    if (Object.values(vals).some((v) => v === null) || typeof j.ips !== 'string') return null
    const ips = j.ips.split(/\s+/).filter((s) => IPV4.test(s))
    return { ...(vals as Record<(typeof keys)[number], boolean>), ips }
  } catch {
    return null
  }
}

/**
 * The firewall for `https` (§7.4, D20, D21), without touching the owner's own setup. ufw active: only our allow
 * rules, commented `nisso-edge`. ufw inactive and other services listen publicly: ufw stays off (every other Nisso port
 * binds 127.0.0.1). A fresh box: deny incoming, SSH open but rate-limited (home IPs change; repairs need SSH), our
 * ports, enable. $1 = the public port, $2 = 1 when the edge needs 80.
 */
export const HTTPS_FIREWALL =
  'set -eu; port="$1"; h80="$2"; ' +
  'if ufw status 2>/dev/null | grep -q "Status: active"; then ' +
  `ufw allow "$port/tcp" comment ${UFW_COMMENT}; if [ "$h80" = 1 ]; then ufw allow 80/tcp comment ${UFW_COMMENT}; fi; exit 0; fi; ` +
  'if command -v ss >/dev/null 2>&1; then ' +
  'pub=$(ss -Hltn 2>/dev/null | awk \'{print $4}\' | grep -Ev \'^(127\\.|\\[::1\\]|\\[?::ffff:127\\.|100\\.|\\[fd7a:115c:a1e0:)\' | grep -Ev \'[:.]22$\' || true); ' +
  'if [ -n "$pub" ]; then echo "ufw left off: other services listen publicly on this server" >&2; exit 0; fi; fi; ' +
  `ufw default deny incoming; ufw limit 22/tcp; ufw allow "$port/tcp" comment ${UFW_COMMENT}; ` +
  `if [ "$h80" = 1 ]; then ufw allow 80/tcp comment ${UFW_COMMENT}; fi; ufw --force enable`

/**
 * A repair or the migration (§8.7): our rules are written again, only into an already active ufw. ufw is never turned on
 * here (on a Tailscale box that could cut the owner off). Same arguments as HTTPS_FIREWALL.
 */
export const HTTPS_FIREWALL_AGAIN =
  'set -eu; port="$1"; h80="$2"; ufw status 2>/dev/null | grep -q "Status: active" || exit 0; ' +
  `for n in $(ufw status numbered | grep "# ${UFW_COMMENT}" | sed -n 's/^\\[ *\\([0-9]*\\)\\].*/\\1/p' | sort -rn); do ufw --force delete "$n"; done; ` +
  `ufw allow "$port/tcp" comment ${UFW_COMMENT}; if [ "$h80" = 1 ]; then ufw allow 80/tcp comment ${UFW_COMMENT}; fi`

/** Uninstall / back to Tailscale: deletes only the rules commented `nisso-edge` (highest number first). */
export const HTTPS_FIREWALL_REMOVE =
  'set -eu; command -v ufw >/dev/null 2>&1 || exit 0; ' +
  `for n in $(ufw status numbered 2>/dev/null | grep "# ${UFW_COMMENT}" | sed -n 's/^\\[ *\\([0-9]*\\)\\].*/\\1/p' | sort -rn); do ufw --force delete "$n"; done`

/**
 * D17 fix for phones: the owner's own web server on port 80 forwards the ACME challenge path to the edge's solver.
 * Shown in the UI (nginx and Caddy variants); nothing of the owner's is changed by Nisso.
 */
export function challengeForwardSnippets(): { nginx: string; caddy: string } {
  return {
    nginx: ['location /.well-known/acme-challenge/ {', `    proxy_pass http://127.0.0.1:${EDGE_SOLVER_PORT};`, '    proxy_set_header Host $host;', '}'].join('\n'),
    caddy: [`handle /.well-known/acme-challenge/* {`, `    reverse_proxy 127.0.0.1:${EDGE_SOLVER_PORT}`, '}'].join('\n')
  }
}
