// @vitest-environment node
import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import YAML from 'yaml'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const DIR = join(ROOT, '.github', 'workflows')
const files = fs.readdirSync(DIR).filter((f) => /\.ya?ml$/.test(f))
const read = (f) => fs.readFileSync(join(DIR, f), 'utf8')
const steps = (w) => Object.values(w.jobs).flatMap((j) => j.steps)
const ci = () => YAML.parse(read('ci.yml'))

// The repo is public: anyone can open a pull request that runs these.
describe.each(files)('%s is safe for a pull request from a fork', (f) => {
  const text = read(f)
  const w = YAML.parse(text)

  it('never runs with the base repo rights, and its token only reads', () => {
    for (const trigger of ['pull_request_target', 'workflow_run', 'issue_comment']) expect(Object.keys(w.on)).not.toContain(trigger)
    expect(w.permissions).toEqual({ contents: 'read' })
    for (const job of Object.values(w.jobs)) expect(job.permissions).toBeUndefined()
  })

  it('uses no secret', () => {
    expect(text).not.toMatch(/\bsecrets\s*[.[]/)
    expect(text).not.toMatch(/github\.token/)
    expect(text).not.toMatch(/-----BEGIN/)
  })

  it('pins every action to a commit and every image to a digest', () => {
    for (const s of steps(w)) {
      if (s.uses) expect(s.uses).toMatch(/^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/)
      if (/docker run/.test(s.run ?? '')) expect(s.run).toMatch(/@sha256:[0-9a-f]{64}\b/)
    }
  })

  it('leaves no token behind in the checkout', () => {
    for (const s of steps(w)) if (String(s.uses).startsWith('actions/checkout@')) expect(s.with?.['persist-credentials']).toBe(false)
  })

  it('puts nothing a stranger can write into a shell line', () => {
    for (const s of steps(w)) expect(s.run ?? '').not.toMatch(/\$\{\{/)
  })
})

describe('ci workflow', () => {
  it('runs tests, typecheck, build and gitleaks over the full history', () => {
    const w = ci()
    expect(Object.keys(w.on).sort()).toEqual(['pull_request', 'push'])
    const all = steps(w).map((s) => s.run ?? '').join('\n')
    expect(all).toMatch(/pnpm -s test[\s\S]*pnpm -s typecheck[\s\S]*pnpm build/)
    const scan = Object.values(w.jobs).find((j) => j.steps.some((s) => /gitleaks/.test(s.run ?? '')))
    expect(scan.steps.find((s) => String(s.uses).startsWith('actions/checkout')).with['fetch-depth']).toBe(0)
    expect(fs.existsSync(join(ROOT, '.gitleaks.toml'))).toBe(true)
  })

  it('does not release: that is done from a Mac with pnpm release:publish', () => {
    for (const f of files) expect(read(f)).not.toMatch(/gh release|dist:release|release:publish|--publish/)
  })
})
