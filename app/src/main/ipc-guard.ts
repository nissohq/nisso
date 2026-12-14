import { ipcMain, type IpcMainInvokeEvent } from 'electron'
import { LocalizedError } from '../shared/i18n/errors'
import { isOwnRenderer } from './permissions'

let rendererUrl: string | null = null

/** Main sets this once, before any window exists: the packaged index.html, or the dev server's URL in development. */
export function setIpcRenderer(url: string | null): void {
  rendererUrl = url
}

/** Registers an IPC channel that answers only the top frame of our own page: never a pane iframe or another document. */
export function handleIpc(channel: string, fn: (...args: unknown[]) => unknown): void {
  ipcMain.handle(channel, async (e: IpcMainInvokeEvent, ...args: unknown[]) => {
    const f = e.senderFrame
    if (!rendererUrl || !f || f.parent !== null || !isOwnRenderer(f.url, rendererUrl)) throw new LocalizedError('common.noPermission')
    return fn(...args)
  })
}
