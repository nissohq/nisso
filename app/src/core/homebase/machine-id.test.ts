// @vitest-environment node
import fs from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { machineId } from './machine-id'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

describe('machineId', () => {
  it('machine id is stable', () => {
    const userData = fs.mkdtempSync(join(os.tmpdir(), 'machine-id-'))
    dirs.push(userData)
    const a = machineId(userData)
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    expect(machineId(userData)).toBe(a)
    expect(fs.readFileSync(join(userData, 'homebase', 'machine-id'), 'utf8').trim()).toBe(a)
    const other = fs.mkdtempSync(join(os.tmpdir(), 'machine-id-'))
    dirs.push(other)
    expect(machineId(other)).not.toBe(a)
  })

  it('replaces an unreadable id with a fresh one', () => {
    const userData = fs.mkdtempSync(join(os.tmpdir(), 'machine-id-'))
    dirs.push(userData)
    fs.mkdirSync(join(userData, 'homebase'))
    fs.writeFileSync(join(userData, 'homebase', 'machine-id'), 'garbage\n')
    expect(machineId(userData)).toMatch(/^[0-9a-f-]{36}$/)
  })
})
