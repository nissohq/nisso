// "Which bot should work on it?": pick a bot, write what it should do, hand the document over.
import { useEffect, useRef, useState } from 'react'
import type { BotName } from '../../shared/home'
import { botColor } from '../ui/botColor'
import { useT } from '../i18n/I18nProvider'

interface Props {
  bots: BotName[]
  initial?: string
  quote?: string
  onCancel(): void
  onGo(bot: string, message: string): void
}

export function SharePopover({ bots, initial, quote, onCancel, onGo }: Props) {
  const { t } = useT()
  const [bot, setBot] = useState<string | undefined>(initial ?? bots[0]?.name)
  const [msg, setMsg] = useState(quote ? t('docs.share.quotePrefix', { quote: quote.trim() }) : '')
  const box = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!bot && bots[0]) setBot(bots[0].name)
  }, [bots, bot])
  useEffect(() => {
    const down = (e: MouseEvent) => {
      if (!box.current?.contains(e.target as Node)) onCancel()
    }
    document.addEventListener('mousedown', down)
    return () => document.removeEventListener('mousedown', down)
  }, [onCancel])
  const chosen = bots.find((b) => b.name === bot)
  return (
    <div ref={box} className="dc-share" role="dialog" aria-label={t('docs.share.label')} onKeyDown={(e) => e.key === 'Escape' && onCancel()}>
      <b className="dc-share-title">{t('docs.share.title')}</b>
      <div className="dc-share-bots">
        {bots.length === 0 && <span className="dc-share-note">{t('docs.share.noBots')}</span>}
        {bots.map((b) => (
          <button key={b.name} type="button" className={`dc-chip${b.name === bot ? ' is-on' : ''}`} aria-pressed={b.name === bot} onClick={() => setBot(b.name)}>
            <span className="dc-dot" style={{ width: 18, height: 18, fontSize: 9, background: botColor(b.name) }}>
              {b.displayName.trim()[0]?.toUpperCase()}
            </span>
            {b.displayName}
          </button>
        ))}
      </div>
      <textarea className="dc-share-msg" rows={3} aria-label={t('docs.share.messageLabel')} placeholder={t('docs.share.messagePlaceholder')} value={msg} onChange={(e) => setMsg(e.target.value)} />
      <p className="dc-share-note">{t('docs.share.note')}</p>
      <div className="dc-share-foot">
        <button type="button" className="dc-btn dc-btn-ghost" onClick={onCancel}>
          {t('common.cancel')}
        </button>
        <button type="button" className="dc-btn dc-btn-primary" disabled={!chosen} onClick={() => chosen && onGo(chosen.name, msg)}>
          {t('docs.share.handOver', { name: chosen?.displayName ?? '…' })}
        </button>
      </div>
    </div>
  )
}
