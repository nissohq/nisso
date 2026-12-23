#!/usr/bin/env node
// The server pack's layout (spec §6): brain-app/ (the server build, with the phone and view UI in renderer/ the speech recogniser in node_modules/ and the Claude subscription's provider in engine-plugins/), node/ (a Node runtime), engine-pack/ (the
// Linux engine pack), edge/ (Caddy, spec https pairing §7.3: the binary, its licence and notices) and units/ (systemd
// units + the sudoers drop-in). scripts/server/build-server-pack.sh runs this in
// a Linux container and makes the signed .tar.zst. `--dry-run` prints the tree without copying.
import fs from 'node:fs'
import { basename, join, relative, sep } from 'node:path'
import { pathToFileURL } from 'node:url'

const UNIT_NAME = /^[A-Za-z0-9][A-Za-z0-9_.@-]*$/

function filesUnder(dir) {
  const out = []
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name)
      if (e.isDirectory()) walk(p)
      else if (e.isFile()) out.push(relative(dir, p).split(sep).join('/'))
    }
  }
  walk(dir)
  return out
}

/**
 * The Linux engine pack bundles nisso_memory exactly like the Mac core (review I1): pack.json declares
 * `plugins.nissoMemory` (a relative dir inside the pack) and that dir holds the provider (`__init__.py`) and its CLI
 * (`__main__.py`). Without it the VPS could never activate Nisso memory, so the server pack is refused.
 */
export function checkEnginePack(dir) {
  let m
  try {
    m = JSON.parse(fs.readFileSync(join(dir, 'pack.json'), 'utf8'))
  } catch {
    throw new Error('pack: the engine pack has no readable pack.json')
  }
  const rel = m?.plugins?.nissoMemory
  if (typeof rel !== 'string' || !rel || rel.startsWith('/') || rel.split('/').includes('..')) {
    throw new Error('pack: the engine pack does not declare plugins.nissoMemory')
  }
  for (const f of ['__init__.py', '__main__.py']) {
    if (!fs.existsSync(join(dir, rel, f))) throw new Error(`pack: the engine pack's nisso_memory lacks ${f} (${rel})`)
  }
  return rel
}

/** The edge dir must hold the Caddy binary, its licence and the notices (D45: shipped like the bundled Node). */
export function checkEdgeDir(dir) {
  for (const f of ['caddy', 'LICENSE', 'THIRD_PARTY_NOTICES']) {
    if (!fs.existsSync(join(dir, f))) throw new Error(`pack: the edge dir lacks ${f}`)
  }
}

/**
 * The web UI the brain serves (`/mobile.html`, `/pair`, the service worker): the renderer build without the desktop
 * window's own entry page. 0.3.0's pack had none, so a phone or the VPS view got a 404 from the VPS.
 */
export function checkWebDir(dir) {
  for (const f of ['mobile.html', 'desktop.html', 'sw.js', 'manifest.webmanifest', 'assets']) {
    if (!fs.existsSync(join(dir, f))) throw new Error(`pack: the web dir lacks ${f}`)
  }
}

/** The speech recogniser of the dictation worker: the package and the library of this pack's Linux. */
export function checkNpmDir(dir) {
  if (!fs.existsSync(join(dir, 'sherpa-onnx-node', 'package.json'))) throw new Error('pack: the npm dir lacks sherpa-onnx-node')
  const libs = fs.readdirSync(dir).filter((n) => /^sherpa-onnx-linux-(x64|arm64)$/.test(n) && fs.existsSync(join(dir, n, 'sherpa-onnx.node')))
  if (libs.length !== 1) throw new Error(`pack: the npm dir needs one sherpa-onnx-linux package, not ${libs.length}`)
}
const WEB_LEFT_OUT = new Set(['index.html'])

/** A model provider the app ships (the Claude subscription): without it no bot on that provider can answer on the VPS. */
export function checkProviderDir(dir) {
  for (const f of ['plugin.yaml', '__init__.py']) if (!fs.existsSync(join(dir, f))) throw new Error(`pack: the provider dir lacks ${f}`)
}

function sources(o) {
  for (const k of ['serverBuild', 'nodeDir', 'enginePackDir', ...(o.edgeDir ? ['edgeDir'] : []), ...(o.webDir ? ['webDir'] : []), ...(o.npmDir ? ['npmDir'] : []), ...(o.providerDir ? ['providerDir'] : [])]) {
    if (!o[k] || !fs.existsSync(o[k]) || !fs.statSync(o[k]).isDirectory()) throw new Error(`pack: ${k} is not a directory: ${o[k]}`)
  }
  for (const name of Object.keys(o.units ?? {})) if (!UNIT_NAME.test(name)) throw new Error(`pack: bad unit name: ${name}`)
  checkEnginePack(o.enginePackDir)
  if (o.edgeDir) checkEdgeDir(o.edgeDir)
  if (o.webDir) checkWebDir(o.webDir)
  if (o.npmDir) checkNpmDir(o.npmDir)
  if (o.providerDir) checkProviderDir(o.providerDir)
  return [
    ['brain-app', o.serverBuild],
    ...(o.webDir ? [['brain-app/renderer', o.webDir, WEB_LEFT_OUT]] : []),
    ...(o.npmDir ? [['brain-app/node_modules', o.npmDir]] : []),
    ...(o.providerDir ? [[`brain-app/engine-plugins/${basename(o.providerDir)}`, o.providerDir]] : []),
    ['node', o.nodeDir],
    ['engine-pack', o.enginePackDir],
    ...(o.edgeDir ? [['edge', o.edgeDir]] : [])
  ]
}

/** What `layoutPack` would write (relative paths, sorted). */
export function planPack(o) {
  const files = []
  for (const [to, from, leftOut] of sources(o)) for (const f of filesUnder(from)) if (!leftOut?.has(f)) files.push(`${to}/${f}`)
  for (const name of Object.keys(o.units ?? {})) files.push(`units/${name}`)
  return { files: files.sort() }
}

/** Lays the pack out under `o.out` (which must not exist yet). */
export function layoutPack(o) {
  const plan = planPack(o)
  if (fs.existsSync(o.out)) throw new Error(`pack: out exists: ${o.out}`)
  // verbatimSymlinks: the engine pack's relative links (venv/bin/python3 -> ../../python/bin/python3.14) stay relative;
  // cpSync would otherwise rewrite them to absolute paths on the build machine.
  for (const [to, from, leftOut] of sources(o)) {
    fs.cpSync(from, join(o.out, to), { recursive: true, preserveTimestamps: true, verbatimSymlinks: true, filter: (src) => !leftOut?.has(relative(from, src)) })
  }
  fs.mkdirSync(join(o.out, 'units'), { recursive: true })
  for (const [name, text] of Object.entries(o.units ?? {})) fs.writeFileSync(join(o.out, 'units', name), text, { mode: name.endsWith('.sudoers') ? 0o440 : 0o644 })
  return plan
}

function arg(argv, name) {
  const i = argv.indexOf(`--${name}`)
  return i >= 0 ? argv[i + 1] : undefined
}

async function cli(argv) {
  const o = {
    serverBuild: arg(argv, 'server-build') ?? 'out/server',
    nodeDir: arg(argv, 'node-dir'),
    enginePackDir: arg(argv, 'engine-pack'),
    edgeDir: arg(argv, 'edge-dir'),
    webDir: arg(argv, 'web-dir'),
    npmDir: arg(argv, 'npm-dir'),
    providerDir: arg(argv, 'provider-dir'),
    units: arg(argv, 'units') ? JSON.parse(fs.readFileSync(arg(argv, 'units'), 'utf8')) : {},
    out: arg(argv, 'out') ?? 'out/server-pack'
  }
  const { files } = argv.includes('--dry-run') ? planPack(o) : layoutPack(o)
  for (const f of files) process.stdout.write(`${f}\n`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  cli(process.argv.slice(2)).catch((e) => {
    process.stderr.write(`${e instanceof Error ? e.message : e}\n`)
    process.exit(1)
  })
}
