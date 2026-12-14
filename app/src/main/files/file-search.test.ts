// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import type { DirEntry } from '../../shared/files'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createFsService } from './fs-service'
import { createFileSearch, MAX_ENTRIES } from './file-search'

const d = (path: string, isDir = false): DirEntry => ({ name: path.split('/').pop()!, path, isDir, hidden: false })

function fake(tree: Record<string, DirEntry[]>) {
  const listDir = vi.fn(async (p: string) => ({ entries: tree[p] ?? [] }))
  let t = 0
  const search = createFileSearch({ listDir, places: async () => [{ label: 'DEV', path: '/r' }], now: () => t })
  return { listDir, search, tick: (ms: number) => (t += ms) }
}

describe('file search', () => {
  it('matches without case or accents', async () => {
    const { search } = fake({ '/r': [d('/r/Árvíztűrő.md'), d('/r/other.txt')] })
    expect((await search('arvizTUro')).map((f) => f.name)).toEqual(['Árvíztűrő.md'])
    expect(await search('')).toEqual([])
  })

  it('walks at most 3 levels', async () => {
    const { search, listDir } = fake({
      '/r': [d('/r/a', true)],
      '/r/a': [d('/r/a/b', true)],
      '/r/a/b': [d('/r/a/b/c', true), d('/r/a/b/deep3.txt')],
      '/r/a/b/c': [d('/r/a/b/c/deep4.txt')]
    })
    expect((await search('deep')).map((f) => f.name)).toEqual(['deep3.txt'])
    expect(listDir).not.toHaveBeenCalledWith('/r/a/b/c', false)
  })

  it('stops at 2000 entries', async () => {
    const many = Array.from({ length: 3000 }, (_, i) => d(`/r/f${i}.txt`))
    const { search } = fake({ '/r': many })
    const hits = await search('f')
    expect(hits.length).toBeLessThanOrEqual(50)
    expect(await search('f2999')).toEqual([])
    expect((await search('f1999')).length).toBe(1)
    expect(MAX_ENTRIES).toBe(2000)
  })

  it('caches for 60 seconds', async () => {
    const { search, listDir, tick } = fake({ '/r': [d('/r/a.txt')] })
    await search('a')
    await search('a')
    expect(listDir).toHaveBeenCalledTimes(1)
    tick(61_000)
    await search('a')
    expect(listDir).toHaveBeenCalledTimes(2)
  })
})

describe('file search root', () => {
  it('roots at the first document root', async () => {
    const home = await mkdtemp(join(tmpdir(), 'fs-search-'))
    try {
      await mkdir(join(home, 'Docs'))
      await writeFile(join(home, 'Docs', 'needle.md'), 'x')
      await writeFile(join(home, 'other.md'), 'x')
      const fsv = createFsService(home, { documentRoots: () => [{ label: 'Docs', path: join(home, 'Docs') }] })
      const search = createFileSearch({ listDir: fsv.listDir, places: fsv.places })
      expect((await search('needle')).map((f) => f.name)).toEqual(['needle.md'])
      expect(await search('other')).toEqual([])
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  })
})
