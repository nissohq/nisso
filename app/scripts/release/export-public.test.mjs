// @vitest-environment node
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import YAML from 'yaml'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { brokenLinks, EXCLUDED, exportPublic, findPrivate, GITLEAKS, parseArgs } from './export-public.mjs'

// Every test starts git a few dozen times.
vi.setConfig({ testTimeout: 30_000 })

// Put together here, so that this file passes its own check.
const at = (user, domain) => `${user}@${domain}`
const COMMITTER = at('real.person', 'mail-provider.com')
const USER = { username: 'realperson', homedir: path.join('/Users', 'realperson') }
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..')

let tmp, repo
const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' }
const git = (cwd, ...a) => execFileSync('git', a, { cwd, env, encoding: 'utf8' }).trim()
const put = (rel, text, mode) => {
  const f = path.join(repo, rel)
  fs.mkdirSync(path.dirname(f), { recursive: true })
  fs.writeFileSync(f, text, { mode })
}
const commit = () => {
  git(repo, 'add', '-A', '-f')
  git(repo, '-c', 'user.name=Real Person', '-c', `user.email=${COMMITTER}`, 'commit', '-q', '-m', 'private words')
}
const run = (over = {}, deps = {}) =>
  exportPublic({ commit: 'HEAD', out: path.join(tmp, 'out'), authorName: 'Nisso', authorEmail: 'hello@nisso.app', ...over }, { repo, scan: () => {}, user: USER, ...deps })

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'export-public-'))
  repo = path.join(tmp, 'repo')
  fs.mkdirSync(repo)
  git(repo, 'init', '-q')
  put('README.md', '# Nisso\n![home](.github/images/home.png) [code](app)\n')
  put('CLAUDE.md', 'internal')
  put('.gitleaks.toml', 'title = "x"\n')
  put('.gitignore', 'ignored/\n')
  put('.github/images/home.png', Buffer.from([1, 0, 2, 255]))
  put('docs/superpowers/plans/a.md', 'internal')
  put('docs/releases/next.json', '{}')
  put('app/package.json', '{"version":"0.1.0"}')
  put('app/ignored/kept.txt', 'tracked although ignored')
  put('app/run.sh', '#!/bin/sh\n', 0o755)
  commit()
  put('app/late.txt', 'second commit')
  commit()
  put('app/untracked.txt', 'never exported')
})
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }))

describe('export-public', () => {
  it('makes one commit of the tracked files, without the internal ones', () => {
    const r = run()
    const names = git(r.dir, 'ls-files').split('\n')
    expect(names.sort()).toEqual(['.github/images/home.png', '.gitignore', '.gitleaks.toml', 'README.md', 'app/ignored/kept.txt', 'app/late.txt', 'app/package.json', 'app/run.sh'])
    expect(fs.existsSync(path.join(r.dir, 'docs'))).toBe(false)
    expect(fs.statSync(path.join(r.dir, 'app/run.sh')).mode & 0o111).not.toBe(0)
    expect(git(r.dir, 'log', '--all', '--format=%an|%ae|%cn|%ce|%s')).toBe('Nisso|hello@nisso.app|Nisso|hello@nisso.app|Nisso 0.1.0')
    expect(git(r.dir, 'remote')).toBe('')
    expect(git(r.dir, 'status', '--porcelain')).toBe('')
  })

  it('exports the commit it was given, not the work tree', () => {
    put('README.md', 'changed, not committed')
    const r = run({ commit: 'HEAD~1', message: 'First' })
    expect(git(r.dir, 'ls-files')).not.toContain('late.txt')
    expect(fs.readFileSync(path.join(r.dir, 'README.md'), 'utf8')).toMatch(/^# Nisso/)
    expect(git(r.dir, 'log', '--format=%s')).toBe('First')
  })

  it('refuses a folder with something in it, or one inside the repository', () => {
    const out = path.join(tmp, 'out')
    fs.mkdirSync(out)
    fs.writeFileSync(path.join(out, 'mine'), '')
    expect(() => run()).toThrow(/not an empty folder/)
    expect(fs.readdirSync(out)).toEqual(['mine'])
    expect(() => run({ out: path.join(repo, 'x') })).toThrow(/inside this repository/)
  })

  it('refuses a link: it can point outside the tree', () => {
    fs.symlinkSync('/etc/hosts', path.join(repo, 'app/link'))
    commit()
    expect(() => run()).toThrow(/app\/link: only plain files/)
  })

  it.each([
    ['an e-mail address', () => put('app/a.ts', `// ask ${at('jane', 'mail-provider.com')}`), /app\/a\.ts:1: e-mail address ja\.\.\./],
    ['the address of a committer, even in a picture', () => put('.github/images/home.png', Buffer.concat([Buffer.from([0, 1]), Buffer.from(COMMITTER)])), /home\.png: an address that commits/],
    ['a real home folder', () => put('app/a.ts', `const p = '/${'Users'}/jane/x'`), /app\/a\.ts:1: home folder/],
    ["this computer's user", () => put('app/a.ts', 'log in as RealPerson'), /the name of this computer's user/],
    ['an internal file in another place', () => put('app/CLAUDE.md', 'x'), /app\/CLAUDE\.md: this path must not be exported/],
    ['an env file', () => put('app/.env.local', 'x'), /\.env\.local: this path/],
    ['a key file', () => put('app/build/cert.p12', 'x'), /cert\.p12: this path/],
    ['a link to an internal file', () => put('README.md', '[plan](docs/superpowers/plans/a.md)'), /README\.md: link to docs\/superpowers/]
  ])('stops before the commit: %s', (_n, change, message) => {
    change()
    commit()
    const scan = vi.fn()
    expect(() => run({}, { scan })).toThrow(message)
    expect(fs.existsSync(path.join(tmp, 'out/.git'))).toBe(false)
  })

  it("lets the app's public signing certificate through, and nothing else in its place or like it", () => {
    const cert = fs.readFileSync(path.join(ROOT, 'app/scripts/app-signing.cert.pem'))
    const check = (p, data) => findPrivate([{ path: p, data: Buffer.from(data) }])
    const refused = (p) => [`${p}: this path must not be exported`]
    const CERT = 'app/scripts/app-signing.cert.pem'
    expect(check(CERT, cert)).toEqual([])
    expect(check('app/scripts/other.cert.pem', cert)).toEqual(refused('app/scripts/other.cert.pem'))
    const key = ['-----BEGIN', 'PRIVATE KEY-----\nAAAA\n-----END', 'PRIVATE KEY-----\n'].join(' ')
    expect(check(CERT, key)).toEqual(refused(CERT))
    expect(check(CERT, cert + key)).toEqual(refused(CERT))
  })

  it('stops before the commit when the secret scan fails', () => {
    const scan = vi.fn(() => {
      throw new Error('gitleaks found something')
    })
    expect(() => run({}, { scan })).toThrow(/gitleaks/)
    expect(scan).toHaveBeenCalledOnce()
    expect(fs.existsSync(path.join(tmp, 'out/.git'))).toBe(false)
  })

  it("ignores the user's own git set-up", () => {
    const hooks = path.join(tmp, 'hooks')
    fs.mkdirSync(hooks)
    fs.writeFileSync(path.join(hooks, 'pre-commit'), '#!/bin/sh\nexit 1\n', { mode: 0o755 })
    const cfg = path.join(tmp, 'gitconfig')
    fs.writeFileSync(cfg, `[core]\n hooksPath = ${hooks}\n[commit]\n gpgsign = true\n`)
    vi.stubEnv('GIT_CONFIG_GLOBAL', cfg)
    vi.stubEnv('GIT_AUTHOR_EMAIL', COMMITTER)
    try {
      expect(git(run().dir, 'log', '--format=%ae')).toBe('hello@nisso.app')
    } finally {
      vi.unstubAllEnvs()
    }
  })
})

describe('parseArgs', () => {
  const ok = ['--commit', 'main', '--out', '/x']
  it('has no default address', () => {
    expect(() => parseArgs(ok)).toThrow(/--author-email is required/)
    expect(() => parseArgs([...ok, '--author-email', 'nobody'])).toThrow(/not an address/)
    expect(parseArgs([...ok, '--author-email', 'hello@nisso.app'])).toMatchObject({ commit: 'main', out: '/x', authorName: 'Nisso', authorEmail: 'hello@nisso.app' })
  })
  it('refuses what it does not know', () => {
    expect(() => parseArgs(['--push', 'x'])).toThrow(/unknown argument/)
    expect(() => parseArgs(['--commit', 'main'])).toThrow(/usage/)
    expect(() => parseArgs([...ok, '--author-email'])).toThrow(/needs a value/)
  })
})

describe('the checks', () => {
  const file = (text) => [{ path: 'a.ts', data: Buffer.from(text) }]
  it('let invented people and folders pass', () => {
    expect(findPrivate(file('anna@example.com bob@x.example hello@nisso.app /Users/anna/x /home/hermesapp/.hermes ../home/brief ~/home/you'))).toEqual([])
  })
  it('links: only files that are there', () => {
    expect(brokenLinks([{ path: 'docs/a.md', data: Buffer.from('[x](../README.md#top) [y](https://example.com) [z](#here)') }, { path: 'README.md', data: Buffer.from('') }])).toEqual([])
  })
})

it('the script cannot push: no remote command in it, and the image is the one CI uses', () => {
  const text = fs.readFileSync(path.join(ROOT, 'app/scripts/release/export-public.mjs'), 'utf8')
  expect(text).not.toMatch(/'(push|fetch|pull|clone|gh)'/)
  expect(text).not.toMatch(/'remote', /)
  expect(text).toContain("GIT_ALLOW_PROTOCOL: 'none'")
  expect(text).toContain("'--network', 'none'")
  const ci = YAML.parse(fs.readFileSync(path.join(ROOT, '.github/workflows/ci.yml'), 'utf8'))
  expect(JSON.stringify(ci)).toContain(GITLEAKS)
  expect(EXCLUDED).toEqual(['CLAUDE.md', 'docs/'])
})
