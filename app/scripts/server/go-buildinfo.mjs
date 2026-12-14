#!/usr/bin/env node
// Reads the Go build info embedded in a Go binary (Go >= 1.18, inline strings): the Go version, the main module and
// every dependency module with its version. Used by build-server-pack.sh to list what the bundled Caddy links in its
// THIRD_PARTY_NOTICES, without running the (possibly foreign-arch) binary.
import fs from 'node:fs'
import { pathToFileURL } from 'node:url'

const MAGIC = Buffer.from('\xff Go buildinf:', 'latin1')

function uvarint(buf, at) {
  let x = 0
  let s = 0
  for (let i = 0; i < 10; i++) {
    const b = buf[at + i]
    if (b < 0x80) return [x + b * 2 ** s, at + i + 1]
    x += (b & 0x7f) * 2 ** s
    s += 7
  }
  throw new Error('go-buildinfo: bad varint')
}

/** `{ go, path, main, deps: [{ path, version }] }` from the binary's bytes. */
export function goBuildInfo(buf) {
  const at = buf.indexOf(MAGIC)
  if (at < 0) throw new Error('go-buildinfo: no build info')
  const flags = buf[at + 15]
  if (!(flags & 2)) throw new Error('go-buildinfo: pre-1.18 layout is not supported')
  let p = at + 32
  const read = () => {
    const [n, q] = uvarint(buf, p)
    const s = buf.subarray(q, q + n).toString('utf8')
    p = q + n
    return s
  }
  const go = read()
  let mod = read()
  // The module info is framed by two 16-byte sentinels.
  if (mod.length >= 33) mod = mod.slice(16, -16)
  const out = { go, path: '', main: null, deps: [] }
  for (const line of mod.split('\n')) {
    const f = line.split('\t')
    if (f[0] === 'path') out.path = f[1]
    else if (f[0] === 'mod') out.main = { path: f[1], version: f[2] }
    else if (f[0] === 'dep') out.deps.push({ path: f[1], version: f[2] })
    else if (f[0] === '=>' && out.deps.length) out.deps[out.deps.length - 1].replacedBy = { path: f[1], version: f[2] }
  }
  return out
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const info = goBuildInfo(fs.readFileSync(process.argv[2]))
  process.stdout.write(`${JSON.stringify(info, null, 1)}\n`)
}
