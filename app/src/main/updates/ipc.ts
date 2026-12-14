import { IPC } from '../../shared/ipc'
import { IDLE_UPDATE_STATE, type UpdateState } from '../../shared/updates'
import type { UpdateController } from './controller'

type Handler = (...args: never[]) => unknown

/**
 * IPC of the update banner and Settings › Updates (all `denied` for the phone). Before the controller exists,
 * and in a build that never updates (dev, no feed): `fallback` (the running version, the stored preference,
 * `enabled: false`), and restart is not-ready. Without a controller the automatic-download switch is still stored.
 */
export function updateHandlers(
  controller: () => UpdateController | null,
  fallback: () => UpdateState = () => ({ ...IDLE_UPDATE_STATE }),
  saveAutoDownload: (on: boolean) => void = () => undefined
): Record<string, Handler> {
  return {
    [IPC.updateState]: (() => controller()?.state() ?? fallback()) as Handler,
    [IPC.updateRestart]: ((force?: unknown) => controller()?.restart({ force: force === true }) ?? 'not-ready') as Handler,
    [IPC.updateCheck]: (() => controller()?.check() ?? fallback()) as Handler,
    [IPC.updateDownload]: (() => controller()?.download() ?? fallback()) as Handler,
    [IPC.updateSetAutoDownload]: ((on?: unknown) => {
      if (typeof on !== 'boolean') return controller()?.state() ?? fallback()
      const c = controller()
      if (c) return c.setAutoDownload(on)
      saveAutoDownload(on)
      return fallback()
    }) as Handler
  }
}
