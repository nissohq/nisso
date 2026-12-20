import { homedir } from 'node:os'
import { resolve } from 'node:path'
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
import { LocalizedError } from '../../shared/i18n/errors'

/** The largest PDF the phone gets: it travels over the phone's link as one answer. */
export const MAX_PDF_BYTES = 20 * 1024 * 1024

/**
 * Dev only: NISSO_DOCS_HOME=<dir> makes the Documents places (and every write) live under that folder instead
 * of the real home, so a dev instance can be filled with sample documents without touching the user's files.
 */
export function docsHome(): string {
  const dev = !app.isPackaged ? appEnv('DOCS_HOME') : undefined
  return dev && dev.trim() ? dev : homedir()
}

/** The owner's document folders as absolute paths (`~` is the Documents home): where a phone may write. */
export function documentFolders(): string[] {
  const home = docsHome()
  return currentDocumentRoots().map((r) => {
    const p = String(r.path ?? '')
    if (p === '~') return resolve(home)
    if (p.startsWith('~/')) return resolve(home, p.slice(2))
    return resolve(p)
  })
}

let svc: DocsService | null = null
let deps: DocsIpcDeps | null = null

/** The renderer's HTML under a policy of its own (a meta in front lands in the head): a document may come from anyone,
 * and a remote image in it would tell its author that, when and from where it was printed. */
export function printablePage(html: string): string {
  return `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'">${html}`
}

type PdfContents = Pick<BrowserWindow['webContents'], 'printToPDF' | 'setWindowOpenHandler'> & {
  on(event: 'will-navigate' | 'will-redirect' | 'will-frame-navigate', listener: (e: { preventDefault(): void }) => void): unknown
  session: { webRequest: Pick<Electron.WebRequest, 'onBeforeRequest'> }
}
type PdfWindow = Pick<BrowserWindow, 'loadURL' | 'destroy'> & { webContents: PdfContents }
type PdfWindowClass = new (opts: Electron.BrowserWindowConstructorOptions) => PdfWindow

/** The PDF windows' own in-memory session: blocking requests there leaves the app's windows alone. */
const PDF_PARTITION = 'nisso-pdf'
/** The pages being printed now: the only requests their session lets through. */
const printing = new Map<string, number>()
// A data: URL leaks nothing and is what the page and its pictures are made of; everything else is refused.
const onlyPrinting = (d: { url: string }, cb: (r: { cancel?: boolean }) => void) =>
  cb({ cancel: !(d.url.startsWith('data:') || printing.has(d.url)) })

/**
 * Hidden, script-less window -> PDF bytes. Refused over `limit` (the window is gone either way). A document may come from
 * anyone: the window may not leave its page (a <meta refresh>, a link), open another, or fetch anything else.
 */
export async function renderPdf(html: string, Win: PdfWindowClass = BrowserWindow, limit = MAX_PDF_BYTES): Promise<Uint8Array> {
  const win = new Win({ show: false, webPreferences: { sandbox: true, javascript: false, contextIsolation: true, partition: PDF_PARTITION } })
  const url = `data:text/html;charset=utf-8,${encodeURIComponent(printablePage(html))}`
  printing.set(url, (printing.get(url) ?? 0) + 1)
  try {
    const stay = (e: { preventDefault(): void }) => e.preventDefault()
    win.webContents.on('will-navigate', stay)
    win.webContents.on('will-redirect', stay)
    win.webContents.on('will-frame-navigate', stay)
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    win.webContents.session.webRequest.onBeforeRequest(onlyPrinting)
    await win.loadURL(url)
    const pdf = await win.webContents.printToPDF({ printBackground: true, pageSize: 'A4' })
    if (pdf.length > limit) throw new LocalizedError('docs.pdfTooLarge')
    return new Uint8Array(pdf.buffer, pdf.byteOffset, pdf.length)
  } finally {
    const left = (printing.get(url) ?? 1) - 1
    if (left > 0) printing.set(url, left)
    else printing.delete(url)
    win.destroy()
  }
}

/** The PDF -> save dialog. */
async function exportPdf(path: string, html: string): Promise<boolean> {
  const pdf = await renderPdf(html, BrowserWindow, Infinity)
  const focused = BrowserWindow.getFocusedWindow()
  const owner = focused && !isEdgeWindow(focused) ? focused : null
  const opts = { defaultPath: path.replace(/\.(md|markdown)$/i, '.pdf'), filters: [{ name: 'PDF', extensions: ['pdf'] }] }
  const r = owner ? await dialog.showSaveDialog(owner, opts) : await dialog.showSaveDialog(opts)
  if (r.canceled || !r.filePath) return false
  await writeFile(r.filePath, pdf)
  return true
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
  deps = { places: () => fsv.places(), exportPdf, pdf: (html) => renderPdf(html) }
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
