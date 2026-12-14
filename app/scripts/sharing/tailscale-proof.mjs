// Tailscale identity proof: a loopback HTTP + WebSocket server that answers with
// the Tailscale-User-Login header it saw. It never publishes anything itself.
//   node tailscale-proof.mjs --port 19990 --https 19991
import http from 'node:http'
import fs from 'node:fs'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { WebSocketServer } from 'ws'

const HOST = '127.0.0.1'
const BIN_CANDIDATES = [
  '/usr/local/bin/tailscale',
  '/opt/homebrew/bin/tailscale',
  '/Applications/Tailscale.app/Contents/MacOS/Tailscale'
]

export function parseArgs(argv) {
  const get = (name) => {
    const i = argv.indexOf(`--${name}`)
    return i >= 0 ? argv[i + 1] : undefined
  }
  const num = (name) => {
    const v = get(name)
    if (v === undefined || !/^\d+$/.test(v)) throw new Error(`--${name} needs a port number`)
    const n = Number(v)
    if (n < 1 || n > 65535) throw new Error(`--${name} needs a port number`)
    return n
  }
  return { port: num('port'), https: num('https') }
}

const sameTarget = (proxy, port) => {
  try {
    const u = new URL(proxy)
    return u.protocol === 'http:' && u.hostname === HOST && Number(u.port) === port && (u.pathname === '/' || u.pathname === '')
  } catch {
    return false
  }
}

// What `serve status --json` holds on one HTTPS port.
export function entryOn(status, httpsPort) {
  const web = Object.entries(status?.Web ?? {}).filter(([k]) => k.endsWith(`:${httpsPort}`))
  return { tcp: Boolean(status?.TCP?.[String(httpsPort)]), web }
}

export function hasEntry(status, httpsPort) {
  const e = entryOn(status, httpsPort)
  return e.tcp || e.web.length > 0
}

// Ours only when every handler on that port proxies to this script's loopback port.
export function isOurs(status, httpsPort, localPort) {
  const { tcp, web } = entryOn(status, httpsPort)
  if (web.length === 0) return false
  if (tcp && status.TCP[String(httpsPort)].TCPForward) return false
  const proxies = web.flatMap(([, v]) => Object.values(v?.Handlers ?? {}).map((h) => h?.Proxy))
  return proxies.length > 0 && proxies.every((p) => typeof p === 'string' && sameTarget(p, localPort))
}

const findBin = () => BIN_CANDIDATES.find((p) => fs.existsSync(p)) ?? BIN_CANDIDATES[0]

// Empty output is no answer: only a printed `{}` means that nothing is served.
export function parseStatus(out) {
  if (!out.trim()) throw new Error('empty output')
  return JSON.parse(out)
}

// The login comes from a network header: printable ASCII only, and not long.
export function printable(text) {
  return String(text).replace(/[^\x20-\x7e]/g, '?').slice(0, 200)
}

function readStatus(bin) {
  return parseStatus(execFileSync(bin, ['serve', 'status', '--json'], { encoding: 'utf8', timeout: 10000 }))
}

function main() {
  let args
  try {
    args = parseArgs(process.argv.slice(2))
  } catch (e) {
    console.error(`${e.message}\nusage: node tailscale-proof.mjs --port 19990 --https 19991`)
    process.exit(2)
  }
  const bin = findBin()
  try {
    if (hasEntry(readStatus(bin), args.https)) {
      console.error(`Refusing to start: tailscale serve already has an entry on HTTPS port ${args.https}.`)
      process.exit(1)
    }
  } catch (e) {
    console.error(`Refusing to start: cannot read "tailscale serve status --json" (${e.message.split('\n')[0]}).`)
    process.exit(1)
  }

  const login = (req) => {
    const v = req.headers['tailscale-user-login']
    return printable((Array.isArray(v) ? v[0] : v) || 'no login')
  }
  const log = (kind, who) => console.log(`${new Date().toISOString()} ${kind} ${who}`)

  const server = http.createServer((req, res) => {
    const who = login(req)
    log('HTTP', who)
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end(who)
  })
  const wss = new WebSocketServer({ server })
  wss.on('connection', (ws, req) => {
    const who = login(req)
    log('WS', who)
    ws.send(who)
  })

  server.listen(args.port, HOST, () => {
    console.log(`Listening on http://${HOST}:${args.port}`)
    console.log('To publish it (the owner runs this, the script does not):')
    console.log(`  tailscale serve --bg --https=${args.https} http://${HOST}:${args.port}`)
  })

  const stop = () => {
    try {
      if (isOurs(readStatus(bin), args.https, args.port)) {
        execFileSync(bin, ['serve', `--https=${args.https}`, 'off'], { stdio: 'ignore', timeout: 10000 })
        console.log(`Removed the serve entry on ${args.https}.`)
      }
    } catch {
      console.error(`Could not check or remove the serve entry; check "tailscale serve status".`)
    }
    process.exit(0)
  }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main()
