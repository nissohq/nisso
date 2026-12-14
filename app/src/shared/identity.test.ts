// @vitest-environment node
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { IDENTITY, LEGACY_IDENTITY, allPublishedPrefixes, allSchemes, isRenamed, parseIdentity, type Identity } from './identity'

describe('identity', () => {
  it('identity.json equals the legacy identity today (apart from the release repo, which names nothing)', () => {
    expect({ ...IDENTITY, github: null }).toEqual({ ...LEGACY_IDENTITY, github: null })
    expect(isRenamed).toBe(false)
  })

  // A renamed `name` moves userData: without the copy-only switchover (src/main/migration, plan Tasks 7-9) an existing
  // user would start in an empty folder, prefs (and onboarding status) missing, and the wizard would run again.
  it('the userData dir name stays legacy until the switchover migration exists and runs at start', () => {
    const migration =
      (existsSync(join(__dirname, '..', 'main', 'migration', 'switchover.ts')) || existsSync(join(__dirname, '..', 'main', 'migration', 'index.ts'))) &&
      // …and it runs at start, before prefs load.
      readFileSync(join(__dirname, '..', 'main', 'index.ts'), 'utf8').includes('await runMigrationAtStart(')
    expect(migration).toBe(true)
    if (!migration) {
      expect(IDENTITY.name).toBe(LEGACY_IDENTITY.name)
      expect(isRenamed).toBe(false)
    }
  })

  it('the assistant name is in the identity and the draft reads it', async () => {
    const { DEFAULT_DRAFT } = await import('./onboarding')
    expect(DEFAULT_DRAFT.assistantName).toBe(IDENTITY.assistantName)
    expect(DEFAULT_DRAFT.memory).toBe('nisso')
  })

  it('parseIdentity requires a non-empty assistantName', () => {
    expect(() => parseIdentity({ ...LEGACY_IDENTITY, assistantName: '' })).toThrow()
    const { assistantName: _a, ...rest } = LEGACY_IDENTITY
    expect(() => parseIdentity(rest)).toThrow()
  })

  it('parseIdentity rejects a bad appId, scheme or name', () => {
    expect(() => parseIdentity({ ...LEGACY_IDENTITY, name: 'Nisso' })).toThrow()
    expect(() => parseIdentity({ ...LEGACY_IDENTITY, scheme: 'a b' })).toThrow()
    expect(() => parseIdentity({ ...LEGACY_IDENTITY, appId: 'x' })).toThrow()
    expect(() => parseIdentity(null)).toThrow()
    expect(parseIdentity({ ...LEGACY_IDENTITY })).toEqual(LEGACY_IDENTITY)
  })

  it('a renamed identity keeps the old scheme and prefix', () => {
    const renamed: Identity = {
      ...LEGACY_IDENTITY,
      name: 'otherapp',
      scheme: 'otherapp',
      legacySchemes: ['old-app'],
      publishedPrefix: 'app.otherapp.desktop.published.',
      legacyPublishedPrefixes: [LEGACY_IDENTITY.publishedPrefix]
    }
    expect(allSchemes(renamed)).toEqual(['otherapp', 'old-app'])
    expect(allPublishedPrefixes(renamed)).toContain('app.otherapp.desktop.published.')
    expect(allPublishedPrefixes(renamed)).toContain(LEGACY_IDENTITY.publishedPrefix)
  })

  it('a renamed identity must keep the legacy scheme and published prefix (else every launcher breaks)', () => {
    const renamed = { ...LEGACY_IDENTITY, name: 'otherapp', productName: 'Otherapp', appId: 'app.otherapp.desktop', scheme: 'otherapp', publishedPrefix: 'app.otherapp.desktop.published.' }
    expect(() => parseIdentity({ ...renamed, legacySchemes: [], legacyPublishedPrefixes: [LEGACY_IDENTITY.publishedPrefix] })).toThrow(/legacySchemes/)
    expect(() => parseIdentity({ ...renamed, legacySchemes: [LEGACY_IDENTITY.scheme], legacyPublishedPrefixes: [] })).toThrow(/legacyPublishedPrefixes/)
    expect(parseIdentity({ ...renamed, legacySchemes: [LEGACY_IDENTITY.scheme], legacyPublishedPrefixes: [LEGACY_IDENTITY.publishedPrefix] }).name).toBe('otherapp')
  })

  it('allSchemes dedupes', () => {
    const scheme = LEGACY_IDENTITY.scheme
    expect(allSchemes({ ...LEGACY_IDENTITY, legacySchemes: [scheme, 'x-old', 'x-old'] })).toEqual([scheme, 'x-old'])
  })
})
