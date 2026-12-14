#!/usr/bin/env node
// THIRD_PARTY_NOTICES for the server pack's edge/ (spec https pairing §7.3, D45): Caddy's own licence (Apache-2.0,
// its LICENSE file from the release archive sits beside this file), where it came from and how it was checked, and the
// Go modules the official binary links (read from its build info, see go-buildinfo.mjs).
//   node edge-notices.mjs --version 2.11.9 --arch amd64 --sha512 <hex> --url <archive url> --binary <caddy> --out <file>
import fs from 'node:fs'
import { pathToFileURL } from 'node:url'
import { goBuildInfo } from './go-buildinfo.mjs'

export function edgeNotices(o) {
  const info = goBuildInfo(o.binary)
  const lines = [
    'Nisso server pack: edge/ (the HTTPS front of the VPS brain)',
    '',
    `Caddy ${o.version} (linux-${o.arch}), the official release binary, unmodified.`,
    '  Copyright 2015 Matthew Holt and The Caddy Authors',
    '  License: Apache License 2.0 (the full text is in edge/LICENSE, as shipped in the release archive)',
    '  Source: https://github.com/caddyserver/caddy',
    `  Archive: ${o.url}`,
    `  SHA-512 (checked against the release's published caddy_${o.version}_checksums.txt and the pin in build-server-pack.sh):`,
    `    ${o.sha512}`,
    `  Built with ${info.go}.`,
    '',
    'The Caddy binary statically links the Go modules below (each under its own licence, see its source at the',
    'module path and version):',
    ''
  ]
  for (const d of info.deps) lines.push(`  ${d.path} ${d.version}${d.replacedBy ? ` => ${d.replacedBy.path} ${d.replacedBy.version ?? ''}`.trimEnd() : ''}`)
  lines.push('')
  return lines.join('\n')
}

function arg(name) {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 ? process.argv[i + 1] : undefined
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const text = edgeNotices({ version: arg('version'), arch: arg('arch'), sha512: arg('sha512'), url: arg('url'), binary: fs.readFileSync(arg('binary')) })
  fs.writeFileSync(arg('out'), text)
}
