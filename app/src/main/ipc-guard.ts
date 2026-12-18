import { AsyncLocalStorage } from 'node:async_hooks'
import { ipcMain, type IpcMainInvokeEvent, type WebContents } from 'electron'
import { LocalizedError } from '../shared/i18n/errors'
import { isEdgeSender } from './edge/edge-window'
import { isOwnRenderer } from './permissions'

type Handler = (...args: unknown[]) => unknown

let rendererUrl: string | null = null

/** Main sets this once, before any window exists: the packaged index.html, or the dev server's URL in development. */
export function setIpcRenderer(url: string | null): void {
  rendererUrl = url
}

const asking = new AsyncLocalStorage<WebContents>()

/** The page whose call is being answered. */
export const askingPage = (): WebContents | undefined => asking.getStore()

/** Registers an IPC channel that answers only the top frame of our own page: never a pane iframe or another document.
 * `edgeFn` answers the edge windows instead, where they are a client of their own. */
export function handleIpc(channel: string, fn: Handler, edgeFn: Handler = fn): void {
  ipcMain.handle(channel, async (e: IpcMainInvokeEvent, ...args: unknown[]) => {
    const f = e.senderFrame
    if (!rendererUrl || !f || f.parent !== null || !isOwnRenderer(f.url, rendererUrl)) throw new LocalizedError('common.noPermission')
    return asking.run(e.sender, () => (isEdgeSender(e.sender) ? edgeFn(...args) : fn(...args)))
  })
}
