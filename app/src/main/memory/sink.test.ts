// @vitest-environment node
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { builtinLayout } from '../engine/paths'
import { fts5Python, nissoCli, NISSO_CLI } from './fixtures'
import { coreNissoCli, coreRunCli, NissoCliMissing } from './sink'

const dirs: string[] = []
const tmp = () => {
  const d = fs.mkdtempSync(join(tmpdir(), 'nisso-sink-'))
  dirs.push(d)
  return d
}
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

/** A core pack whose python is the system's and whose nisso_memory is this repo's. */
function pack(plugins: object): string {
  const dir = tmp()
  const python = execFileSync('python3', ['-c', 'import sys; print(sys.executable)'], { encoding: 'utf8' }).trim()
  fs.mkdirSync(join(dir, 'bin'))
  fs.writeFileSync(join(dir, 'bin', 'python3'), `#!/bin/sh\nexec '${python}' "$@"\n`, { mode: 0o755 })
  fs.symlinkSync(dirname(NISSO_CLI), join(dir, 'nisso_memory'))
  fs.writeFileSync(join(dir, 'pack.json'), JSON.stringify({
    id: 'e-core-1.0.0', kind: 'core', hermes: { version: '1.0.0', commit: 'abc', entry: 'bin/hermes', python: 'bin/python3' },
    plugins, audit: { gatewayFleetIsolated: true }, updateMechanism: 'external'
  }))
  return dir
}

describe('coreRunCli', () => {
  it('without a core that has nisso_memory: NissoCliMissing', async () => {
    const layout = builtinLayout(tmp())
    expect(coreNissoCli(layout)).toBeNull()
    await expect(coreRunCli(layout)(['stats'], '')).rejects.toBeInstanceOf(NissoCliMissing)
  })

  it.skipIf(!fts5Python())('a core that does not declare the plugin: NissoCliMissing', async () => {
    await expect(coreRunCli(builtinLayout(tmp()), 30_000, { packDir: pack({}) })(['stats'], '')).rejects.toBeInstanceOf(NissoCliMissing)
  })

  it.skipIf(!fts5Python())('end to end through the real CLI: saved once; the refusal of a duplicate is an answer (exit 1), not a crash', async () => {
    const home = tmp()
    const run = coreRunCli(builtinLayout(tmp()), 30_000, { packDir: pack({ nissoMemory: 'nisso_memory' }) })
    const save = () => run(['save', '--home', home, '--agent', 'default', '--source', 'app', '--tier', 'cold', '--keywords', 'kemence'], 'The new oven of the bakery arrives on December 3')
    const first = await save()
    expect(first.code).toBe(0)
    expect(JSON.parse(first.stdout)).toMatchObject({ ok: true })
    const again = await save()
    expect(again.code).toBe(1)
    expect(JSON.parse(again.stdout)).toMatchObject({ ok: false, error: 'duplicate' })
    expect(JSON.parse(nissoCli(home, ['stats']))).toMatchObject({ live: 1, by_source: { app: 1 }, by_tier: { cold: 1 } })
  })
})
