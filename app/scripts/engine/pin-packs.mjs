#!/usr/bin/env node
// Pin the release's engine packs in app/engine.lock.json (the release process; review: the lock shipped with placeholder
// pins only, so memory-local never had a Download button).
//
//   node scripts/engine/pin-packs.mjs --dir <dir with engine-darwin-arm64-<kind>.tar.xz> --base-url https://…/engine-v0.23.6
//
// For core, memory and memory-local: id from the pack's pack.json, sha256 and size from the file, url = base-url +
// file name. The core is required; a kind without a pack file stays unpinned (null).
import fs from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PACK_KINDS, packIdOf, packRefFromDir } from './pack-ref.mjs'

/** Rewrites the lock's darwin-arm64 pins from the packs in `dir`; throws (file unchanged) when something is off. */
export function pinPacks(lockPath, o) {
  let base
  try {
    base = new URL(o.baseUrl)
  } catch {
    throw new Error(`bad --base-url: ${o.baseUrl}`)
  }
  if (base.protocol !== 'https:') throw new Error('--base-url must be https:')
  const prefix = base.href.endsWith('/') ? base.href : `${base.href}/`
  const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'))
  if (lock.schema !== 1) throw new Error(`unsupported lock schema: ${lock.schema}`)
  const pins = {}
  for (const kind of PACK_KINDS) pins[kind] = packRefFromDir(o.dir, kind, (f) => `${prefix}${basename(f)}`, o.packId ?? packIdOf)
  if (!pins.core) throw new Error(`no core pack in ${o.dir}`)
  lock.packs = { 'darwin-arm64': pins }
  const tmp = `${lockPath}.${process.pid}.tmp`
  fs.writeFileSync(tmp, `${JSON.stringify(lock, null, 2)}\n`)
  fs.renameSync(tmp, lockPath)
  return pins
}

const self = fileURLToPath(import.meta.url)
if (process.argv[1] && resolve(process.argv[1]) === self) {
  const argv = process.argv.slice(2)
  const arg = (k) => {
    const i = argv.indexOf(k)
    return i >= 0 ? argv[i + 1] : undefined
  }
  const dir = arg('--dir')
  const baseUrl = arg('--base-url')
  if (!dir || !baseUrl) {
    console.error('usage: node scripts/engine/pin-packs.mjs --dir <packs dir> --base-url <https url>')
    process.exit(2)
  }
  try {
    const pins = pinPacks(join(dirname(self), '..', '..', 'engine.lock.json'), { dir: resolve(dir), baseUrl })
    console.log(`engine.lock.json: ${PACK_KINDS.map((k) => `${k} ${pins[k]?.id ?? '-'}`).join(', ')}`)
  } catch (e) {
    console.error(String(e instanceof Error ? e.message : e))
    process.exit(1)
  }
}
