// @vitest-environment node
import { expect, it } from 'vitest'
import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { dataUrl, originalName, safeName, stageFile } from './staging'

it('keeps the picked file on this machine with its own name (md included)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'stage-'))
  const r = await stageFile(new TextEncoder().encode('# Notes\n'), 'notes.md', dir)
  expect(r.size).toBe(8)
  expect(r.path.startsWith(dir)).toBe(true)
  expect(originalName(r.path)).toBe('notes.md')
  expect(await readFile(r.path, 'utf8')).toBe('# Notes\n')
})

it('refuses an empty file and strips path parts from the name', async () => {
  await expect(stageFile(new Uint8Array(), 'x.md', join(tmpdir(), 'stage-x'))).rejects.toThrow('⟦common.emptyFile⟧{}')
  expect(safeName('../../etc/passwd')).toBe('passwd')
  expect(safeName('')).toBe('attachment')
})

it('builds a typed data URL for the gateway', () => {
  expect(dataUrl(new TextEncoder().encode('hi'), 'a.md')).toBe('data:text/markdown;base64,aGk=')
})
