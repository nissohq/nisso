import { execFile } from 'node:child_process'
import fs from 'node:fs'
import { isAbsolute, join, relative, resolve, dirname, sep } from 'node:path'
import { promisify } from 'node:util'
import { LocalizedError } from '../../shared/i18n/errors'

const run = promisify(execFile)

/** Unpacks `archive` into the existing `destDir`. */
export type Extractor = (archive: string, destDir: string) => Promise<void>

/** macOS bsdtar: auto-detects gzip/xz (built in), strips leading `/` and refuses `..` members by default. Packs are
 * `.tar.xz`: this bsdtar has no built-in zstd and would need a `zstd` binary on PATH (Task 15 audit). */
export const systemTarExtract: Extractor = async (archive, destDir) => {
  await run('/usr/bin/tar', ['-xf', archive, '-C', destDir], { env: { PATH: '/usr/bin:/bin', COPYFILE_DISABLE: '1' } })
}

/** `engine.packInvalid` when a symlink under `dir` has an absolute target or points outside `dir`
 * (an extracted pack must be self-contained and relocatable). */
export function assertNoEscapingLinks(dir: string): void {
  const root = resolve(dir)
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name)
      if (e.isSymbolicLink()) {
        const link = fs.readlinkSync(p)
        // Absolute targets are refused outright: they do not survive the pack being moved.
        if (isAbsolute(link)) throw new LocalizedError('engine.packInvalid')
        const rel = relative(root, resolve(dirname(p), link))
        if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new LocalizedError('engine.packInvalid')
      } else if (e.isDirectory()) walk(p)
    }
  }
  walk(root)
}
