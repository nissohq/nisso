// @vitest-environment node
import fs from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { checkEnginePack, layoutPack, planPack } from './pack.mjs'
import { goBuildInfo } from './go-buildinfo.mjs'
import { edgeNotices } from './edge-notices.mjs'
import { PACK_DIRS } from '../../src/core/vps/install-plan'

const dirs = []
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})
const tmp = () => {
  const d = fs.mkdtempSync(join(os.tmpdir(), 'server-pack-'))
  dirs.push(d)
  return d
}
const put = (root, rel, text = 'x') => {
  fs.mkdirSync(join(root, rel, '..'), { recursive: true })
  fs.writeFileSync(join(root, rel), text)
}

describe('server pack layout', () => {
  it('pack layout from fake inputs', () => {
    const src = tmp()
    put(src, 'server/index.mjs', '#!/usr/bin/env node\n')
    put(src, 'node/bin/node')
    put(src, 'engine/pack.json', JSON.stringify({ kind: 'core', plugins: { nissoMemory: 'hermes/hermes-agent/plugins/memory/nisso_memory' } }))
    put(src, 'engine/bin/hermes')
    put(src, 'engine/hermes/hermes-agent/plugins/memory/nisso_memory/__init__.py')
    put(src, 'engine/hermes/hermes-agent/plugins/memory/nisso_memory/__main__.py')
    const out = join(tmp(), 'pack')
    const o = {
      serverBuild: join(src, 'server'),
      nodeDir: join(src, 'node'),
      enginePackDir: join(src, 'engine'),
      units: { 'hermesapp-brain.service': '[Unit]\n', 'hermesapp.sudoers': 'x\n' },
      out
    }
    const planned = planPack(o)
    expect(fs.existsSync(out)).toBe(false)
    const { files } = layoutPack(o)
    expect(files).toEqual(planned.files)
    expect(files).toEqual([
      'brain-app/index.mjs',
      'engine-pack/bin/hermes',
      'engine-pack/hermes/hermes-agent/plugins/memory/nisso_memory/__init__.py',
      'engine-pack/hermes/hermes-agent/plugins/memory/nisso_memory/__main__.py',
      'engine-pack/pack.json',
      'node/bin/node',
      'units/hermesapp-brain.service',
      'units/hermesapp.sudoers'
    ])
    expect(fs.readFileSync(join(out, 'units/hermesapp-brain.service'), 'utf8')).toBe('[Unit]\n')
    expect(fs.readFileSync(join(out, 'brain-app/index.mjs'), 'utf8')).toBe('#!/usr/bin/env node\n')
  })

  it('the Claude subscription\'s provider goes beside the brain, whole or not at all', () => {
    const src = tmp()
    put(src, 'server/index.mjs')
    put(src, 'node/bin/node')
    put(src, 'engine/pack.json', JSON.stringify({ kind: 'core', plugins: { nissoMemory: 'hermes/hermes-agent/plugins/memory/nisso_memory' } }))
    put(src, 'engine/bin/hermes')
    put(src, 'engine/hermes/hermes-agent/plugins/memory/nisso_memory/__init__.py')
    put(src, 'engine/hermes/hermes-agent/plugins/memory/nisso_memory/__main__.py')
    put(src, 'claude-subscription-directsdk/plugin.yaml')
    const o = { serverBuild: join(src, 'server'), nodeDir: join(src, 'node'), enginePackDir: join(src, 'engine'), units: {}, out: join(tmp(), 'pack'), providerDir: join(src, 'claude-subscription-directsdk') }
    expect(() => planPack(o)).toThrow('__init__.py')
    put(src, 'claude-subscription-directsdk/__init__.py')
    expect(planPack(o).files).toContain('brain-app/engine-plugins/claude-subscription-directsdk/__init__.py')
  })

  it('edge/ (Caddy) is laid out when given, and must carry its binary, licence and notices', () => {
    const src = tmp()
    put(src, 'server/index.mjs')
    put(src, 'node/bin/node')
    put(src, 'engine/pack.json', JSON.stringify({ plugins: { nissoMemory: 'm' } }))
    put(src, 'engine/m/__init__.py')
    put(src, 'engine/m/__main__.py')
    put(src, 'edge/caddy')
    put(src, 'edge/LICENSE')
    const o = { serverBuild: join(src, 'server'), nodeDir: join(src, 'node'), enginePackDir: join(src, 'engine'), edgeDir: join(src, 'edge'), units: {}, out: join(tmp(), 'p') }
    expect(() => planPack(o)).toThrow(/THIRD_PARTY_NOTICES/)
    put(src, 'edge/THIRD_PARTY_NOTICES')
    expect(layoutPack(o).files.filter((f) => f.startsWith('edge/'))).toEqual(['edge/LICENSE', 'edge/THIRD_PARTY_NOTICES', 'edge/caddy'])
  })

  it('the web UI goes beside the brain, without the desktop page; a pack without the phone page is refused', () => {
    const src = tmp()
    put(src, 'server/index.mjs')
    put(src, 'node/bin/node')
    put(src, 'engine/pack.json', JSON.stringify({ plugins: { nissoMemory: 'm' } }))
    put(src, 'engine/m/__init__.py')
    put(src, 'engine/m/__main__.py')
    for (const f of ['index.html', 'sw.js', 'manifest.webmanifest', 'assets/a.js']) put(src, `web/${f}`)
    const o = { serverBuild: join(src, 'server'), nodeDir: join(src, 'node'), enginePackDir: join(src, 'engine'), webDir: join(src, 'web'), units: {}, out: join(tmp(), 'p') }
    expect(() => planPack(o)).toThrow(/mobile.html/)
    put(src, 'web/mobile.html')
    put(src, 'web/desktop.html')
    const web = layoutPack(o).files.filter((f) => f.startsWith('brain-app/'))
    expect(web).toEqual(['brain-app/index.mjs', 'brain-app/renderer/assets/a.js', 'brain-app/renderer/desktop.html', 'brain-app/renderer/manifest.webmanifest', 'brain-app/renderer/mobile.html', 'brain-app/renderer/sw.js'])
    for (const f of web) expect(fs.existsSync(join(o.out, f)), f).toBe(true)
    expect(fs.existsSync(join(o.out, 'brain-app/renderer/index.html'))).toBe(false)
  })

  it('the speech recogniser goes beside the brain, where its worker finds it; half of it is refused', () => {
    const src = tmp()
    put(src, 'server/index.mjs')
    put(src, 'server/dictation-worker.mjs')
    put(src, 'node/bin/node')
    put(src, 'engine/pack.json', JSON.stringify({ plugins: { nissoMemory: 'm' } }))
    put(src, 'engine/m/__init__.py')
    put(src, 'engine/m/__main__.py')
    put(src, 'npm/sherpa-onnx-node/package.json')
    const o = { serverBuild: join(src, 'server'), nodeDir: join(src, 'node'), enginePackDir: join(src, 'engine'), npmDir: join(src, 'npm'), units: {}, out: join(tmp(), 'p') }
    expect(() => planPack(o)).toThrow(/sherpa-onnx-linux/)
    put(src, 'npm/sherpa-onnx-linux-x64/sherpa-onnx.node')
    expect(layoutPack(o).files.filter((f) => f.startsWith('brain-app/'))).toEqual([
      'brain-app/dictation-worker.mjs',
      'brain-app/index.mjs',
      'brain-app/node_modules/sherpa-onnx-linux-x64/sherpa-onnx.node',
      'brain-app/node_modules/sherpa-onnx-node/package.json'
    ])
  })

  it('the Linux engine pack must bundle nisso_memory like the Mac core (plugins.nissoMemory + provider + CLI)', () => {
    const d = tmp()
    put(d, 'pack.json', '{}')
    expect(() => checkEnginePack(d)).toThrow(/plugins.nissoMemory/)
    put(d, 'pack.json', JSON.stringify({ plugins: { nissoMemory: '../x' } }))
    expect(() => checkEnginePack(d)).toThrow(/plugins.nissoMemory/)
    put(d, 'pack.json', JSON.stringify({ plugins: { nissoMemory: 'p/nisso_memory' } }))
    put(d, 'p/nisso_memory/__init__.py')
    expect(() => checkEnginePack(d)).toThrow(/__main__.py/)
    put(d, 'p/nisso_memory/__main__.py')
    expect(checkEnginePack(d)).toBe('p/nisso_memory')
  })

  it('the engine pack\'s relative symlinks stay relative (the venv\'s python links)', () => {
    const src = tmp()
    put(src, 'server/index.mjs')
    put(src, 'node/bin/node')
    put(src, 'engine/pack.json', JSON.stringify({ kind: 'core', plugins: { nissoMemory: 'm/nisso_memory' } }))
    put(src, 'engine/m/nisso_memory/__init__.py')
    put(src, 'engine/m/nisso_memory/__main__.py')
    put(src, 'engine/hermes/python/bin/python3.14')
    fs.mkdirSync(join(src, 'engine/hermes/venv/bin'), { recursive: true })
    fs.symlinkSync('../../python/bin/python3.14', join(src, 'engine/hermes/venv/bin/python3'))
    const out = join(tmp(), 'pack')
    layoutPack({ serverBuild: join(src, 'server'), nodeDir: join(src, 'node'), enginePackDir: join(src, 'engine'), units: {}, out })
    expect(fs.readlinkSync(join(out, 'engine-pack/hermes/venv/bin/python3'))).toBe('../../python/bin/python3.14')
  })

  it('refuses a missing input and a unit name with a path', () => {
    const src = tmp()
    put(src, 'server/index.mjs')
    const base = { serverBuild: join(src, 'server'), nodeDir: join(src, 'nope'), enginePackDir: join(src, 'server'), units: {}, out: join(tmp(), 'o') }
    expect(() => planPack(base)).toThrow(/nodeDir/)
    expect(() => planPack({ ...base, nodeDir: join(src, 'server'), units: { '../x': '' } })).toThrow(/unit/)
  })
})

/** A Go >= 1.18 build-info blob: magic, ptr size, flags (2 = inline strings), padding to 32, then varint strings. */
function fakeGoBinary(go, mod) {
  const head = Buffer.alloc(32)
  Buffer.from('\xff Go buildinf:', 'latin1').copy(head)
  head[14] = 8
  head[15] = 2
  const str = (s) => {
    const b = Buffer.from(s)
    return Buffer.concat([Buffer.from([b.length & 0x7f | (b.length > 127 ? 0x80 : 0), ...(b.length > 127 ? [b.length >> 7] : [])]), b])
  }
  const sentinel = Buffer.alloc(16, 0x30)
  return Buffer.concat([Buffer.from('ELF....junk'), head, str(go), str(Buffer.concat([sentinel, Buffer.from(mod), sentinel]).toString('latin1'))])
}

describe('edge notices (spec https pairing §7.3)', () => {
  it('reads the Go build info and lists every linked module with the Caddy licence and the checked hash', () => {
    const bin = fakeGoBinary('go1.27.3', 'path\tcaddy\nmod\tcaddy\t(devel)\t\ndep\tgithub.com/caddyserver/caddy/v2\tv2.11.9\th1:x\ndep\tgolang.org/x/net\tv0.40.0\th1:y\n')
    const info = goBuildInfo(bin)
    expect(info.go).toBe('go1.27.3')
    expect(info.deps.map((d) => d.path)).toEqual(['github.com/caddyserver/caddy/v2', 'golang.org/x/net'])
    const text = edgeNotices({ version: '2.11.9', arch: 'amd64', sha512: 'ab'.repeat(64), url: 'https://example/caddy.tar.gz', binary: bin })
    expect(text).toContain('Apache License 2.0')
    expect(text).toContain('golang.org/x/net v0.40.0')
    expect(text).toContain('ab'.repeat(64))
  })
})

describe('the VPS update replaces exactly the dirs the pack is made of (review M4)', () => {
  it("every top-level dir of a full pack is in the update's PACK_DIRS, and each of those comes from the pack", () => {
    const src = tmp()
    put(src, 'server/index.mjs')
    put(src, 'node/bin/node')
    put(src, 'engine/pack.json', JSON.stringify({ kind: 'core', plugins: { nissoMemory: 'p/nisso_memory' } }))
    put(src, 'engine/p/nisso_memory/__init__.py')
    put(src, 'engine/p/nisso_memory/__main__.py')
    for (const f of ['caddy', 'LICENSE', 'THIRD_PARTY_NOTICES']) put(src, `edge/${f}`)
    for (const f of ['mobile.html', 'desktop.html', 'sw.js', 'manifest.webmanifest', 'assets/a.js']) put(src, `web/${f}`)
    put(src, 'npm/sherpa-onnx-node/package.json')
    put(src, 'npm/sherpa-onnx-linux-x64/sherpa-onnx.node')
    const { files } = planPack({
      serverBuild: join(src, 'server'),
      nodeDir: join(src, 'node'),
      enginePackDir: join(src, 'engine'),
      edgeDir: join(src, 'edge'),
      webDir: join(src, 'web'),
      npmDir: join(src, 'npm'),
      units: { 'hermesapp-brain.service': '[Unit]\n' }
    })
    const top = [...new Set(files.map((f) => f.split('/')[0]))].sort()
    expect(top).toEqual([...PACK_DIRS].sort())
  })
})

