// @vitest-environment node
import { describe, it, expect, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DEFAULT_HEADER, deniedLibs, fromModels, fromPip, fromPnpm, gplSections, licenseGate, main, renderNotices } from './notices.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const pnpmJson = JSON.parse(fs.readFileSync(join(here, 'fixtures', 'pnpm-licenses.json'), 'utf8'))
const pipJson = JSON.parse(fs.readFileSync(join(here, 'fixtures', 'pip-licenses.json'), 'utf8'))
const texts = { '/fixture/node_modules/react': 'MIT License\n\nCopyright (c) Meta Platforms, Inc.' }
const readText = (dir) => texts[dir] ?? null
const entry = (name, license, source = 'npm') => ({ name, version: '1.0.0', license, text: null, source })

describe('notices', () => {
  it('bundled models: only MIT or Apache-2.0 pass, anything else needs a model-license exception with a reason', () => {
    const models = fromModels([
      { Name: 'intfloat/multilingual-e5-small', Version: 'rev1', License: 'MIT', LicenseText: 'MIT License' },
      { Name: 'cross-encoder/x', Version: 'rev2', License: 'Apache-2.0', LicenseText: 'Apache License' },
      { Name: 'prithivida/flashrank ms-marco', Version: 'rev3', License: 'CC-BY-SA-4.0', LicenseText: 'Attribution-ShareAlike 4.0' },
      { Name: 'odd/model', Version: 'rev4', License: 'BSD-3-Clause', LicenseText: 'BSD' }
    ])
    expect(models.every((m) => m.source === 'model')).toBe(true)
    const r = licenseGate(models, [])
    expect(r.violations.map((v) => v.name)).toEqual(['prithivida/flashrank ms-marco', 'odd/model'])
    expect(r.violations[0].why[0]).toMatch(/model licence CC-BY-SA-4.0/)
    // A model-license exception with a reason lets it through; a plain licence exception does not.
    expect(licenseGate(models, [{ name: 'prithivida/flashrank ms-marco', kind: 'model-license', reason: 'verbatim, attributed' }]).violations.map((v) => v.name)).toEqual(['odd/model'])
    expect(licenseGate(models, [{ name: 'prithivida/flashrank ms-marco', reason: 'verbatim' }]).violations.map((v) => v.name)).toEqual(['prithivida/flashrank ms-marco', 'odd/model'])
    expect(licenseGate(models, [{ name: 'prithivida/flashrank ms-marco', kind: 'model-license', reason: ' ' }]).violations.map((v) => v.name)).toEqual(['prithivida/flashrank ms-marco', 'odd/model'])
    // A model without a licence text is refused too (the notice must carry it).
    expect(licenseGate(fromModels([{ Name: 'm', Version: '1', License: 'MIT', LicenseText: '' }]), []).violations[0].why).toContain('no licence text')
    // The rendered notices list them under their own source.
    expect(renderNotices(models.slice(0, 1), 'H')).toContain('intfloat/multilingual-e5-small rev1 (model)')
  })

  it('the pinned model list carries a licence text file for every model', () => {
    const list = JSON.parse(fs.readFileSync(join(here, 'hindsight-models.json'), 'utf8'))
    for (const m of [...list.hfHub, ...list.flashrank, ...list.tiktoken]) {
      // Owner decision: every bundled model is MIT or Apache-2.0 (no exception needed).
      expect(['MIT', 'Apache-2.0'], m.name).toContain(m.license)
      expect(m.license, m.name).toBeTruthy()
      for (const t of m.licenseFiles) expect(fs.existsSync(join(here, t)), t).toBe(true)
      for (const f of m.files) expect(f.sha256, f.path).toMatch(/^[0-9a-f]{64}$/)
    }
  })

  it('parses pnpm and pip outputs into entries', () => {
    const npm = fromPnpm(pnpmJson, readText)
    expect(npm).toContainEqual({ name: 'react', version: '19.0.0', license: 'MIT', text: 'MIT License\n\nCopyright (c) Meta Platforms, Inc.', source: 'npm' })
    // One entry per version.
    expect(npm.filter((e) => e.name === 'zod').map((e) => e.version).sort()).toEqual(['3.25.0', '4.0.1'])
    // The older single `path` field works too.
    expect(npm.find((e) => e.name === 'some-lgpl')).toMatchObject({ license: 'LGPL-2.1-only', text: null })
    expect(npm).toHaveLength(6)

    const py = fromPip(pipJson)
    expect(py).toContainEqual({ name: 'fastapi', version: '0.115.0', license: 'MIT', text: 'MIT License\n\nCopyright (c) Sebastián Ramírez', source: 'python', bundledLibs: [] })
    // pip-licenses' "UNKNOWN" text is no text.
    expect(py.find((e) => e.name === 'unlabelled')).toMatchObject({ license: 'UNKNOWN', text: null })
  })

  it('the speech recogniser ships no licence file: its text, and that of the runtime in it, come from here', () => {
    const row = (name) => ({ name, versions: ['2.0.4'], paths: ['/none'], license: 'Apache-2.0' })
    for (const e of fromPnpm({ 'Apache-2.0': [row('sherpa-onnx-node'), row('sherpa-onnx-darwin-arm64')] }, () => null)) {
      expect(e.text).toContain('Apache License')
      expect(e.text).toContain('Copyright (c) Microsoft Corporation')
    }
    expect(fromPnpm({ 'Apache-2.0': [row('other')] }, () => null)[0].text).toBeNull()
    // What sherpa-onnx links into its library (its cmake/ at v2.0.4).
    const [lib] = fromPnpm({ 'Apache-2.0': [row('sherpa-onnx-darwin-arm64')] }, () => null)
    for (const name of ['kaldi-native-fbank 1.23.3', 'kaldi-decoder 0.6.5', 'kaldi-hmm-gmm 1.4.0', 'kaldi_native_io 1.23.2', 'kaldifst 1.9.2', 'OpenFst 1.8.5', 'simple-sentencepiece 0.7', 'Darts-clone', 'KISS FFT', 'hclust-cpp', 'Eigen 5.0.1', 'JSON for Modern C++ 3.12.0', 'utf8proc 2.12.0', 'libc++', 'node-addon-api']) expect(lib.text).toContain(name)
    for (const whose of ['Google LLC', 'Susumu Yata', 'Mark Borgerding', 'Christoph Dalitz', 'Mozilla Public License Version 2.0', 'Niels Lohmann', 'Public Software Group', 'Unicode, Inc.', 'Supertone Inc.', 'University of Illinois']) expect(lib.text).toContain(whose)
    expect(licenseGate([lib], []).violations).toEqual([])
  })

  it("the app's and the server pack's notices name the dictation model, its licence and what was changed", () => {
    const out = join(fs.mkdtempSync(join(os.tmpdir(), 'notices-')), 'out.txt')
    const said = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    expect(main(['--npm', join(here, 'fixtures', 'pnpm-ok.json'), '--model', join(here, 'dictation-model.json'), '--out', out])).toBe(0)
    said.mockRestore()
    const text = fs.readFileSync(out, 'utf8')
    fs.rmSync(dirname(out), { recursive: true })
    expect(text).toContain('csukuangfj/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8 47ae16ffe8296c615b38407145d645adf5f9e8c0 (model)\nLicense: CC-BY-4.0')
    for (const part of ['https://huggingface.co/nvidia/parakeet-tdt-0.6b-v3', 'https://creativecommons.org/licenses/by/4.0/', 'converted to ONNX and quantised to int8', 'https://huggingface.co/csukuangfj/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8', 'Creative Commons Attribution 4.0 International Public License']) expect(text).toContain(part)
    const app = join(here, '..', '..')
    expect(JSON.parse(fs.readFileSync(join(app, 'package.json'), 'utf8')).scripts.notices).toContain('--model scripts/engine/dictation-model.json')
    expect(fs.readFileSync(join(app, 'scripts', 'server', 'build-server-pack.sh'), 'utf8')).toMatch(/notices\.mjs --npm - --model scripts\/engine\/dictation-model\.json --out/)
  })

  it('gate blocks GPL-3.0-only, AGPL-3.0 and UNKNOWN, allows LGPL-2.1 and MIT', () => {
    const ok = [entry('a', 'MIT'), entry('b', 'LGPL-2.1-only'), entry('c', 'LGPL-3.0-or-later'), entry('d', '(MPL-2.0 OR Apache-2.0)'), entry('e', 'BSD-3-Clause')]
    expect(licenseGate(ok, [])).toEqual({ ok: true, violations: [] })
    const bad = [entry('g1', 'GPL-3.0-only'), entry('g2', 'AGPL-3.0'), entry('g3', 'UNKNOWN'), entry('g4', ''), entry('g5', 'GPL-2.0-or-later'), entry('g6', '(MIT OR GPL-3.0-only)'), entry('g7', 'Unknown'), entry('g8', 'GPL')]
    const r = licenseGate([...ok, ...bad], [])
    expect(r.ok).toBe(false)
    expect(r.violations.map((e) => e.name)).toEqual(['g1', 'g2', 'g3', 'g4', 'g5', 'g6', 'g7', 'g8'])
    // The fixtures: copyleft-thing, mystery, agpl-db, unlabelled.
    const all = [...fromPnpm(pnpmJson, readText), ...fromPip(pipJson)]
    expect(licenseGate(all, []).violations.map((e) => e.name).sort()).toEqual(['agpl-db', 'copyleft-thing', 'mystery', 'unlabelled'])
  })

  it('exception with a reason lets one package through, without a reason it does not', () => {
    const es = [entry('g1', 'GPL-3.0-only'), entry('g2', 'GPL-3.0-only')]
    expect(licenseGate(es, [{ name: 'g1', reason: 'build-time tool only, not shipped' }]).violations.map((e) => e.name)).toEqual(['g2'])
    expect(licenseGate(es, [{ name: 'g1', reason: '' }]).violations.map((e) => e.name)).toEqual(['g1', 'g2'])
    expect(licenseGate(es, [{ name: 'g1', reason: '   ' }]).violations.map((e) => e.name)).toEqual(['g1', 'g2'])
    expect(licenseGate(es, [{ name: 'g1' }]).violations.map((e) => e.name)).toEqual(['g1', 'g2'])
    // An exception pinned to a version does not cover another version.
    expect(licenseGate(es, [{ name: 'g1', version: '1.0.0', reason: 'checked' }]).violations.map((e) => e.name)).toEqual(['g2'])
    expect(licenseGate(es, [{ name: 'g1', version: '2.0.0', reason: 'checked' }]).violations.map((e) => e.name)).toEqual(['g1', 'g2'])
  })

  it('fromPip keeps the bundled shared-library names', () => {
    const [e] = fromPip([{ Name: 'av', Version: '14.0', License: 'BSD-3-Clause', LicenseText: 'x', BundledLibs: ['libx264.164.dylib', 'libavcodec.61.dylib'] }])
    expect(e.bundledLibs).toEqual(['libx264.164.dylib', 'libavcodec.61.dylib'])
    expect(fromPip([{ Name: 'a', Version: '1', License: 'MIT', LicenseText: null }])[0].bundledLibs).toEqual([])
  })

  it('deniedLibs: x264, x265, fdk-aac, postproc, rubberband and xvid, in their usual file names only', () => {
    const bad = ['libx264.164.dylib', 'libx265.215.dylib', 'libfdk-aac.2.dylib', 'libfdk_aac.so.2', 'libpostproc.58.dylib', 'librubberband.3.so', 'libxvidcore.4.dylib', 'x265.so']
    const good = ['libavcodec.61.dylib', 'libheif.1.dylib', 'libde265.0.dylib', 'libjpeg.62.dylib', '_imaging.cpython-312-darwin.so', 'libsox264helper.txt']
    expect(deniedLibs(bad)).toEqual(bad)
    expect(deniedLibs(good)).toEqual([])
  })

  it('gplSections: each licence section on its own; GPL (and AGPL) flagged, LGPL and permissive not', () => {
    const mit = 'MIT License\n\nPermission is hereby granted, free of charge, to any person'
    const gpl = 'x265\n\n                    GNU GENERAL PUBLIC LICENSE\n                       Version 2, June 1991'
    const lgpl = 'libde265\n\n                   GNU LESSER GENERAL PUBLIC LICENSE\n  This version of the GNU Lesser General Public License incorporates the GNU General Public License'
    const gcc = 'libgfortran\n\nGNU GENERAL PUBLIC LICENSE Version 3 ... GCC RUNTIME LIBRARY EXCEPTION'
    const spdx = 'rubberband\nSPDX-License-Identifier: GPL-2.0-or-later'
    const text = [mit, gpl, lgpl].join('\n\n' + '-'.repeat(80) + '\n\n')
    expect(gplSections(text)).toEqual(['x265'])
    expect(gplSections([mit, lgpl].join('\n----\n'))).toEqual([])
    expect(gplSections([mit, gcc, spdx].join('\n======\n'))).toEqual(['libgfortran', 'rubberband'])
    expect(gplSections('GNU AFFERO GENERAL PUBLIC LICENSE\n Version 3, 19 November 2007')).toEqual(['GNU AFFERO GENERAL PUBLIC LICENSE'])
    // A mention is not the licence (the PSF licence's history table, a permissive text comparing itself).
    expect(gplSections('Python 2.2 ... GPL-compatible? yes. Footnote: GPL-compatible does not mean we distribute Python under the GNU General Public License (GPL).')).toEqual([])
    expect(gplSections('x\nThis program is free software; you can redistribute it under the terms of the GNU General Public License as published by the Free Software Foundation')).toEqual(['x'])
    expect(gplSections(null)).toEqual([])
  })

  it('gate: a denied bundled library always fails; a GPL licence section fails unless a gpl-section exception covers it', () => {
    const e = (name, extra) => ({ ...entry(name, 'BSD-3-Clause', 'python'), bundledLibs: [], ...extra })
    const lib = e('av', { bundledLibs: ['libx264.164.dylib'] })
    const sec = e('scipy', { text: 'scipy BSD\n----\nlibgfortran\nGNU GENERAL PUBLIC LICENSE Version 3 with GCC RUNTIME LIBRARY EXCEPTION' })
    const r = licenseGate([lib, sec, e('ok', { text: 'MIT License' })], [])
    expect(r.violations.map((v) => [v.name, v.why])).toEqual([
      ['av', ['bundled library libx264.164.dylib']],
      ['scipy', ['GPL licence section: libgfortran']]
    ])
    // A licence exception does not cover sections or libraries; a gpl-section exception covers only sections.
    const ex = [{ name: 'scipy', reason: 'licence ok' }, { name: 'av', kind: 'gpl-section', reason: 'r' }]
    expect(licenseGate([lib, sec], ex).violations.map((v) => v.name)).toEqual(['av', 'scipy'])
    const ex2 = [{ name: 'scipy', kind: 'gpl-section', reason: 'GCC runtime library exception' }, { name: 'av', kind: 'gpl-section', reason: 'r' }]
    expect(licenseGate([lib, sec], ex2).violations.map((v) => v.name)).toEqual(['av'])
  })

  it('every checked-in exception pins a version and gives a reason (re-review)', () => {
    const ex = JSON.parse(fs.readFileSync(join(here, 'license-exceptions.json'), 'utf8'))
    expect(ex.length).toBeGreaterThan(0)
    for (const e of ex) {
      expect(typeof e.version, e.name).toBe('string')
      expect(e.version.length, e.name).toBeGreaterThan(0)
      expect(e.reason.trim().length, e.name).toBeGreaterThan(20)
    }
  })

  it('render is deterministic and contains the attribution header', () => {
    const all = [...fromPnpm(pnpmJson, readText), ...fromPip(pipJson), { name: 'python', version: '3.12', license: 'PSF-2.0', text: 'PSF', source: 'runtime' }]
    const a = renderNotices(all, DEFAULT_HEADER)
    const b = renderNotices([...all].reverse(), DEFAULT_HEADER)
    expect(a).toBe(b)
    expect(a.startsWith(DEFAULT_HEADER)).toBe(true)
    expect(DEFAULT_HEADER).toContain('Hermes Agent')
    expect(DEFAULT_HEADER).toContain('Nous Research')
    expect(DEFAULT_HEADER).toContain('Hindsight')
    expect(DEFAULT_HEADER).toContain('Vectorize')
    expect(DEFAULT_HEADER).toContain('  OpenClaw importer (openclaw_to_hermes.py) - MIT License - Copyright (c) 2026 Nous Research')
    expect(DEFAULT_HEADER).toContain('Permission is hereby granted, free of charge')
    expect(DEFAULT_HEADER).toMatch(/MIT/)
    expect(DEFAULT_HEADER).toContain('  Nisso memory - includes code ported from Marveen - MIT License - Copyright (c) 2026 Szotasz')
    // Sorted by source, then name: npm before python before runtime.
    const order = ['react', 'zod', 'fastapi', 'psycopg', 'python'].map((n) => a.indexOf(`\n${n} `))
    expect(order.every((i) => i > 0)).toBe(true)
    expect([...order].sort((x, y) => x - y)).toEqual(order)
    expect(a).toContain('Copyright (c) Meta Platforms, Inc.')
  })

  describe('memory-local pack', () => {
    // What build-pack.sh memory-local hands the gate: pack_helpers.py models-meta rows for memory-local-models.json
    // (rebuilt here the same way: name, revision, licence, the licence files' text) and the site dir's dist rows.
    const spec = JSON.parse(fs.readFileSync(join(here, 'memory-local-models.json'), 'utf8'))
    const modelRows = spec.plain.map((m) => ({
      Name: m.name, Version: m.revision, License: m.license,
      LicenseText: m.licenseFiles.map((f) => fs.readFileSync(join(here, f), 'utf8')).join('\n\n')
    }))
    const site = [
      { Name: 'onnxruntime', Version: '1.32.0', License: 'MIT License', LicenseText: 'MIT License\n\nCopyright (c) Microsoft Corporation\n\nPermission is hereby granted, free of charge', BundledLibs: ['onnxruntime_pybind11_state.so'] },
      { Name: 'tokenizers', Version: '0.23.3', License: 'Apache Software License', LicenseText: 'Apache License\nVersion 2.0, January 2004', BundledLibs: ['tokenizers.abi3.so'] }
    ]

    it('memory-local licences listed', () => {
      const entries = [...fromPip(site), ...fromModels(modelRows)]
      expect(licenseGate(entries, []).ok).toBe(true)
      const text = renderNotices(entries, DEFAULT_HEADER)
      for (const name of ['onnxruntime 1.32.0 (python)', 'tokenizers 0.23.3 (python)', `${spec.plain[0].name} ${spec.plain[0].revision} (model)`]) {
        expect(text).toContain(name)
      }
      expect(text).toContain('Copyright (c) Microsoft Corporation')
      // Every pinned model file has its licence file in the repo.
      for (const m of spec.plain) for (const f of m.licenseFiles) expect(fs.existsSync(join(here, f)), f).toBe(true)
    })

    it('denied licence fails gate', () => {
      const gpl = { Name: 'some-gpl-helper', Version: '1.0', License: 'GPL-3.0-or-later', LicenseText: null, BundledLibs: [] }
      const r = licenseGate([...fromPip([...site, gpl]), ...fromModels(modelRows)], [])
      expect(r.ok).toBe(false)
      expect(r.violations.map((v) => v.name)).toEqual(['some-gpl-helper'])
      const badModel = fromModels([{ ...modelRows[0], License: 'CC-BY-NC-4.0' }])
      expect(licenseGate(badModel, []).violations[0].why[0]).toMatch(/model licence CC-BY-NC-4.0/)
    })
  })
})

