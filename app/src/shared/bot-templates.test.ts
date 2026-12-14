import { describe, it, expect } from 'vitest'
import { parseCron } from '../renderer/cron/cronExpr'
import { BOT_TEMPLATES, KNOWN_TOOLSETS, soulFor, templateById } from './bot-templates'
import { createI18n } from './i18n'

describe('bot templates', () => {
  it('five templates with unique ids, in the wizard order', () => {
    expect(BOT_TEMPLATES.map((t) => t.id)).toEqual(['ppc', 'writer', 'research', 'fin', 'empty'])
    expect(new Set(BOT_TEMPLATES.map((t) => t.id)).size).toBe(5)
  })

  it('toolsets are real engine toolset names', () => {
    for (const t of BOT_TEMPLATES) for (const ts of t.toolsets) expect(KNOWN_TOOLSETS, `${t.id} ${ts}`).toContain(ts)
  })

  it('routines have a valid cron expression', () => {
    for (const t of BOT_TEMPLATES) if (t.routine) expect(parseCron(t.routine.schedule), t.id).not.toBeNull()
  })

  it('SOUL texts are English (bot-facing), 10–20 lines, named after the bot and the owner; the empty template has none', () => {
    for (const t of BOT_TEMPLATES) {
      if (t.id === 'empty') {
        expect(t.soul).toBeNull()
        continue
      }
      const s = soulFor(t, 'Piper', 'Alex')!
      const lines = s.split('\n').filter((l) => l.trim()).length
      expect(lines, t.id).toBeGreaterThanOrEqual(10)
      expect(lines, t.id).toBeLessThanOrEqual(20)
      expect(s).toContain('Piper')
      expect(s).not.toContain('{name}')
      expect(s).toContain('Alex')
      expect(s).not.toMatch(/[áéíóöőúüű]/i)
    }
    // Without a name yet, the owner placeholder stays for main to fill at create time.
    expect(soulFor(templateById('ppc'), 'Piper', '')).toContain('{owner}')
    expect(soulFor(templateById('empty'), 'Piper')).toBeNull()
  })

  it('three "Try it" questions each', () => {
    for (const t of BOT_TEMPLATES) expect(t.tryAskingKeys.length, t.id).toBe(3)
  })

  it('role, blurb, routine name, routine prompt and "Try it" questions are UI copy: hu keeps the old text, en is translated', () => {
    const hu = createI18n('hu', { react: false })
    const en = createI18n('en', { react: false })
    const ppc = templateById('ppc')
    expect(hu.t(ppc.roleKey!)).toBe('Google Ads és Meta kampányok')
    expect(hu.t(ppc.blurbKey!)).toBe('Hetente átnézi a kampányokat, és megírja, hol folyik el a pénz.')
    expect(hu.t(ppc.routine!.nameKey)).toBe('Heti kampányriport')
    expect(hu.t(templateById('writer').blurbKey!, { owner: 'Anna' })).toBe('Vázlattól a kész szövegig ír, Anna hangján.')
    expect(hu.t(templateById('writer').blurbNoOwnerKey!)).toBe('Vázlattól a kész szövegig ír, a te hangodon.')
    expect(hu.t(ppc.routine!.promptKey)).toBe('Nézd át az előző hét Google Ads és Meta kampányait: költés, konverzió, CPA, ROAS az előző héthez képest. Jelöld, hol folyik el a pénz, és adj max. 3 javaslatot. Ne módosíts semmit.')
    expect(hu.t(templateById('writer').routine!.promptKey)).toBe('Készíts tartalomtervet a hétre: 3 blogtéma és 5 poszt ötlet, mindegyikhez egy mondat, miért most. Ne írj még kész szöveget.')
    expect(hu.t(templateById('fin').routine!.promptKey)).toBe('Készítsd el az előző hónap pénzügyi összesítőjét: bevételek, kiadások, nyitott számlák, eltérések. Ne módosíts semmit.')
    expect(en.t(templateById('writer').blurbKey!, { owner: 'Alex' })).toBe("Writes from outline to finished text, in Alex's voice.")
    expect(hu.t(ppc.tryAskingKeys[0])).toBe('Melyik kampány költött a legtöbbet konverzió nélkül az elmúlt 14 napban?')
    expect(hu.t(templateById('empty').tryAskingKeys[2])).toBe('Segíts megírni a saját személyiségedet (SOUL.md).')
    expect(templateById('empty').roleKey).toBeNull()
    for (const t of BOT_TEMPLATES) {
      const keys = [t.roleKey, t.blurbKey, t.blurbNoOwnerKey, t.routine?.nameKey, t.routine?.promptKey, ...t.tryAskingKeys].filter((k): k is string => !!k)
      for (const k of keys) {
        expect(hu.exists(k), k).toBe(true)
        expect(en.exists(k), k).toBe(true)
        expect(en.t(k), k).not.toMatch(/[áéíóöőúüű]/i)
        expect(en.t(k), k).not.toMatch(/Hungarian/i)
      }
    }
  })
})
