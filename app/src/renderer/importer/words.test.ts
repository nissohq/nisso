import fs from 'node:fs'
import { join } from 'node:path'
import { CREATE_STEP_LABEL_KEYS } from '../../shared/bots'
import { createI18n } from '../../shared/i18n'
import { encodeError } from '../../shared/i18n/errors'
import en from '../../locales/en/importer.json'
import hu from '../../locales/hu/importer.json'
import { importErrorText, nameText, problemText, reasonText, waitingText, warningItem, warningText, type T } from './words'

const tOf = (lang: 'hu' | 'en'): T => {
  const i = createI18n(lang, { react: false })
  return (k, o) => i.t(k, o ?? {}) as string
}
const shared = fs.readFileSync(join(__dirname, '../../shared/importer.ts'), 'utf8')
/** The codes as the shared types list them, so that a new one cannot be forgotten here. */
const codesOf = (type: string): string[] => {
  const body = new RegExp(`export type ${type} =([^\\n]*(?:\\n  \\|[^\\n]*)*)`).exec(shared)![1]
  return [...body.matchAll(/'(\w+)'/g)].map((m) => m[1])
}
const leaves = (o: unknown, path = ''): [string, string][] => (typeof o === 'string' ? [[path, o]] : Object.entries(o as object).flatMap(([k, v]) => leaves(v, path ? `${path}.${k}` : k)))
/** A language may have other plural forms than the next one. */
const keysOf = (o: unknown) => [...new Set(leaves(o).map(([k]) => k.replace(/_(one|other)$/, '')))].sort()

const REASONS = codesOf('SkipReason')
const WARNINGS = [...codesOf('ItemWarningCode'), ...Object.keys(CREATE_STEP_LABEL_KEYS), ...codesOf('AgentWarningCode')]

it.each(['hu', 'en'] as const)('every reason and warning of the shared types has its own text (%s)', (lang) => {
  const t = tOf(lang)
  expect(REASONS).toHaveLength(15)
  expect(WARNINGS.length).toBeGreaterThan(25)
  const other = reasonText({ phase: 'skills', name: 'x', reason: 'nope' as never }, 'Anna', t)
  expect(other).toBeTruthy()
  for (const reason of REASONS) {
    const text = reasonText({ phase: 'skills', name: 'x', reason: reason as never }, 'Anna', t)
    expect(text, reason).toBeTruthy()
    expect(text, reason).not.toBe(other)
    expect(text, reason).not.toContain(`${reason}.`)
  }
  const unknown = warningText('nope', t)
  expect(unknown).toBeTruthy()
  for (const code of WARNINGS) {
    expect(warningText(code, t), code).toBeTruthy()
    expect(warningText(code, t), code).not.toBe(unknown)
  }
})

// The codes that only the writers and the helper know, read from their sources: a new one has to fail here, not on the screen.
const MAIN = join(__dirname, '../../main/importer')
const HELPER = join(__dirname, '../../../engine/importer')
const sourceOf = (dir: string, names: RegExp): string => fs.readdirSync(dir).filter((f) => names.test(f) && !/\.test\.ts$/.test(f)).map((f) => fs.readFileSync(join(dir, f), 'utf8')).join('\n')
const main = sourceOf(MAIN, /\.ts$/)
const helper = sourceOf(HELPER, /\.py$/)
const found = (text: string, ...res: RegExp[]): string[] => [...new Set(res.flatMap((re) => [...text.matchAll(re)].map((m) => m[1])))].sort()
/** The quoted words in what `re` finds. */
const quoted = (text: string, re: RegExp): string[] => found(found(text, re).join('\n'), /'([\w.]+)'/g)

const WAITING = found(main, /pause\(a, '(importer\.\w+)'/g, /waitingFor: '(importer\.\w+)'/g, /return '(importer\.\w+)'/g)
  .concat(quoted(main, /const waitingFor = (.*)/g), quoted(main, /new WriterStopped\((.*)/g), quoted(main, /PASSING = new Set\((.*)\)/g))
  // `refusal()` of wiring.ts returns its codes too; they are error texts.
  .filter((c) => !['importer.cancelled', 'importer.notHome', 'importer.homeUnclear'].includes(c))
const PROBLEMS = found(helper, /problems\.part\("(\w+)"\)/g, /problems\.append\("(\w+)"\)/g, /_problems, \*\(\["(\w+)"\] if/g)
const NOT_BROUGHT = found(sourceOf(HELPER, /^openclaw_source\.py$/), /(?:out|dropped)\.(?:append|insert)\((?:0, )?"(\w+)"\)/g, /^ +\*\(\["(\w+)"\] if/gm, /f"(mcp_\w+):\{/g)
const FIELDS = quoted(main, /UPDATE_FIELDS = \[(.*)\]/g).concat(found(main, /dropped\.push\('(\w+)'\)/g))
const LEFT = found(/const left = \{([\s\S]*?)\n {4}\}/.exec(main)![1], /^ +(\w+):/gm)
const CODES = found(main, /code: '(\w+)'/g, /warn\('(\w+)'/g, /warnings\.add\('(\w+)'\)/g, /attempt\('(\w+)'/g, /`(\w+):\$\{/g)

it('finds the codes in the sources', () => {
  expect([...new Set(WAITING)].sort()).toEqual(['conversationsFailed', 'diskFull', 'engineAway', 'engineMissing', 'memoriesFailed', 'memoryNotReady', 'moving'].map((c) => `importer.${c}`))
  expect(PROBLEMS).toEqual(['config', 'cron', 'env', 'hindsight', 'memories', 'nisso_memory', 'persona', 'profile', 'skills', 'soul', 'tasks', 'workspace'])
  expect(NOT_BROUGHT).toEqual(['extra_skills', 'mcp_fields', 'mcp_oauth', 'personal_skills', 'session_store', 'telegram_allowed_by_name', 'telegram_groups', 'telegram_second_bot'])
  expect(FIELDS).toEqual(expect.arrayContaining(['workdir', 'deliver', 'origin', 'context_from', 'monitor_url', 'attach_to_session']))
  expect(LEFT).toEqual(['daily_logs', 'guests', 'retracted'])
  expect(CODES).toEqual(expect.arrayContaining(['usesSourcePath', 'notPaused', 'mainToolsKept', 'toolset', 'mcpLimit', 'soul', 'partial', 'renamed', 'labelsDropped']))
})

it.each(['hu', 'en'] as const)('every code of the writers and the helper has its own text (%s)', (lang) => {
  const t = tOf(lang)
  const row = (phase: string, name: string, reason: string) => nameText({ phase: phase as never, name, reason: reason as never }, 'Anna', t)
  for (const c of WAITING) expect(waitingText(c, t), c).not.toBe(waitingText('nope', t))
  for (const c of PROBLEMS) expect(problemText(c, t), c).not.toBe(problemText('nope', t))
  for (const c of NOT_BROUGHT) {
    const name = row('agents', c.startsWith('mcp_') ? `${c}:crm` : c, 'noCounterpart')
    expect(name, c).not.toBe(problemText('nope', t))
    expect(name, c).not.toContain(c)
  }
  for (const c of LEFT) expect(row('memories', `nisso_memory.db/${c}`, 'noCounterpart'), c).not.toMatch(/nisso_memory|Hindsight/)
  for (const c of ['nisso_memory.db', 'entries.jsonl', 'memory/']) expect(row('memories', c, 'noCounterpart'), c).not.toContain(c)
  const field = (c: string) => warningItem({ phase: 'schedules', name: 'x', code: 'fieldsDropped', detail: c }, 'Anna', t)
  for (const c of FIELDS) expect(field(c), c).not.toBe(field('nope'))
  for (const c of CODES) expect(warningText(c, t), c).not.toBe(warningText('nope', t))
  for (const c of found(main, /LocalizedError\('importer\.(\w+)'/g)) expect(t(`errors.importer.${c}`), c).not.toMatch(/^errors\.|^$/)
})

it('every key in importer.json exists in both languages', () => {
  expect(keysOf(en)).toEqual(keysOf(hu))
  for (const [k, v] of [...leaves(en), ...leaves(hu)]) expect(v, k).not.toBe('')
})

it('no text in importer.json contains "Hermes" outside the source name key', () => {
  for (const file of [en, hu]) expect(leaves(file).filter(([, v]) => /hermes/i.test(v)).map(([k]) => k)).toEqual(['importer.source.hermes'])
})

it('names that are codes of ours are put in words, names of the user stay', () => {
  const t = tOf('en')
  const name = (phase: string, n: string, reason = 'noCounterpart') => nameText({ phase: phase as never, name: n, reason: reason as never }, 'Anna', t)
  expect(name('agents', 'mcp_oauth:crm')).toBe('crm: sign-in in the browser')
  expect(name('agents', 'telegram_second_bot')).toBe('the second Telegram bot')
  expect(name('agents', 'TOOLS.md')).toBe('TOOLS.md')
  expect(name('agents', 'some_new_code')).toBe('another part')
  expect(name('agents', 'Anna', 'exists')).toBe('Anna')
  expect(name('memories', 'nisso_memory.db/guests')).toBe('memories learned from guests')
  expect(name('memories', 'MEMORY.md', 'tooBig')).toBe('MEMORY.md')
  expect(name('memories', 'team', 'unreadable')).toBe('Hindsight: team')
  expect(name('schedules', 'cron.json', 'unreadable')).toBe('scheduled jobs')
  expect(name('telegram', 'TELEGRAM_REPLY_MODE')).toBe('Telegram setting: reply mode')
  // A skill or a server may have any name, also one that is a code elsewhere.
  expect(name('skills', 'env', 'exists')).toBe('env')
  expect(name('mcp', 'memories', 'exists')).toBe('memories')
  expect(problemText('config', t)).toBe('settings')
  expect(problemText('what_is_this', t)).toBe('another part')
})

it('memories that need a newer engine say what to do', () => {
  const s = { phase: 'memories', name: 'memories', reason: 'engineTooOld' } as const
  expect(reasonText(s, 'Anna', tOf('en'))).toBe('The engine has to be updated first. Restart the app once the update is down, then start the import again.')
  expect(reasonText(s, 'Anna', tOf('hu'))).toBe(hu.importer.reason.engineTooOld)
  expect(waitingText('importer.engineTooOld', tOf('en'))).toBe(waitingText('nope', tOf('en')))
})

it('an error shows its text, or a general one, never its code', () => {
  const t = tOf('en')
  expect(importErrorText(new Error(encodeError('importer.moving')), t)).toBe(t('errors.importer.moving'))
  for (const e of [new Error(encodeError('importer.newCode')), new Error('ENOENT /old/secret'), null]) expect(importErrorText(e, t)).toBe(t('errors.importer.failed'))
})
