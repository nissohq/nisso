import fs from 'node:fs'
import { join } from 'node:path'
import { isMap, parseDocument } from 'yaml'

/**
 * Sets (or with null removes) the shown name of a bot other than the main one, in its `profile.yaml`. The engine reads it
 * there, but has no call that writes it: its rename sets it for the default profile only (hermes_cli/profiles.py
 * `rename_profile`), and for another one it changes the id.
 */
export function setDisplayName(profileDir: string, name: string | null): void {
  const file = join(profileDir, 'profile.yaml')
  let text = ''
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
  }
  const doc = parseDocument(text, { logLevel: 'error' })
  if (doc.errors.length || (doc.contents !== null && !isMap(doc.contents))) throw new Error('profile.yaml cannot be read')
  if (name === null) {
    if (!doc.has('display_name')) return
    doc.delete('display_name')
  } else doc.set('display_name', name)
  const tmp = `${file}.${process.pid}.tmp`
  try {
    fs.writeFileSync(tmp, doc.toString({ lineWidth: 0 }), { mode: 0o600 })
    fs.renameSync(tmp, file)
  } catch (e) {
    fs.rmSync(tmp, { force: true })
    throw e
  }
}
