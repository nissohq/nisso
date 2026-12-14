#!/usr/bin/env node
// Pin new engine versions in app/engine.lock.json. A new pin needs a rebuilt pack, so `packs` goes back to placeholder
// pins (the release fills them in: pin-packs.mjs).
// Usage: node scripts/engine/bump.mjs <engine-tag> <engine-commit> <hindsight-version>
import fs from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { placeholderPacks } from './pack-ref.mjs'

const COMMIT = /^[0-9a-f]{7,40}$/
const NON_EMPTY = /^\S+$/

/** Rewrite the lock at `lockPath` with the new versions; throws (file unchanged) on a bad argument. */
export function bump(lockPath, a) {
  if (!NON_EMPTY.test(a.engineTag ?? '')) throw new Error(`bad engine tag: ${a.engineTag}`)
  if (!COMMIT.test(a.engineCommit ?? '')) throw new Error(`engine commit must be 7-40 lowercase hex: ${a.engineCommit}`)
  if (!NON_EMPTY.test(a.hindsightVersion ?? '')) throw new Error(`bad hindsight version: ${a.hindsightVersion}`)
  const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'))
  if (lock.schema !== 1) throw new Error(`unsupported lock schema: ${lock.schema}`)
  lock.hermes = { tag: a.engineTag, commit: a.engineCommit }
  lock.hindsight = { ...lock.hindsight, version: a.hindsightVersion }
  lock.packs = placeholderPacks(a.engineTag)
  // The VPS server packs carry the old engine: unpinned until rebuilt for the new versions (addVps then says so).
  delete lock.server
  const tmp = `${lockPath}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(lock, null, 2) + '\n')
  fs.renameSync(tmp, lockPath)
}

const self = fileURLToPath(import.meta.url)
if (process.argv[1] && resolve(process.argv[1]) === self) {
  const [engineTag, engineCommit, hindsightVersion] = process.argv.slice(2)
  if (!hindsightVersion) {
    console.error('usage: node scripts/engine/bump.mjs <engine-tag> <engine-commit> <hindsight-version>')
    process.exit(2)
  }
  const lockPath = join(dirname(self), '..', '..', 'engine.lock.json')
  try {
    bump(lockPath, { engineTag, engineCommit, hindsightVersion })
    console.log(`engine.lock.json: engine ${engineTag} (${engineCommit}), hindsight ${hindsightVersion}; packs back to placeholders`)
  } catch (e) {
    console.error(String(e instanceof Error ? e.message : e))
    process.exit(1)
  }
}
