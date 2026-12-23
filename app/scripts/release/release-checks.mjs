// What the release command checks before anything is public: does this commit need new engine or server packs, and which
// changes have no line in the waiting notes.
import { execFileSync } from 'node:child_process'

const LOCK = 'app/engine.lock.json'
const SYNC = 'app/src/shared/sync.ts'
const IDENTITY = 'app/src/shared/identity.json'
/** Pack content that both the core and the memory pack take. */
const SHARED = ['app/scripts/engine/build-pack.sh', 'app/scripts/engine/pack_helpers.py']

const HINDSIGHT = ['app/scripts/engine/hindsight-models.json', 'app/scripts/engine/hindsight-plugin-requirements.txt', 'app/scripts/engine/hindsight-plugin.lock.json', 'app/scripts/engine/hindsight-requirements-all.txt', 'app/scripts/engine/hindsight-requirements-onnx.txt', 'app/scripts/engine/models_selfcheck.py', ...SHARED]

/** Each pinned pack, where its hash is in engine.lock.json, and the files it is built from. */
const PACKS = [
  {
    name: 'engine core pack',
    sha: (l) => l.packs?.['darwin-arm64']?.core?.sha256,
    paths: ['app/engine/plugins', 'app/engine/importer', 'app/scripts/engine/build-pack-linux.sh', 'app/scripts/engine/openclaw-importer.lock.json', ...SHARED]
  },
  {
    name: 'memory pack',
    sha: (l) => l.packs?.['darwin-arm64']?.memory?.sha256,
    paths: HINDSIGHT
  },
  {
    name: 'local memory pack',
    sha: (l) => l.packs?.['darwin-arm64']?.['memory-local']?.sha256,
    paths: ['app/scripts/engine/memory-local-models.json', 'app/scripts/engine/memory-local-requirements.txt']
  },
  {
    name: 'server pack (x64)',
    sha: (l) => l.server?.['linux-x64']?.sha256,
    paths: ['app/scripts/server'],
    server: true
  },
  {
    name: 'server pack (arm64)',
    sha: (l) => l.server?.['linux-arm64']?.sha256,
    paths: ['app/scripts/server'],
    server: true
  },
  // Hindsight for a VPS: a file of its own, without which a Mac with Hindsight cannot add one.
  ...['linux-x64', 'linux-arm64'].map((k) => ({ name: `memory pack of the VPS (${k.slice(6)})`, sha: (l) => l.serverMemory?.[k]?.sha256, paths: [...HINDSIGHT, 'app/scripts/engine/build-pack-linux.sh'] }))
]
/** Server code in the pack; an older pack still works with a newer app while the sync protocol is the same. */
const SERVER_CODE = ['app/src/server', 'app/src/core/vps', 'app/src/core/dictation', 'app/src/core/memhome', 'app/src/core/sync', 'app/src/renderer/mobile', 'app/vite.server.config.ts']

const isTest = (p) => /\.test\.[a-z]+$|(^|\/)(tests?|fixtures|__pycache__)\//.test(p)

export const gitAt = (cwd) => (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'pipe'] }).trim()

export const lockAt = (git, ref) => JSON.parse(git('show', `${ref}:${LOCK}`))

/** The commits that wrote the pin `ref` has now: they have its hash and none of their parents has. A pack is pinned right
 * after it is built, so whatever changed in its files after such a commit is not in the pack. */
export function pinCommits(git, ref, sha) {
  const at = (c) => {
    try {
      return sha(lockAt(git, c))
    } catch {
      return undefined
    }
  }
  const now = at(ref)
  if (!now) return []
  const rows = git('log', '--full-history', '--format=%H %P', ref, '--', LOCK).split('\n').filter(Boolean)
  return rows.map((l) => l.trim().split(' ')).filter(([c, ...parents]) => at(c) === now && !parents.some((p) => at(p) === now)).map(([c]) => c)
}

const changed = (git, from, to, paths) => git('diff', '--name-only', from, to, '--', ...paths).split('\n').filter((p) => p && !isTest(p))

/** The wire protocol number of the Mac and VPS sync at a commit; a commit without it, or a moved line, stops the release. */
export function syncProtocol(git, ref) {
  const m = /export const SYNC_PROTOCOL\s*=\s*(\d+)/.exec(git('show', `${ref}:${SYNC}`))
  if (!m) throw new Error(`no SYNC_PROTOCOL in ${SYNC} at ${ref}: tell release-checks.mjs where it is now`)
  return Number(m[1])
}

/** What the server pack holds besides the files of its own. */
const inServerPack = (git, ref) => ({
  "the dictation model's pin": JSON.stringify(lockAt(git, ref).dictation ?? null),
  'the version of sherpa-onnx-node': JSON.parse(git('show', `${ref}:app/package.json`)).dependencies?.['sherpa-onnx-node'] ?? null
})

/** The dictation model's addresses at a commit that are not on this project's own releases repository; `home` is its name. */
function foreignModel(git, ref) {
  const { owner, repo } = JSON.parse(git('show', `${ref}:${IDENTITY}`)).github
  const home = `${owner}/${repo}`
  const urls = modelFiles(lockAt(git, ref)).map((f) => f.url)
  return { home, urls: urls.filter((u) => !u.startsWith(`https://github.com/${home}/releases/download/`)) }
}

/** `problems`: this commit needs a new pack. `broken`: without a new pack the release would break users, whatever the
 * maintainer thinks of the change. `warnings`: a pack is older than the code but still works. */
export function packReport(git, ref) {
  const problems = []
  const broken = []
  const warnings = []
  const model = foreignModel(git, ref)
  if (model.urls.length) broken.push(`dictation model: not on ${model.home}; publish its files there and pin them in ${LOCK}: ${model.urls.join(', ')}`)
  for (const p of PACKS) {
    const pins = pinCommits(git, ref, p.sha)
    if (!pins.length) {
      broken.push(`${p.name}: not pinned in ${LOCK}`)
      continue
    }
    const since = (paths) => [...new Set(pins.flatMap((pin) => changed(git, pin, ref, paths)))]
    const files = since(p.paths)
    if (files.length) problems.push(`${p.name}: changed after it was pinned (${pins.map((c) => c.slice(0, 7)).join(', ')}): ${files.join(', ')}`)
    if (!p.server) continue
    const now = inServerPack(git, ref)
    const old = Object.keys(now).filter((k) => pins.some((pin) => inServerPack(git, pin)[k] !== now[k]))
    if (old.length) problems.push(`${p.name}: changed after it was pinned: ${old.join(', ')}`)
    // The lock is built into the pack, so it keeps the addresses of its own day.
    const far = [...new Set(pins.flatMap((pin) => foreignModel(git, pin).urls))]
    if (far.length) broken.push(`${p.name}: downloads the dictation model from elsewhere than ${model.home}: ${far.join(', ')}`)
    const is = syncProtocol(git, ref)
    const was = pins.map((pin) => syncProtocol(git, pin)).find((n) => n !== is)
    if (was !== undefined) broken.push(`${p.name}: speaks sync protocol ${was}, the app speaks ${is}; the app alone would stop the Mac and VPS sync`)
    const code = since(SERVER_CODE)
    if (code.length) warnings.push(`${p.name}: ${code.length} file(s) of the server or the phone view are newer than the pack`)
  }
  return { problems, broken, warnings }
}

const modelFiles = (lock) => lock.dictation?.files ?? []

/** Every pinned file as `{ url, size }`. */
export const pinnedFiles = (lock) => [...Object.values(lock.packs).flatMap((p) => Object.values(p)), ...Object.values(lock.server ?? {}), ...Object.values(lock.serverMemory ?? {}), ...modelFiles(lock)].map(({ url, size }) => ({ url, size }))

/** What the app is made of, for withoutNote. */
const APP_CODE = ['app/src', 'app/native', 'app/engine', 'app/scripts/engine', 'app/scripts/server']

/** Features and fixes since `from` that brought no line to the waiting notes themselves, as `<hash> <subject>`. A line may
 * cover several commits, so this is for a person to read, not a fault. */
export function withoutNote(git, from, to, notes) {
  const rows = git('log', '--no-merges', '--reverse', '--format=%h %s', `${from}..${to}`, '--', ...APP_CODE).split('\n')
  return rows.filter((l) => {
    if (!/^\S+ (feat|fix|perf)(\([^)]*\))?!?: /.test(l)) return false
    const files = git('show', '--format=', '--name-only', l.split(' ')[0]).split('\n').filter(Boolean)
    return !files.includes(notes) && files.some((f) => APP_CODE.some((d) => f.startsWith(`${d}/`)) && !isTest(f))
  })
}
