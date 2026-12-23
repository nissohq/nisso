#!/usr/bin/env node
// Makes the public source tree: one commit of this repository, without its history and without the internal files,
// as a new git repository with a single commit. Local only: it never contacts or adds a remote; pushing is yours.
//
//   node scripts/release/export-public.mjs --commit main --out <new or empty folder> --author-email <address>
//        [--author-name "Nisso"] [--message "Nisso 0.1.0"]
//
// There is no default address, because it becomes public: use one you want to show (a GitHub noreply address works).
// It stops before the commit when the files contain an excluded path, a secret (gitleaks in Docker, without network),
// a personal e-mail address or a real home folder. The files then stay in --out to look at.
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/** Tracked here, never public. A name ending in `/` is a folder. */
export const EXCLUDED = ['CLAUDE.md', 'docs/']

/** Never public wherever they are, even if somebody starts tracking them (their tests and build do not need them). */
const FORBIDDEN = /(^|\/)(CLAUDE(\.local)?\.md|AGENTS\.md|HANDOFF\.md|\.claude|\.superpowers|superpowers|\.env(\.(?!example$)[^/]*)?|\.DS_Store|node_modules|[^/]+\.(p8|p12|pem|key|mobileprovision))(\/|$)/

/** The certificate that the app is signed with, without its key: it is in every app that ships, and the build needs it. */
const SIGNING_CERT = 'app/scripts/app-signing.cert.pem'
const ONLY_A_CERT = /^-----BEGIN CERTIFICATE-----\n[A-Za-z0-9+/=\n]+\n-----END CERTIFICATE-----\n?$/
const isSigningCert = (p, data) => p === SIGNING_CERT && ONLY_A_CERT.test(data.toString('latin1'))

/** The same image as in .github/workflows/ci.yml. */
export const GITLEAKS = 'zricethezav/gitleaks@sha256:c00b6bd0aeb3071cbcb79009cb16a60dd9e0a7c60e2be9ab65d25e6bc8abbb7f'

const EMAIL = /[A-Za-z0-9._%+-]+@((?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,})/g
/** Reserved or plainly invented domains, and the project's own. */
const EMAIL_DOMAIN_OK = /^((.+\.)?example(\.[a-z]+)?|(.+\.)?(invalid|test|localhost)|nisso\.app|users\.noreply\.github\.com|(.+\.)?tail1234\.ts\.net|x\.ts\.net|[abx]\.[a-z]+|(pelda|diff)\.hu)$/i
/** Single addresses that are not a person's: `pw@github.com` is a URL with a password in a test; `i@izs.me` is in a
 * package's public deprecation text in pnpm-lock.yaml. */
const EMAIL_OK = new Set(['pw@github.com', 'i@izs.me'])

const HOME = /(?<![\w.~@})-])\/(?:Users|home)\/([A-Za-z0-9._-]+)/g
/** Invented users in tests and examples, and folders that are nobody's home. */
const HOME_OK = new Set(['Shared', 'x', 'x.md', 'me', 'g', 'u', 'uu', 'a', 'anna', 'mock', 'nisse', 'host', 'owner', 'hermesapp', 'profiles', 'nisso_memory', '.hermes', '.config', '.cache'])

const inList = (p, list) => list.some((e) => (e.endsWith('/') ? p.startsWith(e) : p === e))
export const isExcluded = (p) => inList(p, EXCLUDED)

export function parseArgs(argv) {
  const keys = { '--commit': 'commit', '--out': 'out', '--author-name': 'authorName', '--author-email': 'authorEmail', '--message': 'message' }
  const out = { commit: null, out: null, authorName: 'Nisso', authorEmail: null, message: null }
  for (let i = 0; i < argv.length; i += 2) {
    const key = keys[argv[i]]
    if (!key) throw new Error(`unknown argument: ${argv[i]}`)
    if (!argv[i + 1]) throw new Error(`${argv[i]} needs a value`)
    out[key] = argv[i + 1]
  }
  if (!out.commit || !out.out) throw new Error('usage: export-public.mjs --commit <commit> --out <empty folder> --author-email <address> [--author-name <name>] [--message <text>]')
  if (!out.authorEmail) throw new Error('--author-email is required: it becomes public, so there is no default')
  if (!/^[^\s@<>]+@[^\s@<>]+$/.test(out.authorEmail)) throw new Error('--author-email is not an address')
  if (!out.authorName.trim() || /[<>\n]/.test(out.authorName)) throw new Error('--author-name is not a name')
  return out
}

/** What must not be public in these files, one line each: `path:line: reason`. Found addresses are shown only in part.
 * `private.emails` and `private.words` must not appear in any file, text or not. */
export function findPrivate(files, priv = { emails: [], words: [] }) {
  const out = []
  const mask = (s) => `${s.slice(0, 2)}...${s.slice(s.indexOf('@'))}`
  for (const { path: p, data } of files) {
    if (isExcluded(p) || (FORBIDDEN.test(p) && !isSigningCert(p, data))) out.push(`${p}: this path must not be exported`)
    const raw = data.toString('latin1').toLowerCase()
    for (const e of priv.emails) if (raw.includes(e.toLowerCase())) out.push(`${p}: an address that commits in this repository (${mask(e)})`)
    for (const w of priv.words) if (raw.includes(w.toLowerCase())) out.push(`${p}: the name of this computer's user or home folder`)
    if (data.includes(0)) continue
    data.toString('utf8').split('\n').forEach((line, i) => {
      for (const m of line.matchAll(EMAIL)) if (!EMAIL_DOMAIN_OK.test(m[1]) && !EMAIL_OK.has(m[0])) out.push(`${p}:${i + 1}: e-mail address ${mask(m[0])}`)
      for (const m of line.matchAll(HOME)) {
        const user = m[1].replace(/(?<=.)\.+$/, '')
        if (/\w/.test(user) && !HOME_OK.has(user)) out.push(`${p}:${i + 1}: home folder ${m[0]}`)
      }
    })
  }
  return out
}

/** Links and pictures in the public .md files that point to a file that is not there. */
export function brokenLinks(files) {
  const all = new Set()
  for (const { path: p } of files) for (let d = p; d !== '.'; d = path.posix.dirname(d)) all.add(d)
  const out = []
  for (const { path: p, data } of files) {
    if (!p.endsWith('.md') || /^app\//.test(p)) continue
    for (const m of data.toString('utf8').matchAll(/\]\(([^)\s]+)\)|(?:src|srcset)="([^"]+)"/g)) {
      const target = (m[1] ?? m[2]).split('#')[0]
      if (!target || /^[a-z]+:/i.test(target)) continue
      if (!all.has(path.posix.join(path.posix.dirname(p), target))) out.push(`${p}: link to ${target}, which is not exported`)
    }
  }
  return out
}

/** gitleaks over a folder; throws when it finds something or cannot run. */
export function scanSecrets(dir, config) {
  const run = (args) => execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  try {
    run(['image', 'inspect', GITLEAKS])
  } catch {
    throw new Error(`the secret scan needs Docker and this image: docker pull ${GITLEAKS}`)
  }
  try {
    run(['run', '--rm', '--pull', 'never', '--network', 'none', '-v', `${dir}:/repo:ro`, '-v', `${config}:/gitleaks.toml:ro`, GITLEAKS, 'dir', '/repo', '--config', '/gitleaks.toml', '--redact', '--no-banner', '--no-color', '--verbose'])
  } catch (e) {
    const text = `${e.stdout ?? ''}${e.stderr ?? ''}`
    const hits = [...text.matchAll(/^(?:RuleID|File|Line):.*$/gm)].map((m) => m[0]).join('\n')
    throw new Error(`gitleaks found something or failed:\n${hits || text}`)
  }
}

/** Nothing of this user's git set-up (hooks, signing, identity, filters) reaches the export; no transport may run. */
function gitIn(cwd, extra = {}) {
  const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_ALLOW_PROTOCOL: 'none', GIT_TERMINAL_PROMPT: '0', ...extra }
  for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY']) delete env[k]
  return (...args) => execFileSync('git', args, { cwd, env, maxBuffer: 1 << 30, stdio: ['ignore', 'pipe', 'pipe'] })
}

/** path -> `mode hash` of a commit's files. */
function treeOf(git, commit) {
  const entries = git('ls-tree', '-r', '-z', '--full-tree', commit).toString('utf8').split('\0').filter(Boolean)
  return new Map(entries.map((e) => [e.slice(e.indexOf('\t') + 1), e.slice(0, e.indexOf('\t')).replace(' blob', '')]))
}

/** @param {{ commit: string; out: string; authorName: string; authorEmail: string; message?: string | null }} o */
export function exportPublic(o, { repo, scan = scanSecrets, user = os.userInfo() }) {
  const src = gitIn(repo)
  const root = fs.realpathSync(src('rev-parse', '--show-toplevel').toString().trim())
  const commit = src('rev-parse', '--verify', '--end-of-options', `${o.commit}^{commit}`).toString().trim()

  const out = path.resolve(o.out)
  if (fs.existsSync(out) && (!fs.statSync(out).isDirectory() || fs.readdirSync(out).length)) throw new Error(`${out} is not an empty folder`)
  fs.mkdirSync(out, { recursive: true })
  const dir = fs.realpathSync(out)
  if (dir === root || dir.startsWith(`${root}${path.sep}`)) throw new Error('--out is inside this repository')

  const wanted = new Map([...treeOf(src, commit)].filter(([p]) => !isExcluded(p)))
  for (const [p, e] of wanted) if (!/^100(644|755) /.test(e)) throw new Error(`${p}: only plain files can be exported (links and submodules can point outside)`)
  for (const [p, e] of wanted) {
    const file = path.join(dir, p)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, src('cat-file', 'blob', e.split(' ')[1]), { mode: e.startsWith('100755') ? 0o755 : 0o644 })
  }

  // Everything is checked on the files as written, before there is a commit.
  const files = [...wanted.keys()].map((p) => ({ path: p, data: fs.readFileSync(path.join(dir, p)) }))
  const committers = [...new Set(src('log', '--format=%ae%n%ce', commit).toString().split('\n').filter(Boolean))]
  const problems = [
    ...findPrivate(files, {
      emails: committers.filter((e) => !/noreply/.test(e)),
      words: [user.homedir, ...(user.username.length >= 5 ? [user.username] : [])]
    }),
    ...brokenLinks(files)
  ]
  if (problems.length) throw new Error(`not exported, ${problems.length} problem(s):\n${problems.join('\n')}`)
  const config = path.join(dir, '.gitleaks.toml')
  if (!fs.existsSync(config)) throw new Error('the commit has no .gitleaks.toml')
  scan(dir, config)

  const version = JSON.parse(fs.readFileSync(path.join(dir, 'app', 'package.json'), 'utf8')).version
  const git = gitIn(dir, { GIT_AUTHOR_NAME: o.authorName, GIT_AUTHOR_EMAIL: o.authorEmail, GIT_COMMITTER_NAME: o.authorName, GIT_COMMITTER_EMAIL: o.authorEmail })
  git('init', '--quiet', '--initial-branch=main', '--template=')
  git('add', '--all', '--force', '.')
  git('commit', '--quiet', '--no-verify', '-m', o.message ?? `Nisso ${version}`)

  // The public tree is the source commit minus the excluded files, byte for byte; one commit, no remote.
  const got = treeOf(git, 'HEAD')
  const differs = [...new Set([...wanted.keys(), ...got.keys()])].filter((p) => wanted.get(p) !== got.get(p))
  if (differs.length) throw new Error(`the export differs from the source:\n${differs.join('\n')}`)
  if (git('rev-list', '--all', '--count').toString().trim() !== '1' || git('remote').toString().trim()) throw new Error('the export must have one commit and no remote')
  return { dir, source: commit, commit: git('rev-parse', 'HEAD').toString().trim(), files: got.size, version }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  try {
    const r = exportPublic(parseArgs(process.argv.slice(2)), { repo: path.dirname(fileURLToPath(import.meta.url)) })
    console.log(`Exported ${r.files} files of ${r.source.slice(0, 12)} (Nisso ${r.version}) to ${r.dir}\nOne commit, ${r.commit.slice(0, 12)}, no remote. Nothing was pushed.`)
  } catch (e) {
    console.error(e instanceof Error ? e.message : e)
    process.exit(1)
  }
}
