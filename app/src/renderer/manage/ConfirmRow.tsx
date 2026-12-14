import { useT } from '../i18n/I18nProvider'

/** Inline confirmation (not a modal): used before every destructive or irreversible the engine write. */
export function ConfirmRow({ text, onYes, onNo }: { text?: string; onYes: () => void; onNo: () => void }) {
  const { t } = useT()
  return (
    <div
      className="confirm-row"
      role="group"
      aria-label={t('manage.confirm.group')}
      onKeyDown={(e) => {
        // Escape = the safe answer.
        if (e.key !== 'Escape') return
        e.preventDefault()
        onNo()
      }}
    >
      <span>{text ?? t('manage.confirm.text')}</span>
      <button type="button" className="btn" onClick={onYes}>
        {t('manage.confirm.yes')}
      </button>
      <button type="button" className="btn-ghost" onClick={onNo}>
        {t('common.cancel')}
      </button>
    </div>
  )
}
