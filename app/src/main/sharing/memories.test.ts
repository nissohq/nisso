// @vitest-environment node
import fs from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { forgetMemories, guestMemories, ownersOf } from './memories'

const ID = '0123456789abcdef'
let home: string
const file = () => join(home, 'nisso_memory', 'memory.db')
const owner = () => ({ home, agentId: 'kira' })

/** As store.py makes them. */
function make(v2 = true): DatabaseSync {
  fs.mkdirSync(join(home, 'nisso_memory'))
  const db = new DatabaseSync(file())
  const author = v2 ? ', author TEXT' : ''
  db.exec(`CREATE TABLE memories (id INTEGER PRIMARY KEY, agent_id TEXT, content TEXT, created_at INTEGER, retracted_at INTEGER${author});
    CREATE TABLE daily_logs (id INTEGER PRIMARY KEY, agent_id TEXT, date TEXT, content TEXT, created_at INTEGER${author});
    CREATE TABLE daily_log_memory (daily_log_id INTEGER, memory_id INTEGER)`)
  return db
}
beforeEach(() => {
  home = fs.mkdtempSync(join(os.tmpdir(), 'memories-'))
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
})
afterEach(() => {
  vi.restoreAllMocks()
  fs.rmSync(home, { recursive: true, force: true })
})

it('gives the rows of that share only, newest first, without what was taken back', () => {
  const db = make()
  const at = (d: number) => new Date(2026, 5, d, 12).getTime() / 1000
  const memory = db.prepare('INSERT INTO memories(id, agent_id, content, created_at, retracted_at, author) VALUES (?,?,?,?,?,?)')
  const me = `share-${ID}`
  memory.run(1, 'kira', 'theirs', at(1), null, me)
  memory.run(2, 'kira', 'the owner’s', at(1), null, null)
  memory.run(3, 'kira', 'another’s', at(1), null, 'share-fedcba9876543210')
  memory.run(4, 'kira', 'taken back', at(1), at(2), me)
  memory.run(5, 'other', 'another bot’s', at(1), null, me)
  memory.run(6, 'kira', 'the copy of a log entry', at(3), null, me)
  memory.run(7, 'kira', 'the copy of one taken back', at(3), at(4), me)
  const log = db.prepare('INSERT INTO daily_logs(id, agent_id, date, content, created_at, author) VALUES (?,?,?,?,?,?)')
  log.run(1, 'kira', '2026-06-03', 'entry', at(3), me)
  log.run(2, 'kira', '2026-06-03', 'taken back', at(3), me)
  log.run(3, 'kira', '2026-06-02', 'filtered', at(2), me)
  log.run(4, 'kira', '2026-06-02', 'the owner’s', at(2), null)
  db.exec('INSERT INTO daily_log_memory VALUES (1, 6), (2, 7)')
  db.close()
  const before = fs.readFileSync(file())
  expect(guestMemories(owner(), ID)).toEqual([
    { id: 'l1', text: 'entry', date: '2026-06-03', kind: 'log' },
    { id: 'l3', text: 'filtered', date: '2026-06-02', kind: 'log' },
    { id: 'm1', text: 'theirs', date: '2026-06-01', kind: 'memory' }
  ])
  expect(fs.readFileSync(file())).toEqual(before)
})
it('finds them in whichever bot has them, as one may have another name by now', () => {
  const db = make()
  db.prepare('INSERT INTO memories(id, agent_id, content, created_at, author) VALUES (1, ?, ?, 1, ?)').run('kira', 'x', `share-${ID}`)
  db.prepare('INSERT INTO memories(id, agent_id, content, created_at, author) VALUES (2, ?, ?, 1, ?)').run('mira', 'x', 'share-fedcba9876543210')
  db.close()
  expect(ownersOf([join(home, 'none'), home], ID)).toEqual([owner()])
  expect(ownersOf([home], '00000000000000ff')).toEqual([])
  fs.writeFileSync(file(), 'x'.repeat(4096))
  expect(() => ownersOf([home], ID)).toThrow('memoryUnreadable')
})
it('no memory yet, or one from before sharing: none', () => {
  expect(guestMemories(owner(), ID)).toEqual([])
  expect(fs.readdirSync(home)).toEqual([])
  make(false).close()
  expect(guestMemories(owner(), ID)).toEqual([])
})
it('one that cannot be read is an error', () => {
  make().close()
  for (const bad of ['not a database, not a database at all', '']) {
    fs.writeFileSync(file(), bad)
    expect(() => guestMemories(owner(), ID)).toThrow('memoryUnreadable')
  }
  fs.rmSync(file())
  fs.mkdirSync(file())
  expect(() => guestMemories(owner(), ID)).toThrow('memoryUnreadable')
})
it('forgets through the plugin’s command line', async () => {
  make().close()
  const cli = vi.fn(async (_args: string[], _in: string) => ({ code: 0, stdout: 'x\n{"ok":true,"forgotten":1}\n' }))
  for (const id of ['m12', 'l3', 'all']) await forgetMemories(cli, owner(), ID, id)
  const same = ['forget', '--home', home, '--agent', 'kira', '--author', `share-${ID}`]
  expect(cli.mock.calls.map(([a]) => a)).toEqual([[...same, '--memory', '12'], [...same, '--log', '3'], [...same, '--all']])
  for (const id of ['', 'm', '12', 'm1 --all', '--all', 'x1']) await expect(forgetMemories(cli, owner(), ID, id)).rejects.toThrow('forgetFailed')
  expect(cli).toHaveBeenCalledTimes(3)
  for (const r of [{ code: 1, stdout: '{"ok":true}' }, { code: 0, stdout: '{"ok":false}' }, { code: 0, stdout: '' }]) {
    cli.mockResolvedValueOnce(r)
    await expect(forgetMemories(cli, owner(), ID, 'm1')).rejects.toThrow('forgetFailed')
  }
  cli.mockRejectedValueOnce(new Error('x'))
  await expect(forgetMemories(cli, owner(), ID, 'all')).rejects.toThrow('forgetFailed')
})
it('all of nothing is forgotten already', async () => {
  const cli = vi.fn()
  await forgetMemories(cli, owner(), ID, 'all')
  expect(cli).not.toHaveBeenCalled()
})
