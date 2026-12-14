// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { releaseNotes } from './notes.mjs'

const c = (subject, hash = 'abcdef1234567') => ({ subject, hash })

describe('releaseNotes', () => {
  it('groups feat, fix and the rest, in that order, with short hashes', () => {
    const md = releaseNotes([c('fix(chat): no double send', '1111111aaaa'), c('refactor: tidy', '2222222bbbb'), c('feat(apps): launchers', '3333333cccc'), c('feat: banner', '4444444dddd')], '1.4.0')
    expect(md.startsWith('# 1.4.0\n')).toBe(true)
    const iNew = md.indexOf('## New')
    const iFix = md.indexOf('## Fixes')
    const iOther = md.indexOf('## Other')
    expect(iNew).toBeGreaterThan(0)
    expect(iFix).toBeGreaterThan(iNew)
    expect(iOther).toBeGreaterThan(iFix)
    expect(md).toContain('- apps: launchers (3333333)')
    expect(md).toContain('- banner (4444444)')
    expect(md).toContain('- chat: no double send (1111111)')
    expect(md).toContain('- refactor: tidy (2222222)')
    expect(md.indexOf('launchers')).toBeLessThan(md.indexOf('banner'))
  })

  it('drops chore(release), docs and merge commits', () => {
    const md = releaseNotes([c('chore(release): v1.4.0'), c('docs: readme'), c('docs(spec): x'), c("Merge branch 'a' into b"), c('Merge pull request #3 from x/y'), c('fix: real')], '1.4.0')
    expect(md).not.toMatch(/release\): v1|readme|spec|Merge/)
    expect(md).toContain('- real')
    expect(md).not.toContain('## New')
    expect(md).not.toContain('## Other')
  })

  it('an empty range still says so', () => {
    expect(releaseNotes([], '1.4.1')).toBe('# 1.4.1\n\n- Maintenance\n')
  })

  it('breaking marks are kept', () => {
    expect(releaseNotes([c('feat(api)!: new shape', '9999999')], '2.0.0')).toContain('- api: new shape ⚠ (9999999)')
  })
})
