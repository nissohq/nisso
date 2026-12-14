// @vitest-environment node
import fs from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { probeHome, syncCommand } from './sync'

const dirs: string[] = []
const tmp = () => {
  const d = fs.mkdtempSync(join(os.tmpdir(), 'srv-sync-'))
  dirs.push(d)
  return d
}
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

it('probe: a fresh home holds no bots; own profiles and a main bot with a soul count (§13.1 reinstall)', () => {
  const h = tmp()
  expect(probeHome(h)).toEqual({ hasData: false, bots: 0 })
  fs.mkdirSync(join(h, 'profiles', 'finder'), { recursive: true })
  fs.mkdirSync(join(h, 'profiles', 'share-0123456789abcdef'), { recursive: true })
  expect(probeHome(h)).toEqual({ hasData: true, bots: 1 })
  fs.writeFileSync(join(h, 'SOUL.md'), 'x')
  expect(probeHome(h)).toEqual({ hasData: true, bots: 2 })
})

it('collect: only into a dir inside the data dir; the VPS set comes out as a seed dir', async () => {
  const data = tmp()
  const outside = tmp()
  const o = { dataDir: data, env: {}, stdin: async () => '', seedDeps: { snapshot: async () => undefined } }
  await expect(syncCommand(o, 'collect', [outside])).rejects.toThrow(/inside the data dir/)
  const home = join(data, 'engine', 'home')
  fs.mkdirSync(join(home, 'skills', 'a'), { recursive: true })
  fs.writeFileSync(join(home, 'SOUL.md'), 'soul')
  fs.writeFileSync(join(home, 'skills', 'a', 'SKILL.md'), 'skill')
  const into = join(data, 'engine', 'move', 'collect-1')
  fs.mkdirSync(into, { recursive: true })
  expect(await syncCommand(o, 'collect', [into])).toEqual({ bots: 1 })
  expect(fs.readFileSync(join(into, 'files', 'default', 'SOUL.md'), 'utf8')).toBe('soul')
  expect(JSON.parse(fs.readFileSync(join(into, 'seed.json'), 'utf8')).bots[0].files.map((f: { rel: string }) => f.rel)).toContain('skills/a/SKILL.md')
})
