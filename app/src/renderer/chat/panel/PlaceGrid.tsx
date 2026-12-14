import { Ban, Check, Globe, Monitor, Sparkles, SquareTerminal, type LucideIcon } from 'lucide-react'
import type { KeyboardEvent } from 'react'
import type { WorkPlace } from '../../../shared/screen'
import { PLACE_ROWS, type PlaceRow } from './screen/places'
import './placeGrid.css'
import { useT } from '../../i18n/I18nProvider'

const ICON: Record<PlaceRow['key'], LucideIcon> = { auto: Sparkles, browser: Globe, local: Monitor, off: Ban, desktop: SquareTerminal }

/**
 * "Where it works" as a grid of tiles (one radio per place; Own desktop greyed out with "Later").
 * `compact` drops the descriptions into the tooltip, for the Screen tab's header.
 */
export function PlaceGrid({ place, onPick, disabled, compact }: { place: WorkPlace | null; onPick: (p: WorkPlace) => void; disabled?: boolean; compact?: boolean }) {
  const { t } = useT()
  const choose = (r: PlaceRow) => {
    if (disabled || r.later || r.key === 'desktop' || r.key === place) return
    onPick(r.key)
  }
  const keys = (e: KeyboardEvent, r: PlaceRow) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault()
      choose(r)
    }
  }
  return (
    <div className={`pg${compact ? ' pg-compact' : ''}`} role="radiogroup" aria-label={t('screen.placeLabel')} aria-disabled={disabled || undefined}>
      {PLACE_ROWS.map((r) => {
        const on = r.key === place
        const Icon = ICON[r.key]
        const off = r.later || disabled
        return (
          <div
            key={r.key}
            role="radio"
            aria-checked={on}
            aria-disabled={off || undefined}
            aria-label={t(r.titleKey)}
            title={compact ? t(r.descKey) : undefined}
            tabIndex={r.later ? -1 : 0}
            className={`pg-tile${on ? ' is-on' : ''}${r.later ? ' is-later' : ''}`}
            onClick={() => choose(r)}
            onKeyDown={(e) => keys(e, r)}
          >
            <span className="pg-head">
              <Icon size={15} strokeWidth={1.8} className="pg-ico" aria-hidden />
              <span className="pg-title">{t(r.titleKey)}</span>
              {on && <Check size={13} strokeWidth={2.4} className="pg-check" aria-hidden />}
              {r.later && <span className="pg-later">{t('screen.later')}</span>}
            </span>
            {!compact && <span className="pg-desc">{t(r.descKey)}</span>}
          </div>
        )
      })}
    </div>
  )
}
