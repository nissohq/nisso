// @vitest-environment node
// The nisse acceptance kit (scripts/engine/nisse-acceptance.sh): syntax and the items the plan asks for. The kit itself runs only on the test macOS user (the owner runs it by hand).
import { describe, it, expect } from 'vitest'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const DIR = dirname(fileURLToPath(import.meta.url))
const KIT = join(DIR, 'nisse-acceptance.sh')
const kit = fs.readFileSync(KIT, 'utf8')

describe('acceptance kit', () => {
  it('the script parses (bash -n)', () => {
    execFileSync('/bin/bash', ['-n', KIT])
  })

  it('acceptance kit lists R40-R47', () => {
    for (const id of ['R40', 'R41', 'R42', 'R43', 'R44', 'R45', 'R46', 'R47']) expect(kit, id).toMatch(new RegExp(`\\b${id}\\b`))
    // R41/R43 need a model and say so instead of passing silently.
    expect(kit).toMatch(/skip R41 .*--chat-config not given/)
    expect(kit).toMatch(/skip R43 .*needs an LLM/)
  })

  it('the measurement kit covers every mode and metric, and names the SKIPPED ones', () => {
    const report = fs.readFileSync(join(DIR, 'memory_measure_report.py'), 'utf8')
    for (const mode of ['off', 'nisso-none', 'nisso-local', 'hindsight']) expect(report + kit, mode).toContain(mode)
    for (const col of ['download', 'disk', 'idle RSS', 'active RSS', 'start → ready', 'save p50/p95', 'search p50/p95', 'recall@5 held-out', 'pg0']) {
      expect(report, col).toContain(col)
    }
    expect(report).toMatch(/auto-retain .*SKIPPED/)
    expect(kit).toContain('--measure')
  })

  it('still refuses anyone but nisse, and the helpers never get a relative home', () => {
    expect(kit).toContain(`[ "$(id -un)" = "nisse" ] || { echo "refusing`)
    const helper = fs.readFileSync(join(DIR, 'memory_measure.py'), 'utf8')
    expect(helper).toContain('--home must be absolute')
    // The helper runs with every proxy dead and HOME set to an engine-side dir.
    expect(kit).toMatch(/pyrun\(\) \{ local h="\$1"; shift; mkdir -p "\$h"; env -i HOME="\$h"/)
  })

  it("I2/R47: nisse's own gateway heartbeat, cron and state files (and their dirs' mtimes) do not count; anything else does", () => {
    const fn = kit.slice(kit.indexOf('# --- snapshot filter (begin) ---'), kit.indexOf('# --- snapshot filter (end) ---'))
    const run = (input, f = 'snap_filter_files') => execFileSync('/bin/bash', ['-c', `${fn}\n${f}`], { input }).toString()
    const before = ['.hermes 1664 100 40700', '.hermes/cron 256 100 40700', '.hermes/cron/ticker_heartbeat 23 100 100600', '.hermes/gateway_state.json 584 100 100644', '.hermes/profiles/nim/state/gateway.heartbeat 181 100 100644', '.hermes/state.db 9 100 100644', '.hermes/My File 3 100 100644', ''].join('\n')
    const after = before
      .split('\n')
      .map((l) => (/^\.hermes( |\/cron |\/cron\/ticker|\/gateway_state|\/profiles\/nim\/state\/)/.test(l) ? l.replace(' 100 ', ' 200 ') : l))
      .join('\n')
    expect(after).not.toBe(before)
    // Only the gateway-owned files and dir mtimes moved: identical after filtering.
    expect(run(after)).toBe(run(before))
    expect(run(before)).not.toContain('ticker_heartbeat')
    expect(run(before)).toContain('.hermes/My File 3 100 100644')
    // A real change (a file's mtime, a new file) still shows.
    const touched = before.replace('.hermes/state.db 9 100', '.hermes/state.db 9 300')
    expect(run(touched)).not.toBe(run(before))
    expect(run(`${before}.hermes/new.txt 1 100 100644\n`)).toContain('new.txt')
    const sha = `${'a'.repeat(64)}  .hermes/gateway_state.json\n${'b'.repeat(64)}  .hermes/state.db\n`
    expect(run(sha, 'snap_filter_sha')).toBe(`${'b'.repeat(64)}  .hermes/state.db\n`)
  })

  it('R46: the memory-local dir is the parent of pack.json local.site, not the pack root', () => {
    const fn = kit.slice(kit.indexOf('local_dir_of() {'), kit.indexOf('\n}\n', kit.indexOf('local_dir_of() {')) + 3)
    const pack = fs.mkdtempSync(join(os.tmpdir(), 'ml-'))
    fs.mkdirSync(join(pack, 'local', 'site'), { recursive: true })
    fs.writeFileSync(join(pack, 'pack.json'), JSON.stringify({ kind: 'memory-local', local: { site: 'local/site', model: 'local/model' } }))
    const out = execFileSync('/bin/bash', ['-c', `${fn}\nlocal_dir_of "$1"`, 'x', pack]).toString().trim()
    expect(out).toBe(join(pack, 'local'))
    fs.writeFileSync(join(pack, 'pack.json'), JSON.stringify({ local: { site: '../x/site' } }))
    expect(() => execFileSync('/bin/bash', ['-c', `${fn}\nlocal_dir_of "$1"`, 'x', pack])).toThrow()
    fs.rmSync(pack, { recursive: true, force: true })
  })

  it("--measure needs the kit's own copy of the eval set (the pack ships without it)", () => {
    expect(kit).toContain('nisso_memory_eval/run.py')
    expect(fs.readFileSync(join(DIR, 'memory_measure.py'), 'utf8')).toContain('nisso_memory_eval')
  })
})
