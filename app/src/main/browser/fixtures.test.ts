// @vitest-environment node
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'

const DIR = join(__dirname, 'fixtures')

// The dev-only fixture pages are served by host name (`<host>.html`). Reserved `.example` hosts: a page that is not
// there is never fetched from a real site, and no real brand or client appears in the repo.
it('browser fixtures are neutral .example pages', () => {
  const files = readdirSync(DIR).sort()
  expect(files).toEqual(['ads-manager.example.html', 'ads.example.html', 'business.example.html', 'shop.example.html'])
  for (const f of files) {
    const html = readFileSync(join(DIR, f), 'utf8')
    expect(html).toMatch(/<a href="#|<form|<div class="row/)
    expect(html).not.toMatch(/google|facebook|\bmeta business\b|acme|budapest/i)
  }
})
