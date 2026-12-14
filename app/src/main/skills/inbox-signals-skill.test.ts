import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import { parseSignal, SIGNAL_FENCE } from '../../shared/signals'
import { installInboxSignalsSkill, inboxSignalsSkillMd } from './inbox-signals-skill'
import { APP_NAMES } from '../../shared/coexist'

const INBOX_SIGNALS_SKILL_MD = inboxSignalsSkillMd('Anna', 'en')

let home: string
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'nisso-skill-'))
  for (const p of ['nim', 'rowan', '.deleted']) fs.mkdirSync(path.join(home, 'profiles', p), { recursive: true })
  fs.writeFileSync(path.join(home, 'profiles', 'file.txt'), 'x')
})

describe('installInboxSignalsSkill', () => {
  it('writes SKILL.md to skills/ and every profile except .deleted', () => {
    const { written } = installInboxSignalsSkill(home)
    expect(written).toHaveLength(3)
    expect(written.some((p) => p.includes('.deleted'))).toBe(false)
    for (const p of written) expect(fs.readFileSync(p, 'utf8')).toBe(INBOX_SIGNALS_SKILL_MD)
    expect(fs.existsSync(path.join(home, `skills/${APP_NAMES.signalSkill}/SKILL.md`))).toBe(true)
    expect(fs.existsSync(path.join(home, `profiles/nim/skills/${APP_NAMES.signalSkill}/SKILL.md`))).toBe(true)
  })
  it('is idempotent', () => {
    installInboxSignalsSkill(home)
    expect(installInboxSignalsSkill(home).written).toEqual([])
  })
  it('rewrites a file whose content differs', () => {
    installInboxSignalsSkill(home)
    const f = path.join(home, `skills/${APP_NAMES.signalSkill}/SKILL.md`)
    fs.writeFileSync(f, 'old')
    expect(installInboxSignalsSkill(home).written).toEqual([f])
    expect(fs.readFileSync(f, 'utf8')).toBe(INBOX_SIGNALS_SKILL_MD)
  })
})

describe('legacy ram-var-jelzesek folders', () => {
  const legacy = (base: string, md: string) => {
    const d = path.join(base, 'skills/ram-var-jelzesek')
    fs.mkdirSync(d, { recursive: true })
    fs.writeFileSync(path.join(d, 'SKILL.md'), md)
    return d
  }
  it('removes an app-owned legacy folder (frontmatter name matches) and installs the new skill', () => {
    const a = legacy(home, '---\nname: ram-var-jelzesek\ndescription: x\n---\nold body')
    const b = legacy(path.join(home, 'profiles/nim'), '---\r\nname: ram-var-jelzesek\r\n---\r\nold')
    installInboxSignalsSkill(home)
    expect(fs.existsSync(a)).toBe(false)
    expect(fs.existsSync(b)).toBe(false)
    expect(fs.existsSync(path.join(home, `skills/${APP_NAMES.signalSkill}/SKILL.md`))).toBe(true)
  })
  it('keeps a foreign folder of the same name (other frontmatter name, or no SKILL.md)', () => {
    const a = legacy(home, '---\nname: something-else\n---\nmine')
    const b = path.join(home, 'profiles/nim/skills/ram-var-jelzesek')
    fs.mkdirSync(b, { recursive: true })
    fs.writeFileSync(path.join(b, 'notes.txt'), 'user file')
    const c = legacy(path.join(home, 'profiles/rowan'), 'no frontmatter at all')
    installInboxSignalsSkill(home)
    expect(fs.readFileSync(path.join(a, 'SKILL.md'), 'utf8')).toContain('mine')
    expect(fs.existsSync(path.join(b, 'notes.txt'))).toBe(true)
    expect(fs.existsSync(path.join(c, 'SKILL.md'))).toBe(true)
    expect(fs.existsSync(path.join(home, `skills/${APP_NAMES.signalSkill}/SKILL.md`))).toBe(true)
  })
})

describe('installInboxSignalsSkill edge cases', () => {
  it('does nothing when engineHome is missing', () => {
    const missing = path.join(home, 'nope')
    expect(installInboxSignalsSkill(missing).written).toEqual([])
    expect(fs.existsSync(missing)).toBe(false)
  })
  it('works without a profiles dir', () => {
    fs.rmSync(path.join(home, 'profiles'), { recursive: true })
    expect(installInboxSignalsSkill(home).written).toHaveLength(1)
  })
  it('creates skills/ for a profile without one and follows symlinked profiles', () => {
    const real = fs.mkdtempSync(path.join(os.tmpdir(), 'nisso-link-'))
    fs.symlinkSync(real, path.join(home, 'profiles', 'linked'))
    const { written } = installInboxSignalsSkill(home)
    expect(written).toHaveLength(4)
    expect(fs.existsSync(path.join(real, `skills/${APP_NAMES.signalSkill}/SKILL.md`))).toBe(true)
  })
  it('one failing write does not block the others', () => {
    const real = fs
    const fsx = { ...real, writeFileSync: ((f: string, d: string) => {
      if (String(f).includes('/nim/')) throw new Error('EACCES')
      return real.writeFileSync(f, d)
    }) as typeof fs.writeFileSync }
    expect(installInboxSignalsSkill(home, fsx).written).toHaveLength(2)
  })
})

describe('inboxSignalsSkillMd', () => {
  it('names the owner, the inbox page as the UI shows it and the reason language', () => {
    expect(INBOX_SIGNALS_SKILL_MD).toContain("you need Anna's decision")
    expect(INBOX_SIGNALS_SKILL_MD).toContain('# Needs you signals')
    expect(INBOX_SIGNALS_SKILL_MD).toContain('<one-sentence reason in English>')
    const hu = inboxSignalsSkillMd('Alex', 'hu')
    expect(hu).toContain("you need Alex's decision")
    expect(hu).toContain('<one-sentence reason in Hungarian>')
  })
  it(`has name ${APP_NAMES.signalSkill} frontmatter and all three type examples inside ${SIGNAL_FENCE} fences`, () => {
    expect(INBOX_SIGNALS_SKILL_MD.startsWith(`---\nname: ${APP_NAMES.signalSkill}\n`)).toBe(true)
    expect(INBOX_SIGNALS_SKILL_MD).toMatch(/description: .*2FA/)
    for (const t of ['vault-key', 'access', '2fa']) {
      expect(INBOX_SIGNALS_SKILL_MD).toMatch(new RegExp('```' + SIGNAL_FENCE + '\\n\\{[^`]*"type": "' + t + '"[^`]*\\}\\n```'))
    }
  })
  it('teaches only the new names', () => {
    for (const old of ['jelzes', 'tipus', 'miert', 'mihez', 'vault-kulcs', 'hozzaferes', 'ram-var']) expect(INBOX_SIGNALS_SKILL_MD).not.toContain(old)
  })
  it('teaches a single-quoted multi-line argument, never the double-quoted \\n form', () => {
    expect(INBOX_SIGNALS_SKILL_MD).toMatch(new RegExp("needs_input '[^'\\n]*\\n\\n```" + SIGNAL_FENCE + "\\n\\{json\\}\\n```'"))
    expect(INBOX_SIGNALS_SKILL_MD).not.toContain('"<')
    expect(INBOX_SIGNALS_SKILL_MD).not.toContain('\\n\\n')
  })
  it('the skill names the three tools (new names only) and shows the ask signal', () => {
    for (const n of ['message_owner', 'ask_owner', 'get_owner_answer']) expect(INBOX_SIGNALS_SKILL_MD).toContain(n)
    expect(INBOX_SIGNALS_SKILL_MD).not.toMatch(/_anna/)
    expect(INBOX_SIGNALS_SKILL_MD).toMatch(new RegExp('```' + SIGNAL_FENCE + '\\n\\{[^`]*"type": "ask"[^`]*\\}\\n```'))
    expect(INBOX_SIGNALS_SKILL_MD).toContain('"type": "vault-key"')
    const ex = new RegExp('```' + SIGNAL_FENCE + '\\n(\\{[^`]*"type": "ask"[^`]*\\})\\n```').exec(INBOX_SIGNALS_SKILL_MD)![1]
    const real = ex.replace('ASK_ID', 'ask_abc123')
    expect(parseSignal('Question.\n\n```' + SIGNAL_FENCE + '\n' + real + '\n```')).toMatchObject({ type: 'ask', askId: 'ask_abc123' })
  })
})
