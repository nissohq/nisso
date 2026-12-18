import { X } from 'lucide-react'
import type { ReactNode } from 'react'
import { useT } from '../i18n/I18nProvider'

/** The small window's header: the window is pulled by it. */
export function EdgeHead({ icon, title, sub, children }: { icon?: ReactNode; title: string; sub?: string; children?: ReactNode }) {
  const { t } = useT()
  return (
    <header className="edge-head">
      {icon}
      <div className="edge-head-text">
        <h1>{title}</h1>
        {sub && <p>{sub}</p>}
      </div>
      {children}
      <button type="button" className="edge-icon" aria-label={t('common.close')} title={t('common.close')} onClick={() => void window.nisso.edgeClose()}>
        <X size={16} strokeWidth={1.8} aria-hidden="true" />
      </button>
    </header>
  )
}
