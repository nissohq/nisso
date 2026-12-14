// @vitest-environment node
import fs from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { clearJournal, fileJournal, readJournal } from './journal-file'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

describe('the move journal file (I10)', () => {
  it('is saved under homebase/ owner-only, read back, and cleared', () => {
    const ud = fs.mkdtempSync(join(os.tmpdir(), 'journal-'))
    dirs.push(ud)
    expect(readJournal(ud)).toBeNull()
    const j = fileJournal(ud, { to: 'vps-1', localRole: 'source' })
    const journal = { stamp: '1', step: 'switch' as const, paused: true, restoreStarted: true, remoteDir: '/x/move-1', sourceWrote: true, next: null, sourceId: 'mac' }
    j.save(journal)
    expect(fs.statSync(join(ud, 'homebase', 'move.json')).mode & 0o777).toBe(0o600)
    expect(readJournal(ud)).toEqual({ to: 'vps-1', localRole: 'source', journal })
    j.clear()
    expect(readJournal(ud)).toBeNull()
    fs.writeFileSync(join(ud, 'homebase', 'move.json'), '{"to":1}')
    expect(readJournal(ud)).toBeNull()
    clearJournal(ud)
    expect(fs.existsSync(join(ud, 'homebase', 'move.json'))).toBe(false)
  })
})
