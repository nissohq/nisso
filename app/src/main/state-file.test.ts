// @vitest-environment node
import fs from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { freezeStateFiles, StateFile } from './state-file'

const dirs: string[] = []
afterEach(() => {
  vi.restoreAllMocks()
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

describe('freezeStateFiles (a move\'s read-only mode)', () => {
  it('holds back writes to frozen files and dirs until thawed; other files write as usual', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const d = fs.mkdtempSync(join(os.tmpdir(), 'state-file-'))
    dirs.push(d)
    const goals = new StateFile(join(d, 'goals.json'))
    const doc = new StateFile(join(d, 'doc-history', 'a.json'))
    const other = new StateFile(join(d, 'homebase', 'home.json'))
    goals.write({ n: 1 })
    const thaw = freezeStateFiles([join(d, 'goals.json'), join(d, 'doc-history') + '/'])
    goals.write({ n: 2 })
    doc.write({ x: 1 })
    other.write({ ok: true })
    expect(goals.read(null)).toEqual({ n: 1 })
    expect(doc.exists()).toBe(false)
    expect(other.read(null)).toEqual({ ok: true })
    expect([goals, doc, other].map((f) => f.isHeldBack())).toEqual([true, true, false])
    thaw()
    expect(goals.isHeldBack()).toBe(false)
    goals.write({ n: 3 })
    expect(goals.read(null)).toEqual({ n: 3 })
  })
})
