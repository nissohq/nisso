// @vitest-environment node
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { failedFiles, finishMain, landOnMain, parseArgs, runSteps } from './release.mjs'
import { gitAt, packReport, pinnedFiles, withoutNote } from './release-checks.mjs'
import { addPublicChangelog, keepNewer, publicAuthor, publicOnly, setReadmeVersion, syncPublic } from './release-public.mjs'
import { addChangelogEntry, setSiteVersion } from './release-site.mjs'
import { checkNotes, feedNotes, formatNotes, notesMarkdown, notesSections, parseNotes, removeReleased } from './waiting-notes.mjs'

// Dozens of git processes in a test: seconds when nothing else runs, and many more on a busy Mac.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 60_000 })

const NOTES = 'docs/releases/next.json'
const line = (text, kind = 'new') => ({ kind, hu: text, en: text })
let root
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'nisso-release-test-'))
})
afterEach(() => fs.rmSync(root, { recursive: true, force: true }))

function repo(name) {
  const dir = path.join(root, name)
  fs.mkdirSync(dir, { recursive: true })
  const git = gitAt(dir)
  git('init', '-q', '--initial-branch=main')
  return setUp(dir, git)
}
function setUp(dir, git) {
  for (const [k, v] of [['user.name', 'Nisso'], ['user.email', 'nisso@example.com'], ['commit.gpgsign', 'false'], ['core.hooksPath', '/dev/null']]) git('config', k, v)
  const commit = (files, message = 'change') => {
    for (const [p, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, p)), { recursive: true })
      fs.writeFileSync(path.join(dir, p), typeof text === 'string' ? text : `${JSON.stringify(text, null, 2)}\n`)
    }
    git('add', '--all')
    git('commit', '-q', '-m', message)
    return git('rev-parse', 'HEAD')
  }
  return { dir, git, commit }
}

describe('arguments', () => {
  it('a version, one phase, and the options of the preparation', () => {
    expect(parseArgs(['0.1.1'])).toEqual({ version: '0.1.1', mode: 'prepare', from: null, packsOk: null, notesOk: false })
    expect(parseArgs(['0.1.1', '--notes-ok']).notesOk).toBe(true)
    expect(parseArgs(['0.1.1', '--publish']).mode).toBe('publish')
    expect(parseArgs(['0.1.1', '--from', 'fix/x', '--packs-ok', 'a comment']).packsOk).toBe('a comment')
    for (const bad of [[], ['0.1'], ['v0.1.1'], ['0.01.1'], ['0.1.1', '--publish', '--discard'], ['0.1.1', '--publish', '--packs-ok', 'x'], ['0.1.1', '--publish', '--notes-ok'], ['0.1.1', '--from'], ['0.1.1', '--from', '--publish'], ['0.1.1', '--force']]) expect(() => parseArgs(bad), bad.join(' ')).toThrow()
  })
})

describe('steps', () => {
  it('a second run starts at the step that failed', async () => {
    const ran = []
    const state = { done: [] }
    let broken = true
    const steps = ['a', 'b', 'c'].map((n) => [n, () => {
      if (n === 'b' && broken) throw new Error('offline')
      ran.push(n)
    }])
    const saved = []
    const save = (s) => saved.push([...s.done])
    await expect(runSteps(steps, state, save, () => {})).rejects.toThrow('offline')
    broken = false
    await runSteps(steps, state, save, () => {})
    expect(ran).toEqual(['a', 'b', 'c'])
    expect(saved).toEqual([['a'], ['a', 'b'], ['a', 'b', 'c']])
  })
})

describe('a failed test run', () => {
  it('names the files to run again, but not when a file could not even be loaded', () => {
    const file = (name, status, tests) => ({ name: `/app/src/${name}`, status, assertionResults: tests.map((s) => ({ status: s })) })
    const run = (...testResults) => ({ numFailedTests: 1, testResults })
    expect(failedFiles(run(file('a.test.ts', 'failed', ['passed', 'failed']), file('b.test.ts', 'passed', ['passed'])), '/app')).toEqual(['src/a.test.ts'])
    expect(failedFiles(run(file('a.test.ts', 'failed', ['failed']), file('b.test.ts', 'failed', [])), '/app')).toEqual([])
    expect(failedFiles({ numFailedTests: 0, testResults: [file('a.test.ts', 'passed', ['passed'])] }, '/app')).toEqual([])
  })
})

describe('pack check', () => {
  const lock = (core, server = 's1') => ({
    packs: { 'darwin-arm64': { core: { sha256: core, url: 'u1', size: 1 }, memory: { sha256: 'm1', url: 'u2', size: 2 }, 'memory-local': { sha256: 'l1', url: 'u3', size: 3 } } },
    server: { 'linux-x64': { sha256: server, url: 'u4', size: 4 }, 'linux-arm64': { sha256: `${server}a`, url: 'u5', size: 5 } },
    serverMemory: { 'linux-x64': { sha256: 'sm1', url: 'u8', size: 8 }, 'linux-arm64': { sha256: 'sm2', url: 'u9', size: 9 } }
  })
  const sync = (n) => `export const SYNC_PROTOCOL = ${n}\n`
  const packageJson = (sherpa) => ({ dependencies: { 'sherpa-onnx-node': sherpa, zod: '1' } })
  const model = (base) => ({ id: 'm-1', files: [{ name: 'a.onnx', url: `${base}a.onnx`, sha256: 'd1', size: 6 }, { name: 'b.txt', url: `${base}b.txt`, sha256: 'd2', size: 7 }] })
  const OURS = 'https://github.com/o/r/releases/download/dictation-1/'
  const THEIRS = 'https://models.example.com/o/r/releases/download/'
  const start = () => {
    const r = repo('app')
    r.commit({ 'app/engine.lock.json': lock('c1'), 'app/package.json': packageJson('2.0.4'), 'app/src/shared/identity.json': { github: { owner: 'o', repo: 'r' } }, 'app/src/shared/sync.ts': sync(1), 'app/engine/plugins/p/__init__.py': '1' })
    return r
  }

  it('app code and tests of pack files need no pack', () => {
    const r = start()
    r.commit({ 'app/src/renderer/App.tsx': 'x', 'app/engine/tests/test_p.py': 'x', 'app/scripts/server/pack.test.mjs': 'x' })
    expect(packReport(r.git, 'HEAD')).toEqual({ problems: [], broken: [], warnings: [] })
  })

  it('a changed plugin needs a core pack until the new pack is pinned', () => {
    const r = start()
    r.commit({ 'app/engine/plugins/p/__init__.py': '2' })
    r.commit({ 'app/src/renderer/App.tsx': 'x' })
    expect(packReport(r.git, 'HEAD').problems).toEqual([expect.stringMatching(/^engine core pack: .*plugins\/p\/__init__\.py/)])
    r.commit({ 'app/engine.lock.json': lock('c2') })
    expect(packReport(r.git, 'HEAD').problems).toEqual([])
  })

  it('the VPS\'s own memory pack must be pinned', () => {
    const r = start()
    const { serverMemory: _none, ...without } = lock('c1')
    r.commit({ 'app/engine.lock.json': without })
    expect(packReport(r.git, 'HEAD').broken).toEqual([expect.stringMatching(/^memory pack of the VPS \(x64\): not pinned/), expect.stringMatching(/^memory pack of the VPS \(arm64\): not pinned/)])
  })

  it('pinning another pack does not hide the change', () => {
    const r = start()
    r.commit({ 'app/engine/plugins/p/__init__.py': '2' })
    r.commit({ 'app/engine.lock.json': lock('c1', 's2') })
    expect(packReport(r.git, 'HEAD').problems).toHaveLength(1)
  })

  it('a pin on one branch does not cover a change that another branch brought', () => {
    const r = start()
    r.git('checkout', '-q', '-b', 'side')
    r.commit({ 'app/engine/plugins/p/__init__.py': '2' })
    r.commit({ 'app/engine.lock.json': lock('c1', 's2') })
    r.git('checkout', '-q', 'main')
    r.commit({ 'app/engine.lock.json': lock('c2') })
    try {
      r.git('merge', '-q', 'side')
    } catch {
      /* both pinned something */
    }
    r.commit({ 'app/engine.lock.json': lock('c2', 's2'), x: '1' }, 'merge')
    expect(packReport(r.git, 'HEAD').problems).toEqual([expect.stringMatching(/^engine core pack/)])
  })

  it('what both engine packs are built with needs both', () => {
    const r = start()
    r.commit({ 'app/scripts/engine/pack_helpers.py': 'x' })
    expect(packReport(r.git, 'HEAD').problems.map((p) => p.split(':')[0])).toEqual(['engine core pack', 'memory pack', 'memory pack of the VPS (x64)', 'memory pack of the VPS (arm64)'])
  })

  it('a new sync protocol needs server packs; newer server code is only a warning', () => {
    const r = start()
    r.commit({ 'app/src/server/index.ts': 'x' })
    expect(packReport(r.git, 'HEAD')).toEqual({ problems: [], broken: [], warnings: [expect.stringMatching(/x64/), expect.stringMatching(/arm64/)] })
    r.commit({ 'app/src/shared/sync.ts': sync(2) })
    expect(packReport(r.git, 'HEAD').broken).toEqual([expect.stringMatching(/x64.*protocol 1.*speaks 2/), expect.stringMatching(/arm64.*protocol 1.*speaks 2/)])
  })

  it('another dictation model, or another version of its recogniser, needs server packs', () => {
    const r = start()
    r.commit({ 'app/engine.lock.json': { ...lock('c1'), dictation: model(OURS) } })
    expect(packReport(r.git, 'HEAD')).toEqual({ problems: [expect.stringMatching(/^server pack \(x64\): .*dictation model/), expect.stringMatching(/^server pack \(arm64\): .*dictation model/)], broken: [], warnings: [] })
    r.commit({ 'app/engine.lock.json': { ...lock('c1', 's2'), dictation: model(OURS) } })
    r.commit({ 'app/package.json': { ...packageJson('2.0.4'), version: '9.9.9' } })
    expect(packReport(r.git, 'HEAD').problems).toEqual([])
    r.commit({ 'app/package.json': packageJson('2.0.5') })
    expect(packReport(r.git, 'HEAD').problems).toEqual([expect.stringMatching(/x64.*sherpa-onnx-node/), expect.stringMatching(/arm64.*sherpa-onnx-node/)])
  })

  it('a dictation model that is not on the releases repository stops a release, whatever --packs-ok says', () => {
    const r = start()
    r.commit({ 'app/engine.lock.json': { ...lock('c1', 's2'), dictation: model(THEIRS) } })
    expect(packReport(r.git, 'HEAD').broken).toContainEqual(expect.stringMatching(/^dictation model: .*o\/r.*https:\/\/models\.example\.com\S+a\.onnx, https\S+b\.txt/))
    // The app's own pin moved, but the server packs were built before that.
    r.commit({ 'app/engine.lock.json': { ...lock('c1', 's2'), dictation: model(OURS) } })
    expect(packReport(r.git, 'HEAD').broken).toEqual([expect.stringMatching(/^server pack \(x64\): .*models\.example\.com/), expect.stringMatching(/^server pack \(arm64\): .*models\.example\.com/)])
    r.commit({ 'app/engine.lock.json': { ...lock('c1', 's3'), dictation: model(OURS) } })
    expect(packReport(r.git, 'HEAD')).toEqual({ problems: [], broken: [], warnings: [] })
  })

  it('lists every pinned file', () => {
    expect(pinnedFiles(lock('c1')).map((f) => f.size)).toEqual([1, 2, 3, 4, 5, 8, 9])
    expect(pinnedFiles({ ...lock('c1'), dictation: model(OURS) }).slice(7)).toEqual([{ url: `${OURS}a.onnx`, size: 6 }, { url: `${OURS}b.txt`, size: 7 }])
  })
})

describe('main', () => {
  /** origin, the release worktree's stand-in with a release commit, and another clone that pushes to main meanwhile. */
  function scene() {
    const first = repo('seed')
    first.commit({ [NOTES]: [line('a'), line('b')], 'app/package.json': { version: '0.1.0' }, x: '1' })
    gitAt(root)('clone', '-q', '--bare', 'seed', 'origin.git')
    const clone = (name) => {
      gitAt(root)('clone', '-q', 'origin.git', name)
      const dir = path.join(root, name)
      return setUp(dir, gitAt(dir))
    }
    const rel = clone('rel')
    rel.git('checkout', '-q', '-b', 'release/0.1.1')
    const other = clone('other')
    const onMain = (p) => {
      other.git('fetch', '-q')
      return other.git('show', `origin/main:${p}`)
    }
    return { rel, other, onMain }
  }
  const released = [line('a'), line('b')]

  it('work that came to main meanwhile stays, and so do its notes', () => {
    const { rel, other, onMain } = scene()
    const commit = rel.commit({ 'app/package.json': { version: '0.1.1' } })
    other.commit({ [NOTES]: [line('a'), line('b'), line('c', 'fixed')], x: '2' })
    other.git('push', '-q', 'origin', 'main')
    landOnMain(rel.git, commit, '0.1.1')
    landOnMain(rel.git, commit, '0.1.1')
    finishMain(rel.git, rel.dir, '0.1.1', released, commit)
    finishMain(rel.git, rel.dir, '0.1.1', released, commit)
    expect(JSON.parse(onMain('app/package.json')).version).toBe('0.1.1')
    expect(onMain('x')).toBe('2')
    expect(JSON.parse(onMain(NOTES))).toEqual([line('c', 'fixed')])
    expect(other.git('log', '--format=%s', 'origin/main').split('\n').filter((s) => s.includes('is out'))).toHaveLength(1)
  })

  it('a hotfix and main both added notes: no conflict is left to solve', () => {
    const { rel, other, onMain } = scene()
    const commit = rel.commit({ [NOTES]: [line('fix', 'fixed')], 'app/package.json': { version: '0.1.1' } })
    other.commit({ [NOTES]: [line('a'), line('b'), line('c')] })
    other.git('push', '-q', 'origin', 'main')
    landOnMain(rel.git, commit, '0.1.1')
    finishMain(rel.git, rel.dir, '0.1.1', [line('fix', 'fixed')], commit)
    expect(JSON.parse(onMain(NOTES)).map((l) => l.hu)).toEqual(['a', 'b', 'c'])
    expect(JSON.parse(onMain('app/package.json')).version).toBe('0.1.1')
  })

  it('a real conflict stops it with main and the worktree untouched', () => {
    const { rel, other, onMain } = scene()
    const commit = rel.commit({ x: 'release' })
    other.commit({ x: 'main' })
    other.git('push', '-q', 'origin', 'main')
    expect(() => landOnMain(rel.git, commit, '0.1.1')).toThrow(/Nothing is public.*/s)
    expect(onMain('x')).toBe('main')
    expect(rel.git('rev-parse', 'HEAD')).toBe(commit)
    expect(rel.git('status', '--porcelain')).toBe('')
  })

  it('a refused push of the notes does not block the next try', () => {
    const { rel, other, onMain } = scene()
    const commit = rel.commit({ 'app/package.json': { version: '0.1.1' } })
    landOnMain(rel.git, commit, '0.1.1')
    rel.commit({ [NOTES]: [] }, 'release: 0.1.1 is out, left from a refused push')
    other.git('pull', '-q', '--ff-only')
    other.commit({ x: '3' })
    other.git('push', '-q', 'origin', 'main')
    finishMain(rel.git, rel.dir, '0.1.1', released, commit)
    expect(onMain('x')).toBe('3')
    expect(onMain(NOTES)).toBe('[]')
  })

  it('a merge made by hand but not committed is left alone', () => {
    const { rel, other, onMain } = scene()
    const commit = rel.commit({ x: 'release' })
    other.commit({ x: 'main' })
    other.git('push', '-q', 'origin', 'main')
    rel.git('fetch', '-q')
    expect(() => rel.git('merge', 'origin/main')).toThrow()
    fs.writeFileSync(path.join(rel.dir, 'x'), 'both')
    rel.git('add', 'x')
    expect(() => landOnMain(rel.git, commit, '0.1.1')).toThrow(/not committed/)
    expect(fs.readFileSync(path.join(rel.dir, 'x'), 'utf8')).toBe('both')
    rel.git('commit', '-q', '--no-edit')
    landOnMain(rel.git, commit, '0.1.1')
    expect(onMain('x')).toBe('both')
  })
})

describe('waiting notes', () => {
  const lines = [line('Fixed it.', 'fixed'), line('A thing. It does $1 and "more".'), line('Faster', 'improved')]

  it('are read and written one per line, the old format too; released lines leave', () => {
    expect(formatNotes(lines).split('\n')).toHaveLength(6)
    expect(parseNotes(formatNotes(lines))).toEqual(lines)
    expect(formatNotes([])).toBe('[]\n')
    const old = parseNotes('{"hu":[" x "],"en":["y"]}')
    expect(old).toEqual([{ kind: undefined, hu: 'x', en: 'y' }])
    expect(removeReleased([{ kind: 'new', hu: 'x', en: 'y' }, line('later')], old)).toEqual([line('later')])
  })

  it('need a known kind and both languages, and come out by kind', () => {
    expect(checkNotes(lines).map((l) => l.kind)).toEqual(['new', 'improved', 'fixed'])
    expect(() => checkNotes([])).toThrow(/no line/)
    for (const bad of [{ hu: 'x', en: 'y' }, { kind: 'toString', hu: 'x', en: 'y' }, { kind: 'new', hu: '', en: 'y' }, { kind: 'new', hu: 'x', en: '' }]) expect(() => checkNotes([bad])).toThrow(/next\.json/)
  })

  it('are a plain list for the app and groups for the changelogs', () => {
    const sorted = checkNotes(lines)
    expect(feedNotes(sorted).en).toEqual(['A thing. It does $1 and "more".', 'Faster', 'Fixed it.'])
    expect(notesMarkdown(sorted)).toBe('### New features\n\n- A thing. It does $1 and "more".\n\n### Improvements\n\n- Faster\n\n### Bug fixes\n\n- Fixed it.\n')
    expect(notesSections(sorted).map((s) => [s.title, s.items])).toEqual([
      ['New features', [{ title: 'A thing.', text: 'It does $1 and "more".' }]],
      ['Improvements', [{ title: 'Faster' }]],
      ['Bug fixes', [{ title: 'Fixed it.' }]]
    ])
    expect(notesSections([line('Needs 0.1.1 or newer.')])[0].items).toEqual([{ title: 'Needs 0.1.1 or newer.' }])
  })

  it('a feature or fix of the app without a line is listed', () => {
    const r = repo('app')
    const from = r.commit({ x: '1' })
    r.commit({ 'app/src/a.ts': '1' }, 'feat(chat): silent')
    r.commit({ 'app/src/b.ts': '1', [NOTES]: [line('b')] }, 'feat: told')
    r.commit({ 'app/src/c.test.ts': '1' }, 'fix: only a test')
    r.commit({ 'app/scripts/release/x.mjs': '1' }, 'fix: not the app')
    r.commit({ 'app/src/d.ts': '1' }, 'refactor: same for users')
    r.commit({ 'app/engine/plugins/p.py': '1' }, 'fix(engine)!: silent too')
    expect(withoutNote(r.git, from, 'HEAD', NOTES).map((l) => l.replace(/^\S+ /, ''))).toEqual(['feat(chat): silent', 'fix(engine)!: silent too'])
    expect(withoutNote(r.git, 'HEAD', 'HEAD', NOTES)).toEqual([])
  })
})

describe('public source', () => {
  it('replaces the files with one commit, removes deleted ones, and does nothing the second time', () => {
    const pub = repo('pub')
    pub.commit({ a: '1', old: 'x' }, 'Nisso 0.1.0')
    const exp = repo('export')
    exp.commit({ a: '2', '.github/b': 'y' })
    const o = { clone: pub.dir, exported: exp.dir, message: 'Nisso 0.1.1', author: publicAuthor(pub.git) }
    expect(syncPublic(o)).toBe(true)
    expect(pub.git('ls-files').split('\n')).toEqual(['.github/b', 'a'])
    expect(pub.git('log', '--format=%s|%an|%ae').split('\n')[0]).toBe('Nisso 0.1.1|Nisso|nisso@example.com')
    expect(syncPublic(o)).toBe(false)
    expect(pub.git('rev-list', '--count', 'HEAD')).toBe('2')
  })
})

describe('public changes a release would undo', () => {
  it('edits, reverts and deletions count until they are here or named as brought over', () => {
    const internal = repo('app')
    internal.commit({ a: 'old', b: '1', c: '1', d: '1' })
    internal.commit({ a: 'new' })
    const pub = repo('pub')
    pub.commit({ a: 'new', b: '1', c: '1', d: '1' }, 'Nisso 0.1.0')
    internal.commit({ d: 'work here', c: 'work here too' })
    expect(publicOnly(internal.git, 'HEAD', pub.git)).toEqual([])
    pub.commit({ a: 'old', c: '2' }, 'Revert a')
    pub.git('rm', '-q', 'b')
    pub.git('commit', '-q', '-m', 'drop b')
    expect(publicOnly(internal.git, 'HEAD', pub.git)).toEqual(['a', 'b', 'c'])
    internal.git('rm', '-q', 'b')
    internal.commit({ a: 'old' })
    expect(publicOnly(internal.git, 'HEAD', pub.git)).toEqual(['c'])
    internal.commit({ c: 'both' }, `docs: c\n\nPublic-commit: ${pub.git('rev-parse', 'HEAD')}\nCo-Authored-By: X <x@example.com>`)
    expect(publicOnly(internal.git, 'HEAD', pub.git)).toEqual([])
    pub.commit({ d: 'theirs' })
    expect(publicOnly(internal.git, 'HEAD', pub.git)).toEqual(['d'])
  })

  it('a change that comes during the release is merged', () => {
    const origin = repo('pub')
    origin.commit({ a: '1', b: '1' }, 'Nisso 0.1.0')
    gitAt(root)('clone', '-q', 'pub', 'clone')
    const clone = setUp(path.join(root, 'clone'), gitAt(path.join(root, 'clone')))
    const author = publicAuthor(clone.git)
    clone.commit({ a: '2' }, 'Nisso 0.1.1')
    keepNewer(clone.git, author)
    expect(clone.git('rev-list', '--count', 'HEAD')).toBe('2')
    origin.commit({ b: 'theirs' })
    clone.git('fetch', '-q')
    keepNewer(clone.git, author)
    expect([clone.git('show', 'HEAD:a'), clone.git('show', 'HEAD:b')]).toEqual(['2', 'theirs'])
  })
})

describe('the public changelog and README', () => {
  it('get the version once', () => {
    const src = '# Changelog\n\n## [Unreleased]\n\nNothing yet.\n\n## [0.1.0] - 2026-12-14\n\nFirst.\n\n[Unreleased]: https://x/releases\n[0.1.0]: https://x/v0.1.0\n'
    const o = { owner: 'o', releases: 'r', version: '0.1.1', date: '2026-12-16', body: '### Bug fixes\n\n- costs $1\n- b\n' }
    const once = addPublicChangelog(src, o)
    expect(once).toBe('# Changelog\n\n## [Unreleased]\n\nNothing yet.\n\n## [0.1.1] - 2026-12-16\n\n### Bug fixes\n\n- costs $1\n- b\n\n## [0.1.0] - 2026-12-14\n\nFirst.\n\n[Unreleased]: https://x/releases\n[0.1.1]: https://github.com/o/r/releases/tag/v0.1.1\n[0.1.0]: https://x/v0.1.0\n')
    expect(addPublicChangelog(once, o)).toBe(once)
    expect(setReadmeVersion('[Download Nisso 0.1.0 for Mac]', '0.1.1')).toBe('[Download Nisso 0.1.1 for Mac]')
  })
})

describe('website', () => {
  const src = "x\nexport const changelog: ChangelogRelease[] = [\n  {\n    version: '0.1.0',\n  },\n];\n"
  it('adds the release on top, once, with any text', () => {
    const sections = [{ title: 'New features', color: 'violet', items: [{ title: 'It\'s "quoted" with $& and `ticks` ${x}', text: 'b' }] }]
    const once = addChangelogEntry(src, { version: '0.1.1', date: '2026-12-16', sections })
    const list = new Function(`${once.slice(once.indexOf('export')).replace('export const changelog: ChangelogRelease[] =', 'return')}`)()
    expect(list).toEqual([{ version: '0.1.1', date: '2026-12-16', sections }, { version: '0.1.0' }])
    expect(addChangelogEntry(once, { version: '0.1.1', date: '2026-12-17', sections })).toBe(once)
    expect(() => addChangelogEntry('nothing', { version: '0.1.1', date: '', sections })).toThrow(/changelog/)
  })
  it('sets the version', () => {
    expect(setSiteVersion("a\nexport const VERSION = 'v0.1.0';\nb", '0.1.1')).toBe("a\nexport const VERSION = 'v0.1.1';\nb")
    expect(() => setSiteVersion('', '0.1.1')).toThrow(/VERSION/)
  })
})
