import { useCallback, useEffect, useRef, useState } from 'react'
import type { Lang } from '../../../shared/i18n'
import type { SharingHostApi, SharingOverview } from '../../../shared/sharing-host'
import { useT } from '../../i18n/I18nProvider'
import { Btn, Group, Row } from '../ui'
import { dayText } from './dates'
import { ConfirmDialog } from './parts'

type Kept = Awaited<ReturnType<SharingHostApi['sharingKept']>>[number]

/** The conversations that stayed after their share ended. */
export function KeptGroup({ overview }: { overview: SharingOverview }) {
  const { t, i18n } = useT()
  const [kept, setKept] = useState<Kept[]>([])
  const [asking, setAsking] = useState<Kept | null>(null)
  const box = useRef<HTMLDivElement>(null)
  const load = useCallback(
    () =>
      Promise.resolve()
        .then(() => window.nisso.sharingKept())
        .then(setKept, () => undefined),
    []
  )
  // A share that ends may leave some.
  const shares = overview.guests.flatMap((g) => g.shares.map((s) => s.id)).join()
  useEffect(() => void load(), [load, shares])

  const nameOf = (k: Kept) => (k.botName && k.guestName ? t('sharing.kept.name', { guest: k.guestName, bot: k.botName }) : (k.guestName ?? k.botName ?? t('sharing.kept.unknown')))
  return (
    <div ref={box} tabIndex={-1} className="sh-kept">
      {kept.length > 0 && (
        <Group title={t('sharing.kept.title')} desc={t('sharing.kept.desc')}>
          {kept.map((k) => (
            <Row key={k.profile} label={nameOf(k)} desc={k.endedAt === null ? undefined : t('sharing.kept.ended', { date: dayText(k.endedAt, i18n.language as Lang) })}>
              <Btn danger label={`${t('sharing.kept.delete')}: ${nameOf(k)}`} onClick={() => setAsking(k)}>
                {t('sharing.kept.delete')}
              </Btn>
            </Row>
          ))}
        </Group>
      )}
      {asking && (
        <ConfirmDialog
          title={t('sharing.kept.ask')}
          yes={t('sharing.kept.yes')}
          returnTo={box}
          onClose={() => setAsking(null)}
          onYes={async () => {
            await window.nisso.sharingDeleteKept(asking.profile)
            await load()
            setAsking(null)
          }}
        >
          <p className="sh-text">{t('sharing.kept.lost', { name: nameOf(asking) })}</p>
        </ConfirmDialog>
      )}
    </div>
  )
}
