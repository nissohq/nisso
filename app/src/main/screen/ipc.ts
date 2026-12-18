import { IPC } from '../../shared/ipc'
import type { CuaStatus, ScreenSettingsPane, WorkPlace } from '../../shared/screen'
import type { ScreenHold } from './hold'
import { LocalizedError } from '../../shared/i18n/errors'

type Handler = (...args: never[]) => unknown

export interface ScreenIpcDeps {
  status: { get(profile?: string): Promise<CuaStatus> }
  place: { get(profile: string): Promise<WorkPlace>; set(profile: string, place: WorkPlace): Promise<WorkPlace> }
  hold: ScreenHold
  /** Opens an `x-apple.systempreferences:` url (main: shell.openExternal). */
  openSettings(url: string): Promise<void>
}

const PANES: Record<ScreenSettingsPane, string> = {
  screen: 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture',
  accessibility: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility',
  microphone: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone'
}

const profileArg = (v: unknown): string => {
  if (typeof v !== 'string' || !v.trim()) throw new LocalizedError('ipc.missingProfile')
  return v
}

/** IPC handlers of the Screen tab. Every channel is `denied` for the phone (shared/remote.ts). */
export function screenHandlers(deps: ScreenIpcDeps): Record<string, Handler> {
  return {
    [IPC.screenStatus]: (() => deps.status.get(undefined)) as Handler,
    [IPC.screenOpenSettings]: (async (pane: unknown) => {
      if (pane !== 'screen' && pane !== 'accessibility' && pane !== 'microphone') throw new LocalizedError('screen.unknownSetting')
      await deps.openSettings(PANES[pane])
    }) as Handler,
    [IPC.screenGetPlace]: (async (profile: unknown) => deps.place.get(profileArg(profile))) as Handler,
    [IPC.screenSetPlace]: (async (profile: unknown, place: unknown) => deps.place.set(profileArg(profile), place as WorkPlace)) as Handler,
    [IPC.screenHold]: (async (profile: unknown, held: unknown) => {
      deps.hold.set(profileArg(profile), held === true)
    }) as Handler,
    [IPC.screenHoldState]: (async () => deps.hold.state()) as Handler
  }
}
