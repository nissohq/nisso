import { ChevronRight } from 'lucide-react'
import { useId, useState } from 'react'
import { useT } from '../../i18n/I18nProvider'

/** The model's reasoning: a collapsed, muted block titled "Thinking". */
export function ReasoningPart({ text }: { text: string }) {
  const { t } = useT()
  const [open, setOpen] = useState(false)
  const bodyId = useId()
  if (!text) return null
  return (
    <div className="reasoning" data-open={open || undefined}>
      <button type="button" className="reasoning-head" aria-expanded={open} aria-controls={bodyId} onClick={() => setOpen((o) => !o)}>
        <ChevronRight className="chev" size={14} strokeWidth={1.6} aria-hidden />
        {t('chat.reasoning')}
      </button>
      {open && (
        <div id={bodyId} className="reasoning-body">
          {text}
        </div>
      )}
    </div>
  )
}
