import { describe, it, expect } from 'vitest'
import { templateById } from '../../../shared/bot-templates'
import { applyTemplate, followName, withOwner, idLine, initialDraft, modelRows, nameCheck, nameError, railSubs, scheduleExpr, toInput, whenShort } from './draft'

describe('wizard draft', () => {
  it('starts from the PPC template like the mockup', () => {
    const d = initialDraft()
    expect(d.templateId).toBe('ppc')
    expect(d.toolsets).toEqual({ web: true, browser: true, file: true, code_execution: true, terminal: false })
    expect(d.mcp).toEqual({ clarity: true, gmail: true })
    expect(d.keepSkills).toEqual(templateById('ppc').keepSkills)
    expect(whenShort(d)).toBe('Monday · 8:00 AM')
    expect(scheduleExpr(d)).toBe('0 8 * * 1')
    expect(d.model).toBe('inherit') // Anna: like the main bot is pre-selected, the suggestion is only an option
    // Role, blurb and routine name are UI copy (hu); the SOUL and routine prompt are bot-facing (English).
    expect(d.role).toBe('Google Ads and Meta campaigns')
    expect(d.blurb).toBe('Reviews the campaigns every week and writes up where the money is leaking.')
    expect(d.routineName).toBe('Weekly campaign report')
    expect(d.routinePrompt).toBe("Review last week's Google Ads and Meta campaigns: spend, conversions, CPA, ROAS compared with the week before. Mark where the money is leaking, and give at most 3 suggestions. Do not change anything.")
    expect(applyTemplate(null, 'tpl', 'ppc', 'Alex').soul).toContain('Alex')
  })

  it('name: taken → the mockup text, engine name reserved, empty is no error', () => {
    const d = { ...initialDraft(), name: 'Vesper' }
    const c = nameCheck(d, ['default', 'vesper'])
    expect(nameError(c, d.name)).toBe('There is already a bot named Vesper. Pick another name, or open the page of Vesper ›')
    expect(nameError(nameCheck({ ...d, name: '' }, []), '')).toBe('')
    expect(nameError(nameCheck({ ...d, name: 'Hermes' }, []), 'Hermes')).toBe('This name is reserved, pick another one.')
    expect(idLine('piper')).toBe('Id: piper')
  })

  it('rail subtitles follow the choices', () => {
    const d = { ...initialDraft(), name: 'Piper' }
    expect(railSubs(d, { modelLabel: 'claude-opus-5-5', allSkills: 69 })).toEqual([
      'Piper · PPC analyst', 'SOUL.md · from template', 'claude-opus-5-5', `5 tools · ${templateById('ppc').keepSkills.length} skills · 2 MCP`, 'Telegram', 'Weekly campaign report', ''
    ])
    const skipped = { ...d, skipChannel: true, skipRoutine: true }
    const s = railSubs(skipped, { modelLabel: 'x', allSkills: 69 })
    expect(s[4]).toBe('Skipped')
    expect(s[5]).toBe('Skipped')
    expect(railSubs({ ...d, name: '' }, { modelLabel: 'x', allSkills: 1 })[0]).toBe('Name needed')
  })

  it('empty template: the engine personality, no routine, every skill kept', () => {
    const d = applyTemplate({ ...initialDraft(), name: 'Nim' }, 'blank', 'empty')
    expect(d.name).toBe('Nim')
    expect(d.soul).toBeNull()
    expect(d.skipRoutine).toBe(true)
    expect(d.keepSkills).toBeNull()
    const i = toInput(d, 'nim', null, null)
    expect(i.source).toEqual({ kind: 'empty' })
    expect(i.keepSkills).toBeNull()
    expect(i.routine).toBeNull()
  })

  it('toInput: telegram only with a valid token; skipped steps are null', () => {
    const d = { ...initialDraft(), name: 'Piper', token: '7718203344:AAGabcdefghijklmnopqrstuvwxyz0123Qw', allowedUsers: '482113907', deliver: 'telegram' as const }
    const i = toInput(d, 'piper', { provider: 'anthropic', model: 'claude-sonnet-5-5' }, null)
    expect(i.telegram).toEqual({ token: d.token, allowedUsers: '482113907' })
    expect(i.routine).toEqual({ name: 'Weekly campaign report', schedule: '0 8 * * 1', label: 'Monday · 8:00 AM', prompt: expect.stringContaining('Do not change') })
    expect(i.routineDeliver).toBe('telegram')
    expect(i.source).toEqual({ kind: 'template', templateId: 'ppc' })
    expect(i.appMcp).toBe(true)
    expect(toInput({ ...d, token: 'rossz' }, 'piper', null, null).telegram).toBeNull()
    expect(toInput({ ...d, skipChannel: true }, 'piper', null, null).telegram).toBeNull()
    expect(toInput({ ...d, skipChannel: true }, 'piper', null, null).routineDeliver).toBe('local')
    expect(toInput({ ...d, deliver: 'auto' }, 'piper', null, null).routineDeliver).toBe('telegram')
    expect(toInput({ ...d, deliver: 'local' }, 'piper', null, null).routineDeliver).toBe('local')
    expect(toInput({ ...d, skipRoutine: true }, 'piper', null, null).routine).toBeNull()
    expect(toInput({ ...d, start: 'clone', cloneFrom: 'vesper' }, 'piper', null, null).source).toEqual({ kind: 'clone', from: 'vesper' })
  })

  it('model rows: like the main bot first, the suggestion marked, a cheap one, other', () => {
    const models = [
      { provider: 'anthropic', model: 'claude-opus-5-5' },
      { provider: 'anthropic', model: 'claude-opus-5-5-max' },
      { provider: 'anthropic', model: 'claude-sonnet-5-5' },
      { provider: 'anthropic', model: 'claude-haiku-4-5' }
    ]
    const rows = modelRows({ provider: 'anthropic', model: 'claude-opus-5-5' }, { provider: 'anthropic', model: 'claude-sonnet-5' }, models, () => 'Anthropic')
    expect(rows.map((r) => [r.key, r.label, r.meta])).toEqual([
      ['inherit', 'Same as the main assistant', '~ $14 / week'],
      ['suggested', 'claude-sonnet-5-5', '~ $4 / week'],
      ['cheap', 'claude-haiku-4-5', '~ $1 / week'],
      ['other', 'Another provider…', '']
    ])
    expect(rows[1].suggested).toBe(true)
  })

  it('schedules: weekdays, monthly, custom', () => {
    const d = initialDraft()
    expect(scheduleExpr({ ...d, every: 'weekdays', time: '07:30' })).toBe('30 7 * * 1-5')
    expect(scheduleExpr({ ...d, every: 'monthly', monthDay: 2, time: '09:00' })).toBe('0 9 2 * *')
    expect(scheduleExpr({ ...d, every: 'custom', customCron: '*/15 * * * *' })).toBe('*/15 * * * *')
  })
})

describe('followName', () => {
  it('an untouched template SOUL follows the name, an edited one does not', () => {
    const d = { ...initialDraft(), name: 'Piper' }
    expect(followName(d, { name: 'Piper' }).soul).toMatch(/^# Piper – PPC analyst/)
    expect(followName(d, { name: 'Piper' }, 'Alex').soul).toContain("Alex's ad analyst")
    expect(followName({ ...d, soulEdited: true, soul: 'mine' }, { name: 'Piper' }).soul).toBe('mine')
  })

  it('the writer blurb names the owner (hu byte-identical); an untouched one picks up a late owner name, an edited one does not', () => {
    expect(applyTemplate(null, 'tpl', 'writer', 'Anna').blurb).toBe("Writes from outline to finished text, in Anna's voice.")
    const early = applyTemplate(null, 'tpl', 'writer')
    // Before the name loads: the generic wording, never an empty name.
    expect(early.blurb).toBe('Writes from outline to finished text, in your voice.')
    expect(withOwner(early, 'Anna').blurb).toBe("Writes from outline to finished text, in Anna's voice.")
    expect(withOwner({ ...early, blurb: 'Own' }, 'Anna').blurb).toBe('Own')
  })
})
