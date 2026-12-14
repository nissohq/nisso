import { tMain } from './i18n'

/** The tray context-menu texts in the main-process language. */
export function trayLabels(count: number): { open: string; needsYou: string; signOut: string; quit: string } {
  return { open: tMain('tray.open'), needsYou: tMain('tray.needsYou', { count }), signOut: tMain('tray.signOut'), quit: tMain('tray.quit') }
}
