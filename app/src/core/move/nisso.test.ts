// @vitest-environment node
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { NissoCliMissing, type RunCli } from '../../main/memory/sink'
import { decodeError } from '../../shared/i18n/errors'
import { diskMemoryBackend, nissoDb, nissoMoveTools, nissoProfileHome } from './nisso'

function home(rows: (number | null)[]): string {
  const h = fs.mkdtempSync(join(tmpdir(), 'nisso-move-'))
  fs.mkdirSync(join(h, 'nisso_memory'))
  const db = new DatabaseSync(nissoDb(h))
  db.exec('PRAGMA journal_mode=WAL; CREATE TABLE memories(id INTEGER PRIMARY KEY, retracted_at INTEGER)')
  for (const r of rows) db.prepare('INSERT INTO memories(retracted_at) VALUES (?)').run(r)
  // Left open: the WAL still holds the rows (a live engine).
  return h
}
const missing: RunCli = async () => {
  throw new NissoCliMissing()
}

describe('nissoMoveTools fallbacks (review I1)', () => {
  it('without the CLI: a checkpointed VACUUM INTO copy and the live count through node:sqlite', async () => {
    const h = home([null, null, 5])
    const t = nissoMoveTools(missing)
    const out = join(h, 'snap', 'default.db')
    await t.snapshot(h, out)
    const copy = new DatabaseSync(out, { readOnly: true })
    expect((copy.prepare('SELECT count(*) AS n FROM memories').get() as { n: number }).n).toBe(3)
    copy.close()
    expect(fs.existsSync(`${out}-wal`)).toBe(false)
    expect(await t.count(h)).toBe(2)
  })

  it('a failing snapshot stops the move with a localized error, never silently', async () => {
    const h = fs.mkdtempSync(join(tmpdir(), 'nisso-move-'))
    const none = nissoMoveTools(missing)
    let err: unknown
    await none.snapshot(join(h, 'profiles', 'nim'), join(h, 'x.db')).catch((e) => (err = e))
    expect(decodeError(err)).toMatchObject({ code: 'homebase.nissoSnapshot', params: { profile: 'nim' } })
    const refused = nissoMoveTools(async () => ({ code: 1, stdout: '{"ok": false, "error": "no memory database under this home"}' }))
    err = undefined
    await refused.snapshot(h, join(h, 'y.db')).catch((e) => (err = e))
    expect(decodeError(err)?.code).toBe('homebase.nissoSnapshot')
  })

  it('one profile rule for the memory code: plain segments only (no dots)', () => {
    for (const bad of ['..', '.', 'a.b', 'a/b', '', 'x'.repeat(65)]) expect(() => nissoProfileHome('/h', bad), bad).toThrow()
    expect(nissoProfileHome('/h', 'nim_1-x')).toBe('/h/profiles/nim_1-x')
  })

  it('the move reads the backend from prefs.json on disk, so the swapped prefs decide', () => {
    const d = fs.mkdtempSync(join(tmpdir(), 'nisso-prefs-'))
    const f = join(d, 'prefs.json')
    const b = diskMemoryBackend(f, () => 'nisso')
    expect(b()).toBe('nisso')
    fs.writeFileSync(f, JSON.stringify({ engine: { mode: 'builtin', memory: 'hindsight' } }))
    expect(b()).toBe('hindsight')
    fs.writeFileSync(f, JSON.stringify({ engine: { memory: 'bogus' } }))
    expect(b()).toBe('nisso')
  })
})
