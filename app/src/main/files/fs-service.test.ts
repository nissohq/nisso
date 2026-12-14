// @vitest-environment node
import { execFileSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createFsService, EXEC_MESSAGE } from './fs-service'

// The label language is set explicitly, so the test does not depend on the OS locale.
let lang: 'hu' | 'en' = 'hu'
vi.mock('../prefs', () => ({ currentLanguage: () => lang }))

let home: string
let svc: ReturnType<typeof createFsService>

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'nisso-fs-'))
  svc = createFsService(home)
})
afterEach(async () => {
  await chmod(join(home, 'locked'), 0o755).catch(() => {})
  await rm(home, { recursive: true, force: true })
})

describe('listDir', () => {
  it('lists dirs first then files, hides noise unless showHidden', async () => {
    await mkdir(join(home, 'zdir'))
    await mkdir(join(home, 'node_modules'))
    await writeFile(join(home, 'a10.txt'), 'x')
    await writeFile(join(home, 'a2.txt'), 'x')
    await writeFile(join(home, '.hidden'), 'x')
    const r = await svc.listDir(home, false)
    expect(r.entries.map((e) => e.name)).toEqual(['zdir', 'a2.txt', 'a10.txt'])
    const all = await svc.listDir(home, true)
    expect(all.entries.map((e) => e.name)).toEqual(['node_modules', 'zdir', '.hidden', 'a2.txt', 'a10.txt'])
    expect(all.entries.find((e) => e.name === '.hidden')?.hidden).toBe(true)
  })

  it('EACCES and ELOOP produce error entries', async () => {
    await mkdir(join(home, 'locked'))
    await chmod(join(home, 'locked'), 0o000)
    expect(await svc.listDir(join(home, 'locked'), false)).toEqual({ entries: [], error: '⟦common.noPermission⟧{}' })
    expect((await svc.listDir(join(home, 'nope'), false)).error).toBe('⟦common.notFound⟧{}')
    await writeFile(join(home, 'f'), 'x')
    expect((await svc.listDir(join(home, 'f'), false)).error).toBe('⟦files.notFolder⟧{}')
    await symlink(join(home, 'loop2'), join(home, 'loop1'))
    await symlink(join(home, 'loop1'), join(home, 'loop2'))
    await symlink(join(home, 'gone'), join(home, 'dangling'))
    await symlink(join(home, 'zd'), join(home, 'linkdir')).catch(() => {})
    const r = await svc.listDir(home, true)
    expect(r.entries.find((e) => e.name === 'loop1')?.error).toBe('⟦files.unreadable⟧{}')
    const d = r.entries.find((e) => e.name === 'dangling')
    expect(d?.isDir).toBe(false)
    expect(d?.error).toBeUndefined()
  })
})

describe('readFile', () => {
  it('binary file reports kind binary', async () => {
    await writeFile(join(home, 'blob.xyz'), Buffer.from([1, 2, 0, 3]))
    expect((await svc.readFile(join(home, 'blob.xyz'))).kind).toBe('binary')
    await writeFile(join(home, 'plain.xyz'), 'hello')
    const t = await svc.readFile(join(home, 'plain.xyz'))
    expect(t.kind).toBe('text')
    expect(t.text).toBe('hello')
  })

  it('text over 2 MiB is truncated', async () => {
    await writeFile(join(home, 'big.txt'), 'a'.repeat(2 * 1024 * 1024 + 100))
    const r = await svc.readFile(join(home, 'big.txt'))
    expect(r.truncated).toBe(true)
    expect(r.text?.length).toBe(2 * 1024 * 1024)
    expect(r.size).toBe(2 * 1024 * 1024 + 100)
  })

  it('markdown, image and pdf kinds detected; image returns dataUrl', async () => {
    await writeFile(join(home, 'a.md'), '# hi')
    await writeFile(join(home, 'a.png'), Buffer.from([137, 80, 78, 71]))
    await writeFile(join(home, 'a.pdf'), '%PDF-1.4')
    await writeFile(join(home, 'a.tsx'), 'x')
    await writeFile(join(home, 'a.html'), '<p>')
    expect((await svc.readFile(join(home, 'a.md'))).kind).toBe('markdown')
    const img = await svc.readFile(join(home, 'a.png'))
    expect(img.kind).toBe('image')
    expect(img.dataUrl).toBe('data:image/png;base64,iVBORw==')
    const pdf = await svc.readFile(join(home, 'a.pdf'))
    expect(pdf.kind).toBe('pdf')
    expect(pdf.dataUrl?.startsWith('data:application/pdf;base64,')).toBe(true)
    expect((await svc.readFile(join(home, 'a.tsx'))).language).toBe('tsx')
    expect((await svc.readFile(join(home, 'a.html'))).kind).toBe('html')
  })

  it('sensitive paths are refused', async () => {
    await mkdir(join(home, '.ssh'))
    await mkdir(join(home, '.hermes'))
    await mkdir(join(home, 'proj'))
    await writeFile(join(home, '.ssh', 'id_rsa'), 'secret')
    await writeFile(join(home, 'proj', '.env.local'), 'K=v')
    await writeFile(join(home, '.hermes', 'auth.json'), '{}')
    for (const p of ['~/.ssh/id_rsa', join(home, 'proj', '.env.local'), join(home, '.hermes', 'auth.json')]) {
      const r = await svc.readFile(p.startsWith('~') ? join(home, p.slice(2)) : p)
      expect(r.error).toBe('⟦files.sensitive⟧{}')
      expect(r.text).toBeUndefined()
    }
  })

  it('maps errors to Hungarian text', async () => {
    expect((await svc.readFile(join(home, 'missing.txt'))).error).toBe('⟦common.notFound⟧{}')
  })
})

describe('places', () => {
  const withRoots = (roots: { label: string; path: string }[]) => createFsService(home, { documentRoots: () => roots })

  it('places follow documentRoots order, then Downloads and Home', async () => {
    await mkdir(join(home, 'DEV'))
    await mkdir(join(home, 'Docs'))
    await mkdir(join(home, 'Downloads'))
    const p = await withRoots([
      { label: 'Docs', path: join(home, 'Docs') },
      { label: 'DEV', path: join(home, 'DEV') }
    ]).places()
    expect(p.map((x) => x.path)).toEqual([join(home, 'Docs'), join(home, 'DEV'), join(home, 'Downloads'), home])
    expect(p.map((x) => x.label).slice(0, 2)).toEqual(['Docs', 'DEV'])
  })

  it.each([
    ['hu', 'Letöltések', 'Kezdőmappa'],
    ['en', 'Downloads', 'Home']
  ] as const)('Downloads and Home labels in %s', async (l, downloads, homeLabel) => {
    lang = l
    try {
      await mkdir(join(home, 'Downloads'))
      const p = await svc.places()
      expect(p.map((x) => x.label)).toEqual([downloads, homeLabel])
    } finally {
      lang = 'hu'
    }
  })

  it('a missing document root is skipped', async () => {
    const p = await withRoots([{ label: 'Gone', path: join(home, 'nope') }]).places()
    expect(p.map((x) => x.path)).toEqual([home])
  })

  it('home and downloads stay last (the write boundary is unchanged)', async () => {
    await mkdir(join(home, 'Downloads'))
    await mkdir(join(home, 'R'))
    const p = await withRoots([{ label: 'R', path: join(home, 'R') }]).places()
    expect(p.slice(-2).map((x) => x.path)).toEqual([join(home, 'Downloads'), home])
  })

  it('without roots only existing Downloads and Home remain', async () => {
    expect((await svc.places()).map((x) => x.path)).toEqual([home])
  })
})

describe('openTarget', () => {
  it('refuses sensitive, app bundles, scripts and exec-bit files', async () => {
    await mkdir(join(home, '.ssh'))
    await writeFile(join(home, '.ssh', 'id_rsa'), 'x')
    await writeFile(join(home, 'run.sh'), 'x')
    await mkdir(join(home, 'X.app'))
    await writeFile(join(home, 'tool'), 'x')
    await chmod(join(home, 'tool'), 0o755)
    await writeFile(join(home, 'doc.txt'), 'x')
    for (const f of ['.ssh/id_rsa', 'run.sh', 'X.app', 'tool']) expect('error' in (await svc.openTarget(join(home, f))), f).toBe(true)
    const ok = await svc.openTarget(join(home, 'doc.txt'))
    expect('path' in ok && ok.path.endsWith('doc.txt')).toBe(true)
    expect(await svc.openTarget(home)).toMatchObject({ error: EXEC_MESSAGE, reveal: await realpath(home) })
    expect(await svc.openTarget('  ')).toEqual({ error: '⟦common.notFound⟧{}' })
  })

  it('refuses the other macOS bundle and installer types', async () => {
    for (const ext of ['.tool', '.mobileconfig', '.osax', '.kext', '.bundle', '.plugin', '.xpc', '.shortcut']) {
      const f = join(home, `x${ext}`)
      await writeFile(f, 'x')
      expect(await svc.openTarget(f), ext).toEqual({ error: EXEC_MESSAGE, reveal: await realpath(f) })
    }
  })

  it('opens documents, images, audio and video; reveals every other type in Finder', async () => {
    for (const n of ['a.pdf', 'a.DOCX', 'a.xlsx', 'a.csv', 'a.md', 'a.png', 'a.HEIC', 'a.mp3', 'a.mov']) {
      await writeFile(join(home, n), 'x')
      expect(await svc.openTarget(join(home, n)), n).toEqual({ path: await realpath(join(home, n)) })
    }
    // Code that a default app may run, pages with scripts, macro documents, archives, images of disks, no type at all.
    for (const n of ['a.py', 'a.js', 'a.applescript', 'a.html', 'a.svg', 'a.docm', 'a.zip', 'a.iso', 'a.rdp', 'a.vncloc', 'a.terminal', 'a.unknown', 'a', 'a.pdf.webarchive']) {
      await writeFile(join(home, n), 'x')
      expect(await svc.openTarget(join(home, n)), n).toEqual({ error: EXEC_MESSAGE, reveal: await realpath(join(home, n)) })
    }
  })

  it('a folder named like a document, or a link whose target is another type, is revealed', async () => {
    await mkdir(join(home, 'X.pdf'))
    await writeFile(join(home, 'run.command'), 'x')
    await symlink(join(home, 'run.command'), join(home, 'plan.pdf'))
    for (const n of ['X.pdf', 'plan.pdf']) expect(await svc.openTarget(join(home, n)), n).toEqual({ error: EXEC_MESSAGE, reveal: await realpath(join(home, n)) })
  })

  it('a sensitive file is neither opened nor revealed', async () => {
    await writeFile(join(home, '.env'), 'x')
    expect(await svc.openTarget(join(home, '.env'))).toEqual({ error: '⟦files.sensitive⟧{}' })
  })

  it('blocks a .txt symlink to an .app dir', async () => {
    await mkdir(join(home, 'X.app'))
    await symlink(join(home, 'X.app'), join(home, 'notes.txt'))
    expect('error' in (await svc.openTarget(join(home, 'notes.txt')))).toBe(true)
  })
})

describe('hardening', () => {
  it('refuses a symlink to a sensitive file, case variants and traversal', async () => {
    await mkdir(join(home, '.ssh'))
    await mkdir(join(home, 'proj'))
    await writeFile(join(home, '.ssh', 'id_rsa'), 'secret')
    await symlink(join(home, '.ssh', 'id_rsa'), join(home, 'proj', 'harmless.txt'))
    const msg = '⟦files.sensitive⟧{}'
    expect((await svc.readFile(join(home, 'proj', 'harmless.txt'))).error).toBe(msg)
    expect((await svc.readFile(join(home, '.SSH', 'id_rsa'))).error).toBe(msg)
    expect((await svc.readFile(join(home, 'proj', '..', '.ssh', 'id_rsa'))).error).toBe(msg)
    expect('error' in (await svc.openTarget(join(home, 'proj', 'harmless.txt')))).toBe(true)
  })

  it('refuses the app\'s own userData dir (given by main), also through a symlink', async () => {
    const userData = join(home, 'Library', 'Application Support', 'nisso')
    await mkdir(userData, { recursive: true })
    await writeFile(join(userData, 'state.json'), '{}')
    await symlink(join(userData, 'state.json'), join(home, 'link.json'))
    const guarded = createFsService(home, { sensitiveDirs: () => [userData] })
    const msg = '⟦files.sensitive⟧{}'
    expect((await guarded.readFile(join(userData, 'state.json'))).error).toBe(msg)
    expect((await guarded.readFile(join(home, 'link.json'))).error).toBe(msg)
    expect(await guarded.openTarget(join(userData, 'state.json'))).toEqual({ error: msg })
    expect((await svc.readFile(join(userData, 'state.json'))).error).toBeUndefined()
  })

  it('rejects empty paths', async () => {
    expect(await svc.listDir('  ', false)).toEqual({ entries: [], error: '⟦common.notFound⟧{}' })
    expect((await svc.readFile('')).error).toBe('⟦common.notFound⟧{}')
  })

  it('caps listDir at 5000 entries', async () => {
    await mkdir(join(home, 'many'))
    await Promise.all(Array.from({ length: 5010 }, (_, i) => writeFile(join(home, 'many', `f${i}`), '')))
    const r = await svc.listDir(join(home, 'many'), false)
    expect(r.entries.length).toBe(5000)
    expect(r.truncated).toBe(true)
  })

  it('does not hang on a FIFO', async () => {
    const fifo = join(home, 'pipe')
    try {
      execFileSync('mkfifo', [fifo])
    } catch {
      return
    }
    const r = await svc.readFile(fifo)
    expect(r.error).toBe('⟦files.unreadable⟧{}')
  })
})
