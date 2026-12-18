// @vitest-environment node
import { describe, it, expect, afterEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { StateFile } from '../state-file'
import { QuestionStats } from './stats'

const dirs: string[] = []
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }) })
function tmpFile(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'question-stats-'))
  dirs.push(d)
  return path.join(d, 'question-stats.json')
}
const read = (f: string) => JSON.parse(fs.readFileSync(f, 'utf8')) as Record<string, unknown>

describe('QuestionStats', () => {
  it('counts each outcome, and goes on after a restart with the same start', () => {
    const file = tmpFile()
    new QuestionStats(new StateFile(file)).count('asked')
    const { since } = read(file)
    expect(since).toBeGreaterThan(1e12)
    const again = new QuestionStats(new StateFile(file))
    for (const w of ['asked', 'answeredByBot', 'passedOn', 'timedOut', 'triaged'] as const) again.count(w)
    expect(read(file)).toEqual({ v: 1, since, asked: 2, answeredByBot: 1, passedOn: 1, timedOut: 1, triaged: 1 })
  })

  it('starts from zero where the file holds no numbers', () => {
    const file = tmpFile()
    fs.writeFileSync(file, JSON.stringify({ v: 1, since: 5, asked: 'x', timedOut: -1, triaged: 2, text: 'secret' }))
    new QuestionStats(new StateFile(file)).count('asked')
    expect(read(file)).toEqual({ v: 1, since: 5, asked: 1, answeredByBot: 0, passedOn: 0, timedOut: 0, triaged: 2 })
  })
})
