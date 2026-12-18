import { homedir } from 'node:os'
import { writeFile } from 'node:fs/promises'
import { app, BrowserWindow, dialog, shell } from 'electron'
import { IPC } from '../../shared/ipc'
import { broadcaster } from '../broadcast-electron'
import { isEdgeWindow } from '../edge/edge-window'
import { currentDocumentRoots } from '../prefs'
import { createFsService } from '../files/fs-service'
import { docsHandlers, type DocsIpcDeps } from './ipc'
import { createDocsService, type DocsService } from './service'
import { appEnv } from '../app-env'

/**
 * Dev only: NISSO_DOCS_HOME=<dir> makes the Documents places (and every write) live under that folder instead
 * of the real home, so a dev instance can be filled with sample documents without touching the user's files.
 */
export function docsHome(): string {
  const dev = !app.isPackaged ? appEnv('DOCS_HOME') : undefined
  return dev && dev.trim() ? dev : homedir()
}

let svc: DocsService | null = null
let deps: DocsIpcDeps | null = null

/** The renderer's HTML under a policy of its own (a meta in front lands in the head): a document may come from anyone,
 * and a remote image in it would tell its author that, when and from where it was printed. */
export function printablePage(html: string): string {
  return `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'">${html}`
}

/** Hidden, script-less window -> PDF -> save dialog. */
async function exportPdf(path: string, html: string): Promise<boolean> {
  const win = new BrowserWindow({ show: false, webPreferences: { sandbox: true, javascript: false, contextIsolation: true } })
  try {
    await win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(printablePage(html))}`)
    const pdf = await win.webContents.printToPDF({ printBackground: true, pageSize: 'A4' })
    const focused = BrowserWindow.getFocusedWindow()
    const owner = focused && !isEdgeWindow(focused) ? focused : null
    const opts = { defaultPath: path.replace(/\.(md|markdown)$/i, '.pdf'), filters: [{ name: 'PDF', extensions: ['pdf'] }] }
    const r = owner ? await dialog.showSaveDialog(owner, opts) : await dialog.showSaveDialog(opts)
    if (r.canceled || !r.filePath) return false
    await writeFile(r.filePath, pdf)
    return true
  } finally {
    win.destroy()
  }
}

/** The one documents service of the app (lazy: created on first use, after userData is set). */
export function docsService(): DocsService {
  if (svc) return svc
  const home = docsHome()
  const fsv = createFsService(home, { sensitiveDirs: () => [app.getPath('userData')], documentRoots: currentDocumentRoots })
  svc = createDocsService({
    home,
    places: () => fsv.places(),
    dataDir: app.getPath('userData'),
    trash: (p) => shell.trashItem(p),
    sensitiveDirs: () => [app.getPath('userData')],
    onChange: (c) => broadcaster.send(IPC.docChanged, c),
    onPresence: (path, bot) => broadcaster.send(IPC.docPresence, { path, bot })
  })
  deps = { places: () => fsv.places(), exportPdf }
  app.on('before-quit', () => svc?.stop())
  return svc
}

/** The Documents IPC table; the service is created on the first call (so building the table needs no Electron). */
export function wiredDocsHandlers(): Record<string, (...args: never[]) => unknown> {
  const keys = Object.keys(docsHandlers({} as DocsService, { places: async () => [] }))
  return Object.fromEntries(
    keys.map((k) => [
      k,
      (...args: never[]) => {
        const s = docsService()
        return docsHandlers(s, deps!)[k](...args)
      }
    ])
  )
}
