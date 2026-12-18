import { aboutMb, DownloadProgress, useSwitch, useTrouble } from '../dictation/MachineState'
import { useMachine } from '../dictation/useMachine'
import type { DictationState } from '../../shared/dictation'
import { useT } from '../i18n/I18nProvider'
import { homeWhere, useHomeView } from '../machines/store'
import { isMobile } from '../mobile/platform'
import { Btn, Group, Note, Row, Switch } from './ui'
import '../dictation/dictation.css'

/** Dictation on the machine that this page belongs to. The phone of the Mac only sees how it stands: the Mac has the switch. */
export function DictationGroup() {
  const { state, maySwitch } = useMachine()
  return state && <Shown state={state} maySwitch={maySwitch} />
}

function Shown({ state, maySwitch }: { state: DictationState; maySwitch: boolean }) {
  const { t } = useT()
  const { press, busy, error } = useSwitch()
  const trouble = useTrouble(state)
  const home = useHomeView()
  const label = t('dictation.settings.label')
  const isOn = state.state === 'downloading' || state.state === 'ready'
  const isSystem = state.state === 'cannot' && state.why === 'system'
  // macOS gives the microphone to the app, and with it to every command that the bots run on this Mac.
  const tellsOfBots = !isMobile() && !isSystem && homeWhere(home) !== 'vps'
  const desc =
    state.state === 'off' ? (
      t(isMobile() ? 'dictation.settings.offRemote' : 'dictation.settings.off', { size: aboutMb(state.bytes) })
    ) : state.state === 'downloading' ? (
      <DownloadProgress {...state} />
    ) : state.state === 'ready' ? (
      t('dictation.settings.ready')
    ) : (
      trouble
    )
  return (
    <Group title={t('dictation.settings.title')}>
      <Row label={label} desc={desc}>
        {!maySwitch || isSystem ? null : trouble ? (
          // It may be on or off on the disk.
          <>
            <Btn disabled={busy} onClick={() => void press(false)}>
              {t('dictation.settings.turnOff')}
            </Btn>
            <Btn disabled={busy} onClick={() => void press(true)}>
              {t('dictation.card.retry')}
            </Btn>
          </>
        ) : (
          <Switch label={label} checked={isOn} disabled={busy} onChange={() => void press(!isOn)} />
        )}
      </Row>
      {tellsOfBots && <Note>{t('dictation.settings.bots')}</Note>}
      {!maySwitch && !isSystem && <Note>{t('dictation.card.onTheMac')}</Note>}
      {error && (
        <Note tone="bad" role="alert">
          {error}
        </Note>
      )}
    </Group>
  )
}
