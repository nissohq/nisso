import type { WorkPlace } from '../../../../shared/screen'
import { translateLive as tr } from '../../../../shared/i18n/errors'

export interface PlaceRow {
  key: WorkPlace | 'desktop'
  titleKey: string
  descKey: string
  /** Shown disabled with a "Later" label (Own desktop: the sandbox desktop has no macOS runtime yet). */
  later?: boolean
}

/** The "Where it works" rows, in ScreenPanel.dc.html's order and words. */
export const PLACE_ROWS: readonly PlaceRow[] = [
  { key: 'auto', titleKey: 'screen.place.auto.title', descKey: 'screen.place.auto.desc' },
  { key: 'browser', titleKey: 'screen.place.browser.title', descKey: 'screen.place.browser.desc' },
  { key: 'local', titleKey: 'screen.place.local.title', descKey: 'screen.place.local.desc' },
  { key: 'off', titleKey: 'screen.place.off.title', descKey: 'screen.place.off.desc' },
  { key: 'desktop', titleKey: 'screen.place.desktop.title', descKey: 'screen.place.desktop.desc', later: true }
]

export const placeTitle = (p: WorkPlace): string => {
  const row = PLACE_ROWS.find((r) => r.key === p)
  return row ? tr(row.titleKey) : ''
}

/** The line next to the dropdown. */
export function placeHint(p: WorkPlace, osVersion?: string): string {
  switch (p) {
    case 'local':
      return `${tr('screen.hint.local')}${osVersion ? ` · macOS ${osVersion}` : ''}`
    case 'off':
      return tr('screen.hint.off')
    case 'auto':
      return tr('screen.hint.auto')
    case 'browser':
      return tr('screen.hint.browser')
  }
}
