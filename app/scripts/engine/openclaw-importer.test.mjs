// @vitest-environment node
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const here = dirname(fileURLToPath(import.meta.url))
const vendor = join(here, '..', '..', 'engine', 'importer', 'vendor')
const lock = JSON.parse(fs.readFileSync(join(here, 'openclaw-importer.lock.json'), 'utf8'))
const sha256 = (name) => createHash('sha256').update(fs.readFileSync(join(vendor, name))).digest('hex')

describe('the vendored OpenClaw importer', () => {
  it('is the pinned file, unchanged', () => {
    expect(lock.commit).toMatch(/^[0-9a-f]{40}$/)
    expect(sha256(lock.path.split('/').at(-1))).toBe(lock.sha256)
  })

  it('comes with its licence and nothing else', () => {
    expect(lock.license.spdx).toBe('MIT')
    expect(sha256(lock.license.path)).toBe(lock.license.sha256)
    expect(fs.readdirSync(vendor).filter((n) => n !== '__pycache__').sort()).toEqual(['LICENSE', 'openclaw_to_hermes.py'])
  })
})
