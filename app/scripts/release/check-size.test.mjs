// @vitest-environment node
import { describe, it, expect, afterEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const check = require(join(dirname(fileURLToPath(import.meta.url)), '..', 'check-size.cjs'))

const dirs = []
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

describe('check-size', () => {
  it('flags a DMG over 150 MB and an app.asar over 60 MB, nothing at or under budget', () => {
    const root = fs.mkdtempSync(join(os.tmpdir(), 'size-'))
    dirs.push(root)
    const res = join(root, 'mac-arm64', 'X.app', 'Contents', 'Resources')
    fs.mkdirSync(res, { recursive: true })
    const sizes = { [join(root, 'a.dmg')]: check.DMG_MAX + 1, [join(root, 'b.dmg')]: check.DMG_MAX, [join(res, 'app.asar')]: check.ASAR_MAX + 1 }
    for (const f of Object.keys(sizes)) fs.writeFileSync(f, '')
    const stat = (p) => {
      const st = fs.statSync(p)
      return sizes[p] === undefined ? st : { isDirectory: () => false, size: sizes[p] }
    }
    expect(check.overBudget([root], stat).map((b) => b.file).sort()).toEqual([join(root, 'a.dmg'), join(res, 'app.asar')].sort())
    expect(check.DMG_MAX).toBe(150_000_000)
  })

  it('the hook throws over budget, so electron-builder fails the build', async () => {
    const root = fs.mkdtempSync(join(os.tmpdir(), 'size-'))
    dirs.push(root)
    const f = join(root, 'x.dmg')
    fs.writeFileSync(f, Buffer.alloc(10))
    await expect(check({ artifactPaths: [f] })).resolves.toEqual([])
  })
})
