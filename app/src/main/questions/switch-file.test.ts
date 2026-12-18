// @vitest-environment node
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { KANBAN_FILE, QUESTIONS_FILE, writeKanbanSwitch, writeQuestionSwitch } from './switch-file'

const dirs: string[] = []
const home = (): string => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'questions-'))
  dirs.push(d)
  return d
}
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

describe('writeQuestionSwitch', () => {
  it('writes the switch on and off, and leaves nothing else behind', () => {
    const h = home()
    writeQuestionSwitch(h, true)
    expect(fs.readFileSync(path.join(h, QUESTIONS_FILE), 'utf8')).toBe('{"v":1,"enabled":true}')
    writeQuestionSwitch(h, false)
    expect(fs.readFileSync(path.join(h, QUESTIONS_FILE), 'utf8')).toBe('{"v":1,"enabled":false}')
    expect(fs.readdirSync(h)).toEqual([QUESTIONS_FILE])
  })
  it('writes nothing for an engine that the app does not own, or one without a home yet', () => {
    const h = home()
    expect(() => writeQuestionSwitch(null, true)).not.toThrow()
    writeQuestionSwitch(path.join(h, 'missing'), true)
    expect(fs.readdirSync(h)).toEqual([])
  })
  it('does not touch a file that is right already, and mends one that is not', () => {
    const h = home()
    const f = path.join(h, QUESTIONS_FILE)
    writeQuestionSwitch(h, true)
    const before = fs.statSync(f).ino
    writeQuestionSwitch(h, true)
    expect(fs.statSync(f).ino).toBe(before)
    fs.writeFileSync(f, 'junk')
    writeQuestionSwitch(h, true)
    expect(fs.readFileSync(f, 'utf8')).toBe('{"v":1,"enabled":true}')
  })
})

it('the kanban has a file of its own', () => {
  const h = home()
  writeKanbanSwitch(h, true)
  writeQuestionSwitch(h, false)
  expect(KANBAN_FILE).toBe('nisso-kanban.json')
  expect(fs.readFileSync(path.join(h, KANBAN_FILE), 'utf8')).toBe('{"v":1,"enabled":true}')
  expect(fs.readFileSync(path.join(h, QUESTIONS_FILE), 'utf8')).toBe('{"v":1,"enabled":false}')
})
