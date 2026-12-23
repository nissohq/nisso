import fs from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { nodeExec } from '../exec'
import { differences, memoryPg, type MemoryPg } from './pg'

// Against two real pg0 instances, never in the normal run: NISSO_TEST_PG_A holds a Hindsight database, NISSO_TEST_PG_B
// an empty one (both PG0_HOME dirs of throwaway instances, running).
const [A, B] = [process.env.NISSO_TEST_PG_A, process.env.NISSO_TEST_PG_B]

const until = async (what: string, ok: () => Promise<boolean>, ms = 60_000): Promise<void> => {
  const end = Date.now() + ms
  while (!(await ok())) {
    if (Date.now() > end) throw new Error(`not in time: ${what}`)
    await new Promise((r) => setTimeout(r, 300))
  }
}
const level = async (home: MemoryPg, copy: MemoryPg): Promise<void> => {
  const at = await home.position()
  await until('level', () => home.reached(at))
  expect(differences(await home.counts(), await copy.counts())).toEqual([])
}
// One time zone for both: the two servers may show the same moment differently.
const sum = "set timezone='UTC'; select count(*),sum(hashtextextended(to_jsonb(t)::text,0)) from memory_units t"

describe.skipIf(!A || !B)('two real databases', () => {
  it('copies while the home writes, follows, turns round and comes back', { timeout: 600_000 }, async () => {
    const exec = nodeExec()
    const a = memoryPg({ pg0Dir: A!, exec })
    const b = memoryPg({ pg0Dir: B!, exec })
    const file = join(fs.mkdtempSync(join(os.tmpdir(), 'mempg-')), 'copy.dump')
    const t0 = Date.now()
    const lap = (s: string) => console.log(`${((Date.now() - t0) / 1000).toFixed(1)} s  ${s}`)
    try {
      expect(await a.configure()).toBe(false)
      expect(await b.configure()).toBe(false)
      await b.unsubscribe()
      await a.unsubscribe()
      await a.publish()
      let writing = true
      let written = 0
      const writer = (async () => {
        while (writing) {
          await a.sql(`update memory_units set text=text||'.' where id in (select id from memory_units order by random() limit 20); insert into documents select (jsonb_populate_record(null::documents,to_jsonb(d)||jsonb_build_object('id',gen_random_uuid()::text))).* from (select * from documents limit 1) d;`)
          written++
        }
      })()
      // Awaited below; a failure before that must not be an unhandled one.
      writer.catch(() => undefined)
      await a.exportTo(file)
      lap(`exported ${(fs.statSync(file).size / 1e6).toFixed(0)} MB`)
      await b.restoreFrom(file)
      lap('restored')
      await b.subscribe(a.conn(), a.conn().port)
      writing = false
      await writer
      expect(written).toBeGreaterThan(5)
      await level(a, b)
      lap(`level after ${written} writes meanwhile`)
      expect(await b.sql(sum)).toBe(await a.sql(sum))
      expect(await b.schema()).toBe(await a.schema())

      // The copy goes away and comes back.
      await b.sql(`alter subscription nisso_memory disable`)
      await a.sql(`delete from memory_links where ctid in (select ctid from memory_links limit 3000)`)
      await until('gone', async () => (await a.link())?.active === false)
      await b.sql(`alter subscription nisso_memory enable`)
      await level(a, b)
      lap('back after an absence with 3000 deletes')

      // Both ways round.
      for (const [from, to] of [[a, b], [b, a]] as const) {
        await level(from, to)
        await to.raiseSequences(await from.sequences())
        await to.unsubscribe()
        await from.dropSlot()
        await to.publish()
        await to.makeSlot()
        await from.subscribe(to.conn(), to.conn().port)
        await to.sql(`update memory_units set text=text||'!' where id in (select id from memory_units order by random() limit 50)`)
        await level(to, from)
        expect(await to.sql(sum)).toBe(await from.sql(sum))
        lap('turned round')
      }
      await a.sql('create index nisso_test_idx on memory_units (bank_id) where bank_id = $q$x$q$')
      expect(await b.addIndexes(await a.indexes())).toBe(1)
      await a.sql('drop index nisso_test_idx')
      expect((await a.link())?.lost).toBe(false)
    } finally {
      fs.rmSync(file, { force: true })
    }
  })
})
