import type { Artifact } from '../../artifacts/extract'
import { displayTitle, isExternal, isVisual, stamp, subOf, whereOf } from './artifactView'

const a = (p: Partial<Artifact>): Artifact => ({ key: 'k', kind: 'file', title: 'x.md', messageId: 'm', ...p })

test('an HTML block is titled by its <title>', () => {
  expect(displayTitle(a({ kind: 'html', title: 'HTML · 16 line', code: '<html><title>Campaign plan – FB</title></html>' }))).toBe('Campaign plan – FB')
  expect(displayTitle(a({ kind: 'html', title: 'HTML · 16 line', code: '<p>x</p>' }))).toBe('HTML · 16 line')
  expect(displayTitle(a({ kind: 'file', title: 'x.md' }))).toBe('x.md')
})

test('html and images are visual; public urls are external', () => {
  expect([a({ kind: 'html' }), a({ kind: 'image' }), a({ kind: 'file' }), a({ kind: 'code' })].map(isVisual)).toEqual([true, true, false, false])
  expect(isExternal(a({ kind: 'url', url: 'https://business.facebook.com/settings' }))).toBe(true)
  expect(isExternal(a({ kind: 'url', url: 'http://localhost:5173/' }))).toBe(false)
})

test('stamp words today, yesterday and older dates', () => {
  const now = new Date('2026-12-09T12:00:00')
  expect(stamp(new Date('2026-12-09T08:05:00').getTime(), now)).toBe('today 8:05 AM')
  expect(stamp(new Date('2026-12-08T20:00:00').getTime(), now)).toBe('yesterday')
  expect(stamp(undefined, now)).toBe('')
})

test('where / sub lines', () => {
  expect(whereOf(a({ path: '/Users/me/DEV/x.md' }))).toEqual({ label: 'Location', value: '~/DEV/x.md' })
  expect(whereOf(a({ kind: 'code', title: 'SQL · 18 line' }))).toEqual({ label: 'Language', value: 'SQL · 18 line' })
  expect(whereOf(a({ kind: 'url', url: 'https://a.b/c' }))).toEqual({ label: 'Address', value: 'https://a.b/c' })
  expect(subOf(a({ kind: 'file' }), 'Basil', new Date().getTime())).toMatch(/^Files · Basil · today \d+:\d\d [AP]M$/)
})
