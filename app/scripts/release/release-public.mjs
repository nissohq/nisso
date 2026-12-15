// Puts a release's files on top of the public source repository as one commit. The public repository has its own short
// history, so this replaces the files; it stops when that would undo a change made only there.
import fs from 'node:fs'
import path from 'node:path'
import { gitAt } from './release-checks.mjs'

const tree = (git, ref) =>
  git('ls-tree', '-r', '-z', '--full-tree', ref)
    .split('\0')
    .filter(Boolean)
    .map((e) => ({ blob: e.slice(0, e.indexOf('\t')).split(' ')[2], path: e.slice(e.indexOf('\t') + 1) }))

const map = (git, ref) => new Map(tree(git, ref).map((f) => [f.path, f.blob]))
/** Public files that a release of `commit` would undo: changed or deleted in public and not the same here. Public commits
 * up to the last "Nisso x.y.z" one, or up to one that a commit here names as brought over (a `Public-commit: <hash>` line
 * at the end of its message), are known. */
export function publicOnly(internal, commit, pub) {
  const named = internal('log', '--format=%(trailers:key=Public-commit,valueonly)', commit).split('\n').map((l) => l.trim()).filter((l) => /^[0-9a-f]{40}$/.test(l))
  const rows = pub('log', '--topo-order', '--format=%H%x09%s', 'HEAD').split('\n').map((l) => l.split('\t'))
  const base = rows.find(([c, subject]) => named.includes(c) || /^Nisso \d+\.\d+\.\d+$/.test(subject))?.[0]
  if (!base) throw new Error('the public repository has no release commit')
  const [was, now, here] = [map(pub, base), map(pub, 'HEAD'), map(internal, commit)]
  return [...new Set([...was.keys(), ...now.keys()])].filter((p) => now.get(p) !== was.get(p) && now.get(p) !== here.get(p)).sort()
}

/** The name and (public) address the project commits with there. */
export function publicAuthor(pub) {
  const [name, email] = pub('log', '-1', '--author=^Nisso <', '--format=%an%x09%ae').split('\t')
  if (!email) throw new Error('the public repository has no commit by "Nisso" to take the address from')
  return { name, email }
}

/** Commits the exported files over the clone's; false when there is nothing new. Pushing is the caller's. */
export function syncPublic({ clone, exported, message, author }) {
  const git = gitAt(clone)
  git('rm', '-r', '-q', '--ignore-unmatch', '.')
  for (const name of fs.readdirSync(exported)) if (name !== '.git') fs.cpSync(path.join(exported, name), path.join(clone, name), { recursive: true })
  git('add', '--all', '--force', '.')
  if (git('write-tree') !== gitAt(exported)('rev-parse', 'HEAD^{tree}')) throw new Error('the public files differ from the export')
  if (!git('status', '--porcelain')) return false
  git('-c', `user.name=${author.name}`, '-c', `user.email=${author.email}`, '-c', 'commit.gpgsign=false', 'commit', '-q', '--no-verify', '-m', message)
  return true
}

/** Merges what came to the public main while the release was being published. */
export function keepNewer(git, author) {
  try {
    git('merge-base', '--is-ancestor', 'origin/main', 'HEAD')
  } catch {
    git('-c', `user.name=${author.name}`, '-c', `user.email=${author.email}`, '-c', 'commit.gpgsign=false', 'merge', '-q', '--no-edit', '-m', 'Merge changes made during the release', 'origin/main')
  }
}

/** CHANGELOG.md with this release under "Unreleased"; a version that is already there is left alone. */
export function addPublicChangelog(src, { owner, releases, version, date, changes }) {
  if (src.includes(`## [${version}]`)) return src
  const head = /^## \[Unreleased\]\n+(?:Nothing yet\.\n+)?/m
  const link = /^\[Unreleased\]: .*\n/m
  if (!head.test(src) || !link.test(src)) throw new Error('CHANGELOG.md: no [Unreleased] part or link')
  return src
    .replace(head, () => `## [Unreleased]\n\nNothing yet.\n\n## [${version}] - ${date}\n\n${changes.map((c) => `- ${c}\n`).join('')}\n`)
    .replace(link, (l) => `${l}[${version}]: https://github.com/${owner}/${releases}/releases/tag/v${version}\n`)
}

/** The README's download link names the version. */
export const setReadmeVersion = (src, version) => src.replace(/(Download Nisso )\d+\.\d+\.\d+/g, `$1${version}`)
