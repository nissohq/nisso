import { useCallback, useEffect, useState } from 'react'
import { adminErrorText } from '../../../shared/admin'
import type { CronJob } from '../../../shared/cron'
import { CronDialog } from '../../cron/CronDialog'
import { useManagedProfile } from '../../manage/ManagedProfile'
import { Group, Note } from '../../settings/ui'
import { RoutineCards } from './RoutineCards'
import { useT } from '../../i18n/I18nProvider'

/** Cron: only this bot's scheduled jobs (the full timeline is on the Cron page). */
export function CronTab() {
  const { t } = useT()
  const { profile } = useManagedProfile()
  const [jobs, setJobs] = useState<CronJob[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [dialog, setDialog] = useState<{ job?: CronJob } | null>(null)

  const load = useCallback(() => {
    Promise.resolve()
      .then(() => window.nisso.cronJobs('all'))
      .then((r) => {
        setJobs((r ?? []).filter((j) => (j.profile || 'default') === profile))
        setError(null)
      })
      .catch((e) => setError(adminErrorText(e) || t('bots.usage.loadFailed')))
  }, [profile])
  useEffect(load, [load])

  return (
    <>
      {dialog && <CronDialog job={dialog.job} onClose={() => setDialog(null)} onSaved={load} />}
      {error ? (
        <Note tone="bad" role="alert">
          {error}
        </Note>
      ) : jobs === null ? null : jobs.length === 0 ? (
        <Group title={t('bots.wizard.step.routines')}>
          <div className="st-row">
            <span className="st-row-text">
              <span className="st-row-label bp-dim">{t('bots.cron.none')}</span>
            </span>
            <button type="button" className="bp-primary" onClick={() => setDialog({})}>
              + {t('pages.cron.new')}
            </button>
          </div>
        </Group>
      ) : (
        <RoutineCards jobs={jobs} onChanged={load} onEdit={(j) => setDialog({ job: j })} onNew={() => setDialog({})} />
      )}
    </>
  )
}
