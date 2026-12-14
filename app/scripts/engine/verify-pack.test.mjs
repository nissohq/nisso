// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { execFileSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkBudget, UNPACKED_BUDGET_KB } from './verify-pack.mjs'

const here = dirname(fileURLToPath(import.meta.url))

describe('pack budget', () => {
  it('memory-local over budget refused', () => {
    expect(UNPACKED_BUDGET_KB['memory-local']).toBe(200 * 1024)
    expect(checkBudget('memory-local', 180 * 1024).ok).toBe(true)
    expect(checkBudget('memory-local', 200 * 1024).ok).toBe(true)
    const over = checkBudget('memory-local', 200 * 1024 + 1)
    expect(over.ok).toBe(false)
    expect(over.reason).toMatch(/over its 200 MB budget/)
    expect(checkBudget('memory-local', 'NaN').ok).toBe(false)
    // No budget for the others here.
    expect(checkBudget('core', 2_000_000).ok).toBe(true)
  })

  it('the CLI form build-pack.sh runs exits 1 over budget', () => {
    const run = (kb) => {
      try {
        return { code: 0, out: execFileSync(process.execPath, [join(here, 'verify-pack.mjs'), '--budget', 'memory-local', String(kb)], { encoding: 'utf8' }) }
      } catch (e) {
        return { code: e.status, out: String(e.stdout) }
      }
    }
    expect(run(150 * 1024)).toMatchObject({ code: 0 })
    const r = run(250 * 1024)
    expect(r.code).toBe(1)
    expect(r.out).toMatch(/^REFUSED memory-local unpacks to 250.0 MB/)
  })
})
