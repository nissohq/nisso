// @vitest-environment node
import fs from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import { buildManifest, checkFiles, compareCounts, readManifest, writeManifest } from './manifest'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})
function tmp(): string {
  const d = fs.mkdtempSync(join(os.tmpdir(), 'manifest-'))
  dirs.push(d)
  return d
}
const sha = (s: string) => createHash('sha256').update(s).digest('hex')
const META = { homeId: 'h-1', packId: 'pack-1', createdAt: 5, counts: { skills: 2, profiles: 1 } }

describe('move manifest', () => {
  it('manifest lists sha256 and size', async () => {
    const d = tmp()
    fs.writeFileSync(join(d, 'hermes.zip'), 'zip-bytes')
    fs.mkdirSync(join(d, 'banks'))
    fs.writeFileSync(join(d, 'banks', 'b1.json'), '{}')
    fs.writeFileSync(join(d, 'manifest.json'), 'ignored')
    const m = await buildManifest(d, META)
    expect(m).toEqual({
      version: 1,
      ...META,
      files: [
        { name: 'banks/b1.json', sha256: sha('{}'), bytes: 2 },
        { name: 'hermes.zip', sha256: sha('zip-bytes'), bytes: 9 }
      ]
    })
    writeManifest(d, m)
    expect(readManifest(d)).toEqual(m)
  })

  it('checkFiles reports a changed byte and a missing file', async () => {
    const d = tmp()
    fs.writeFileSync(join(d, 'a'), 'aaaa')
    fs.writeFileSync(join(d, 'b'), 'bbbb')
    fs.writeFileSync(join(d, 'c'), 'cccc')
    const m = await buildManifest(d, META)
    expect(await checkFiles(d, m)).toEqual([])
    fs.writeFileSync(join(d, 'a'), 'aaab')
    fs.rmSync(join(d, 'c'))
    expect(await checkFiles(d, m)).toEqual(['a', 'c'])
  })

  it('checkFiles refuses a manifest name that leaves the dir', async () => {
    const d = tmp()
    expect(await checkFiles(d, { version: 1, ...META, files: [{ name: '../x', sha256: sha(''), bytes: 0 }] })).toEqual(['../x'])
  })

  it('compareCounts names each differing counter', () => {
    expect(compareCounts({ skills: 3, profiles: 1, 'memories:b1': 10 }, { skills: 2, profiles: 1, 'memories:b1': 10, inboxItems: 1 })).toEqual([
      { name: 'inboxItems', expected: 0, actual: 1 },
      { name: 'skills', expected: 3, actual: 2 }
    ])
    expect(compareCounts({ skills: 1 }, { skills: 1 })).toEqual([])
    // An older app still counts the removed goals.
    expect(compareCounts({ skills: 1, goals: 3 } as Parameters<typeof compareCounts>[0], { skills: 1 })).toEqual([])
  })
})
