// The two edits the website needs for a release (the site's repository is next to this one, see release.mjs).

const LIST = 'export const changelog: ChangelogRelease[] = [\n'

/** Adds the release on top of src/data/changelog.ts; a version that is already there is left alone. */
export function addChangelogEntry(src, { version, date, changes }) {
  if (src.includes(`version: '${version}'`)) return src
  if (src.split(LIST).length !== 2) throw new Error('changelog.ts: the list of releases is not where it was')
  const lines = changes.map((c) => `      ${JSON.stringify(c)},\n`).join('')
  // A function: `$` in a note must not be read as a replacement pattern.
  return src.replace(LIST, () => `${LIST}  {\n    version: '${version}',\n    date: '${date}',\n    changes: [\n${lines}    ],\n    sections: [],\n  },\n`)
}

/** Sets VERSION in src/config/site.ts. */
export function setSiteVersion(src, version) {
  const line = /^export const VERSION = '[^']*';$/gm
  if ((src.match(line) ?? []).length !== 1) throw new Error('site.ts: no single VERSION line')
  return src.replace(line, `export const VERSION = 'v${version}';`)
}
