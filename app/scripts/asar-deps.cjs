// What goes into app.asar's node_modules (fix wave I4, DMG <= 150 MB). electron-vite bundles the renderer completely
// (out/renderer), so the packages only the renderer uses (pdfjs-dist, lucide-react, shiki, react-dom, vue, ...)
// were dead weight: ~125 MB of the 172 MB app.asar. Only what out/main and out/preload load at runtime is kept: their
// bare imports plus the transitive dependencies of those. The rest of the production tree is excluded. The licences
// of everything bundled into the renderer still come from `pnpm licenses list --prod` (THIRD_PARTY_NOTICES).
const fs = require('node:fs')
/** Loaded at runtime in ways a scan can miss (lazily, through a createRequire handle, and asarUnpack'ed). */
const ALWAYS_KEEP = ['node-pty', 'sherpa-onnx-node']
const { dirname, join } = require('node:path')

// `req(`/`_require(`: the createRequire handles the main bundle uses (node-pty is loaded through one).
const BARE = /(?:\bfrom\s*|\bimport\s*\(\s*|\b(?:require|req|_require)\s*\(\s*|\.resolve\s*\(\s*)["']((?:@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*(?:\/[\w.@-]+)*)["']/gi

/** `@a/b/c` -> `@a/b`, `x/y` -> `x`; null for node builtins and electron. */
function packageName(spec) {
  if (spec.startsWith('node:') || spec === 'electron' || spec.startsWith('electron/')) return null
  const parts = spec.split('/')
  const name = spec.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]
  if (require('node:module').builtinModules.includes(name)) return null
  return name
}

/** Package names imported (static, dynamic, require, require.resolve) by the given source texts. */
function bareImports(texts) {
  const out = new Set()
  for (const t of texts) {
    for (const m of t.matchAll(BARE)) {
      const n = packageName(m[1])
      if (n) out.add(n)
    }
  }
  return out
}

/** `node_modules/<name>` as Node resolves it from `fromDir` (walking up), or null. */
function findPackageDir(fromDir, name) {
  let d = fromDir
  for (;;) {
    const p = join(d, 'node_modules', name)
    if (fs.existsSync(join(p, 'package.json'))) return fs.realpathSync(p)
    const up = dirname(d)
    if (up === d) return null
    d = up
  }
}

/** Every package reachable from `roots` through dependencies, optionalDependencies and required peers (installed ones). */
function closure(appDir, roots) {
  const seen = new Set()
  const queue = [...roots].map((n) => [n, appDir])
  while (queue.length) {
    const [name, from] = queue.shift()
    if (seen.has(name)) continue
    const dir = findPackageDir(from, name)
    if (!dir) continue
    seen.add(name)
    const pkg = JSON.parse(fs.readFileSync(join(dir, 'package.json'), 'utf8'))
    // Peers count unless marked optional (react-i18next's react-dom / react-native are optional peers).
    const optionalPeer = (d) => pkg.peerDependenciesMeta?.[d]?.optional === true
    const peers = Object.keys(pkg.peerDependencies || {}).filter((d) => !optionalPeer(d))
    for (const dep of [...Object.keys({ ...(pkg.dependencies || {}), ...(pkg.optionalDependencies || {}) }), ...peers]) {
      if (!seen.has(dep)) queue.push([dep, dir])
    }
  }
  return seen
}

function jsFiles(dir) {
  const out = []
  if (!fs.existsSync(dir)) return out
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name)
    if (e.isDirectory()) out.push(...jsFiles(p))
    else if (/\.(c|m)?js$/.test(e.name)) out.push(p)
  }
  return out
}

/** electron-builder `files` exclusions: the production packages out/main and out/preload never load. Throws when the
 * build output is missing (a packaged app without them would be broken anyway). */
function runtimeExcludes(appDir) {
  const sources = [...jsFiles(join(appDir, 'out', 'main')), ...jsFiles(join(appDir, 'out', 'preload'))]
  if (!sources.length) throw new Error('asar-deps: no out/main or out/preload build to read; run electron-vite build first')
  const roots = new Set([...bareImports(sources.map((f) => fs.readFileSync(f, 'utf8'))), ...ALWAYS_KEEP])
  const keep = closure(appDir, roots)
  const pkg = JSON.parse(fs.readFileSync(join(appDir, 'package.json'), 'utf8'))
  const all = closure(appDir, Object.keys(pkg.dependencies || {}))
  return [...all].filter((n) => !keep.has(n)).sort().map((n) => `!**/node_modules/${n}/**`)
}

module.exports = { ALWAYS_KEEP, bareImports, closure, packageName, runtimeExcludes }
