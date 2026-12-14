import type { WorkPlace } from '../../../shared/screen'

/** "Where it works" rows, after ScreenPanel.dc.html (label, description in the menu, hint line in the Screen tab). */
export const PLACE_LABEL_KEYS: Record<WorkPlace, string> = {
  auto: 'screen.place.auto.title',
  browser: 'screen.place.browser.title',
  local: 'screen.place.local.title',
  off: 'screen.place.off.title'
}
