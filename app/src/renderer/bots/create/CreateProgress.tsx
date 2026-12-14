// The wizard's "Creating <Name>…" and "<Name> was created, one step failed" views (BotCreate-10/11).
import { useState } from 'react'
import { CREATE_STEP_LABEL_KEYS, type CreateBotInput, type CreateProgress as Progress } from '../../../shared/bots'
import { translateLive as tr } from '../../../shared/i18n/errors'
import { useT } from '../../i18n/I18nProvider'
import { dropChannel, failedSteps, replaceToken, retryGateway, secs, type CreateRun } from './run'
import { Btn, Field, Note } from './ui'

const planned = (p: Progress, i: CreateBotInput): string => {
  switch (p.step) {
    case 'profile':
      return i.id
    case 'soul':
      return i.soul === null ? tr('bots.create.defaultSoul') : 'SOUL.md'
    case 'model':
      return i.model ? i.model.model : tr('bots.progress.likeAssistant')
    case 'access':
      return tr('bots.progress.access')
    case 'channel':
      return i.telegram ? tr('bots.progress.tokenAndAllowlist') : tr('bots.create.noChannel')
    case 'gateway':
      return i.telegram ? `${i.id} gateway` : tr('bots.create.gatewayNotNeeded')
    case 'routine':
      return i.routine ? i.routine.name : tr('bots.progress.noRoutine')
    case 'appMcp':
      return tr('bots.create.mcpTools')
  }
}

const ICON = { done: '✓', failed: '✕', skipped: '–', pending: '', running: '' } as const

export function ProgressList({ run }: { run: CreateRun }) {
  const { t } = useT()
  return (
    <div className="bc-prog" role="list" aria-label={t('bots.progress.stepsLabel')}>
      {run.steps.map((p) => (
        <div key={p.step} role="listitem" className={`bc-prog-item is-${p.status}`} data-step={p.step}>
          <span className="bc-prog-ico" aria-hidden>
            {p.status === 'running' ? <span className="bc-prog-spin" /> : ICON[p.status]}
          </span>
          <span className="bc-prog-text">
            <span className="bc-prog-t">
              {t(CREATE_STEP_LABEL_KEYS[p.step])}
              {p.status === 'running' ? '…' : ''}
            </span>
            <span className="bc-prog-d">{p.detail || planned(p, run.input)}</span>
          </span>
          <span className="bc-prog-m">{p.status === 'done' || p.status === 'failed' ? secs(p.ms) : p.status === 'skipped' ? t('bots.create.skipped') : ''}</span>
        </div>
      ))}
    </div>
  )
}

export const runFinished = (r: CreateRun): boolean => r.error !== null || r.result !== null
export const runOk = (r: CreateRun): boolean => !!r.result?.created && failedSteps(r).length === 0

/** Title/subtitle of the busy views. */
export function progressHead(r: CreateRun): { title: string; sub: string } {
  const name = r.input.displayName
  if (!runFinished(r) || runOk(r)) return { title: tr('bots.progress.creating', { name }), sub: tr('bots.progress.creatingSub') }
  if (!r.result?.created) return { title: tr('bots.progress.notCreated', { name }), sub: tr('bots.progress.notCreatedSub') }
  const tg = failedSteps(r).some((s) => s.step === 'gateway' || s.step === 'channel')
  return {
    title: tr('bots.progress.partial', { name }),
    sub: tg ? tr('bots.progress.partialTelegram') : tr('bots.progress.partialOther')
  }
}

const conflict = (d: string | undefined) => /másik gateway|another gateway|conflict/i.test(d ?? '') // i18n-ignore: matches the step text in either language

export interface ProgressViewProps {
  run: CreateRun
  onBackground(): void
  onFinish(): void
  onBackToWizard(): void
}

/** Body + footer of the busy views; the dialog draws the rail and the head. */
export function ProgressBody({ run }: { run: CreateRun }) {
  const { t } = useT()
  const done = run.steps.filter((s) => s.status === 'done' || s.status === 'skipped' || s.status === 'failed').length
  const failed = failedSteps(run)
  const gw = failed.find((s) => s.step === 'gateway')
  return (
    <>
      <ProgressList run={run} />
      {!runFinished(run) && (
        <div className="bc-bar" role="progressbar" aria-valuemin={0} aria-valuemax={run.steps.length} aria-valuenow={done}>
          <div style={{ width: `${Math.max(4, (done / run.steps.length) * 100)}%` }} />
        </div>
      )}
      {run.error && <Note tone="bad">{run.error}</Note>}
      {run.result && !run.result.created && <Note tone="bad">{failed[0]?.detail || t('bots.progress.profileNotCreated')}</Note>}
      {gw &&
        (conflict(gw.detail) ? (
          <Note tone="bad">{t('bots.progress.tokenConflict')}</Note>
        ) : (
          <Note tone="bad">{t('bots.progress.telegramNotConnected')}</Note>
        ))}
      {failed.length > 0 && !gw && run.result?.created && (
        <Note tone="warn">{failed.map((s) => `${t(CREATE_STEP_LABEL_KEYS[s.step])}: ${s.detail ?? t('bots.progress.stepFailed')}`).join(' ')}</Note>
      )}
    </>
  )
}

export function ProgressFoot({ run, onBackground, onFinish, onBackToWizard }: ProgressViewProps) {
  const { t } = useT()
  const [token, setToken] = useState<string | null>(null)
  const id = run.input.id
  if (!runFinished(run))
    return (
      <>
        <Btn onClick={onBackground}>{t('bots.progress.background')}</Btn>
        <span className="bc-flex" />
      </>
    )
  if (!run.result?.created)
    return (
      <>
        <Btn onClick={onBackground}>{t('bots.progress.close')}</Btn>
        <span className="bc-flex" />
        <Btn kind="primary" onClick={onBackToWizard}>
          {tr('bots.progress.backToSettings')}
        </Btn>
      </>
    )
  const failed = failedSteps(run)
  const tg = failed.some((s) => s.step === 'gateway' || s.step === 'channel')
  if (!tg)
    return (
      <>
        <span className="bc-flex" />
        <Btn kind="primary" onClick={onFinish}>
          {t('bots.progress.openBot')}
        </Btn>
      </>
    )
  if (token !== null)
    return (
      <>
        <Btn disabled={run.retrying} onClick={() => setToken(null)}>
          {tr('common.cancel')}
        </Btn>
        <span className="bc-flex" />
        <Field>
          <input className="bc-input is-mono" aria-label={tr('bots.progress.newToken')} autoFocus placeholder={tr('bots.progress.newTokenPlaceholder')} value={token} onChange={(e) => setToken(e.target.value)} />
        </Field>
        <Btn
          kind="primary"
          disabled={run.retrying || !token.trim()}
          onClick={() =>
            void replaceToken(id, token).then(() => {
              setToken(null)
            })
          }
        >
          {run.retrying ? t('bots.progress.starting') : t('bots.progress.saveRestart')}
        </Btn>
      </>
    )
  return (
    <>
      <Btn disabled={run.retrying} onClick={() => void dropChannel(id).then(onFinish)}>
        {tr('bots.progress.continueNoChannel')}
      </Btn>
      <span className="bc-flex" />
      <Btn disabled={run.retrying} onClick={() => setToken('')}>
        {tr('bots.progress.replaceToken')}
      </Btn>
      <Btn kind="primary" disabled={run.retrying} onClick={() => void retryGateway(id)}>
        {run.retrying ? t('bots.progress.retrying') : t('bots.progress.retry')}
      </Btn>
    </>
  )
}
