// @vitest-environment node
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { StateFile } from '../state-file'
import { PublishedAppsStore, PublishError, slugify } from './store'

let tmp: string
let work: string
let now = 1000
const mk = (roots?: string[]) =>
  new PublishedAppsStore({
    root: path.join(tmp, 'published-apps'),
    file: new StateFile(path.join(tmp, 'apps.json')),
    roots: () => roots ?? [work],
    now: () => now
  })
function site(name: string, files: Record<string, string> = { 'index.html': '<h1>hi</h1>' }): string {
  const d = path.join(work, name)
  for (const [f, c] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(d, f)), { recursive: true })
    fs.writeFileSync(path.join(d, f), c)
  }
  return d
}
const err = async (p: Promise<unknown>) => (await p.then(() => null, (e) => e)) as PublishError | null

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'apps-store-')))
  work = path.join(tmp, 'work')
  fs.mkdirSync(work)
  now = 1000
})
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }))

describe('slugify', () => {
  it('lowercases, strips accents, hyphenates', () => {
    expect(slugify('Árvíztűrő Tükörfúrógép!')).toBe('arvizturo-tukorfurogep')
    expect(slugify('  ')).toBe('app')
  })
})

describe('publish', () => {
  it('copies a folder into an immutable v1 and records metadata', async () => {
    const s = mk()
    const r = await s.publish({ profile: 'seo', path: site('a', { 'index.html': 'x', 'css/s.css': 'b{}' }), title: 'Rates', note: 'first' })
    expect(r.app).toMatchObject({ slug: 'rates', title: 'Rates', profile: 'seo', currentVersion: 1, createdAt: 1000 })
    expect(r.version).toMatchObject({ n: 1, note: 'first', files: 2, size: 4 })
    expect(fs.readFileSync(path.join(tmp, 'published-apps/rates/v1/css/s.css'), 'utf8')).toBe('b{}')
    expect(s.list()).toHaveLength(1)
    // a copy, not a reference
    fs.writeFileSync(path.join(work, 'a/index.html'), 'changed')
    expect(fs.readFileSync(path.join(tmp, 'published-apps/rates/v1/index.html'), 'utf8')).toBe('x')
  })

  it('persists across instances', async () => {
    await mk().publish({ profile: 'seo', path: site('a'), title: 'A' })
    expect(mk().list()[0].slug).toBe('a')
  })

  it('same profile + same slug adds a version and keeps the link', async () => {
    const s = mk()
    await s.publish({ profile: 'seo', path: site('a'), title: 'A' })
    now = 2000
    const r = await s.publish({ profile: 'seo', path: site('a'), title: 'A' , note: 'v2'})
    expect(r.app.slug).toBe('a')
    expect(r.app.currentVersion).toBe(2)
    expect(r.app.updatedAt).toBe(2000)
    expect(s.list()).toHaveLength(1)
  })

  it('a second bot with the same slug never overwrites the first (-2 suffix)', async () => {
    const s = mk()
    const a = await s.publish({ profile: 'seo', path: site('a', { 'index.html': 'seo' }), title: 'Report', slug: 'report' })
    const b = await s.publish({ profile: 'dev', path: site('b', { 'index.html': 'dev' }), title: 'Report', slug: 'report' })
    const c = await s.publish({ profile: 'ops', path: site('c', { 'index.html': 'ops' }), title: 'Report', slug: 'report' })
    expect([a.app.slug, b.app.slug, c.app.slug]).toEqual(['report', 'report-2', 'report-3'])
    expect(fs.readFileSync(path.join(tmp, 'published-apps/report/v1/index.html'), 'utf8')).toBe('seo')
    expect(s.get('report')?.profile).toBe('seo')
  })

  it('refuses a missing folder, a file, and a folder without index.html', async () => {
    const s = mk()
    expect((await err(s.publish({ profile: 'p', path: path.join(work, 'nope'), title: 'x' })))?.message).toMatch(/apps\.folderNotFound/)
    fs.writeFileSync(path.join(work, 'f.txt'), 'x')
    expect((await err(s.publish({ profile: 'p', path: path.join(work, 'f.txt'), title: 'x' })))?.message).toMatch(/apps\.notFolder/)
    expect((await err(s.publish({ profile: 'p', path: site('noidx', { 'a.html': 'x' }), title: 'x' })))?.message).toMatch(/apps\.needIndex/)
  })

  it('refuses an empty title', async () => {
    expect((await err(mk().publish({ profile: 'p', path: site('a'), title: '  ' })))?.message).toMatch(/apps\.emptyTitle/)
  })

  it('refuses ".." segments in the path', async () => {
    const s = mk()
    site('a')
    expect((await err(s.publish({ profile: 'p', path: `${work}/a/../a`, title: 'x' })))?.message).toMatch(/apps\.dotDot/)
    expect((await err(s.publish({ profile: 'p', path: '../etc', title: 'x' })))?.message).toMatch(/apps\.dotDot/)
  })

  it('refuses an absolute path outside the allowed roots', async () => {
    const outside = path.join(tmp, 'outside')
    fs.mkdirSync(outside)
    fs.writeFileSync(path.join(outside, 'index.html'), 'x')
    expect((await err(mk().publish({ profile: 'p', path: outside, title: 'x' })))?.message).toMatch(/apps\.outsideWorkspace/)
  })

  it('resolves a relative path against the first root', async () => {
    site('rel')
    const r = await mk().publish({ profile: 'p', path: 'rel', title: 'Rel' })
    expect(r.app.slug).toBe('rel')
  })

  it('refuses a source folder that is a symlink pointing out of the roots', async () => {
    const outside = path.join(tmp, 'outside')
    fs.mkdirSync(outside)
    fs.writeFileSync(path.join(outside, 'index.html'), 'x')
    fs.symlinkSync(outside, path.join(work, 'link'))
    expect((await err(mk().publish({ profile: 'p', path: path.join(work, 'link'), title: 'x' })))?.message).toMatch(/apps\.outsideWorkspace/)
  })

  it('refuses a symlink inside the folder', async () => {
    const d = site('a')
    fs.writeFileSync(path.join(tmp, 'secret.txt'), 'x')
    fs.symlinkSync(path.join(tmp, 'secret.txt'), path.join(d, 'x.txt'))
    expect((await err(mk().publish({ profile: 'p', path: d, title: 'x' })))?.message).toMatch(/apps\.symlink/)
  })

  it('refuses dotfiles and dot-folders (.env, .git)', async () => {
    expect((await err(mk().publish({ profile: 'p', path: site('a', { 'index.html': 'x', '.env': 'A=1' }), title: 'x' })))?.message).toMatch(/apps\.dotFile.*\.env/)
    expect((await err(mk().publish({ profile: 'p', path: site('b', { 'index.html': 'x', '.git/config': 'x' }), title: 'x' })))?.message).toMatch(/apps\.dotFile.*\.git/)
  })

  it.each([
    ['sk-', 'const k = "sk-abcdefghijklmnopqrstuvwx"'],
    ['pem', '-----BEGIN RSA PRIVATE KEY-----'],
    ['api_key', 'api_key=abcd1234efgh5678']
  ])('refuses a secret pattern (%s)', async (_n, content) => {
    const e = await err(mk().publish({ profile: 'p', path: site('s', { 'index.html': 'x', 'app.js': content }), title: 'x' }))
    expect(e?.message).toMatch(/apps\.secretContent/)
    expect(e?.message).toMatch(/app\.js/)
  })

  it.each([
    ['py', 'cfg.py', 'KEY = "sk-abcdefghijklmnopqrstuvwx"'],
    ['no extension', 'config', '-----BEGIN OPENSSH PRIVATE KEY-----'],
    ['toml', 'x.toml', 'token = "ghp_abcdefghijklmnopqrstuvwxyz"'],
    ['tsx', 'a.tsx', 'AKIAABCDEFGHIJKLMNOP']
  ])('scans every extension (%s)', async (_n, name, content) => {
    const e = await err(mk().publish({ profile: 'p', path: site('x', { 'index.html': 'x', [name]: content }), title: 'x' }))
    expect(e?.message).toMatch(/apps\.secretContent/)
  })

  it('scans a text file larger than 2 MB, but skips binary files (NUL bytes)', async () => {
    const big = 'a'.repeat(3 * 1024 * 1024) + '\n-----BEGIN KEY'
    expect((await err(mk().publish({ profile: 'p', path: site('big2', { 'index.html': 'x', 'bundle.js': big }), title: 'x' })))?.message).toMatch(/apps\.secretContent/)
    const d = site('bin', { 'index.html': 'x' })
    fs.writeFileSync(path.join(d, 'img.png'), Buffer.concat([Buffer.from([0x89, 0, 0, 0]), Buffer.from('-----BEGIN')]))
    expect((await mk().publish({ profile: 'p', path: d, title: 'bin' })).app.slug).toBe('bin')
  })

  it.each(['server.pem', 'a.key', 'c.p12', 'c.pfx', 'id_rsa', 'id_rsa.pub', 'id_ed25519', 'x.keystore', 'credentials.json', 'credentials-prod.json', 'npmrc'])(
    'refuses a key/credential file by name (%s)',
    async (name) => {
      const e = await err(mk().publish({ profile: 'p', path: site('k', { 'index.html': 'x', [name]: 'harmless' }), title: 'x' }))
      expect(e?.message).toMatch(/apps\.secretFile/)
    }
  )

  it('scans the staged copy: a file swapped for a symlink after inspection is not followed', async () => {
    const d = site('race')
    const s = mk()
    fs.writeFileSync(path.join(tmp, 'private.txt'), '-----BEGIN PRIVATE')
    const orig = fs.promises.open
    const spy = vi.spyOn(fs.promises, 'open').mockImplementation(async (...a: Parameters<typeof orig>) => {
      if (String(a[0]).endsWith('index.html')) {
        fs.rmSync(String(a[0]))
        fs.symlinkSync(path.join(tmp, 'private.txt'), String(a[0]))
      }
      return orig(...a)
    })
    const e = await err(s.publish({ profile: 'p', path: d, title: 'x' }))
    spy.mockRestore()
    expect(e).toBeInstanceOf(PublishError)
    expect(s.list()).toEqual([])
  })

  it('refuses more than 500 files', async () => {
    const files: Record<string, string> = { 'index.html': 'x' }
    for (let i = 0; i < 500; i++) files[`f${i}.txt`] = 'a'
    expect((await err(mk().publish({ profile: 'p', path: site('many', files), title: 'x' })))?.message).toMatch(/apps\.fileLimit.*500/)
  })

  it('refuses more than 25 MB', async () => {
    const d = site('big')
    const fd = fs.openSync(path.join(d, 'big.bin'), 'w')
    fs.ftruncateSync(fd, 26 * 1024 * 1024)
    fs.closeSync(fd)
    expect((await err(mk().publish({ profile: 'p', path: d, title: 'x' })))?.message).toMatch(/apps\.sizeLimit/)
  })

  it('accepts exactly 500 files and leaves no partial version after a refusal', async () => {
    const s = mk()
    const files: Record<string, string> = { 'index.html': 'x' }
    for (let i = 0; i < 499; i++) files[`f${i}.txt`] = 'a'
    await s.publish({ profile: 'p', path: site('ok', files), title: 'ok' })
    await err(s.publish({ profile: 'p', path: site('bad', { 'index.html': 'x', 'k.js': '-----BEGIN X' }), title: 'bad' }))
    expect(fs.readdirSync(path.join(tmp, 'published-apps'))).toEqual(['ok'])
    expect(s.list().map((a) => a.slug)).toEqual(['ok'])
  })

  it('copying a big tree does not block the event loop (async)', async () => {
    const s = mk()
    const files: Record<string, string> = { 'index.html': 'x' }
    for (let i = 0; i < 200; i++) files[`f${i}.txt`] = 'a'
    let ticks = 0
    const t = setInterval(() => ticks++, 0)
    await s.publish({ profile: 'p', path: site('t', files), title: 't' })
    clearInterval(t)
    expect(ticks).toBeGreaterThan(0)
  })
})

describe('versions', () => {
  async function three() {
    const s = mk()
    for (let i = 1; i <= 3; i++) {
      now = 1000 * i
      await s.publish({ profile: 'p', path: site('a', { 'index.html': `v${i}` }), title: 'A', note: `n${i}` })
    }
    return s
  }

  it('setCurrent switches the live version, nothing else changes', async () => {
    const s = await three()
    const a = s.setCurrent('a', 1)
    expect(a.currentVersion).toBe(1)
    expect(a.versions.map((v) => v.n)).toEqual([1, 2, 3])
    expect(() => s.setCurrent('a', 9)).toThrow(/apps\.noVersion/)
  })

  it('a new publish after a restore continues numbering and becomes current', async () => {
    const s = await three()
    s.setCurrent('a', 1)
    const r = await s.publish({ profile: 'p', path: site('a', { 'index.html': 'v4' }), title: 'A' })
    expect(r.version.n).toBe(4)
    expect(r.app.currentVersion).toBe(4)
  })

  it('keeps only the last 10 versions (and the current one)', async () => {
    const s = mk()
    for (let i = 1; i <= 12; i++) await s.publish({ profile: 'p', path: site('a', { 'index.html': `v${i}` }), title: 'A' })
    const a = s.get('a')!
    expect(a.versions.map((v) => v.n)).toEqual([3, 4, 5, 6, 7, 8, 9, 10, 11, 12])
    expect(fs.existsSync(path.join(tmp, 'published-apps/a/v2'))).toBe(false)
    expect(fs.existsSync(path.join(tmp, 'published-apps/a/v12'))).toBe(true)
  })
})

describe('rename, remove, unpublish', () => {
  it('rename changes the title only, not the slug', async () => {
    const s = mk()
    await s.publish({ profile: 'p', path: site('a'), title: 'A' })
    expect(s.rename('a', ' New title ').title).toBe('New title')
    expect(s.get('a')?.slug).toBe('a')
    expect(() => s.rename('a', ' ')).toThrow(/apps\.emptyTitle/)
  })

  it('remove deletes metadata and files', async () => {
    const s = mk()
    await s.publish({ profile: 'p', path: site('a'), title: 'A' })
    await s.remove('a')
    expect(s.list()).toEqual([])
    expect(fs.existsSync(path.join(tmp, 'published-apps/a'))).toBe(false)
    await expect(s.remove('a')).rejects.toThrow(/apps\.appGone/)
  })

  it('unpublish only works on the profile\'s own app', async () => {
    const s = mk()
    await s.publish({ profile: 'seo', path: site('a'), title: 'A' })
    await expect(s.unpublish('dev', 'a')).rejects.toThrow(/apps\.notYours/)
    expect(s.list()).toHaveLength(1)
    await s.unpublish('seo', 'a')
    expect(s.list()).toEqual([])
  })

  it('emits changed', async () => {
    const s = mk()
    let n = 0
    s.on('changed', () => n++)
    await s.publish({ profile: 'p', path: site('a'), title: 'A' })
    s.rename('a', 'B')
    expect(n).toBe(2)
  })
})
