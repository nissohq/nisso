import { COVER_NAMES, coverCss, coverName, isCoverImage } from './format'

test('documents written by 0.4.0 keep their cover: its Hungarian names read as the current ones', () => {
  const old = { kek: 'blue', zold: 'green', rozsa: 'rose', ejjel: 'night', arany: 'gold', lila: 'lilac' }
  expect(Object.values(old)).toEqual(COVER_NAMES)
  for (const [was, is] of Object.entries(old)) {
    expect(coverName(was)).toBe(is)
    expect(coverCss(was)).toBe(coverCss(is))
    expect(coverCss(was)).toMatch(/^linear-gradient/)
    expect(isCoverImage(was)).toBe(false)
  }
})

test('anything else is left as it is', () => {
  for (const c of ['blue', 'img/cover.png', 'constructor', '__proto__', '']) expect(coverName(c)).toBe(c)
  expect(coverName(undefined)).toBeUndefined()
  expect(coverCss('img/cover.png')).toBeNull()
  expect(isCoverImage('img/cover.png')).toBe(true)
})

test('every cover a phone can pick has a gradient here', async () => {
  const { DOC_COVERS } = await import('../../shared/docs')
  const { coverCss } = await import('./format')
  for (const c of DOC_COVERS) expect(coverCss(c)).toBeTruthy()
})
