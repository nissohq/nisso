// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { InboxItem } from '../../shared/inbox'
import { sharedFiles } from './shared-files'
import { localTree } from './tree'

const dirs: string[] = []
const tmp = (): string => {
  const d = fs.mkdtempSync(join(tmpdir(), 'nisso-shared-'))
  dirs.push(d)
  return d
}
afterEach(() => dirs.splice(0).forEach((d) => fs.rmSync(d, { recursive: true, force: true })))

function rig(limits: { file?: number; files?: number } = {}) {
  const [mac, vps, dir] = [tmp(), tmp(), tmp()]
  const tree = (machine: string, root: string) => localTree({ machine, root: () => root, cacheFile: join(dir, `${machine}.json`), trash: async (p) => fs.rmSync(p), now: () => Date.now() + 60_000, limits: { ...limits, keepFree: 0 } })
  const items: InboxItem[] = []
  const inbox = {
    items: () => items,
    upsertExternal: (i: InboxItem) => (items.push(i), true),
    resolve: (k: string) => void items.splice(items.findIndex((i) => i.key === k), 1)
  }
  let old = false
  let ready = true
  const records = vi.fn(async () => ({ records: [], removed: [] }))
  const side = { records, clear: vi.fn(), put: vi.fn(), renumber: vi.fn(), rename: vi.fn(), remove: vi.fn() }
  const s = sharedFiles({
    dir, self: 'mac', hubId: 'vps', inbox: inbox as never, docs: tree('mac', mac), ready: () => ready,
    apps: { side, tree: tree('mac-apps', tmp()) },
    client: { clockOffset: () => 0, apps: { ...side, records }, tree: () => ({ ...tree('vps', vps), list: async () => (old ? null : tree('vps', vps).list()) }) }
  })
  return { mac, vps, s, items, records, keys: () => items.map((i) => i.key), old: (v: boolean) => (old = v), ready: (v: boolean) => (ready = v) }
}

it('copies the documents, and says it when both changed one', async () => {
  const t = rig()
  fs.writeFileSync(join(t.mac, 'a.md'), 'one')
  await t.s.pass()
  expect(fs.readFileSync(join(t.vps, 'a.md'), 'utf8')).toBe('one')
  fs.writeFileSync(join(t.mac, 'a.md'), 'mac')
  fs.writeFileSync(join(t.vps, 'a.md'), 'vps!')
  await t.s.pass()
  expect(t.keys()).toEqual(['sync:fileConflict:a.md'])
  expect(fs.readdirSync(t.mac)).toHaveLength(2)
  expect(fs.readdirSync(t.vps).sort()).toEqual(fs.readdirSync(t.mac).sort())
})

it('tells of what does not travel, until it does', async () => {
  const t = rig({ file: 5 })
  fs.writeFileSync(join(t.mac, 'big.md'), 'six chars')
  await t.s.pass()
  expect(t.keys()).toEqual(['sync:filesTooBig:documents'])
  fs.rmSync(join(t.mac, 'big.md'))
  await t.s.pass()
  expect(t.keys()).toEqual([])
})

it('a folder that is suddenly empty deletes nothing, and the owner hears of it', async () => {
  const t = rig()
  for (const n of ['a', 'b', 'c']) fs.writeFileSync(join(t.mac, n), n)
  await t.s.pass()
  for (const n of ['a', 'b', 'c']) fs.rmSync(join(t.vps, n))
  await t.s.pass()
  expect(fs.readdirSync(t.mac)).toHaveLength(3)
  expect(t.keys()).toEqual(['sync:filesEmpty:documents'])
})

it('an older VPS, or a moment that does not suit: nothing happens', async () => {
  const t = rig()
  fs.writeFileSync(join(t.mac, 'a.md'), 'one')
  t.old(true)
  await t.s.pass()
  t.old(false)
  t.ready(false)
  await t.s.pass()
  expect(fs.readdirSync(t.vps)).toEqual([])
  expect(t.records).not.toHaveBeenCalled()
  expect(t.items).toEqual([])
})
