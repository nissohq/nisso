// @vitest-environment node
import fs from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

/** Product decision (2026-12-12): nothing the app says names the engine it is built on (the licence texts still do). */
const values = (o: unknown, path: string): [string, string][] =>
  typeof o === 'string' ? [[path, o]] : Object.entries(o as object).flatMap(([k, v]) => values(v, `${path}.${k}`))

describe('copy', () => {
  it.each(['hu', 'en'])('no %s text names the engine', (lang) => {
    const dir = join(__dirname, lang)
    const all = fs.readdirSync(dir).flatMap((f) => values(JSON.parse(fs.readFileSync(join(dir, f), 'utf8')), f))
    expect(all.length).toBeGreaterThan(100)
    // The one exception: the name of the assistant that the user brings things over from.
    expect(all.filter(([, v]) => /hermes|nous research/i.test(v))).toEqual([['importer.json.importer.source.hermes', 'Hermes']])
  })
})
