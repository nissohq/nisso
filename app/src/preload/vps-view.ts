import { contextBridge, ipcRenderer } from 'electron'
import type { OtherMachine } from '../shared/machines-inbox'
import { VPS_VIEW, type VpsViewApi } from '../shared/vps-view'

// The page is the VPS's, not the app's: it gets these and nothing of `window.nisso` (main/homebase/vps-view-host.ts
// checks what comes from it). Nothing else is imported here: a sandboxed preload cannot load a second file.
const api: VpsViewApi = {
  info: () => ipcRenderer.invoke(VPS_VIEW.info),
  go: (to) => ipcRenderer.send(VPS_VIEW.go, to),
  ready: () => ipcRenderer.send(VPS_VIEW.ready),
  onClose: (cb) => {
    const on = (_e: unknown, id: unknown): void => void (typeof id === 'number' && cb(id))
    ipcRenderer.on(VPS_VIEW.close, on)
    return () => void ipcRenderer.removeListener(VPS_VIEW.close, on)
  },
  closeResult: (id, handled) => ipcRenderer.send(VPS_VIEW.closeResult, id, handled),
  onOpenItem: (cb) => {
    const on = (_e: unknown, key: unknown): void => void (typeof key === 'string' && cb(key))
    ipcRenderer.on(VPS_VIEW.open, on)
    return () => void ipcRenderer.removeListener(VPS_VIEW.open, on)
  },
  others: () => ipcRenderer.invoke(VPS_VIEW.others),
  onOthers: (cb) => {
    const on = (_e: unknown, m: OtherMachine[]): void => cb(m)
    ipcRenderer.on(VPS_VIEW.othersChanged, on)
    return () => void ipcRenderer.removeListener(VPS_VIEW.othersChanged, on)
  },
  openThere: (key) => ipcRenderer.send(VPS_VIEW.openThere, key)
}
contextBridge.exposeInMainWorld('nissoHost', api)
