#!/usr/bin/env node
// A whole app release in two phases, with the owner's yes between them:
//
//   pnpm release 0.1.1              prepares it: checks, version, tests, signed app, trial runs. Nothing is public.
//   pnpm release 0.1.1 --publish    publishes exactly that app, then updates main, the public source and the website.
//   pnpm release 0.1.1 --discard    throws a prepared release away.
//
//   --from <ref>          start from a pushed or local hotfix branch instead of origin/main (it is merged back to main)
//   --notes-ok            every listed change without a line in docs/releases/next.json is covered or not for users
//   --packs-ok "<why>"    pack files changed, but the pinned packs are still right (never lets a new sync protocol, or a dictation model from elsewhere, through)
//
// Run again after a failure: both phases continue where they stopped. The work happens in folders next to this repository
// (app-release-<version>, web-release-<version>), so nobody's unfinished work is touched. The website's repository is
// ../web, or NISSO_WEB. New packs are built and pinned before this, not here.
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { exportPublic, GITLEAKS } from './export-public.mjs'
import { compareVersions, FEED_ASSET, findDmg, ghArgs, signingKey } from './publish.mjs'
import { gitAt, lockAt, packReport, pinnedFiles, withoutNote } from './release-checks.mjs'
import { addPublicChangelog, keepNewer, publicAuthor, publicOnly, setReadmeVersion, syncPublic } from './release-public.mjs'
import { addChangelogEntry, setSiteVersion } from './release-site.mjs'
import { checkNotes, feedNotes, formatNotes, KINDS, notesMarkdown, notesSections, parseNotes, removeReleased } from './waiting-notes.mjs'

const NOTES = 'docs/releases/next.json'
const SITE = 'https://nisso.app'
/** Where the maintainer's signing key is when ENGINE_SIGNING_KEY does not name one. */
const KEY = path.join(os.homedir(), '.config', 'nisso', 'engine-signing-key.pem')

export function parseArgs(argv) {
  const out = { version: null, mode: 'prepare', from: null, packsOk: null, notesOk: false }
  const usage = 'usage: pnpm release <x.y.z> [--from <ref>] [--notes-ok] [--packs-ok "<why>"] | --publish | --discard'
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--publish' || a === '--discard') {
      if (out.mode !== 'prepare') throw new Error(usage)
      out.mode = a.slice(2)
    } else if (a === '--notes-ok') out.notesOk = true
    else if (a === '--from' || a === '--packs-ok') {
      const v = argv[++i]
      if (!v || v.startsWith('--')) throw new Error(`${a} needs a value`)
      out[a === '--from' ? 'from' : 'packsOk'] = v
    } else if (!out.version && /^\d+\.\d+\.\d+$/.test(a)) out.version = a
    else throw new Error(`unknown argument: ${a}\n${usage}`)
  }
  if (!out.version || compareVersions(out.version, out.version) !== 0) throw new Error(usage)
  if (out.mode !== 'prepare' && (out.from || out.packsOk || out.notesOk)) throw new Error(`--from, --notes-ok and --packs-ok belong to the preparation\n${usage}`)
  return out
}

/** Runs the steps that are not done yet, in order, and remembers each one as soon as it is done. */
export async function runSteps(steps, state, save, log = console.log) {
  for (const [name, fn] of steps) {
    if (state.done.includes(name)) continue
    log(`\n== ${name}`)
    await fn()
    state.done.push(name)
    save(state)
  }
}

const mergeOpen = (git) => fs.existsSync(git('rev-parse', '--path-format=absolute', '--git-path', 'MERGE_HEAD'))

/** Puts the release commit on main; work that came to main meanwhile stays. `wt` is the release worktree's git. */
export function landOnMain(wt, commit, version) {
  const has = (a, b) => {
    try {
      wt('merge-base', '--is-ancestor', a, b)
      return true
    } catch {
      return false
    }
  }
  if (mergeOpen(wt)) throw new Error(`release/${version} has a merge that is not committed; commit it, then run this again`)
  wt('fetch', '-q', 'origin', 'main')
  if (has(commit, 'origin/main')) return
  if (!has('origin/main', 'HEAD')) {
    try {
      wt('merge', '-q', '--no-edit', '-m', `merge: release ${version}`, 'origin/main')
    } catch (e) {
      const open = wt('diff', '--name-only', '--diff-filter=U').split('\n').filter(Boolean)
      if (open.length !== 1 || open[0] !== NOTES) {
        wt('merge', '--abort')
        throw new Error(`main and the release do not merge by themselves (${open.join(', ') || e.message}). Nothing is public yet: merge origin/main into release/${version} by hand, then run this again`)
      }
      // Both sides added notes. main's list is the one to keep: the released lines leave it at the end anyway.
      wt('checkout', '--theirs', '--', NOTES)
      wt('add', NOTES)
      wt('commit', '-q', '--no-verify', '--no-edit')
    }
  }
  wt('push', '-q', 'origin', 'HEAD:refs/heads/main')
}

/** Takes the released lines out of main's waiting notes. */
export function finishMain(wt, dir, version, notes, commit) {
  wt('fetch', '-q', 'origin', 'main')
  wt('merge-base', '--is-ancestor', commit, 'origin/main')
  // Not a merge: a commit of an earlier try whose push was refused must not stay in the way. The release is on main.
  wt('reset', '-q', '--hard', 'origin/main')
  const file = path.join(dir, NOTES)
  const now = fs.readFileSync(file, 'utf8')
  const next = formatNotes(removeReleased(parseNotes(now), notes))
  if (next !== now) {
    fs.writeFileSync(file, next)
    wt('commit', '-q', '-m', `release: ${version} is out, its notes leave the waiting list`, '--', NOTES)
  }
  wt('push', '-q', 'origin', 'HEAD:refs/heads/main')
}

/** The test files that failed in vitest's JSON report; none when the run broke in some other way. */
export function failedFiles(report, app) {
  const failed = report.testResults.filter((r) => r.status !== 'passed')
  if (report.numFailedTests === 0 || failed.some((r) => !r.assertionResults.some((t) => t.status === 'failed'))) return []
  return failed.map((r) => path.relative(app, r.name))
}

const sleep = (s) => new Promise((r) => setTimeout(r, s * 1000))
async function retry(fn, { tries = 5, wait = 5 } = {}) {
  for (let i = 1; ; i++) {
    try {
      return await fn()
    } catch (e) {
      if (i >= tries) throw e
      await sleep(wait)
    }
  }
}
const sha256 = (f) => createHash('sha256').update(fs.readFileSync(f)).digest('hex')
const today = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
const tmp = (name) => fs.mkdtempSync(path.join(os.tmpdir(), `nisso-${name}-`))

/** PATH with a Node the website accepts (its .nvmrc names the major version), for machines with an older default. */
function siteEnv(dir) {
  const major = fs.readFileSync(path.join(dir, '.nvmrc'), 'utf8').trim().replace(/^v/, '').split('.')[0]
  if (process.versions.node.split('.')[0] === major) return process.env
  const root = path.join(process.env.NVM_DIR ?? path.join(os.homedir(), '.nvm'), 'versions', 'node')
  const all = fs.existsSync(root) ? fs.readdirSync(root).filter((v) => v.startsWith(`v${major}.`)) : []
  const best = all.sort((a, b) => compareVersions(b.slice(1), a.slice(1)))[0]
  if (!best) throw new Error(`the website needs Node ${major}: nvm install ${major}`)
  return { ...process.env, PATH: `${path.join(root, best, 'bin')}:${process.env.PATH}` }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const { version } = args
  const here = gitAt(path.dirname(fileURLToPath(import.meta.url)))
  const repo = here('worktree', 'list', '--porcelain').split('\n')[0].slice('worktree '.length)
  const git = gitAt(repo)
  const dir = path.join(path.dirname(repo), `app-release-${version}`)
  const app = path.join(dir, 'app')
  const web = process.env.NISSO_WEB ?? path.join(path.dirname(repo), 'web')
  const webDir = path.join(path.dirname(repo), `web-release-${version}`)
  const branch = `release/${version}`
  const { owner, repo: releases } = JSON.parse(git('show', 'HEAD:app/src/shared/identity.json')).github
  const publicRepo = `https://github.com/${owner}/nisso.git`
  const feedUrl = `https://github.com/${owner}/${releases}/releases/latest/download/${FEED_ASSET}`

  const sh = (cmd, argv, o = {}) => execFileSync(cmd, argv, { cwd: app, stdio: 'inherit', ...o })
  const out = (cmd, argv, o = {}) => execFileSync(cmd, argv, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...o }).trim()
  const liveFeed = async () => {
    const r = await fetch(feedUrl, { cache: 'no-store' })
    if (!r.ok) throw new Error(`the update feed answers ${r.status}`)
    return r.json()
  }

  const wt = gitAt(dir)
  const stateFile = () => wt('rev-parse', '--path-format=absolute', '--git-path', 'nisso-release.json')
  const load = () => (fs.existsSync(dir) && fs.existsSync(stateFile()) ? JSON.parse(fs.readFileSync(stateFile(), 'utf8')) : null)
  const save = (s) => fs.writeFileSync(stateFile(), JSON.stringify(s, null, 2))

  const tagOf = (v) => (v && git('tag', '--list', `v${v}`) ? `v${v}` : null)
  /** The GitHub release of this version, published or draft. */
  const findRelease = () => JSON.parse(out('gh', ['api', `repos/${owner}/${releases}/releases?per_page=100`])).find((r) => r.tag_name === `v${version}` || r.name === `Nisso ${version}`)

  /** Exports the release's public files and clones the public repository; stops when a public-only change would be lost. */
  const publicFiles = async (commit, head = null) => {
    const root = tmp('public')
    const clone = path.join(root, 'clone')
    await retry(() => {
      fs.rmSync(clone, { recursive: true, force: true })
      out('git', ['clone', '-q', publicRepo, clone])
    })
    const pub = gitAt(clone)
    if (head) pub('reset', '-q', '--hard', head)
    const lost = publicOnly(git, commit, pub)
    if (lost.length) throw new Error(`the public repository has changes that this release would undo; bring them to the branch you release from in a commit that ends with "Public-commit: ${pub('rev-parse', 'HEAD')}", --discard this and prepare again: ${lost.join(', ')}`)
    const author = publicAuthor(pub)
    const exported = path.join(root, 'export')
    exportPublic({ commit, out: exported, authorName: author.name, authorEmail: author.email }, { repo })
    return { root, clone, pub, exported, author }
  }

  /** The website from its live version plus this release, built. */
  const site = async (notes) => {
    const w = gitAt(web)
    await retry(() => w('fetch', '-q', 'origin', 'main'))
    if (fs.existsSync(webDir)) w('worktree', 'remove', '--force', webDir)
    w('worktree', 'prune')
    w('worktree', 'add', '-q', '--detach', webDir, 'origin/main')
    const edit = (f, fn) => fs.writeFileSync(path.join(webDir, f), fn(fs.readFileSync(path.join(webDir, f), 'utf8')))
    edit('src/data/changelog.ts', (s) => addChangelogEntry(s, { version, date: today(), sections: notesSections(notes) }))
    edit('src/config/site.ts', (s) => setSiteVersion(s, version))
    const env = siteEnv(webDir)
    sh('npm', ['ci', '--no-audit', '--no-fund'], { cwd: webDir, env })
    sh('npm', ['run', 'build'], { cwd: webDir, env })
    if (!fs.readFileSync(path.join(webDir, 'dist/changelog.html'), 'utf8').includes(`id="v-${version}"`)) throw new Error('the built changelog does not show the release')
    return gitAt(webDir)
  }
  const dropSite = () => fs.existsSync(webDir) && gitAt(web)('worktree', 'remove', '--force', webDir)

  if (args.mode === 'discard') {
    const s = load()
    if (s?.publishing && (s.done.includes('release') || (await retry(findRelease)))) throw new Error(`${version} is already public (or a draft of it is on GitHub); finish it with --publish`)
    dropSite()
    if (fs.existsSync(dir)) git('worktree', 'remove', '--force', dir)
    if (git('branch', '--list', branch)) git('branch', '-D', branch)
    console.log(`The prepared ${version} is gone. Nothing was public.${s?.done.includes('main') ? ' Its version number is already on main; the next release raises it.' : ''}`)
    return
  }

  if (args.mode === 'prepare') {
    let state = load()
    if (state?.publishing) throw new Error(`${version} is already being published; finish it with --publish, or --discard it`)
    if (!state) {
      console.log('== checks')
      process.env.ENGINE_SIGNING_KEY ??= KEY
      signingKey()
      out('gh', ['auth', 'status'])
      if (!/^OpenSSL 3/.test(out('openssl', ['version']))) throw new Error('OpenSSL 3 must be the first openssl in PATH')
      try {
        out('docker', ['image', 'inspect', GITLEAKS])
      } catch {
        sh('docker', ['pull', GITLEAKS], { cwd: repo })
      }
      const live = await retry(liveFeed)
      if (compareVersions(version, live.version) !== 1) throw new Error(`${version} is not newer than the published ${live.version}`)
      await retry(() => git('fetch', '-q', '--tags', 'origin'))
      if (!args.from && git('rev-list', '--count', 'origin/main..main') !== '0') throw new Error('the local main has commits that are not pushed')
      // In the checkout the command runs in: HEAD means that one.
      const base = here('rev-parse', '--verify', `${args.from ?? 'origin/main'}^{commit}`)
      // A hotfix branch that starts at a release's tag still has that release's lines.
      const last = tagOf(live.version)
      const told = last ? parseNotes(git('show', `${last}:${NOTES}`)) : []
      const notes = checkNotes(removeReleased(parseNotes(git('show', `${base}:${NOTES}`)), told))
      const silent = last ? withoutNote(git, last, base, NOTES) : []
      if (silent.length && !args.notesOk) throw new Error(`changes since ${live.version} without a line of their own in ${NOTES}:\n- ${silent.join('\n- ')}\nAdd a line for each one that users can notice and no line tells yet, then run this again with --notes-ok`)
      const packs = packReport(git, base)
      const stop = args.packsOk ? packs.broken : [...packs.broken, ...packs.problems]
      if (stop.length) throw new Error(`this release needs new packs first:\n- ${stop.join('\n- ')}`)
      for (const f of pinnedFiles(lockAt(git, base))) {
        const r = await retry(() => fetch(f.url, { method: 'HEAD' }))
        if (!r.ok || Number(r.headers.get('content-length')) !== f.size) throw new Error(`a pinned file is not published as pinned (${r.status}): ${f.url}`)
      }
      const warnings = [...packs.warnings, ...packs.problems.map((p) => `accepted (${args.packsOk}): ${p}`)]
      if (!last) warnings.push(`no tag v${live.version} here: changes without a line in ${NOTES} were not looked for`)
      if (today(new Date(live.date)) === today()) warnings.push(`${live.version} was published today: a second release on one day is for hotfixes`)
      git('worktree', 'add', '-q', '-b', branch, dir, base)
      state = { version, base, from: args.from, previous: live.version, notes, warnings, done: [] }
      save(state)
    } else if (args.from || args.packsOk || args.notesOk) throw new Error(`${version} is already being prepared; --discard it to start with other options`)

    await runSteps(
      [
        ['version', () => {
          const f = path.join(app, 'package.json')
          const src = fs.readFileSync(f, 'utf8')
          fs.writeFileSync(f, src.replace(/^( {2}"version": )"[^"]*"/m, `$1"${version}"`))
          if (JSON.parse(fs.readFileSync(f, 'utf8')).version !== version) throw new Error('package.json: the version line is not where it was')
          const edit = (name, fn) => {
            const p = path.join(dir, name)
            if (fs.existsSync(p)) fs.writeFileSync(p, fn(fs.readFileSync(p, 'utf8')))
          }
          edit('CHANGELOG.md', (s) => addPublicChangelog(s, { owner, releases, version, date: today(), body: notesMarkdown(state.notes) }))
          edit('README.md', (s) => setReadmeVersion(s, version))
          if (wt('status', '--porcelain', '--untracked-files=no')) wt('commit', '-q', '-a', '-m', `release: ${version}`)
          state.commit = wt('rev-parse', 'HEAD')
        }],
        ['packages', () => sh('pnpm', ['install', '--frozen-lockfile'])],
        ['typecheck', () => sh('pnpm', ['typecheck'])],
        ['tests', () => {
          const report = path.join(tmp('tests'), 'report.json')
          try {
            sh('pnpm', ['test', '--reporter=default', '--reporter=json', `--outputFile.json=${report}`])
          } catch (e) {
            // Timing tests can fail on a busy Mac. The failed files get one more run on their own, and the summary names them.
            const files = fs.existsSync(report) ? failedFiles(JSON.parse(fs.readFileSync(report, 'utf8')), app) : []
            if (!files.length || files.length > 3) throw e
            sh('pnpm', ['test', ...files])
            state.warnings.push(`passed only when run again on their own: ${files.join(', ')}`)
          }
        }],
        ['public source (trial)', async () => {
          const p = await publicFiles(state.commit)
          const was = JSON.parse(fs.readFileSync(path.join(p.clone, 'app/engine.lock.json'), 'utf8'))
          const is = lockAt(git, state.commit)
          state.kind = JSON.stringify([was.packs, was.server, was.serverMemory]) === JSON.stringify([is.packs, is.server, is.serverMemory]) ? 'app only' : 'with new packs'
          fs.rmSync(p.root, { recursive: true, force: true })
        }],
        ['website (trial)', async () => {
          await site(state.notes)
          dropSite()
        }],
        ['app', () => {
          if (wt('rev-parse', 'HEAD') !== state.commit) throw new Error(`release/${version} moved after it was tested; --discard it and prepare again`)
          process.env.ENGINE_SIGNING_KEY ??= KEY
          const notes = path.join(tmp('notes'), 'notes.json')
          fs.writeFileSync(notes, JSON.stringify(feedNotes(state.notes)))
          sh('node', ['scripts/release/publish.mjs', '--notes', notes, '--dry-run'])
          state.dmg = findDmg(path.join(app, 'release'), version)
          state.sha256 = sha256(state.dmg)
        }]
      ],
      state,
      save
    )
    let ci = 'unknown'
    try {
      ci = out('gh', ['run', 'list', '--commit', state.base, '--json', 'status,conclusion', '--jq', '[.[] | if .conclusion == "" then .status else .conclusion end] | unique | join(", ")']) || 'no run'
    } catch {
      /* the summary says unknown */
    }
    const newer = git('rev-list', '--count', `${state.base}..origin/main`)
    console.log(
      [
        `\nNisso ${version} is prepared. NOTHING IS PUBLIC.`,
        `Kind: ${state.kind}; published now: ${state.previous}; from ${state.from ?? 'main'} ${state.base.slice(0, 7)} "${git('log', '-1', '--format=%s', state.base)}" (CI: ${ci})`,
        ...(newer !== '0' && !state.from ? [`Not in it: ${newer} newer commit(s) on main`] : []),
        'Changes (hu):',
        ...state.notes.map((l) => `  - ${KINDS[l.kind].title}: ${l.hu}`),
        ...(state.warnings.length ? ['Warnings:', ...state.warnings.map((w) => `  - ${w}`)] : []),
        `To try it: ${state.dmg}`,
        `After the owner's yes: pnpm release ${version} --publish`
      ].join('\n')
    )
    return
  }

  const state = load()
  if (!state?.done.includes('app')) throw new Error(`${version} is not prepared (or it is already published and cleaned up): run pnpm release ${version} first`)
  if (!state.done.includes('release') && sha256(state.dmg) !== state.sha256) throw new Error('the prepared DMG changed; --discard it and prepare again')
  if (!state.publishing && (wt('rev-parse', 'HEAD') !== state.commit || wt('status', '--porcelain', '--untracked-files=no'))) throw new Error(`release/${version} changed after it was prepared; --discard it and prepare again`)
  if (!state.done.includes('release')) {
    const live = (await retry(liveFeed)).version
    if (live !== state.previous && live !== version) throw new Error(`${live} came out after ${version} was prepared, so ${version} does not have what is in it. --discard it and prepare a new one`)
  }
  state.publishing = true
  save(state)

  const feedFile = path.join(app, 'release', FEED_ASSET)
  await runSteps(
    [
      ['public source (check)', async () => {
        const p = await publicFiles(state.commit)
        state.publicHead = p.pub('rev-parse', 'HEAD')
        fs.rmSync(p.root, { recursive: true, force: true })
      }],
      ['main', () => landOnMain(wt, state.commit, version)],
      ['release', async () => {
        const complete = (r) => !r.draft && r.assets.some((a) => a.name === path.basename(state.dmg) && a.digest === `sha256:${state.sha256}`) && r.assets.some((a) => a.name === FEED_ASSET)
        let found = await retry(findRelease)
        if (!found) {
          // The date is not signed: people see the day it came out, not the day it was prepared.
          const feed = { ...JSON.parse(fs.readFileSync(feedFile, 'utf8')), date: new Date().toISOString() }
          if (feed.version !== version || feed.sha256 !== state.sha256) throw new Error('the prepared feed is not for this app')
          fs.writeFileSync(feedFile, `${JSON.stringify(feed, null, 2)}\n`)
          sh('gh', ghArgs({ owner, repo: releases, version, dmg: state.dmg, feed: feedFile, body: notesMarkdown(state.notes) }))
          found = await retry(findRelease)
        }
        if (!found || !complete(found)) throw new Error(`the GitHub release v${version} is there but not complete. Look at https://github.com/${owner}/${releases}/releases; delete it there only if it is a draft, then run this again`)
      }],
      ['tag', () => {
        // Where the next hotfix starts.
        if (!tagOf(version)) git('tag', `v${version}`, state.commit)
        git('push', '-q', 'origin', `refs/tags/v${version}`)
      }],
      ['update feed', () =>
        retry(async () => {
          const f = await liveFeed()
          if (f.version !== version || f.sha256 !== state.sha256) throw new Error(`the live feed still says ${f.version}`)
          const r = await fetch(f.url, { method: 'HEAD' })
          if (!r.ok || Number(r.headers.get('content-length')) !== f.size) throw new Error('the published DMG cannot be downloaded')
        }, { tries: 20, wait: 15 })],
      ['public source', async () => {
        // On top of the public commit that was checked; what came there since then is merged, not overwritten.
        const p = await publicFiles(state.commit, state.publicHead)
        const there = p.pub('log', '--format=%s', `${state.publicHead}..origin/main`).split('\n').includes(`Nisso ${version}`)
        if (!there && syncPublic({ clone: p.clone, exported: p.exported, message: `Nisso ${version}`, author: p.author })) {
          try {
            keepNewer(p.pub, p.author)
          } catch {
            throw new Error(`a change made in public during the release conflicts with it. Solve it in ${p.clone} (commit the merge, push HEAD to main), then run this again`)
          }
          p.pub('push', '-q', 'origin', 'HEAD:main')
        }
        fs.rmSync(p.root, { recursive: true, force: true })
      }],
      ['website', async () => {
        const w = await site(state.notes)
        if (w('status', '--porcelain', '--untracked-files=no')) {
          w('commit', '-q', '-m', `changelog: Nisso ${version}`, '--', 'src/data/changelog.ts', 'src/config/site.ts')
          await retry(() => w('push', '-q', 'origin', 'HEAD:main'))
        }
        dropSite()
      }],
      ['live changelog', () =>
        retry(async () => {
          const r = await fetch(`${SITE}/changelog?v=${version}-${Date.now()}`, { cache: 'no-store' })
          if (!r.ok || !(await r.text()).includes(`id="v-${version}"`)) throw new Error(`${SITE}/changelog does not show ${version} yet; look at the deployment, then run this again`)
        }, { tries: 40, wait: 15 })],
      ['waiting notes', () => retry(() => finishMain(wt, dir, version, state.notes, state.commit), { tries: 3 })]
    ],
    state,
    save
  )

  git('worktree', 'remove', '--force', dir)
  git('branch', '-D', branch)
  let local = ''
  try {
    if (git('branch', '--show-current') !== 'main') throw new Error('not on main')
    git('merge', '-q', '--ff-only', 'origin/main')
  } catch {
    local = `\nThe local main in ${repo} could not be moved forward; pull it when its work allows.`
  }
  console.log(`\nNisso ${version} is out: https://github.com/${owner}/${releases}/releases/tag/v${version} and ${SITE}/changelog${local}`)
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main().catch((e) => {
    console.error(`\n${e instanceof Error ? e.message : e}${e?.stderr ? `\n${e.stderr}` : ''}`)
    process.exit(1)
  })
}
