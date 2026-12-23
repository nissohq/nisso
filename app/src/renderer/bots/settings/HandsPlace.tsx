import { useEffect, useState } from 'react'
import type { HandsStatus } from '../../../shared/homebase'
import { useT } from '../../i18n/I18nProvider'
import { isOnMac } from '../../mobile/platform'
import { errorText } from '../../ui/errorText'
import { Group, Note, Row, Seg } from '../../settings/ui'

type Place = 'home' | 'hands'

/** "Where it works" of one bot: on the VPS home, or with the Mac's hands. Only when the home is a VPS and hands are on. */
export function HandsPlace({ profile }: { profile: string }) {
  const { t } = useT()
  const [hands, setHands] = useState<HandsStatus | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (!isOnMac() || !window.nisso.homebaseInfo) return
    let live = true
    void (async () => {
      const i = await window.nisso.homebaseInfo()
      // Shared mode (spec 2026-12-12): the VPS runs the same bots, so its runs may use the Mac's hands too.
      const vpsRuns = i.home?.kind === 'vps' || (i.homeMode === 'shared' && !i.separate && i.peers.some((p) => p.kind === 'vps'))
      if (i.mode !== 'builtin' || !vpsRuns || i.self?.kind !== 'mac') return
      const h = await window.nisso.homebaseHandsStatus()
      if (live && h.enabled) setHands(h)
    })().catch(() => undefined)
    return () => {
      live = false
    }
  }, [])

  if (!hands) return null
  const place: Place = hands.bots.includes(profile) ? 'hands' : 'home'
  const pick = (p: Place) => {
    if (p === place || busy) return
    const bots = p === 'hands' ? [...hands.bots, profile] : hands.bots.filter((b) => b !== profile)
    setBusy(true)
    setError(null)
    window.nisso
      .homebaseHandsEnable(bots)
      .then(() => setHands({ ...hands, bots }))
      .catch((e) => setError(errorText(e)))
      .finally(() => setBusy(false))
  }

  return (
    <Group title={t('homebase.where.label')}>
      <Row label={t('homebase.hands.title')}>
        <Seg<Place>
          label={t('homebase.where.label')}
          value={place}
          onChange={pick}
          options={[
            { value: 'home', label: t('homebase.where.home') },
            { value: 'hands', label: t('homebase.where.hands') }
          ]}
        />
      </Row>
      {error && (
        <Note tone="bad" role="alert">
          {error}
        </Note>
      )}
    </Group>
  )
}
