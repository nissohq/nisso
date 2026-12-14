import { useEffect, useState } from 'react'
import type { Lang } from '../../../shared/i18n'
import type { GuestView, SharingLogRow } from '../../../shared/sharing-host'
import { useT } from '../../i18n/I18nProvider'
import { Btn, Group, Note, Row } from '../ui'
import { dayText, momentText } from './dates'

const SHORT = 5

const KIND_KEY: Record<SharingLogRow['kind'], string> = {
  join: 'sharing.log.kind.join',
  refused: 'sharing.log.kind.refused',
  tool: 'sharing.log.kind.tool',
  approval: 'sharing.log.kind.approval',
  rules: 'sharing.log.kind.rules',
  suspend: 'sharing.log.kind.suspend',
  resume: 'sharing.log.kind.resume',
  revoke: 'sharing.log.kind.revoke',
  limit: 'sharing.log.kind.limit',
  start: 'sharing.log.kind.start',
  end: 'sharing.log.kind.end',
  expiry: 'sharing.log.kind.expiry'
}

/** What a guest did: the latest few, or all of it. */
export function GuestLog({ guest: g }: { guest: GuestView }) {
  const { t, i18n } = useT()
  const [rows, setRows] = useState<SharingLogRow[] | null>(null)
  const [failed, setFailed] = useState(false)
  const [all, setAll] = useState(false)
  /** Nothing older is left. */
  const [end, setEnd] = useState(false)

  // Read again after a change of the guest, unless it is being read through.
  useEffect(() => {
    if (all) return
    let live = true
    Promise.resolve()
      .then(() => window.nisso.sharingLog(g.id))
      .then(
        (r) => live && (setRows(r), setEnd(r.length === 0), setFailed(false)),
        () => live && setFailed(true)
      )
    return () => {
      live = false
    }
  }, [g, all])

  const older = () =>
    void Promise.resolve()
      .then(() => window.nisso.sharingLog(g.id, rows!.at(-1)!.at))
      .then(
        (r) => (r.length === 0 ? setEnd(true) : setRows([...rows!, ...r])),
        () => setFailed(true)
      )

  const shown = all ? rows : rows?.slice(0, SHORT)
  const detailOf = (r: SharingLogRow): string => {
    if (r.dropped) return t('sharing.log.dropped', { count: r.dropped })
    if (r.kind !== 'expiry') return r.detail
    return r.detail ? dayText(Number(r.detail), i18n.language as Lang) : t('sharing.host.noExpiry')
  }
  // Of a start and an end the bot is the detail.
  const line = (r: SharingLogRow) => [...new Set([g.shares.find((s) => s.id === r.share)?.botName, detailOf(r)])].filter(Boolean).join(' · ')
  return (
    <Group title={t('sharing.log.title')} desc={t('sharing.log.desc')} action={rows && rows.length > SHORT ? <Btn onClick={() => setAll(!all)}>{all ? t('sharing.log.less') : t('sharing.log.all')}</Btn> : undefined}>
      {failed && <Note tone="bad">{t('sharing.log.failed')}</Note>}
      {!failed && rows?.length === 0 && <Note>{t('sharing.log.empty')}</Note>}
      {shown?.map((r, i) => <Row key={`${r.at}-${i}`} label={t(KIND_KEY[r.kind])} desc={line(r)} meta={momentText(r.at, i18n.language as Lang)} />)}
      {all && !end && (
        <div className="sh-more">
          <Btn onClick={older}>{t('sharing.log.older')}</Btn>
        </div>
      )}
    </Group>
  )
}
