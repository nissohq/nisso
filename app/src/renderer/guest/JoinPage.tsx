import { useState } from 'react'
import { remoteBot, type ConnectionView } from '../../shared/sharing-guest'
import { decodeError } from '../../shared/i18n/errors'
import { parseInvite } from '../../shared/sharing-protocol'
import { useT } from '../i18n/I18nProvider'
import { Btn, Group, Row } from '../settings/ui'
import { useNav } from '../shell/Nav'
import { errorText } from '../ui/errorText'
import { GuestDialog, PrimaryBtn } from './parts'
import { hostOf, useGuestConnections } from './useGuest'

/** 8: an invite is pasted here. `onAsked`: the host is being asked, and may be in the list already. `onJoined`: the host was asked, and now has to let this machine in. */
export function JoinPage({ onAsked, onJoined }: { onAsked: () => void; onJoined: (id: string) => void }) {
  const { t } = useT()
  const [invite, setInvite] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const join = async () => {
    if (busy || !invite.trim()) return
    setBusy(true)
    setError(null)
    onAsked()
    try {
      const c = await window.nisso.guestJoin(invite)
      setInvite('')
      onJoined(c.id)
    } catch (e) {
      // What to look at depends on how the invite leads there.
      const hint = decodeError(e)?.code === 'guest.unreachable' ? t(parseInvite(invite)?.door === 'public' ? 'guest.state.maybeOff' : 'guest.state.checkTailscale') : ''
      setError([errorText(e), hint].filter(Boolean).join(' '))
    } finally {
      setBusy(false)
    }
  }
  return (
    <>
      <section className="st-card gs-join" aria-labelledby="gs-join-title">
        <b id="gs-join-title" className="gs-join-title">
          {t('guest.join.title')}
        </b>
        <label className="st-intro" htmlFor="gs-invite">
          {t('guest.join.label')}
        </label>
        <form
          className="gs-join-row"
          onSubmit={(e) => {
            e.preventDefault()
            void join()
          }}
        >
          <input id="gs-invite" className="st-field gs-invite" value={invite} autoComplete="off" spellCheck={false} disabled={busy} onChange={(e) => setInvite(e.target.value)} />
          <button type="submit" className="st-btn gs-primary gs-tall" disabled={busy || !invite.trim()}>
            {busy ? t('guest.join.busy') : t('guest.join.join')}
          </button>
        </form>
        {error && (
          <p className="gs-bad" role="alert">
            {error}
          </p>
        )}
      </section>
      <Group title={t('guest.join.know')}>
        <Row label={t('guest.join.there')} desc={t('guest.join.thereDesc')} />
        <Row label={t('guest.join.read')} desc={t('guest.join.readDesc')} />
      </Group>
    </>
  )
}

/** 9: until the host has let this machine in. Closing it changes nothing. */
export function WaitDialog({ id, onClose }: { id: string; onClose: () => void }) {
  const { t } = useT()
  const nav = useNav()
  const { list } = useGuestConnections()
  const [error, setError] = useState<string | null>(null)
  const c = list.find((x) => x.id === id)
  if (!c) return null
  const forget = () => {
    setError(null)
    window.nisso.guestForget(id).then(onClose, (e: unknown) => setError(errorText(e)))
  }
  const bad = error && (
    <p className="gs-bad" role="alert">
      {error}
    </p>
  )
  if (c.state === 'ended')
    return (
      <GuestDialog title={t('guest.wait.refused')} onClose={onClose}>
        <div className="st-dialog-body">{t('guest.wait.refusedText')}</div>
        {bad}
        <div className="st-dialog-actions">
          <PrimaryBtn onClick={forget}>{t('guest.wait.ok')}</PrimaryBtn>
        </div>
      </GuestDialog>
    )
  if (c.state !== 'joining')
    return (
      <GuestDialog title={t('guest.wait.in', { host: hostOf(c) })} onClose={onClose}>
        <div className="st-dialog-body">{t('guest.wait.inText')}</div>
        <div className="st-dialog-actions">
          <PrimaryBtn
            onClick={() => {
              onClose()
              if (c.bots[0]) nav.openBot(remoteBot(c.id, c.bots[0].share))
            }}
          >
            {t('guest.wait.next')}
          </PrimaryBtn>
        </div>
      </GuestDialog>
    )
  return (
    <GuestDialog title={t('guest.wait.title')} onClose={onClose}>
      {c.number && (
        <>
          <div className="st-dialog-body">{t('guest.wait.read')}</div>
          <p className="gs-number">{spaced(c)}</p>
        </>
      )}
      <div className="st-dialog-body">{t('guest.wait.closable')}</div>
      {bad}
      <div className="st-dialog-actions">
        {/* First, so that it has the focus: an Enter too many gives up nothing. */}
        <Btn onClick={onClose}>{t('guest.wait.close')}</Btn>
        <Btn danger onClick={forget}>
          {t('guest.wait.cancel')}
        </Btn>
      </div>
    </GuestDialog>
  )
}

/** The number as both sides read it. */
export const spaced = (c: ConnectionView): string => (c.number ?? '').replace(/^(\d{3})(\d{3})$/, '$1 $2')
