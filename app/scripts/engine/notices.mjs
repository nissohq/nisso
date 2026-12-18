#!/usr/bin/env node
// THIRD_PARTY_NOTICES generator and licence gate. Offline: it reads `pnpm licenses list --prod --json` and
// `pip-licenses --format=json --with-license-file` outputs plus the licence files already in node_modules.
//
//   pnpm licenses list --prod --json | node scripts/engine/notices.mjs --npm - --out build/THIRD_PARTY_NOTICES.txt
//   node scripts/engine/notices.mjs --npm npm.json --pip core.json --pip memory.json --check
//   node scripts/engine/notices.mjs --pip memory.json --model models.json --out THIRD_PARTY_NOTICES
//
// Exits 1 (and prints them) when a package's licence is denied and has no exception with a reason in
// scripts/engine/license-exceptions.json.

import fs from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** @typedef {{ name: string; version: string; license: string; text: string | null; source: 'npm' | 'python' | 'runtime' | 'model'; bundledLibs?: string[] }} Entry */

/** The app's own name, from the identity (the public tree has its own). */
const PRODUCT_NAME = JSON.parse(fs.readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src', 'shared', 'identity.json'), 'utf8')).productName

export const DEFAULT_HEADER = [
  'THIRD-PARTY NOTICES',
  PRODUCT_NAME,
  '',
  'The built-in engine:',
  '  Hermes Agent - MIT License - Copyright (c) Nous Research',
  '  Hindsight - MIT License - Copyright (c) Vectorize',
  '  OpenClaw importer (openclaw_to_hermes.py) - MIT License - Copyright (c) 2026 Nous Research',
  '  Nisso memory - includes code ported from Marveen - MIT License - Copyright (c) 2026 Szotasz',
  '',
  'The licence of the OpenClaw importer:',
  '',
  fs.readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'engine', 'importer', 'vendor', 'LICENSE'), 'utf8').trim(),
  '',
  'This file lists the third-party software shipped with the app and its licence.'
].join('\n')

const LICENSE_FILE = /^(licen[cs]e|copying|notice)([.\-_].*)?$/i

/** The first licence file of a package dir (LICENSE, LICENSE.md, LICENCE, COPYING, …), or null. */
export function readLicenseText(dir) {
  try {
    const names = fs.readdirSync(dir).filter((n) => LICENSE_FILE.test(n)).sort()
    // LICENSE before NOTICE when both exist.
    const pick = names.find((n) => !/^notice/i.test(n)) ?? names[0]
    if (!pick) return null
    const text = fs.readFileSync(join(dir, pick), 'utf8').trim()
    return text || null
  } catch {
    return null
  }
}

const clean = (t) => {
  if (typeof t !== 'string') return null
  const s = t.trim()
  return s && s.toUpperCase() !== 'UNKNOWN' ? s : null
}

/** Licence texts kept here, for packages that name their licence but do not carry its text. */
const KEPT_TEXTS = [[/^sherpa-onnx-/, 'sherpa-onnx.Apache-2.0.txt']]

function keptText(name) {
  const file = KEPT_TEXTS.find(([re]) => re.test(name))?.[1]
  return file ? fs.readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'npm-licenses', file), 'utf8').trim() : null
}

/** `pnpm licenses list --prod --json`: `{ "<license>": [{ name, versions, license, homepage, path | paths }] }`.
 * One entry per version. */
export function fromPnpm(json, readText = readLicenseText) {
  /** @type {Entry[]} */
  const out = []
  for (const [group, pkgs] of Object.entries(json ?? {})) {
    for (const p of Array.isArray(pkgs) ? pkgs : []) {
      const versions = Array.isArray(p.versions) && p.versions.length ? p.versions : [String(p.version ?? '')]
      const paths = Array.isArray(p.paths) ? p.paths : p.path ? [p.path] : []
      versions.forEach((version, i) => {
        const dir = paths[i] ?? paths[0]
        out.push({ name: String(p.name), version: String(version), license: String(p.license ?? group ?? ''), text: (dir ? clean(readText(dir)) : null) ?? keptText(String(p.name)), source: 'npm' })
      })
    }
  }
  return out
}

/** `pip-licenses --format=json --with-license-file`: `[{ Name, Version, License, LicenseText }]`. */
export function fromPip(json) {
  /** @type {Entry[]} */
  return (Array.isArray(json) ? json : []).map((p) => ({
    name: String(p.Name),
    version: String(p.Version ?? ''),
    license: String(p.License ?? ''),
    text: clean(p.LicenseText),
    source: 'python',
    bundledLibs: Array.isArray(p.BundledLibs) ? p.BundledLibs.map(String) : []
  }))
}

/** Bundled ML model files (build-pack.sh, from hindsight-models.json): `[{ Name, Version, License, LicenseText }]`,
 * Version = the pinned repo revision. dictation-model.json has a `LicenseFile` beside it in place of the text. */
export function fromModels(json) {
  /** @type {Entry[]} */
  return (Array.isArray(json) ? json : []).map((p) => ({
    name: String(p.Name),
    version: String(p.Version ?? ''),
    license: String(p.License ?? ''),
    text: clean(p.LicenseText),
    source: 'model'
  }))
}

/** The licences a bundled model may carry without a reviewed exception (owner decision: MIT and Apache are fine). */
const MODEL_ALLOWED = new Set(['MIT', 'APACHE-2.0'])

/** Shared libraries that are GPL (x264, x265, xvid, postproc, rubberband) or non-free (fdk-aac) however their wheel's
 * metadata is labelled: a dist bundling one never ships (fix wave I4; PyAV's and pillow-heif's wheels did). */
const DENIED_LIB = /^(?:lib)?(?:x264|x265|fdk[-_]?aac|postproc|rubberband|xvid(?:core)?)(?:[.\-_\d].*)?\.(?:dylib|so)(?:\.[\d.]+)?$/i

/** The names in `libs` (file basenames) that match the deny list. */
export function deniedLibs(libs) {
  return (Array.isArray(libs) ? libs : []).filter((l) => DENIED_LIB.test(String(l).split('/').pop() ?? ''))
}

const SECTION_RULE = /^\s*[-=_*#~]{3,}\s*$/m
const LESSER = /GNU (?:LESSER|LIBRARY) GENERAL PUBLIC LICEN[CS]E/
// The licence itself (its title with a version), its standard notice, or an SPDX id: not a mere mention (the PSF
// licence's history table names the GPL, and so do many permissive texts).
const GPL_TEXT = /GNU (?:AFFERO )?GENERAL PUBLIC LICEN[CS]E,? VERSION \d|GNU (?:AFFERO )?GENERAL PUBLIC LICEN[CS]E AS PUBLISHED BY THE FREE SOFTWARE FOUNDATION|SPDX-LICENSE-IDENTIFIER:\s*A?GPL-/

/** The titles (first line) of the GPL/AGPL sections of a licence text, one section per rule-separated block (wheels
 * append their bundled libraries' licences that way). An LGPL section is fine even though its text names the GPL. */
export function gplSections(text) {
  if (typeof text !== 'string' || !text.trim()) return []
  const out = []
  for (const sec of text.split(new RegExp(SECTION_RULE.source, 'gm'))) {
    const t = sec.replace(/\s+/g, ' ').toUpperCase()
    if (!GPL_TEXT.test(t) || LESSER.test(t)) continue
    out.push((sec.split('\n').map((l) => l.trim()).find(Boolean) ?? '').slice(0, 80))
  }
  return out
}

/** A denied licence: GPL/AGPL in any form (LGPL is allowed: dynamic linking, spec §7), or UNKNOWN/empty. An OR
 * expression with a GPL option is denied too (conservative; an exception with a reason can let it through). */
export function deniedLicense(license) {
  const l = String(license ?? '').trim()
  if (!l || /^unknown$/i.test(l)) return true
  const ids = l.replace(/[()]/g, ' ').split(/\s+(?:OR|AND|WITH)\s+|\s+/i).filter(Boolean)
  return ids.some((id) => /^A?GPL(?:[-v\d.+]|$)/i.test(id) || (/(?:^|[^L])GPL/i.test(id) && /-(only|or-later)/i.test(id)))
}

/** `{ ok, violations }`; each violation is the entry plus `why` (its reasons). Three checks:
 * - a denied licence, unless an exception `{ name, version?, reason }` (no `kind`) with a non-empty reason covers it;
 * - a GPL section in its licence text, unless an exception with `kind: "gpl-section"` and a reason covers it;
 * - a denied bundled library: never excepted;
 * - a bundled model (source 'model') whose licence is not MIT or Apache-2.0, unless an exception with
 *   `kind: "model-license"` and a reason covers it; a model without a licence text is refused (no exception). */
export function licenseGate(entries, exceptions) {
  // An exception may pin a `version`; without one it covers every version of the name.
  const allowed = (Array.isArray(exceptions) ? exceptions : []).filter((e) => e && typeof e.reason === 'string' && e.reason.trim())
  const excepted = (en, kind) => allowed.some((x) => x.name === en.name && (x.kind ?? 'license') === kind && (x.version === undefined || x.version === en.version))
  const violations = []
  for (const e of entries) {
    const why = []
    if (deniedLicense(e.license) && !excepted(e, 'license')) why.push(`licence ${e.license || '(none)'}`)
    if (!excepted(e, 'gpl-section')) for (const t of gplSections(e.text)) why.push(`GPL licence section: ${t}`)
    for (const l of deniedLibs(e.bundledLibs)) why.push(`bundled library ${l}`)
    if (e.source === 'model') {
      if (!MODEL_ALLOWED.has(String(e.license).trim().toUpperCase()) && !excepted(e, 'model-license')) why.push(`model licence ${e.license || '(none)'} (only MIT or Apache-2.0 without a reviewed exception)`)
      if (!e.text) why.push('no licence text')
    }
    if (why.length) violations.push({ ...e, why })
  }
  return { ok: violations.length === 0, violations }
}

const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0)
const RULE = '='.repeat(80)
const THIN = '-'.repeat(80)

/** The notices text: the header, then every entry sorted by source, name and version, with its full licence text. */
export function renderNotices(entries, header) {
  const sorted = [...entries].sort((a, b) => cmp(a.source, b.source) || cmp(a.name, b.name) || cmp(a.version, b.version) || cmp(a.license, b.license))
  const blocks = sorted.map((e) =>
    [RULE, `${e.name} ${e.version} (${e.source})`, `License: ${e.license || 'UNKNOWN'}`, THIN, e.text ?? '(No licence text in the package; see the licence named above.)'].join('\n')
  )
  return `${[header, ...blocks].join('\n\n')}\n`
}

function parseArgs(argv) {
  const o = { npm: [], pip: [], model: [], out: null, check: false, exceptions: null }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--npm') o.npm.push(argv[++i])
    else if (a === '--pip') o.pip.push(argv[++i])
    else if (a === '--model') o.model.push(argv[++i])
    else if (a === '--out') o.out = argv[++i]
    else if (a === '--exceptions') o.exceptions = argv[++i]
    else if (a === '--check') o.check = true
    else throw new Error(`unknown argument: ${a}`)
  }
  return o
}

const readJson = (file) => JSON.parse(file === '-' ? fs.readFileSync(0, 'utf8') : fs.readFileSync(file, 'utf8'))

const readModels = (file) => readJson(file).map((m) => (m.LicenseFile ? { ...m, LicenseText: fs.readFileSync(join(dirname(resolve(file)), m.LicenseFile), 'utf8') } : m))

export function main(argv = process.argv.slice(2)) {
  const o = parseArgs(argv)
  if (!o.npm.length && !o.pip.length) throw new Error('nothing to read: pass --npm <file|-> and/or --pip <file>')
  const here = dirname(fileURLToPath(import.meta.url))
  const exceptions = readJson(o.exceptions ?? join(here, 'license-exceptions.json'))
  const entries = [...o.npm.flatMap((f) => fromPnpm(readJson(f))), ...o.pip.flatMap((f) => fromPip(readJson(f))), ...o.model.flatMap((f) => fromModels(readModels(f)))]
  const gate = licenseGate(entries, exceptions)
  if (!gate.ok) {
    console.error(`Licence gate: ${gate.violations.length} package(s) with a denied or unknown licence:`)
    for (const v of gate.violations) console.error(`  ${v.source}  ${v.name}@${v.version}  ${v.why.join('; ')}`)
    console.error('Add an entry with a factual reason to scripts/engine/license-exceptions.json only if it is really fine')
    console.error('(`kind: "gpl-section"` for a licence section, `kind: "model-license"` for a bundled model; a denied bundled')
    console.error('library cannot be excepted).')
  }
  if (o.out && !o.check && gate.ok) {
    fs.mkdirSync(dirname(resolve(o.out)), { recursive: true })
    fs.writeFileSync(o.out, renderNotices(entries, DEFAULT_HEADER))
    console.log(`Wrote ${o.out} (${entries.length} entries)`)
  } else if (gate.ok) console.log(`Licence gate OK (${entries.length} entries)`)
  return gate.ok ? 0 : 1
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main()
  } catch (e) {
    console.error(e instanceof Error ? e.message : e)
    process.exitCode = 2
  }
}
