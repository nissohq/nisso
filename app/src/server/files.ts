import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { inside } from '../main/engine/paths'
import { createFileSearch } from '../main/files/file-search'
import { createFsService } from '../main/files/fs-service'
import type { DocumentRoot } from '../shared/admin'

/** The server's own programs and data beside the owner's files (core/vps/units.ts): not files to look at or change. */
const OWN_DIRS = ['brain', 'brain-app', 'edge', 'edge-data', 'engine-pack', 'memory-pack', 'node', 'units']

/** The files of a server as the Mac app's view of it shows them: the owner's, without what the server itself is made of. */
export function serverFiles(home: string, dataDir: string, documentRoots: () => DocumentRoot[]) {
  const own = [dataDir, ...OWN_DIRS.map((n) => join(home, n))]
  // A new server has no document folder yet: without it the documents would open at the server's home.
  for (const r of documentRoots()) {
    if (!inside(r.path, home)) continue
    try {
      mkdirSync(r.path, { recursive: true })
    } catch (e) {
      console.error('No document folder:', e instanceof Error ? e.message : e)
    }
  }
  const fsv = createFsService(home, { sensitiveDirs: () => own, documentRoots })
  const places = () => fsv.places()
  const listDir = async (path: string, showHidden: boolean) => {
    const r = await fsv.listDir(path, showHidden)
    return { ...r, entries: r.entries.filter((e) => !own.includes(e.path)) }
  }
  return { own, places, listDir, search: createFileSearch({ listDir, places }) }
}
