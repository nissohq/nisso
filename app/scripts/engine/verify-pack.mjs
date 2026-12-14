#!/usr/bin/env node
// Pack verification for the nisse acceptance kit (fix wave I2): the same check as the app's verifyPackSignature
// (src/main/engine/verify.ts), run with the app's own Electron as Node (ELECTRON_RUN_AS_NODE=1), so the kit needs no
// OpenSSL 3 / Homebrew (macOS LibreSSL has no `pkeyutl -rawin`).
//
//   ELECTRON_RUN_AS_NODE=1 "/Applications/Nisso.app/Contents/MacOS/Nisso" verify-pack.mjs <pack.tar.xz> <pubkey.pem>
//
// Reads <pack>.sha256 and <pack>.sig next to the pack. Exit 0 and `VERIFIED <sha256>`: sha256 matches and the signature
// is valid; else exit 1 and `REFUSED …`.
//
//   node verify-pack.mjs --budget <kind> <unpackedKB>     (build-pack.sh, before archiving: the disk budget, spec §12)
import { createHash, createPublicKey, verify } from 'node:crypto'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'

/** Mirrors verify.ts verifyPackSignature: ed25519 over the 32 raw bytes of the hex sha256. */
export function verifyPackSignature(sha256Hex, sigBase64, publicKeyPem) {
  if (!/^[0-9a-f]{64}$/i.test(sha256Hex)) return false
  try {
    const key = createPublicKey(publicKeyPem)
    if (key.asymmetricKeyType !== 'ed25519') return false
    return verify(null, Buffer.from(sha256Hex, 'hex'), key, Buffer.from(sigBase64.trim(), 'base64'))
  } catch {
    return false
  }
}

export function sha256FileSync(path) {
  const h = createHash('sha256')
  const fd = fs.openSync(path, 'r')
  const buf = Buffer.alloc(1 << 20)
  try {
    for (let n; (n = fs.readSync(fd, buf, 0, buf.length, null)) > 0; ) h.update(buf.subarray(0, n))
  } finally {
    fs.closeSync(fd)
  }
  return h.digest('hex')
}

/** `{ ok, reason }` for a pack file with its .sha256 and .sig siblings. */
export function verifyPackFile(pack, pubkeyPem) {
  const sha = sha256FileSync(pack)
  const want = fs.readFileSync(`${pack}.sha256`, 'utf8').trim().split(/\s+/)[0]
  if (sha !== want) return { ok: false, reason: 'sha256 mismatch' }
  if (!verifyPackSignature(sha, fs.readFileSync(`${pack}.sig`, 'utf8'), pubkeyPem)) return { ok: false, reason: 'bad signature' }
  return { ok: true, reason: sha }
}

/** Unpacked-size budgets in KiB (`du -sk`); a kind without one is not limited here. memory-local: spec §12, 200 MB. */
export const UNPACKED_BUDGET_KB = { 'memory-local': 200 * 1024 }

/** `{ ok, reason }` for a pack of `kind` that unpacks to `unpackedKB`. */
export function checkBudget(kind, unpackedKB) {
  const kb = Number(unpackedKB)
  if (!Number.isFinite(kb) || kb <= 0) return { ok: false, reason: `bad size ${unpackedKB}` }
  const max = UNPACKED_BUDGET_KB[kind]
  if (max === undefined) return { ok: true, reason: `${kind}: ${Math.round(kb / 1024)} MB, no budget` }
  if (kb > max) return { ok: false, reason: `${kind} unpacks to ${(kb / 1024).toFixed(1)} MB, over its ${max / 1024} MB budget` }
  return { ok: true, reason: `${kind}: ${(kb / 1024).toFixed(1)} MB of ${max / 1024} MB` }
}

/** True when this module is the entry point, however it was reached (a symlinked dir, /tmp -> /private/tmp): the
 * check must never be skipped silently. */
function isEntry() {
  if (!process.argv[1]) return false
  try {
    return fs.realpathSync(fileURLToPath(import.meta.url)) === fs.realpathSync(process.argv[1])
  } catch {
    return false
  }
}

if (isEntry() && process.argv[2] === '--budget') {
  const r = checkBudget(process.argv[3], process.argv[4])
  console.log(r.ok ? `BUDGET OK ${r.reason}` : `REFUSED ${r.reason}`)
  process.exitCode = r.ok ? 0 : 1
} else if (isEntry()) {
  const [pack, pub] = process.argv.slice(2)
  try {
    const r = verifyPackFile(pack, fs.readFileSync(pub, 'utf8'))
    // The kit requires this exact line: no line, no pass.
    console.log(r.ok ? `VERIFIED ${r.reason}` : `REFUSED ${pack}: ${r.reason}`)
    process.exitCode = r.ok ? 0 : 1
  } catch (e) {
    console.error(`REFUSED ${pack}: ${e instanceof Error ? e.message : e}`)
    process.exitCode = 1
  }
}
