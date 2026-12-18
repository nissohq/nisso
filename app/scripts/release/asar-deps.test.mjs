// @vitest-environment node
import { describe, it, expect, afterEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const { bareImports, closure, runtimeExcludes, ALWAYS_KEEP } = require(join(dirname(fileURLToPath(import.meta.url)), '..', 'asar-deps.cjs'))

const dirs = []
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

function pkg(root, name, deps = {}, extra = {}) {
  const d = join(root, 'node_modules', name)
  fs.mkdirSync(d, { recursive: true })
  fs.writeFileSync(join(d, 'package.json'), JSON.stringify({ name, version: '1.0.0', dependencies: deps, ...extra }))
  return d
}

describe('asar-deps', () => {
  it('bareImports: static, dynamic, require and require.resolve; no builtins, electron or relative paths', () => {
    const src = [
      'import { a } from "zod"; import x from "@scope/pkg/sub.js"; const y = await import("ws")',
      'const r = require("node-pty"); req.resolve("qrcode/package.json"); require("node:fs"); require("fs"); require("electron")',
      'import "./local.js"; const s = "x from \\", \\" y"'
    ]
    expect([...bareImports(src)].sort()).toEqual(['@scope/pkg', 'node-pty', 'qrcode', 'ws', 'zod'])
  })

  it('bareImports sees a createRequire handle called req("x") / _require("x"), not other calls', () => {
    expect([...bareImports(['const req = createRequire(import.meta.url); const pty = req("node-pty"); const q = _require("qrcode")'])].sort()).toEqual(['node-pty', 'qrcode'])
    expect([...bareImports(['prereq("zod"); request("ws")'])]).toEqual([])
  })

  it('the native packages are always kept, even when no import of them is visible', () => {
    expect(ALWAYS_KEEP).toEqual(['node-pty', 'sherpa-onnx-node'])
    const root = fs.mkdtempSync(join(os.tmpdir(), 'asar-deps-'))
    dirs.push(root)
    fs.writeFileSync(join(root, 'package.json'), JSON.stringify({ dependencies: { zod: '1', 'node-pty': '1', 'sherpa-onnx-node': '1' } }))
    pkg(root, 'zod')
    pkg(root, 'node-pty', { 'node-addon-api': '1' })
    pkg(root, 'node-addon-api')
    pkg(root, 'sherpa-onnx-node', {}, { optionalDependencies: { 'sherpa-onnx-darwin-arm64': '1', 'sherpa-onnx-linux-x64': '1' } })
    pkg(root, 'sherpa-onnx-darwin-arm64')
    fs.mkdirSync(join(root, 'out', 'main'), { recursive: true })
    fs.writeFileSync(join(root, 'out', 'main', 'index.js'), 'import { z } from "zod"\n')
    expect(runtimeExcludes(root)).toEqual([])
  })

  it('closure follows dependencies, optional deps and required peers, not optional peers', () => {
    const root = fs.mkdtempSync(join(os.tmpdir(), 'asar-deps-'))
    dirs.push(root)
    pkg(root, 'a', { b: '1' }, { peerDependencies: { react: '*', 'react-dom': '*' }, peerDependenciesMeta: { 'react-dom': { optional: true } } })
    pkg(root, 'b', {}, { optionalDependencies: { c: '1' } })
    pkg(root, 'c')
    pkg(root, 'react')
    pkg(root, 'react-dom')
    pkg(root, 'unrelated')
    expect([...closure(root, ['a'])].sort()).toEqual(['a', 'b', 'c', 'react'])
  })

  it('runtimeExcludes: production packages main/preload never load are excluded; a missing build throws', () => {
    const root = fs.mkdtempSync(join(os.tmpdir(), 'asar-deps-'))
    dirs.push(root)
    fs.writeFileSync(join(root, 'package.json'), JSON.stringify({ dependencies: { zod: '1', 'lucide-react': '1', react: '1' } }))
    expect(() => runtimeExcludes(root)).toThrow(/electron-vite build/)
    pkg(root, 'zod')
    pkg(root, 'lucide-react', {}, { peerDependencies: { react: '*' } })
    pkg(root, 'react')
    fs.mkdirSync(join(root, 'out', 'main'), { recursive: true })
    fs.writeFileSync(join(root, 'out', 'main', 'index.js'), 'import { z } from "zod"\n')
    expect(runtimeExcludes(root)).toEqual(['!**/node_modules/lucide-react/**', '!**/node_modules/react/**'])
  })
})
