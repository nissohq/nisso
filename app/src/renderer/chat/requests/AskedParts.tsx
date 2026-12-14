import { Fragment, useEffect, useRef, useState } from 'react'
import { FOREIGN, type AskedPart } from '../../../shared/asked'
import { useT } from '../../i18n/I18nProvider'

const LABEL_KEYS = { tool: 'chat.asked.tool', command: 'chat.asked.command', argument: 'chat.asked.argument', reason: 'chat.asked.reason' } as const

/** Has all of a guest's request been on the screen? Spread `parts` on its <AskedParts>. Another request, or a change in it, begins again. */
export function useSeen(id: string | undefined, asked: AskedPart[] | null | undefined): { seen: boolean; parts: { seenKey: string; onSeen: (key: string) => void } } {
  const seenKey = JSON.stringify([id, asked])
  const [done, setDone] = useState<string | null>(null)
  return { seen: done === seenKey, parts: { seenKey, onSeen: setDone } }
}

/** What `visible` puts in place of something unseen. */
const SIGN = /(⏎(?:×\d+)?|␠×\d+|\\u(?:[0-9A-F]{4}|\{[0-9A-F]+\}))/

/** Pieces short enough to fit on any screen at once. */
const pieces = (text: string): string[] => text.match(/[^\n]{1,200}\n?|\n/gu) ?? []

// <bdo>: right-to-left letters stay in the order they run.
const Seeable = ({ text }: { text: string }) => (
  <bdo dir="ltr">
    {pieces(text).map((s, i) => (
      <span key={i} data-chunk="">
        {s.split(SIGN).map((x, j) => (j % 2 ? <span key={j} className="asked-sign">{x}</span> : x))}
      </span>
    ))}
  </bdo>
)

/** A name with its letters of another alphabet marked. */
const Marked = ({ name }: { name: string }) => (
  <bdo dir="ltr" className="asked-name">
    {[...name].map((c, i) => (FOREIGN.test(c) ? <mark key={i}>{c}</mark> : c))}
  </bdo>
)

/** What a guest's approval would allow, each part under the app's own label. */
export function AskedParts({ parts, hidden, refuseOnly, seenKey, onSeen }: { parts: AskedPart[]; hidden?: boolean; refuseOnly?: boolean; seenKey: string; onSeen: (key: string) => void }) {
  const { t } = useT()
  const ref = useRef<HTMLDListElement>(null)

  useEffect(() => {
    if (typeof IntersectionObserver === 'undefined') return // then nothing is allowed
    const left = new Set<Element>(ref.current?.querySelectorAll('[data-chunk]'))
    const io = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          if (!e.isIntersecting || e.intersectionRatio < 0.95) continue
          left.delete(e.target)
          io.unobserve(e.target)
        }
        if (left.size === 0) onSeen(seenKey)
      },
      { threshold: [0.95, 1] }
    )
    for (const el of left) io.observe(el)
    return () => io.disconnect()
  }, [seenKey, onSeen])

  return (
    <>
      <dl className="asked" ref={ref}>
        {parts.map((p, i) => (
          <div key={i}>
            <dt>
              {t(LABEL_KEYS[p.kind])}
              {p.name !== undefined && (
                <>
                  : <Seeable text={p.name} />
                </>
              )}
            </dt>
            <dd>
              <Seeable text={p.text} />
            </dd>
            {p.mixed && (
              <p className="ia-note">
                {t('chat.asked.mixed')}
                {p.mixed.map((name) => (
                  <Fragment key={name}>
                    {' '}
                    <Marked name={name} />
                  </Fragment>
                ))}
              </p>
            )}
          </div>
        ))}
      </dl>
      {parts.some((p) => p.kind === 'command') && <p className="ia-note">{t('chat.asked.subfolder')}</p>}
      {hidden && !refuseOnly && <p className="ia-note">{t('chat.asked.hidden')}</p>}
      {refuseOnly && <p className="ia-note">{t('chat.asked.refuseOnly')}</p>}
    </>
  )
}
