import { describe, expect, it } from 'vitest'
import {
  BOT_GROUP_ORDER,
  BOT_SECTIONS,
  BOT_SECTION_LABEL_KEYS,
  CREATE_STEP_LABEL_KEYS,
  NAME_ERROR_KEYS,
  NO_ALIAS_NAMES,
  PROFILE_ID,
  RESERVED_PROFILE_NAMES,
  SETTINGS_SECTIONS,
  botGroup,
  checkProfileName,
  profileIdFor,
  type BotLifecycle
} from './bots'
import { translateLive } from './i18n/errors'

const life = (p: Partial<BotLifecycle> = {}): BotLifecycle => ({ name: 'x', paused: false, pausedAt: null, pausedJobs: [], gatewayRunning: true, ...p })

describe('profileIdFor', () => {
  it('lowercases and strips accents', () => {
    expect(profileIdFor('Piper')).toBe('piper')
    expect(profileIdFor('Pénzügy Bot')).toBe('penzugy-bot')
    expect(profileIdFor('Árvíztűrő Tükörfúrógép')).toBe('arvizturo-tukorfurogep')
  })
  it('letters NFD does not split are transliterated, not dropped', () => {
    expect(profileIdFor('Łukasz')).toBe('lukasz')
    expect(profileIdFor('Ørsted')).toBe('orsted')
    expect(profileIdFor('Straße')).toBe('strasse')
    expect(checkProfileName('Łukasz', [])).toEqual({ ok: true, id: 'lukasz' })
  })
  it('collapses dashes and trims the edges', () => {
    expect(profileIdFor('  --A_b--  ')).toBe('a_b')
    expect(profileIdFor('a  !!  b')).toBe('a-b')
  })
  it('caps at 64 characters', () => {
    const id = profileIdFor('x'.repeat(80))
    expect(id).toHaveLength(64)
    expect(PROFILE_ID.test(id)).toBe(true)
  })
  it('does not end in a dash after the cap', () => {
    expect(profileIdFor('a'.repeat(63) + ' b')).toBe('a'.repeat(63))
  })
  it('empty when nothing usable is left', () => {
    expect(profileIdFor('  !!  ')).toBe('')
  })
})

describe('checkProfileName', () => {
  it('empty', () => expect(checkProfileName('   ', [])).toEqual({ ok: false, id: '', reason: 'empty' }))
  it('reserved names', () => {
    expect(checkProfileName('default', [])).toMatchObject({ ok: false, reason: 'reserved' })
    expect(checkProfileName('Hermes', [])).toMatchObject({ ok: false, id: 'hermes', reason: 'reserved' })
  })
  it('an existing profile is taken, matched on the id', () => {
    expect(checkProfileName('Vesper', ['default', 'vesper'])).toEqual({ ok: false, id: 'vesper', reason: 'taken' })
  })
  it('an id that does not match the engine rule is invalid', () => {
    expect(checkProfileName('-abc', [])).toEqual({ ok: false, id: 'abc', reason: 'invalid' })
    expect(checkProfileName('!!', [])).toMatchObject({ ok: false, reason: 'invalid' })
    expect(checkProfileName('_abc', [])).toMatchObject({ ok: false, id: '_abc', reason: 'invalid' })
  })
  it('a free name is ok', () => {
    expect(checkProfileName('Pénzügy Bot', ['default', 'vesper'])).toEqual({ ok: true, id: 'penzugy-bot' })
  })
  it('a subcommand name is a valid profile (only the alias is skipped)', () => {
    expect(NO_ALIAS_NAMES).toContain('chat')
    expect(checkProfileName('chat', [])).toEqual({ ok: true, id: 'chat' })
  })
  it('every reason has a message', () => {
    for (const r of ['empty', 'invalid', 'reserved', 'taken'] as const) expect(translateLive(NAME_ERROR_KEYS[r], { name: 'x' })).not.toBe(NAME_ERROR_KEYS[r])
  })
})

describe('botGroup', () => {
  it('paused wins over everything, even stuck', () => {
    expect(botGroup('stuck', life({ paused: true }))).toBe('paused')
    expect(botGroup('working', life({ paused: true, gatewayRunning: false }))).toBe('paused')
  })
  it('stuck and working come from the state', () => {
    expect(botGroup('stuck', life())).toBe('stuck')
    expect(botGroup('working', life())).toBe('working')
  })
  it('stuck and working stay so when the gateway is down', () => {
    expect(botGroup('stuck', life({ gatewayRunning: false }))).toBe('stuck')
    expect(botGroup('working', life({ gatewayRunning: false }))).toBe('working')
  })
  it('idle with the gateway down is asleep', () => {
    expect(botGroup('idle', life({ gatewayRunning: false }))).toBe('asleep')
    expect(botGroup('idle', life())).toBe('idle')
  })
  it('without lifecycle data the state alone decides', () => {
    expect(botGroup('idle', undefined)).toBe('idle')
    expect(botGroup('stuck', undefined)).toBe('stuck')
  })
})

describe('tables', () => {
  it('sections in nav order, the settings block last', () => {
    expect(BOT_SECTIONS[0]).toBe('overview')
    expect(BOT_SECTIONS).toHaveLength(12)
    expect(SETTINGS_SECTIONS[0]).toBe('personality')
    expect(SETTINGS_SECTIONS.at(-1)).toBe('memory')
    expect(BOT_SECTIONS.slice(-SETTINGS_SECTIONS.length)).toEqual(SETTINGS_SECTIONS)
    for (const s of BOT_SECTIONS) expect(translateLive(BOT_SECTION_LABEL_KEYS[s])).not.toBe(BOT_SECTION_LABEL_KEYS[s])
    expect(translateLive(BOT_SECTION_LABEL_KEYS.cron)).toBe('Scheduled jobs')
  })
  it('group order', () => expect(BOT_GROUP_ORDER).toEqual(['stuck', 'working', 'idle', 'asleep', 'paused']))
  it('reserved names match hermes_cli', () => expect([...RESERVED_PROFILE_NAMES].sort()).toEqual(['default', 'hermes', 'root', 'sudo', 'test', 'tmp']))
  it('every create step has a label', () => expect(Object.keys(CREATE_STEP_LABEL_KEYS)).toHaveLength(6))
})

describe('checkProfileName and share profiles', () => {
  it('refuses any new name that starts with share-', () => {
    expect(checkProfileName('share-anna', [])).toEqual({ ok: false, id: 'share-anna', reason: 'share' })
    expect(checkProfileName('Share Anna', [])).toMatchObject({ ok: false, reason: 'share' })
    expect(checkProfileName('share-0123456789abcdef', [])).toMatchObject({ ok: false, reason: 'share' })
    expect(NAME_ERROR_KEYS.share).toBe('bots.nameError.share')
    expect(checkProfileName('sharer', [])).toEqual({ ok: true, id: 'sharer' })
  })
})
