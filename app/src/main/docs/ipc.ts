import { IPC } from '../../shared/ipc'
import type { Place } from '../../shared/files'
import { USER_AUTHOR } from '../../shared/docs'
import type { DocsService } from './service'
import { LocalizedError } from '../../shared/i18n/errors'

type Handler = (...args: never[]) => unknown

const str = (v: unknown): string => (typeof v === 'string' ? v : '')
const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [])
const hashArg = (v: unknown): string | null => (typeof v === 'string' && /^[0-9a-f]{64}$/.test(v) ? v : null)

export interface DocsIpcDeps {
  places: () => Promise<Place[]>
  /** Main: hidden window -> printToPDF -> save dialog. */
  exportPdf?: (path: string, html: string) => Promise<boolean>
  /** Main: hidden, script-less window -> printToPDF -> the bytes (for the phone; no dialog). */
  pdf?: (html: string) => Promise<Uint8Array>
  /** Presence of a bot the document was shared with (it is about to edit). */
  shareMs?: number
}

/** IPC handlers of the Documents page, of the Mac's window and of the phone alike (shared/remote.ts). Empty without the service. */
export function docsHandlers(docs: DocsService | undefined, deps: DocsIpcDeps | undefined): Record<string, Handler> {
  if (!docs || !deps) return {}
  return {
    // The Mac's table has the service; it overrides the core table's no (main/ipc.ts spreads it later).
    [IPC.docsAvailable]: (async () => true) as Handler,
    [IPC.docsPlaces]: (() => deps.places()) as Handler,
    [IPC.docsList]: ((path: unknown, showHidden: unknown) => docs.list(str(path), showHidden === true)) as Handler,
    [IPC.docOpen]: ((path: unknown) => docs.open(str(path))) as Handler,
    // The editor's saves are strict: a missing base hash never overwrites an existing file (it is a conflict).
    // `phone` is set by the phone's bridge only: a save to a file that is no longer there is refused (docs.gone).
    [IPC.docWrite]: ((path: unknown, text: unknown, base: unknown, phone: unknown) =>
      docs.write(str(path), str(text), hashArg(base), USER_AUTHOR, 'edit', undefined, true, phone === true)) as Handler,
    [IPC.docCreate]: ((dir: unknown, title: unknown) => docs.create(str(dir), str(title))) as Handler,
    [IPC.docMkdir]: ((parent: unknown, name: unknown) => docs.makeDir(str(parent), str(name))) as Handler,
    [IPC.docRename]: ((path: unknown, name: unknown) => docs.rename(str(path), str(name))) as Handler,
    [IPC.docMove]: ((paths: unknown, dest: unknown) => docs.move(strs(paths), str(dest))) as Handler,
    [IPC.docTrash]: ((paths: unknown) => docs.trash(strs(paths))) as Handler,
    [IPC.docSaveImage]: ((doc: unknown, bytes: unknown, name: unknown) =>
      docs.saveImage(str(doc), bytes instanceof Uint8Array ? bytes : new Uint8Array(), str(name))) as Handler,
    [IPC.docImage]: ((doc: unknown, src: unknown) => docs.imageData(str(doc), str(src))) as Handler,
    [IPC.docVersions]: ((path: unknown) => docs.versions(str(path))) as Handler,
    [IPC.docVersion]: ((path: unknown, id: unknown) => docs.versionText(str(path), str(id))) as Handler,
    [IPC.docRestore]: ((path: unknown, id: unknown, base: unknown) => docs.restore(str(path), str(id), hashArg(base))) as Handler,
    [IPC.docStash]: ((path: unknown, text: unknown) => docs.stash(str(path), str(text))) as Handler,
    [IPC.docToolsEnabled]: ((profile: unknown) => docs.docToolsEnabled(str(profile))) as Handler,
    [IPC.docSetToolsEnabled]: ((profile: unknown, on: unknown) => docs.setDocToolsEnabled(str(profile), on === true)) as Handler,
    [IPC.docWatch]: ((path: unknown) => docs.watch(str(path))) as Handler,
    [IPC.docUnwatch]: ((path: unknown) => docs.unwatch(str(path))) as Handler,
    [IPC.docLinks]: ((path: unknown) => docs.links(str(path))) as Handler,
    [IPC.docsPrefs]: (() => docs.prefs()) as Handler,
    [IPC.docSetFavorite]: ((path: unknown, on: unknown) => docs.setFavorite(str(path), on === true)) as Handler,
    [IPC.docShare]: (async (path: unknown, profile: unknown) => {
      const p = await docs.guard.check(str(path), { mustExist: true })
      const bot = str(profile).trim()
      if (!bot) throw new LocalizedError('common.pickBot')
      docs.setPresence(p, bot, deps.shareMs ?? 30 * 60 * 1000)
    }) as Handler,
    [IPC.docExportPdf]: (async (path: unknown, html: unknown) => {
      const p = await docs.guard.check(str(path), { mustExist: true })
      if (!deps.exportPdf) throw new LocalizedError('docs.noPdf')
      return deps.exportPdf(p, str(html))
    }) as Handler,
    [IPC.docPdf]: (async (path: unknown, html: unknown) => {
      await docs.guard.check(str(path), { mustExist: true })
      if (!deps.pdf) throw new LocalizedError('docs.noPdf')
      return deps.pdf(str(html))
    }) as Handler
  }
}
