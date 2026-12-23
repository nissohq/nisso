import fs from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'

/** Moves a path to the user's Trash (freedesktop.org's layout), as macOS's own does it for the Mac app. */
export async function moveToTrash(path: string, base = join(homedir(), '.local/share/Trash'), now = new Date()): Promise<void> {
  const [files, info] = [join(base, 'files'), join(base, 'info')]
  await fs.mkdir(files, { recursive: true, mode: 0o700 })
  await fs.mkdir(info, { recursive: true, mode: 0o700 })
  for (let n = 1; ; n++) {
    const name = n === 1 ? basename(path) : `${basename(path)}.${n}`
    const note = join(info, `${name}.trashinfo`)
    try {
      // Made first and alone: two things of one name never land on each other.
      await fs.writeFile(note, `[Trash Info]\nPath=${encodeURI(path)}\nDeletionDate=${now.toISOString().slice(0, 19)}\n`, { flag: 'wx', mode: 0o600 })
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'EEXIST') continue
      throw e
    }
    const to = join(files, name)
    try {
      await fs.rename(path, to)
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EXDEV') {
        await fs.rm(note, { force: true })
        throw e
      }
      await fs.cp(path, to, { recursive: true, errorOnExist: true, force: false })
      await fs.rm(path, { recursive: true })
    }
    return
  }
}
