import { describeNext } from '../when'
import { channelOn, deliverOf, EVERY, EVERY_LABEL_KEYS, scheduleExpr, type Every } from '../draft'
import { Field, Head, Row, Rows, Seg } from '../ui'
import type { StepProps } from './types'
import type { Lang } from '../../../../shared/i18n'
import { weekdayName } from '../../../cron/dateLabels'
import { useT } from '../../../i18n/I18nProvider'

/** Cron weekday numbers, Monday first. */
const DAYS = [1, 2, 3, 4, 5, 6, 0]

export function StepRoutine({ d, set }: StepProps) {
  const { t, i18n } = useT()
  const lang = i18n.language as Lang
  const expr = scheduleExpr(d)
  const tg = channelOn(d)
  const to = deliverOf(d)
  return (
    <>
      <Head title={t('bots.wizard.routine.title')} desc={t('bots.wizard.routine.desc')} />
      <Field label={t('bots.wizard.basics.name')}>
        <input className="bc-input" aria-label={t('bots.wizard.routine.name')} placeholder={t('bots.wizard.routine.namePlaceholder')} value={d.routineName} onChange={(e) => set({ routineName: e.target.value, skipRoutine: false })} />
      </Field>
      <Field label={t('bots.wizard.routine.what')}>
        <textarea className="bc-input is-taller" aria-label={t('bots.wizard.routine.what')} placeholder={t('bots.wizard.routine.whatPlaceholder')} value={d.routinePrompt} onChange={(e) => set({ routinePrompt: e.target.value, skipRoutine: false })} />
      </Field>
      <Seg<Every> label={t('bots.wizard.routine.when')} value={d.every} options={EVERY.map((e) => ({ key: e, label: t(EVERY_LABEL_KEYS[e]) }))} onPick={(every) => set({ every })} />
      <Field hint={expr ? t('bots.wizard.routine.firstRun', { when: describeNext(expr), expr }) : t('bots.wizard.routine.badCron')}>
        {d.every === 'custom' ? (
          <input className="bc-input is-mono" aria-label="Cron" value={d.customCron} onChange={(e) => set({ customCron: e.target.value })} />
        ) : (
          <>
            {d.every === 'weekly' && (
              <select className="bc-input" aria-label={t('bots.wizard.routine.day')} value={d.weekday} onChange={(e) => set({ weekday: Number(e.target.value) })}>
                {DAYS.map((n) => (
                  <option key={n} value={n}>
                    {weekdayName(n, lang)}
                  </option>
                ))}
              </select>
            )}
            {d.every === 'monthly' && (
              <select className="bc-input" aria-label={t('bots.wizard.routine.day')} value={d.monthDay} onChange={(e) => set({ monthDay: Number(e.target.value) })}>
                {Array.from({ length: 28 }, (_, i) => (
                  <option key={i} value={i + 1}>
                    {t('bots.wizard.routine.monthDay', { day: i + 1 })}
                  </option>
                ))}
              </select>
            )}
            <input className="bc-input" type="time" aria-label={t('bots.wizard.routine.time')} value={d.time} onChange={(e) => set({ time: e.target.value || '08:00' })} />
          </>
        )}
      </Field>
      <Rows title={t('bots.wizard.routine.where')}>
        <Row radio={to === 'local'} sel={to === 'local'} onPick={() => set({ deliver: 'local' })} label={t('bots.wizard.routine.localOnly')} desc={t('bots.wizard.routine.localOnlyDesc')} />
        <Row
          radio={to === 'telegram'}
          sel={to === 'telegram'}
          dim={!tg}
          onPick={tg ? () => set({ deliver: 'telegram' }) : undefined}
          label={t('bots.wizard.routine.runsTelegram')}
          desc={tg ? t('bots.wizard.routine.telegramDesc') : t('bots.wizard.routine.needsToken')}
        />
      </Rows>
    </>
  )
}
