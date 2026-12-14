import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { promisify } from 'node:util'

/** The Mac's mark of what came from elsewhere, as a browser's downloads have it: before such a file is opened or run, macOS asks. */
export async function quarantine(file: string): Promise<void> {
  if (process.platform !== 'darwin') return
  const value = `0081;${Math.floor(Date.now() / 1000).toString(16).padStart(8, '0')};Nisso;${randomUUID().toUpperCase()}`
  await promisify(execFile)('/usr/bin/xattr', ['-w', 'com.apple.quarantine', value, file], { timeout: 10_000 })
}
