import { useCallback, useEffect, useRef, useState } from 'react'
import type { Lang } from '../../../shared/i18n'
import type { GuestMemory, ShareView } from '../../../shared/sharing-host'
import { useT } from '../../i18n/I18nProvider'
import { Btn, Group, Note, Row } from '../ui'
import { dayText, momentText } from './dates'
import { ConfirmDialog, PageHead } from './parts'

function dateText(date: string | null, lang: Lang): string {
  if (!date) return ''
  const day = /^\d{4}-\d{2}-\d{2}$/.test(date)
  const ms = new Date(day ? `${date}T12:00` : date).getTime()
  return Number.isNaN(ms) ? date : day ? dayText(ms, lang) : momentText(ms, lang)
}

/** What a guest taught one of the owner's bots, to look through and take out. */
export function GuestMemories({ share, guest, back = guest, onBack }: { share: Pick<ShareView, 'id' | 'botName'>; guest: string; /** Where `onBack` leads; the guest's page. */ back?: string; onBack: () => void }) {
  const { t, i18n } = useT()
  const [list, setList] = useState<GuestMemory[] | null>(null)
  const [failed, setFailed] = useState(false)
  const [asking, setAsking] = useState<GuestMemory | 'all' | null>(null)
  const head = useRef<HTMLHeadingElement>(null)

  const load = useCallback(
    () =>
      Promise.resolve()
        .then(() => window.nisso.sharingMemories(share.id))
        .then(
          (l) => (setList(l), setFailed(false)),
          () => setFailed(true)
        ),
    [share.id]
  )
  useEffect(() => void load(), [load])

  const forget = async (id: string) => {
    await window.nisso.sharingForget(share.id, id)
    await load()
    setAsking(null)
  }

  return (
    <div className="sh-page">
      <PageHead ref={head} back={back} onBack={onBack} title={t('sharing.taught.title', { guest, bot: share.botName })}>
        <p className="st-intro">{t('sharing.taught.intro', { guest })}</p>
        <p className="st-intro">{t('sharing.taught.digest')}</p>
      </PageHead>
      <Group
        title={t('sharing.taught.list')}
        action={
          !failed && list && list.length > 0 ? (
            <Btn danger onClick={() => setAsking('all')}>
              {t('sharing.taught.all')}
            </Btn>
          ) : undefined
        }
      >
        {failed ? (
          <div role="alert">
            <Row label={t('sharing.taught.unreadable')}>
              <Btn onClick={() => void load()}>{t('sharing.host.again')}</Btn>
            </Row>
          </div>
        ) : !list ? (
          <Note role="status">{t('common.loading')}</Note>
        ) : list.length === 0 ? (
          <Note>{t('sharing.taught.empty', { guest })}</Note>
        ) : (
          list.map((m) => (
            <Row key={m.id} label={<span className="sh-memory">{m.text}</span>} desc={[m.kind === 'log' ? t('sharing.taught.daily') : '', dateText(m.date, i18n.language as Lang)].filter(Boolean).join(' · ')}>
              <Btn danger label={`${t('sharing.taught.one')}: ${m.text}`} onClick={() => setAsking(m)}>
                {t('sharing.taught.one')}
              </Btn>
            </Row>
          ))
        )}
      </Group>
      {asking === 'all' && (
        <ConfirmDialog title={t('sharing.taught.askAll')} yes={t('sharing.taught.all')} onYes={() => forget('all')} onClose={() => setAsking(null)} returnTo={head}>
          <p className="sh-text">{t('sharing.taught.lostAll', { count: list?.length ?? 0 })}</p>
        </ConfirmDialog>
      )}
      {asking && asking !== 'all' && (
        <ConfirmDialog title={t('sharing.taught.askOne')} yes={t('sharing.taught.one')} onYes={() => forget(asking.id)} onClose={() => setAsking(null)} returnTo={head}>
          <p className="sh-plain">{asking.text}</p>
          <p className="sh-text">{t('sharing.taught.lostOne')}</p>
        </ConfirmDialog>
      )}
    </div>
  )
}
