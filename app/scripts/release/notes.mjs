#!/usr/bin/env node
// Release notes from conventional commit subjects (29). GitHub text, not app UI: English.
//
//   node scripts/release/notes.mjs <version> [<since-ref>] > notes.md
//
// feat → "New", fix → "Fixes", the rest → "Other". chore(release), docs and merge
// commits are dropped.
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const CONVENTIONAL = /^(\w+)(?:\(([^)]*)\))?(!)?:\s*(.+)$/
const SECTIONS = [
  ['feat', 'New'],
  ['fix', 'Fixes'],
  ['other', 'Other']
]

/** @param {{ subject: string; hash: string }[]} commits @param {string} version */
export function releaseNotes(commits, version) {
  /** @type {Record<string, string[]>} */
  const groups = { feat: [], fix: [], other: [] }
  for (const { subject, hash } of commits) {
    const s = subject.trim()
    if (!s || /^Merge (branch|pull request|remote-tracking branch|tag) /.test(s) || /^Merge /.test(s)) continue
    const m = CONVENTIONAL.exec(s)
    const type = m?.[1].toLowerCase()
    if (type === 'docs' || (type === 'chore' && m?.[2] === 'release')) continue
    const short = String(hash).slice(0, 7)
    if (m && (type === 'feat' || type === 'fix')) {
      groups[type].push(`- ${m[2] ? `${m[2]}: ` : ''}${m[4]}${m[3] ? ' ⚠' : ''} (${short})`)
    } else {
      groups.other.push(`- ${s} (${short})`)
    }
  }
  const body = SECTIONS.filter(([k]) => groups[k].length).map(([k, title]) => `## ${title}\n\n${groups[k].join('\n')}\n`)
  return `# ${version}\n\n${body.length ? body.join('\n') : '- Maintenance\n'}`
}

/** Subjects and hashes since `since` (exclusive), oldest first; the whole history without it. */
function gitCommits(since) {
  const range = since ? [`${since}..HEAD`] : ['HEAD']
  const out = execFileSync('git', ['log', '--reverse', '--format=%H%x09%s', ...range], { encoding: 'utf8' })
  return out
    .split('\n')
    .filter(Boolean)
    .map((l) => {
      const i = l.indexOf('\t')
      return { hash: l.slice(0, i), subject: l.slice(i + 1) }
    })
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [version, since] = process.argv.slice(2)
  if (!version) {
    console.error('usage: notes.mjs <version> [<since-ref>]')
    process.exit(2)
  }
  process.stdout.write(releaseNotes(gitCommits(since), version))
}
