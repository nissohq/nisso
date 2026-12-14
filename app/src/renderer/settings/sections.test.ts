import { DEFAULT_SECTION, isSectionId, SECTIONS, sectionDef } from './sections'
import { getSettingsSection, resetSettingsSectionCache, setSettingsSection } from './sectionStore'

beforeEach(() => {
  window.localStorage.clear()
  resetSettingsSectionCache()
})

test('sections: unique ids, Hungarian intro, no Artifacts', () => {
  expect(new Set(SECTIONS.map((s) => s.id)).size).toBe(SECTIONS.length)
  expect(SECTIONS.some((s) => /artifact/i.test(s.id + s.label))).toBe(false)
  expect(sectionDef('usage').label).toBe('Usage')
  expect(isSectionId('usage')).toBe(true)
  expect(isSectionId('artifacts')).toBe(false)
  expect(sectionDef('engine').label).toBe('Engine')
  expect(sectionDef('engine').scope).toBe('mac')
  expect(sectionDef('homebase').label).toBe('Home')
  expect(sectionDef('homebase').scope).toBe('mac')
  expect(SECTIONS.findIndex((s) => s.id === 'homebase')).toBe(SECTIONS.findIndex((s) => s.id === 'engine') + 1)
  expect(sectionDef('sharing').label).toBe('Sharing')
  expect(sectionDef('sharing').scope).toBe('mac')
  expect(SECTIONS.findIndex((s) => s.id === 'sharing')).toBe(SECTIONS.findIndex((s) => s.id === 'homebase') + 1)
  expect(sectionDef('updates').label).toBe('Updates')
  expect(sectionDef('updates').scope).toBe('mac')
  expect(SECTIONS.findIndex((s) => s.id === 'updates')).toBe(SECTIONS.findIndex((s) => s.id === 'sharing') + 1)
})

test('the store defaults to General, keeps the pick and ignores unknown values', () => {
  expect(getSettingsSection()).toBe(DEFAULT_SECTION)
  setSettingsSection('vault')
  expect(getSettingsSection()).toBe('vault')
  resetSettingsSectionCache()
  expect(getSettingsSection()).toBe('vault')
  window.localStorage.setItem('nisso.settingsSection', 'nope')
  resetSettingsSectionCache()
  expect(getSettingsSection()).toBe(DEFAULT_SECTION)
})
