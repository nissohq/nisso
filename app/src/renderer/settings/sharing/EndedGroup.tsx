import { useEffect, useState } from 'react'
import type { Lang } from '../../../shared/i18n'
import type { EndedShare, SharingOverview } from '../../../shared/sharing-host'
import { useT } from '../../i18n/I18nProvider'
import { Btn, Group, Row } from '../ui'
import { dayText } from './dates'

/** What those whose share ended taught the owner's bots: it still acts on them. */
export function EndedGroup({ overview, onOpen }: { overview: SharingOverview; onOpen: (e: EndedShare) => void }) {
  const { t, i18n } = useT()
  const [ended, setEnded] = useState<EndedShare[]>([])
  // A share that ends may leave some.
  const shares = overview.guests.flatMap((g) => g.shares.map((s) => s.id)).join()
  useEffect(() => {
    let live = true
    Promise.resolve()
      .then(() => window.nisso.sharingEnded())
      .then((e) => live && setEnded(e), () => undefined)
    return () => {
      live = false
    }
  }, [shares])
  if (ended.length === 0) return null
  return (
    <Group title={t('sharing.ended.title')} desc={t('sharing.ended.desc')}>
      {ended.map((e) => {
        const name = t('sharing.kept.name', { guest: e.guestName, bot: e.botName })
        const count = e.memories === null ? t('sharing.guest.taughtUnknown') : t('sharing.guest.taughtCount', { count: e.memories })
        return (
          <Row key={e.share} label={name} desc={`${count} · ${t('sharing.kept.ended', { date: dayText(e.endedAt, i18n.language as Lang) })}`}>
            <Btn label={`${t('sharing.host.look')}: ${name}`} onClick={() => onOpen(e)}>
              {t('sharing.host.look')}
            </Btn>
          </Row>
        )
      })}
    </Group>
  )
}
