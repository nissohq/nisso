#!/usr/bin/env node
// Retakes the README pictures (macOS only) from the real app, with demo data:
//
//   pnpm build && node scripts/screenshots/take.mjs --work <empty folder> --out ../.github/images [--only chat,bots]
//
// It starts the built, unpackaged app against the mock engine (demo-data.mjs). The app runs in a macOS sandbox with a
// throwaway home folder: it cannot reach the internet, Tailscale, or your own engine and app data. The pictures are
// captured from the app's own window and not edited; `sips` and `pngquant` (if installed) only make the files smaller.
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { WebSocket } from 'ws'
import { APPS, MEMORIES } from './demo-data.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const APP = path.resolve(HERE, '..', '..')
const ELECTRON = createRequire(import.meta.url)('electron')
const PORT = { app: 9898, phone: 9897, viewer: 9896 }
const SIZE = { width: 1280, height: 800 }
const PHONE = { width: 390, height: 844 }

const arg = (name) => {
  const i = process.argv.indexOf(`--${name}`)
  return i > 0 ? process.argv[i + 1] : undefined
}
const work = arg('work') && path.resolve(arg('work'))
const out = arg('out') && path.resolve(arg('out'))
if (!work || !out) throw new Error('usage: take.mjs --work <empty folder> --out <folder> [--only name,name]')
if (fs.existsSync(work) && fs.readdirSync(work).length) throw new Error(`${work} is not empty`)
const only = arg('only')?.split(',')

const REAL_NAME = execFileSync('/usr/bin/id', ['-F'], { encoding: 'utf8' }).trim()

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const children = []
/** The app holds a quit until its engine has stopped (at most 8 s). */
const stopAll = () =>
  Promise.all(children.map((c) => (c.exitCode !== null || c.signalCode ? null : new Promise((r) => c.once('exit', r).kill('SIGTERM')))))

/** An engine pack whose `serve` is the mock: the app starts and watches it exactly like the real engine. */
function seedEngine(engineDir) {
  const { id } = JSON.parse(fs.readFileSync(path.join(APP, 'engine.lock.json'), 'utf8')).packs['darwin-arm64'].core
  const pack = path.join(engineDir, 'runtime', id)
  fs.mkdirSync(pack, { recursive: true })
  fs.writeFileSync(path.join(pack, 'pack.json'), JSON.stringify({
    id, kind: 'core', hermes: { version: '0.0.0', commit: 'demo', entry: 'engine' }, audit: { gatewayFleetIsolated: true }, updateMechanism: 'external'
  }))
  // serve --host 127.0.0.1 --port <port> --skip-build | gateway run …
  const mock = path.join(HERE, 'mock-demo.mjs')
  fs.writeFileSync(path.join(pack, 'engine'), `#!/bin/sh\ncase "$1" in\nserve) exec ${JSON.stringify(process.execPath)} ${JSON.stringify(mock)} "$5" ;;\ngateway) exec sleep 3600 ;;\nesac\n`, { mode: 0o755 })
  fs.writeFileSync(path.join(engineDir, 'state.json'), JSON.stringify({
    core: { active: id, previous: null, activatedAt: null }, memory: { active: null }, ports: { serve: null, hindsight: null }, lastHealthyAt: null
  }))
}

/** The throwaway home: preferences, the engine, a small memory database and three published apps. */
function seed(home) {
  const data = path.join(home, 'Library', 'Application Support', 'nisso-dev')
  fs.mkdirSync(path.join(data, 'engine', 'home', 'nisso_memory'), { recursive: true })
  seedEngine(path.join(data, 'engine'))
  const now = Math.floor(Date.now() / 1000)
  fs.writeFileSync(path.join(data, 'prefs.json'), JSON.stringify({
    prefsVersion: 2, engine: { mode: 'builtin', memory: 'nisso' }, onboarding: { status: 'done' }, language: 'en', theme: 'dark', ownerName: 'Alex',
    documentRoots: [], hiddenBots: [], edgeTab: false, notificationsEnabled: false, loginItemConfigured: true, autoDownloadUpdates: false, mobileEnabled: true
  }))
  const db = new DatabaseSync(path.join(data, 'engine', 'home', 'nisso_memory', 'memory.db'))
  db.exec(`CREATE TABLE memories (id INTEGER PRIMARY KEY, agent_id TEXT, content TEXT, tier TEXT, keywords TEXT, source TEXT, created_at INTEGER, updated_at INTEGER, accessed_at INTEGER, retracted_at INTEGER, supersedes TEXT, embedding BLOB, embedding_model TEXT, author TEXT);
    CREATE VIRTUAL TABLE memories_fts USING fts5(content, keywords, content='memories', content_rowid='id');
    CREATE TABLE daily_logs (id INTEGER PRIMARY KEY, agent_id TEXT, date TEXT, content TEXT, kind TEXT, created_at INTEGER);
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);`)
  const add = db.prepare("INSERT INTO memories (agent_id, content, tier, keywords, source, created_at, accessed_at) VALUES ('default', ?, ?, ?, 'agent', ?, ?)")
  for (const [days, tier, keywords, text] of [...MEMORIES].reverse()) add.run(text, tier, keywords, now - days * 86400 - 1800, now)
  db.close()
  fs.writeFileSync(path.join(data, 'published-apps.json'), JSON.stringify({
    apps: APPS.map(([slug, title, profile, n, html], i) => {
      const versions = Array.from({ length: n }, (_, v) => ({ n: v + 1, createdAt: now - (n - v + i) * 86400, note: '', size: html.length, files: 1 }))
      for (const v of versions) {
        const dir = path.join(data, 'published-apps', slug, `v${v.n}`)
        fs.mkdirSync(dir, { recursive: true })
        fs.writeFileSync(path.join(dir, 'index.html'), html)
      }
      return { slug, title, profile, createdAt: versions[0].createdAt, updatedAt: versions.at(-1).createdAt, currentVersion: n, versions }
    })
  }))
}

/** Everything is allowed except the internet, other programs' services and the real user's data. */
function sandbox(file) {
  const real = os.userInfo().homedir
  const deny = ['.hermes', '.config', '.ssh', '.claude', 'Documents', 'Desktop', 'Library/Application Support', 'Library/Keychains']
  fs.writeFileSync(file, [
    '(version 1)', '(allow default)', '(deny network-outbound (remote ip))',
    // Loopback stays open: the app picks a free port for its engine.
    '(allow network-outbound (remote ip "localhost:*"))',
    `(deny file* ${deny.map((d) => `(subpath ${JSON.stringify(path.join(real, d))})`).join(' ')})`,
    '(deny process-exec (regex #"[Tt]ailscale"))'
  ].join('\n'))
}

function start(cmd, argv, env, log) {
  const fd = fs.openSync(log, 'a')
  const c = spawn(cmd, argv, { cwd: APP, env, stdio: ['ignore', fd, fd] })
  children.push(c)
  return c
}

/** The first page of a debug port, as `{ send, evaluate }`. */
async function attach(port) {
  for (let i = 0; i < 100; i++) {
    const pages = await fetch(`http://127.0.0.1:${port}/json/list`).then((r) => r.json()).catch(() => [])
    const page = pages.find((p) => p.type === 'page' && !p.url.startsWith('devtools'))
    if (page) {
      const ws = new WebSocket(page.webSocketDebuggerUrl)
      await new Promise((res, rej) => ws.once('open', res).once('error', rej))
      let id = 0
      const waiting = new Map()
      ws.on('message', (m) => {
        const d = JSON.parse(m)
        waiting.get(d.id)?.(d)
        waiting.delete(d.id)
      })
      const send = (method, params = {}) =>
        new Promise((res, rej) => {
          waiting.set(++id, (d) => (d.error ? rej(new Error(`${method}: ${d.error.message}`)) : res(d.result)))
          ws.send(JSON.stringify({ id, method, params }))
        })
      const evaluate = async (expression) => {
        const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
        if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text)
        return r.result.value
      }
      return { send, evaluate }
    }
    await sleep(300)
  }
  throw new Error(`no page on port ${port}`)
}

/** Clicks the first visible element whose accessible name or text starts with `text`. */
const click = (p, text, scope = 'button, a, [role=button], [role=tab], [role=row]') =>
  p.evaluate(`(async () => {
    for (let i = 0; i < 60; i++) {
      const el = [...document.querySelectorAll(${JSON.stringify(scope)})].find((e) => e.offsetParent && [e.getAttribute('aria-label'), e.textContent.trim()].some((t) => t?.startsWith(${JSON.stringify(text)})))
      if (el) { el.click(); return }
      await new Promise((r) => setTimeout(r, 100))
    }
    throw new Error('not found: ' + ${JSON.stringify(text)})
  })()`)

async function shot(p, name, size) {
  await p.evaluate("document.activeElement?.blur()")
  await sleep(1200)
  // Neither the engine's own name nor the real account's may be in a public picture.
  const text = (await p.evaluate('document.body.innerText')).toLowerCase()
  for (const word of ['hermes', os.userInfo().username, REAL_NAME]) if (text.includes(word.toLowerCase())) throw new Error(`${name}: "${word}" is visible`)
  const { data } = await p.send('Page.captureScreenshot', { format: 'png', clip: { x: 0, y: 0, ...size, scale: 1 } })
  const file = path.join(out, `${name}.png`)
  fs.writeFileSync(file, Buffer.from(data, 'base64'))
  try {
    execFileSync('pngquant', ['--force', '--skip-if-larger', '--quality=80-98', '--output', file, file], { stdio: 'ignore' })
  } catch {
    /* not installed, or no smaller: the full file stays */
  }
  console.log(`${name}.png  ${Math.round(fs.statSync(file).size / 1024)} KB`)
}

async function main() {
  for (const port of Object.values(PORT)) if (await fetch(`http://127.0.0.1:${port}/`).then(() => true, () => false)) throw new Error(`port ${port} is in use`)
  const home = path.join(work, 'home')
  fs.mkdirSync(out, { recursive: true })
  seed(home)
  sandbox(path.join(work, 'sandbox.sb'))
  // The app shows the Mac account's full name (`id -F`): an invented one here.
  const bin = path.join(work, 'bin')
  fs.mkdirSync(bin)
  fs.writeFileSync(path.join(bin, 'id'), '#!/bin/sh\necho "Alex Morgan"\n', { mode: 0o755 })
  // It is always about half past ten in the pictures, whenever they are taken (Etc/GMT names have the opposite sign).
  const offset = ((10 - new Date().getUTCHours() + 36) % 24) - 12
  const TZ = `Etc/GMT${offset > 0 ? '-' : '+'}${Math.abs(offset)}`
  const base = { TZ, PATH: `${bin}:${path.dirname(process.execPath)}:/usr/bin:/bin:/usr/sbin:/sbin`, HOME: home, CFFIXED_USER_HOME: home, TMPDIR: work, LANG: 'en_US.UTF-8' }
  const electron = (argv, env, log) => start('/usr/bin/sandbox-exec', ['-f', path.join(work, 'sandbox.sb'), ELECTRON, '--no-sandbox', '--use-mock-keychain', ...argv], { ...base, ...env }, path.join(work, log))
  electron([`--remote-debugging-port=${PORT.app}`, APP], {
    NISSO_MOBILE_DEV: '1', NISSO_MOBILE_PORT: String(PORT.phone)
  }, 'app.log')
  const p = await attach(PORT.app)
  await p.send('Emulation.setDeviceMetricsOverride', { ...SIZE, deviceScaleFactor: 2, mobile: false })
  await p.evaluate(`(async () => {
    for (let i = 0; i < 300 && !document.body.innerText.includes('Weekly sales summary'); i++) await new Promise((r) => setTimeout(r, 100))
  })()`)
  await sleep(3000)

  const want = (name) => !only || only.includes(name)
  const desk = async (name, go) => {
    if (!want(name)) return
    await go()
    await shot(p, name, SIZE)
  }
  await desk('home', () => click(p, 'Home'))
  if (want('home')) {
    await p.evaluate("window.nisso.setAppPrefs({ theme: 'light' })")
    await shot(p, 'home-light', SIZE)
    await p.evaluate("window.nisso.setAppPrefs({ theme: 'dark' })")
  }
  await desk('chat', () => click(p, 'Weekly sales summary'))
  await desk('bots', () => click(p, 'Bots'))
  await desk('scheduled-jobs', () => click(p, 'Scheduled jobs'))
  await desk('memory', async () => {
    await click(p, 'Settings')
    await click(p, 'Memory')
    await click(p, 'Nisso memory', 'button, [role=tab], [role=radio], label')
    await click(p, 'Memories', 'button, [role=tab]')
  })
  await desk('published-apps', () => click(p, 'Published apps'))

  if (want('phone')) {
    const { code } = await p.evaluate('window.nisso.mobilePairStart()')
    electron([`--remote-debugging-port=${PORT.viewer}`, path.join(HERE, 'viewer.cjs')], { VIEW_URL: `http://127.0.0.1:${PORT.phone}/` }, 'viewer.log')
    const v = await attach(PORT.viewer)
    await v.send('Emulation.setDeviceMetricsOverride', { ...PHONE, deviceScaleFactor: 2, mobile: true })
    await v.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] })
    // An English phone, whatever this Mac speaks: the page goes by the browser's language until it is paired.
    await v.send('Emulation.setUserAgentOverride', { userAgent: await v.evaluate('navigator.userAgent'), acceptLanguage: 'en-US' })
    await v.send('Page.reload')
    await sleep(2000)
    await v.evaluate(`(() => {
      const i = document.querySelector('input')
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(i, ${JSON.stringify(code)})
      i.dispatchEvent(new Event('input', { bubbles: true }))
    })()`)
    await click(v, 'Pair')
    await sleep(3000)
    await shot(v, 'phone', PHONE)
  }
}

let code = 0
try {
  await main()
} catch (e) {
  console.error(e instanceof Error ? e.message : e)
  code = 1
}
await stopAll()
process.exit(code)
