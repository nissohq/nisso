import { loadSections, rememberSection, sectionFor } from './botSection'

beforeEach(() => localStorage.clear())

test('migrates the old tab memory once and drops the old key', () => {
  localStorage.setItem('nisso.botTab', JSON.stringify({ nim: 'chat', mira: 'runs', abby: 'usage', basil: 'settings', x: 'weird' }))
  expect(loadSections()).toEqual({ nim: 'conversations', mira: 'runs', abby: 'usage', basil: 'personality' })
  expect(localStorage.getItem('nisso.botTab')).toBeNull()
  expect(loadSections().nim).toBe('conversations')
})

test('sectionFor: asked, remembered, overview', () => {
  expect(sectionFor('nim', undefined)).toBe('overview')
  rememberSection('nim', 'mcp')
  expect(sectionFor('nim', undefined)).toBe('mcp')
  expect(sectionFor('nim', 'keys')).toBe('keys')
})

test('ignores unknown stored sections', () => {
  localStorage.setItem('nisso.botSection', JSON.stringify({ nim: 'nope', mira: 'cron' }))
  expect(loadSections()).toEqual({ mira: 'cron' })
})
