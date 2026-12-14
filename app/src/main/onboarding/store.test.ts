// @vitest-environment node
import { describe, it, expect, afterEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DEFAULT_DRAFT } from '../../shared/onboarding'
import { StateFile } from '../state-file'
import { OnboardingStore } from './store'

const dirs: string[] = []
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }) })
function file(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'onboarding-'))
  dirs.push(d)
  return path.join(d, 'onboarding.json')
}
const FRESH = { step: 'owner', draft: DEFAULT_DRAFT, chosenMode: null }

describe('OnboardingStore', () => {
  it('missing file starts at the first step', () => {
    expect(new OnboardingStore(new StateFile(file())).read()).toEqual(FRESH)
  })

  it('resumes at the saved step', () => {
    const f = file()
    const v = { step: 'folders' as const, draft: { ...DEFAULT_DRAFT, business: 'x' }, chosenMode: 'builtin' as const }
    new OnboardingStore(new StateFile(f)).write(v)
    expect(new OnboardingStore(new StateFile(f)).read()).toEqual(v)
  })

  it('corrupt store restarts at the first step', () => {
    const f = file()
    fs.writeFileSync(f, '{not json')
    expect(new OnboardingStore(new StateFile(f)).read()).toEqual(FRESH)
    fs.writeFileSync(f, '[1,2]')
    expect(new OnboardingStore(new StateFile(f)).read()).toEqual(FRESH)
  })

  it('a run stored on the language step of an older version resumes on the first step with its choices', () => {
    const f = file()
    fs.writeFileSync(f, JSON.stringify({ step: 'language', chosenMode: 'builtin', rerun: true, draft: { ...DEFAULT_DRAFT, business: 'x' } }))
    expect(new OnboardingStore(new StateFile(f)).read()).toEqual({ step: 'owner', chosenMode: 'builtin', rerun: true, draft: { ...DEFAULT_DRAFT, business: 'x' } })
  })

  it('a bad field gets its default, good fields are kept', () => {
    const f = file()
    fs.writeFileSync(f, JSON.stringify({ step: 'nowhere', chosenMode: 'cloud', draft: { memory: 'yes', assistantName: 'Eve', tone: 'loud', business: 7, team: ['writer', 'chef'], firstMessage: 'Hi' } }))
    expect(new OnboardingStore(new StateFile(f)).read()).toEqual({
      step: 'owner',
      chosenMode: null,
      draft: { ...DEFAULT_DRAFT, assistantName: 'Eve', firstMessage: 'Hi' }
    })
  })

  it('unknown fields are dropped on write', () => {
    const f = file()
    const store = new OnboardingStore(new StateFile(f))
    store.write({ step: 'model', chosenMode: 'builtin', draft: { ...DEFAULT_DRAFT, apiKey: 'sk-ant-secret' }, apiKey: 'sk-ant-secret' } as never)
    const raw = fs.readFileSync(f, 'utf8')
    expect(raw).not.toContain('sk-')
    expect(raw).not.toContain('apiKey')
    expect(store.read()).toEqual({ step: 'model', chosenMode: 'builtin', draft: DEFAULT_DRAFT })
  })

  it('clear removes the file', () => {
    const f = file()
    const store = new OnboardingStore(new StateFile(f))
    store.write({ step: 'owner', draft: DEFAULT_DRAFT, chosenMode: null })
    store.clear()
    expect(fs.existsSync(f)).toBe(false)
    expect(store.read()).toEqual(FRESH)
    store.clear()
  })

  it('read returns a copy of the default draft', () => {
    const store = new OnboardingStore(new StateFile(file()))
    store.read().draft.team.push('writer')
    expect(store.read().draft.team).toEqual([])
    expect(DEFAULT_DRAFT.team).toEqual([])
  })
})
