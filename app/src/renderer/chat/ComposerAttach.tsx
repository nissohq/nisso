import { Paperclip, X } from 'lucide-react'
import { useRef, type CSSProperties } from 'react'
import { useT } from '../i18n/I18nProvider'
import { isMobile } from '../mobile/platform'
import type { Attachment } from './shelf'

export function AttachButton({ onFiles }: { onFiles: (files: File[]) => void }) {
  const { t } = useT()
  const input = useRef<HTMLInputElement>(null)
  return (
    <>
      <button type="button" className="composer-attach" aria-label={t('chat.attach.button')} title={t('chat.attach.button')} onClick={() => input.current?.click()}>
        <Paperclip size={15} strokeWidth={1.6} aria-hidden />
      </button>
      <input
        ref={input}
        type="file"
        multiple
        hidden
        tabIndex={-1}
        onChange={(e) => {
          const files = Array.from(e.target.files ?? [])
          e.target.value = ''
          if (files.length) onFiles(files)
        }}
      />
    </>
  )
}

/** What a screen reader is told of a running upload: each quarter, not every percent. */
const quarter = (share: number): number => Math.floor(share * 4) * 25

export function AttachChips({ items, error, waitsForLoad, onRemove }: { items: Attachment[]; error: string | null; waitsForLoad?: boolean; onRemove: (id: number) => void }) {
  const { t } = useT()
  if (!items.length && !error) return null
  const going = items.find((a) => a.share !== null)
  return (
    <div className="composer-chips">
      {items.map((a) => (
        <span key={a.id} className={`composer-chip${a.isGone ? ' gone' : a.path ? '' : a.share === null ? ' busy' : ' going'}`} style={a.share === null ? undefined : ({ '--share': a.share } as CSSProperties)}>
          <span className="composer-chip-name">{a.name}</span>
          {a.share !== null && (
            <span className="composer-chip-share" aria-hidden>
              {t('chat.attach.percent', { percent: Math.floor(a.share * 100) })}
            </span>
          )}
          {a.isGone && <span className="composer-chip-again">{t('chat.attach.again')}</span>}
          <button type="button" className="composer-chip-x" aria-label={t(a.path || a.isGone ? 'chat.attach.remove' : 'chat.attach.stop', { name: a.name })} onClick={() => onRemove(a.id)}>
            <X size={11} strokeWidth={1.8} aria-hidden />
          </button>
        </span>
      ))}
      {isMobile() && items.some((a) => a.isBig && !a.path && !a.isGone) && (
        <span className="composer-attach-note" role="status">
          {t('chat.attach.keepOpen')}
        </span>
      )}
      {waitsForLoad && (
        <span className="composer-attach-note" role="status">
          {t('chat.attach.waitsForLoad')}
        </span>
      )}
      <span className="sr-only" role="status">
        {going && t('chat.attach.progress', { name: going.name, percent: quarter(going.share!) })}
      </span>
      {error && (
        <span className="composer-attach-error" role="alert">
          {error}
        </span>
      )}
    </div>
  )
}
