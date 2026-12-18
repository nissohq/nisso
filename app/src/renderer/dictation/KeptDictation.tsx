import { useState, useSyncExternalStore } from 'react'
import { useT } from '../i18n/I18nProvider'
import { errorText } from '../ui/errorText'
import { dropTake, keptTakes, subscribeTakes, transcribe, type Take } from './takes'
import './dictation.css'

/** What was said for a conversation or a document that is not on the screen any more: never lost, and never put elsewhere. */
export function KeptDictation() {
  const takes = useSyncExternalStore(subscribeTakes, keptTakes)
  if (!takes.length) return null
  return (
    <div className="mic-kept" role="status">
      {takes.map((x) => (
        <Kept key={x.id} take={x} />
      ))}
    </div>
  )
}

function Kept({ take }: { take: Take }) {
  const { t } = useT()
  const [copied, setCopied] = useState(false)
  const isText = take.phase === 'text'
  const isEmpty = take.phase === 'note'
  return (
    <section className="mic-kept-one">
      <b>{t(isText ? 'dictation.kept.title' : 'dictation.kept.titleFailed')}</b>
      <p className="mic-why">{take.phase === 'failed' ? errorText(take.error) : t(isEmpty ? 'dictation.card.nothing' : 'dictation.kept.why')}</p>
      {isText && <p className="mic-kept-text">{take.text}</p>}
      <div className="mic-actions">
        <button type="button" className="btn-outline" onClick={() => dropTake(take.id)}>
          {t('dictation.card.drop')}
        </button>
        {isText ? (
          <button
            type="button"
            className="btn"
            onClick={() =>
              void window.nisso.copyText(take.text).then(
                () => setCopied(true),
                () => setCopied(false)
              )
            }
          >
            {t(copied ? 'dictation.kept.copied' : 'dictation.kept.copy')}
          </button>
        ) : isEmpty ? null : (
          <button type="button" className="btn" onClick={() => void transcribe(take.id)}>
            {t('dictation.card.retry')}
          </button>
        )}
      </div>
    </section>
  )
}
