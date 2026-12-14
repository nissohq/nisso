import { Plus } from 'lucide-react'
import { useT } from '../i18n/I18nProvider'
import { isMobile } from '../mobile/platform'

/** The phone's composer is one row: files, model and place are behind this button. Nothing on the desktop. */
export function ComposerMore({ open, onToggle }: { open: boolean; onToggle: () => void }) {
  const { t } = useT()
  if (!isMobile()) return null
  return (
    <button type="button" className="composer-more" aria-label={t('mobile.composer.more')} aria-expanded={open} onClick={onToggle}>
      <Plus size={21} strokeWidth={1.8} aria-hidden="true" />
    </button>
  )
}

/** On the composer's root: the phone's styles hide the tools while it is "closed". */
export const moreAttr = (open: boolean): { 'data-more'?: 'open' | 'closed' } => (isMobile() ? { 'data-more': open ? 'open' : 'closed' } : {})
