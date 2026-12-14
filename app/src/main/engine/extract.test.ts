// @vitest-environment node
import { describe, it, expect, beforeEach } from 'vitest'
import fs from 'node:fs'
import { join } from 'node:path'
import { decodeError } from '../../shared/i18n/errors'
import { execFileSync } from 'node:child_process'
import { assertNoEscapingLinks, systemTarExtract } from './extract'
import { isolateHome } from './fixtures'

const codeOf = (fn: () => unknown): string | null => {
  try {
    fn()
  } catch (e) {
    return decodeError(e)?.code ?? null
  }
  return null
}

describe('assertNoEscapingLinks', () => {
  let dir: string
  beforeEach(() => {
    dir = join(isolateHome(), 'pack dir')
    fs.mkdirSync(join(dir, 'bin'), { recursive: true })
    fs.writeFileSync(join(dir, 'bin', 'python3.12'), '')
  })

  it('accepts relative links inside the pack', () => {
    fs.symlinkSync('python3.12', join(dir, 'bin', 'python3'))
    fs.symlinkSync('../bin/python3', join(dir, 'bin', 'python'))
    expect(codeOf(() => assertNoEscapingLinks(dir))).toBeNull()
  })

  it('rejects a relative link that leaves the pack', () => {
    fs.symlinkSync('../../outside', join(dir, 'bin', 'x'))
    expect(codeOf(() => assertNoEscapingLinks(dir))).toBe('engine.packInvalid')
  })

  it('rejects every absolute target, even one inside the pack', () => {
    fs.symlinkSync('/usr/bin/true', join(dir, 'bin', 'a'))
    expect(codeOf(() => assertNoEscapingLinks(dir))).toBe('engine.packInvalid')
    fs.rmSync(join(dir, 'bin', 'a'))
    fs.symlinkSync(join(dir, 'bin', 'python3.12'), join(dir, 'bin', 'b'))
    expect(codeOf(() => assertNoEscapingLinks(dir))).toBe('engine.packInvalid')
  })
})

describe('systemTarExtract', () => {
  // Task 15 audit: macOS /usr/bin/tar has built-in gzip and xz (liblzma), but no built-in zstd (it shells out to a
  // `zstd` binary a stranger's Mac lacks). The pack format is therefore .tar.xz. A local archive, no network.
  it('extracts a .tar.xz pack with a PATH that has no zstd/xz binary', async () => {
    const root = join(isolateHome(), 'x dir')
    const src = join(root, 'src')
    fs.mkdirSync(join(src, 'hermes', 'bin'), { recursive: true })
    fs.writeFileSync(join(src, 'pack.json'), '{"id":"e-test"}')
    fs.writeFileSync(join(src, 'hermes', 'bin', 'hermes'), '#!/bin/sh\n', { mode: 0o755 })
    const archive = join(root, 'pack.tar.xz')
    execFileSync('/usr/bin/tar', ['-cJf', archive, '-C', src, '.'], { env: { PATH: '/usr/bin:/bin', COPYFILE_DISABLE: '1' } })
    const dest = join(root, 'out dir')
    fs.mkdirSync(dest)
    await systemTarExtract(archive, dest)
    expect(fs.readFileSync(join(dest, 'pack.json'), 'utf8')).toBe('{"id":"e-test"}')
    expect(fs.statSync(join(dest, 'hermes', 'bin', 'hermes')).mode & 0o111).not.toBe(0)
  })
})
