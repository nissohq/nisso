import { useState } from 'react'
import { telegramOk } from '../draft'
import { Chip, Field, Head, Row, Rows, Switch } from '../ui'
import type { StepProps } from './types'
import { useT } from '../../../i18n/I18nProvider'

/** "7718203344:AAG••••…Qw": the secret part hidden while the field is not being edited. */
export const maskToken = (t: string): string => {
  const v = t.trim()
  const i = v.indexOf(':')
  return v.length < 8 || i < 0 ? v : `${v.slice(0, i + 4)}${'•'.repeat(Math.max(4, v.length - i - 6))}${v.slice(-2)}`
}

export function StepChannel({ d, set, data }: StepProps) {
  const { t } = useT()
  const [tested, setTested] = useState<'ok' | 'bad' | null>(null)
  const [editing, setEditing] = useState(false)
  const ok = telegramOk(d)
  const chip = !d.telegramOn ? <Chip>{t('bots.wizard.channel.off')}</Chip> : ok && tested === 'ok' ? <Chip tone="ok">{t('bots.wizard.channel.formatOk')}</Chip> : ok ? <Chip>{t('bots.wizard.channel.tokenSet')}</Chip> : <Chip>{t('bots.wizard.channel.notSet')}</Chip>
  const badToken = tested === 'bad' || (d.token.trim() !== '' && tested !== null && !ok)
  return (
    <>
      <Head title={t('bots.wizard.step.channel')} desc={t('bots.wizard.channel.desc')} />
      <Rows>
        <Row ico="✈" label="Telegram" chips={chip} end={<Switch on={d.telegramOn} label="Telegram" onChange={(v) => set({ telegramOn: v, skipChannel: false })} />} />
      </Rows>
      {d.telegramOn && (
        <>
          <Field
            label={t('bots.wizard.channel.token')}
            req
            err={badToken ? t('bots.wizard.channel.badToken') : undefined}
            hint={t('bots.wizard.channel.tokenHint')}
          >
            <input
              className={`bc-input is-mono${badToken ? ' is-bad' : ''}`}
              aria-label={t('bots.wizard.channel.token')}
              spellCheck={false}
              autoComplete="off"
              placeholder={t('bots.wizard.channel.tokenPlaceholder')}
              value={editing || !ok ? d.token : maskToken(d.token)}
              onFocus={() => setEditing(true)}
              onBlur={() => setEditing(false)}
              onChange={(e) => {
                setTested(null)
                set({ token: e.target.value, skipChannel: false })
              }}
            />
            <button type="button" className="bc-side" onClick={() => setTested(ok ? 'ok' : 'bad')}>
              {t('bots.wizard.channel.test')}
            </button>
          </Field>
          <Field
            label={t('bots.wizard.channel.who')}
            hint={data.allowedUsers && d.allowedUsers === data.allowedUsers ? t('bots.wizard.channel.whoFromAssistant') : t('bots.wizard.channel.whoHint')}
          >
            <input className="bc-input" aria-label={t('bots.wizard.channel.who')} placeholder={t('bots.wizard.channel.whoPlaceholder')} value={d.allowedUsers} onChange={(e) => set({ allowedUsers: e.target.value })} />
          </Field>
          <Field label={t('bots.wizard.channel.homeOptional')}>
            <input className="bc-input" aria-label={t('bots.wizard.channel.home')} placeholder={t('bots.wizard.channel.homePlaceholder')} value={d.homeChannel} onChange={(e) => set({ homeChannel: e.target.value })} />
          </Field>
        </>
      )}
      <Rows title={t('bots.wizard.channel.others')}>
        <Row ico="#" dim label={t('bots.wizard.channel.othersList')} desc={t('bots.wizard.channel.othersDesc')} />
      </Rows>
    </>
  )
}
