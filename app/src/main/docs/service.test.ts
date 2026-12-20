// @vitest-environment node
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DocChange } from '../../shared/docs'
import { hashText } from './history'
import { createDocsService, slugify, type DocsService } from './service'
import { docsHandlers } from './ipc'
import { IPC } from '../../shared/ipc'

let base: string
let home: string
let docs: string
let data: string
let outside: string
let svc: DocsService
let trashed: string[]
let changes: DocChange[]

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), 'nisso-docs-'))
  home = join(base, 'home')
  docs = join(home, 'Documents', 'Nisso')
  data = join(base, 'userData')
  outside = join(base, 'outside')
  await mkdir(join(docs, 'acme', 'marketing'), { recursive: true })
  await mkdir(outside, { recursive: true })
  await writeFile(join(outside, 'secret.md'), 'outside')
  await writeFile(join(docs, 'acme', 'marketing', 'plan.md'), '---\nicon: 🎯\n---\n# Q1 plan\n\none two three\n')
  trashed = []
  changes = []
  svc = createDocsService({
    home,
    dataDir: data,
    places: async () => [{ label: 'Nisso documents', path: docs }],
    trash: async (p) => {
      trashed.push(p)
      await rm(p, { recursive: true })
    },
    onChange: (c) => changes.push(c)
  })
})
afterEach(async () => {
  svc.stop()
  await rm(base, { recursive: true, force: true })
})

const doc = () => join(docs, 'acme', 'marketing', 'plan.md')

describe('guard', () => {
  it('refuses paths outside the roots, traversal, relative paths and the root itself', async () => {
    await expect(svc.open(join(outside, 'secret.md'))).rejects.toThrow(/docs\.outside/)
    await expect(svc.open(`${docs}/../../../outside/secret.md`)).rejects.toThrow(/docs\.invalidPath/)
    await expect(svc.open('acme/marketing/plan.md')).rejects.toThrow(/docs\.invalidPath/)
    await expect(svc.rename(docs, 'x')).rejects.toThrow(/docs\.outside/)
    await expect(svc.trash([docs])).rejects.toThrow(/docs\.outside/)
    expect(trashed).toEqual([])
  })

  it('a symlink cannot lead out, and links are never written through', async () => {
    await symlink(outside, join(docs, 'link'))
    await expect(svc.open(join(docs, 'link', 'secret.md'))).rejects.toThrow(/docs\.outside/)
    await expect(svc.write(join(docs, 'link', 'x.md'), 'x', null)).rejects.toThrow(/docs\.outside/)
    await symlink(doc(), join(docs, 'alias.md'))
    await expect(svc.write(join(docs, 'alias.md'), 'x', null)).rejects.toThrow(/docs\.symlink/)
    await expect(svc.move([join(docs, 'link')], join(docs, 'acme'))).rejects.toThrow()
    expect(await readFile(join(outside, 'secret.md'), 'utf8')).toBe('outside')
  })

  it('names are one segment', async () => {
    await expect(svc.makeDir(docs, '../x')).rejects.toThrow(/docs\.nameChars/)
    await expect(svc.makeDir(docs, '.hidden')).rejects.toThrow(/docs\.nameDot/)
    await expect(svc.rename(doc(), 'a/b.md')).rejects.toThrow()
  })

  it('refuses sensitive files', async () => {
    await writeFile(join(docs, '.env.md'), 'x')
    await expect(svc.open(join(docs, '.env.md'))).rejects.toThrow(/docs\.sensitive/)
  })
})

describe('listing', () => {
  it('adds title, icon, sizes and folder counts', async () => {
    await writeFile(join(docs, 'acme', 'marketing', 'logo.png'), Buffer.alloc(2048))
    await mkdir(join(docs, 'acme', 'marketing', 'assets'))
    await writeFile(join(docs, 'acme', 'marketing', 'assets', 'a.png'), 'x')
    const r = await svc.list(join(docs, 'acme', 'marketing'), false)
    const by = Object.fromEntries(r.entries.map((e) => [e.name, e]))
    expect(by['plan.md']).toMatchObject({ title: 'Q1 plan', icon: '🎯', sizeLabel: '5 words' })
    expect(by['logo.png'].sizeLabel).toBe('2 KB')
    expect(by['assets'].sizeLabel).toBe('1 image')
  })
})

describe('write, conflict, history', () => {
  it('saves when the base hash matches, refuses (and keeps the disk) when it does not', async () => {
    const f = await svc.open(doc())
    const r = await svc.write(doc(), f.text + 'new\n', f.hash)
    expect(r.ok).toBe(true)
    await writeFile(doc(), 'Written by Mira\n')
    const c = await svc.write(doc(), 'mine\n', r.ok ? r.hash : '')
    expect(c.ok).toBe(false)
    expect(!c.ok && c.conflict.text).toBe('Written by Mira\n')
    expect(await readFile(doc(), 'utf8')).toBe('Written by Mira\n')
  })

  it('records versions with authors; the original text is the first version; restore is a new version', async () => {
    const f = await svc.open(doc())
    const r1 = await svc.write(doc(), f.text + '\nFirst\n', f.hash)
    expect(r1.ok).toBe(true)
    let v = await svc.versions(doc())
    expect(v.map((x) => x.kind)).toEqual(['edit', 'create'])
    expect(v[0].author).toBe('Te')
    await svc.botWrite('nim', doc(), "# Q1 plan\n\nNeo's version\n", 'Callout')
    v = await svc.versions(doc())
    expect(v[0]).toMatchObject({ author: 'nim', summary: 'Callout' })
    const original = v.at(-1)!
    expect(await svc.versionText(doc(), original.id)).toContain('one two three')
    const cur = await svc.open(doc())
    const rr = await svc.restore(doc(), original.id, cur.hash)
    expect(rr.ok).toBe(true)
    expect(await readFile(doc(), 'utf8')).toContain('one two three')
    expect((await svc.versions(doc()))[0].kind).toBe('restore')
  })

  it('bot writes push a change with the author and set presence', async () => {
    await svc.botAppend('mira', doc(), 'Mira sora')
    expect(changes.at(-1)).toMatchObject({ path: doc(), author: 'mira' })
    expect(changes.at(-1)!.text.endsWith('\nMira sora')).toBe(true)
    expect(svc.presenceOf(doc())).toBe('mira')
    await expect(svc.botWrite('mira', join(docs, 'x.txt'), 'x')).rejects.toThrow(/docs\.botScope/)
  })

  it('history follows a rename and a folder move', async () => {
    const f = await svc.open(doc())
    await svc.write(doc(), f.text + 'x\n', f.hash)
    const to = await svc.rename(doc(), 'fresh.md')
    expect((await svc.versions(to)).length).toBe(2)
    await mkdir(join(docs, 'finance'))
    const [moved] = await svc.move([join(docs, 'acme', 'marketing')], join(docs, 'finance'))
    expect((await svc.versions(join(moved, 'fresh.md'))).length).toBe(2)
    await expect(svc.move([join(docs, 'finance')], join(docs, 'finance', 'marketing'))).rejects.toThrow(/docs\.moveIntoSelf/)
  })

  it('move refuses to overwrite', async () => {
    await mkdir(join(docs, 'cel'))
    await writeFile(join(docs, 'cel', 'plan.md'), 'else')
    await expect(svc.move([doc()], join(docs, 'cel'))).rejects.toThrow(/docs\.exists/)
    expect(await readFile(join(docs, 'cel', 'plan.md'), 'utf8')).toBe('else')
  })
})

describe('create, folders, images, trash, favourites', () => {
  it('creates a document with a slug name and a heading', async () => {
    const p = await svc.create(docs, 'Pricing 2027')
    expect(p).toBe(join(docs, 'pricing-2027.md'))
    expect(await readFile(p, 'utf8')).toBe('# Pricing 2027\n\n')
    expect(await svc.create(docs, 'Pricing 2027')).toBe(join(docs, 'pricing-2027-2.md'))
    expect(slugify('  ')).toBe('untitled')
  })

  it('mkdir refuses an existing name', async () => {
    await svc.makeDir(docs, 'fresh folder')
    await expect(svc.makeDir(docs, 'fresh folder')).rejects.toThrow(/docs\.nameTaken/)
  })

  it('images go to assets/ next to the document, with a unique name', async () => {
    const png = new Uint8Array([137, 80, 78, 71])
    expect(await svc.saveImage(doc(), png, 'Campaign dashboard.png')).toBe('assets/campaign-dashboard.png')
    expect(await svc.saveImage(doc(), png, 'Campaign dashboard.png')).toBe('assets/campaign-dashboard-2.png')
    expect(await readdir(join(docs, 'acme', 'marketing', 'assets'))).toHaveLength(2)
    await expect(svc.saveImage(doc(), png, 'x.exe')).rejects.toThrow(/docs\.notImage/)
  })

  it('trash goes through the injected trash', async () => {
    await svc.trash([doc()])
    expect(trashed).toEqual([doc()])
  })

  it('favourites persist in userData', async () => {
    await svc.setFavorite(doc(), true)
    await svc.setFavorite(docs, true)
    expect(svc.prefs().favorites).toEqual([doc(), docs])
    await svc.setFavorite(doc(), false)
    expect(JSON.parse(await readFile(join(data, 'docs-prefs.json'), 'utf8')).favorites).toEqual([docs])
  })
})

describe('links', () => {
  it('finds outgoing links and backlinks', async () => {
    await writeFile(join(docs, 'pricing.md'), '# Pricing\n\nSee [plan](acme/marketing/plan.md)\n')
    await writeFile(doc(), '# Q1 plan\n\n[Pricing](../../pricing.md) ![k](assets/k.png) [web](https://x.hu)\n')
    const l = await svc.links(doc())
    expect(l.outgoing.map((x) => [x.title, x.kind, x.exists])).toEqual([['Pricing', 'doc', true], ['k.png', 'image', false]])
    expect(l.incoming.map((x) => x.title)).toEqual(['Pricing'])
  })
})

describe('watch', () => {
  it('pushes a change made on disk by someone else, not our own saves', async () => {
    const f = await svc.open(doc())
    await svc.watch(doc())
    await svc.write(doc(), f.text + 'own\n', f.hash)
    await new Promise((r) => setTimeout(r, 400))
    expect(changes).toEqual([])
    svc.setPresence(doc(), 'nim')
    await writeFile(doc(), '# Q1 plan\n\nNeo\n')
    await vi.waitFor(() => expect(changes.length).toBe(1), { timeout: 3000 })
    expect(changes[0]).toMatchObject({ author: 'nim', hash: hashText('# Q1 plan\n\nNeo\n') })
    expect((await svc.versions(doc()))[0].author).toBe('nim')
  })
})

describe('a save to a document that is no longer there', () => {
  it('a phone-strict write with a base hash writes nothing and throws docs.gone', async () => {
    const f = await svc.open(doc())
    await rm(doc())
    await expect(svc.write(doc(), 'typed', f.hash, undefined, 'edit', undefined, true, true)).rejects.toThrow(/docs\.gone/)
    await expect(readFile(doc())).rejects.toThrow(/ENOENT/)
  })

  it('the desktop\'s strict write still makes it again, as before', async () => {
    const f = await svc.open(doc())
    await rm(doc())
    expect((await svc.write(doc(), 'typed', f.hash, undefined, 'edit', undefined, true)).ok).toBe(true)
    expect(await readFile(doc(), 'utf8')).toBe('typed')
    // Through the Mac's own IPC handler too.
    await rm(doc())
    const h = docsHandlers(svc, { places: async () => [] })
    expect(await (h[IPC.docWrite] as (...a: unknown[]) => Promise<{ ok: boolean }>)(doc(), 'again', f.hash)).toMatchObject({ ok: true })
  })
})

describe('whether this machine has documents', () => {
  it("the Mac's documents table says yes, also before the service is made", async () => {
    const h = docsHandlers(svc, { places: async () => [] }) as unknown as Record<string, () => Promise<unknown>>
    expect(await h[IPC.docsAvailable]()).toBe(true)
  })
})

describe('an open document that leaves its place', () => {
  it('its editors are told the new path when the app moves or renames it, and that it is gone when it is trashed', async () => {
    await svc.watch(doc())
    const moved = await svc.move([doc()], join(docs, 'acme'))
    expect(changes).toEqual([expect.objectContaining({ path: doc(), movedTo: moved[0], text: '', hash: '' })])
    await svc.watch(moved[0])
    const renamed = await svc.rename(moved[0], 'q1.md')
    expect(changes.at(-1)).toMatchObject({ path: moved[0], movedTo: renamed })
    await svc.watch(renamed)
    await svc.trash([renamed])
    expect(changes.at(-1)).toMatchObject({ path: renamed, movedTo: null })
    // Told once: the watcher's own look afterwards says nothing more.
    await new Promise((r) => setTimeout(r, 400))
    expect(changes).toHaveLength(3)
  })

  it('a watched folder moved by the app takes its documents along', async () => {
    await svc.watch(doc())
    await mkdir(join(docs, 'old'))
    const [to] = await svc.move([join(docs, 'acme')], join(docs, 'old'))
    expect(changes).toEqual([expect.objectContaining({ path: doc(), movedTo: join(to, 'marketing', 'plan.md') })])
  })

  it('deleted by another program: its editors are told that it is gone', async () => {
    await svc.watch(doc())
    await rm(doc())
    await vi.waitFor(() => expect(changes).toEqual([expect.objectContaining({ path: doc(), movedTo: null })]), { timeout: 3000 })
  })
})

describe('review fixes', () => {
  const latin2 = () => Buffer.from([0x23, 0x20, 0xe1, 0x72, 0x76, 0xed, 0x7a, 0x0a]) // "# árvíz" in Latin-2/1250

  it('a non-UTF-8 file opens read-only, is never written, and its bytes stay untouched (C3)', async () => {
    const p = join(docs, 'latin2.md')
    await writeFile(p, latin2())
    const f = await svc.open(p)
    expect(f).toMatchObject({ readOnly: true, notice: '⟦docs.notUtf8⟧{}' })
    expect(f.text).toContain('�')
    await expect(svc.write(p, 'x', f.hash)).rejects.toThrow(/docs\.notUtf8/)
    await expect(svc.write(p, 'x', null)).rejects.toThrow(/docs\.notUtf8/)
    await expect(svc.botAppend('nim', p, 'x')).rejects.toThrow(/docs\.notUtf8/)
    await expect(svc.botWrite('nim', p, 'x')).rejects.toThrow(/docs\.notUtf8/)
    expect(await readFile(p)).toEqual(latin2())
    expect(await svc.versions(p)).toEqual([])
  })

  it('a BOM survives open and save (C2)', async () => {
    const p = join(docs, 'bom.md')
    await writeFile(p, '﻿# Title\n')
    const f = await svc.open(p)
    expect(f.text.startsWith('﻿# Title')).toBe(true)
    expect((await svc.write(p, f.text + 'x\n', f.hash)).ok).toBe(true)
    expect((await readFile(p)).subarray(0, 3)).toEqual(Buffer.from([0xef, 0xbb, 0xbf]))
  })

  it('the editor never overwrites an existing file blindly: a null base from the IPC is a conflict (I9)', async () => {
    const h = docsHandlers(svc, { places: async () => [] }) as unknown as Record<string, (...a: unknown[]) => Promise<{ ok: boolean }>>
    const r = await h[IPC.docWrite](doc(), 'empty\n', null)
    expect(r.ok).toBe(false)
    expect(await readFile(doc(), 'utf8')).toContain('one two three')
    // A new file is still created with a null base.
    expect((await h[IPC.docWrite](join(docs, 'fresh.md'), 'new\n', null)).ok).toBe(true)
  })

  it('stash keeps the unsaved text in the history without writing the file; both sides of a conflict are restorable (C1)', async () => {
    const f = await svc.open(doc())
    await svc.botWrite('nim', doc(), '# Q1 plan\n\nNeo\n')
    const c = await svc.write(doc(), f.text + 'mine\n', f.hash, 'Te', 'edit', undefined, true)
    expect(c.ok).toBe(false)
    const v = await svc.stash(doc(), f.text + 'mine\n')
    expect(v).toMatchObject({ kind: 'stash', author: 'Te' })
    expect(await readFile(doc(), 'utf8')).toBe('# Q1 plan\n\nNeo\n')
    const list = await svc.versions(doc())
    expect(list[0].kind).toBe('stash')
    expect(await svc.versionText(doc(), list[0].id)).toBe(f.text + 'mine\n')
    expect(list.some((x) => x.author === 'nim')).toBe(true)
    // Typing on while the conflict is open replaces the stash (one entry, the newest text).
    await svc.stash(doc(), f.text + 'mine, longer\n')
    const again = await svc.versions(doc())
    expect(again.filter((x) => x.kind === 'stash')).toHaveLength(1)
    // Restoring the stash writes it (a new version).
    const cur = await svc.open(doc())
    expect((await svc.restore(doc(), again[0].id, cur.hash)).ok).toBe(true)
    expect(await readFile(doc(), 'utf8')).toBe(f.text + 'mine, longer\n')
  })

  it('a conflict with an unannounced disk change records that text too', async () => {
    const f = await svc.open(doc())
    await svc.write(doc(), f.text + 'x\n', f.hash)
    await writeFile(doc(), 'From outside\n')
    const c = await svc.write(doc(), 'mine\n', hashText(f.text + 'x\n'))
    expect(c.ok).toBe(false)
    const v = await svc.versions(doc())
    expect(await svc.versionText(doc(), v[0].id)).toBe('From outside\n')
  })

  it('listing reads only the head of a big document and labels it by size (I6)', async () => {
    const p = join(docs, 'large.md')
    await writeFile(p, '---\nicon: 📈\n---\n# Large\n\n' + 'word'.repeat(40000))
    const r = await svc.list(docs, false)
    const e = r.entries.find((x) => x.name === 'large.md')!
    expect(e).toMatchObject({ title: 'Large', icon: '📈' })
    expect(e.sizeLabel).toMatch(/KB$/)
  })

  it('a case-only rename works (Minor 1)', async () => {
    const to = await svc.rename(doc(), 'Plan.md')
    expect(to).toBe(join(docs, 'acme', 'marketing', 'Plan.md'))
    expect(await readdir(join(docs, 'acme', 'marketing'))).toContain('Plan.md')
  })

  it('moving a folder moves the history of every document in it, however deep (Minor 2)', async () => {
    let dir = join(docs, 'mely')
    for (let i = 0; i < 10; i++) dir = join(dir, 'd' + i)
    await mkdir(dir, { recursive: true })
    const p = join(dir, 'a.md')
    await svc.write(p, '# A\n', null)
    await mkdir(join(docs, 'cel'))
    await svc.move([join(docs, 'mely')], join(docs, 'cel'))
    expect(await svc.versions(join(docs, 'cel', p.slice(docs.length + 1)))).toHaveLength(1)
  })

  it('doc tools are on by default and can be turned off per bot', async () => {
    expect(svc.docToolsEnabled('nim')).toBe(true)
    svc.setDocToolsEnabled('nim', false)
    expect(svc.docToolsEnabled('nim')).toBe(false)
    expect(svc.docToolsEnabled('mira')).toBe(true)
    svc.setDocToolsEnabled('nim', true)
    expect(svc.docToolsEnabled('nim')).toBe(true)
  })
})

describe('doc tools scope (I2)', () => {
  let s2: DocsService
  beforeEach(() => {
    s2 = createDocsService({
      home,
      dataDir: join(base, 'userData2'),
      places: async () => [
        { label: 'Nisso documents', path: docs },
        { label: 'Home', path: home }
      ],
      trash: async () => undefined
    })
  })
  afterEach(() => s2.stop())

  it('allows a normal document in the places', async () => {
    await mkdir(join(home, 'DEV', 'proj'), { recursive: true })
    await s2.botWrite('nim', join(docs, 'notes.md'), '# J\n')
    await s2.botWrite('nim', join(home, 'DEV', 'proj', 'README.md'), '# R\n')
    expect(await readFile(join(docs, 'notes.md'), 'utf8')).toBe('# J\n')
    expect(await readFile(join(home, 'DEV', 'proj', 'README.md'), 'utf8')).toBe('# R\n')
  })

  it('refuses agent instruction files, hidden folders and ~/.hermes, also through a symlinked folder', async () => {
    await mkdir(join(home, '.claude'), { recursive: true })
    await mkdir(join(home, '.hermes', 'profiles'), { recursive: true })
    await mkdir(join(home, 'DEV', 'proj'), { recursive: true })
    await writeFile(join(home, '.hermes', 'profiles', 'SOUL.md'), 'original')
    await symlink(join(home, '.hermes'), join(docs, 'nisso-link'))
    await mkdir(join(docs, 'sub'), { recursive: true })
    await symlink(join(home, '.claude'), join(docs, 'sub', 'cl'))
    const bad = [
      join(home, '.claude', 'CLAUDE.md'),
      join(home, 'DEV', 'proj', 'CLAUDE.md'),
      join(home, 'DEV', 'proj', 'agents.md'),
      join(home, '.codex', 'AGENTS.md'),
      join(home, '.hermes', 'profiles', 'SOUL.md'),
      join(docs, 'nisso-link', 'profiles', 'SOUL.md'),
      join(docs, 'sub', 'cl', 'x.md'),
      join(docs, '.hidden', 'x.md')
    ]
    for (const p of bad) {
      await expect(s2.botWrite('nim', p, 'x'), p).rejects.toThrow()
      await expect(s2.botAppend('nim', p, 'x'), p).rejects.toThrow()
    }
    expect(await readFile(join(home, '.hermes', 'profiles', 'SOUL.md'), 'utf8')).toBe('original')
  })
})
