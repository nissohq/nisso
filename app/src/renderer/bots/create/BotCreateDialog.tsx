// Round 24 "New bot" wizard (BotCreate.dc.html): 7 steps on a rail, then the create runs in main with live progress.
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { templateById } from '../../../shared/bot-templates'
import { useBotList } from '../../hooks/useBotNames'
import { useNav } from '../../shell/Nav'
import { colorAvatar } from './avatar'
import { justCreated } from './CreatedBanner'
import { progressHead, ProgressBody, ProgressFoot, runFinished, runOk } from './CreateProgress'
import { chosenModel, followName, initialDraft, modelRows, nameCheck, railSubs, STEP_TITLE_KEYS, toInput, withOwner, withSource, type CreateDraft } from './draft'
import { createRunStore, startCreate, type CreateRun } from './run'
import { StepAccess } from './steps/StepAccess'
import { StepBasics } from './steps/StepBasics'
import { StepChannel } from './steps/StepChannel'
import { StepModel } from './steps/StepModel'
import { StepRoutine } from './steps/StepRoutine'
import { StepSoul } from './steps/StepSoul'
import { StepSummary } from './steps/StepSummary'
import { Btn } from './ui'
import { useWizardData } from './useWizardData'
import { showBotToast } from '../actions/toast'
import { OPEN_BOT_CREATE_EVENT } from './events'
import './bot-create.css'
import { useT } from '../../i18n/I18nProvider'

export interface BotCreateDialogProps {
  open: boolean
  onClose(): void
  /** Called with the new profile id once the bot exists. */
  onCreated(id: string): void
}

const SUMMARY = 6

export function BotCreateDialog({ open, onClose, onCreated }: BotCreateDialogProps) {
  const { t } = useT()
  const nav = useNav()
  const refreshList = useBotList().refresh
  const [d, setD] = useState<CreateDraft>(initialDraft)
  const [step, setStep] = useState(0)
  const [visited, setVisited] = useState(0)
  const run = useSyncExternalStore(createRunStore.subscribe, createRunStore.get)
  const source = d.start === 'clone' ? d.cloneFrom : ''
  const data = useWizardData(open, source)
  const bodyRef = useRef<HTMLDivElement>(null)

  const src = useMemo(
    () => ({ mcp: data.mcp, skills: data.skills, toolsets: data.sourceToolsets, soul: data.sourceSoul }),
    [data.mcp, data.skills, data.sourceToolsets, data.sourceSoul]
  )
  const owner = data.ownerName
  const set = useCallback(
    (patch: Partial<CreateDraft>) =>
      setD((cur) => {
        const next = followName({ ...cur, ...patch }, patch, owner)
        return 'templateId' in patch || 'start' in patch ? withSource(next, src) : next
      }),
    [src, owner]
  )
  // The owner's name arrives after the first draft: an untouched template blurb and SOUL pick it up.
  useEffect(() => {
    if (owner) setD((cur) => withOwner(cur, owner))
  }, [owner])
  useEffect(() => {
    setD((cur) => withSource(cur, src))
  }, [src])
  useEffect(() => {
    if (data.allowedUsers) setD((cur) => (cur.allowedUsers ? cur : { ...cur, allowedUsers: data.allowedUsers }))
  }, [data.allowedUsers])

  const existing = useMemo(() => (data.profiles ?? []).map((p) => p.name), [data.profiles])
  const check = nameCheck(d, existing)
  const def = d.start === 'clone' ? data.sourceModel : data.defaultModel
  const rows = useMemo(() => {
    const tpl = templateById(d.templateId)
    const r = modelRows(def, d.start === 'clone' ? null : tpl.model, data.models, (slug) => data.providerNames[slug] ?? slug)
    if (d.start === 'clone' && d.cloneFrom) r[0] = { ...r[0], label: t('bots.wizard.model.sameAs', { name: d.cloneFrom }) }
    return r
  }, [def, d.start, d.cloneFrom, d.templateId, data.models, data.providerNames, t])
  const model = chosenModel(d, rows) ?? (d.start === 'clone' ? data.sourceModel : null)
  const modelLabel = d.model === 'inherit' ? t('bots.progress.likeAssistant') : (model?.model ?? t('bots.progress.likeAssistant'))
  const subs = railSubs(d, { modelLabel, allSkills: data.skills?.length ?? 0 })

  // A finished create (success, or the error view's retry got it right) opens the bot.
  const finish = useCallback(
    (r: CreateRun) => {
      const tg = r.steps.some((s) => s.step === 'gateway' && s.status === 'done')
      justCreated.mark({ id: r.input.id, name: r.input.displayName, telegram: tg, templateId: r.input.source.kind === 'template' ? r.input.source.templateId : null })
      createRunStore.clear()
      setD(initialDraft())
      setStep(0)
      setVisited(0)
      onCreated(r.input.id)
      // The list knows the new bot before its page opens (a page that does not know it would fall back to another bot).
      void refreshList()
        .catch(() => undefined)
        .then(() => nav.openBot(r.input.id, 'overview'))
    },
    [refreshList, nav, onCreated]
  )
  useEffect(() => {
    if (open && run && runFinished(run) && runOk(run)) finish(run)
  }, [open, run, finish])
  // Closed while running ("Run in background"): a toast says how it ended.
  useEffect(() => {
    if (open) {
      createRunStore.onDone(null)
      return
    }
    createRunStore.onDone((r) => {
      const name = r.input.displayName
      if (runOk(r))
        showBotToast({ text: t('bots.wizard.toast.ready', { name }), action: { label: t('bots.wizard.toast.open'), run: () => finish(r) } })
      else if (r.result?.created) showBotToast({ text: t('bots.wizard.toast.partial', { name }), action: { label: t('bots.wizard.toast.details'), run: () => window.dispatchEvent(new CustomEvent(OPEN_BOT_CREATE_EVENT)) } })
      else showBotToast({ tone: 'bad', text: t('bots.wizard.toast.notCreated', { name }), action: { label: t('bots.wizard.toast.details'), run: () => window.dispatchEvent(new CustomEvent(OPEN_BOT_CREATE_EVENT)) } })
    })
  }, [open, finish, t])

  const busy = run !== null
  const go = (i: number) => {
    if (busy) return
    if (i > 0 && !check.ok) return
    setStep(i)
    setVisited((v) => Math.max(v, i))
    bodyRef.current?.scrollTo?.({ top: 0 })
  }
  const close = () => onClose()
  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        onClose()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, onClose])

  const create = () => {
    if (!check.ok || busy) return
    const avatar = d.image ?? (d.color ? colorAvatar(d.color, d.name.trim()) : null)
    void startCreate(toInput(d, check.id, d.model === 'inherit' && d.start !== 'clone' ? null : model, avatar))
  }

  if (!open) return null
  const head = run ? progressHead(run) : { title: t('bots.wizard.title'), sub: t('bots.wizard.sub') }
  const nameBlocked = step === 0 && !check.ok
  const props = { d, set, data }
  return (
    <div className="bc-overlay" onMouseDown={(e) => e.target === e.currentTarget && close()}>
      <div className="bc-dialog" role="dialog" aria-modal="true" aria-label={t('bots.wizard.title')}>
        <nav className="bc-rail" aria-label={t('bots.wizard.steps')}>
          <div className="bc-rail-head">{t('bots.wizard.steps')}</div>
          {STEP_TITLE_KEYS.map((labelKey, i) => {
            const cur = !busy && step === i
            const done = busy || (i < visited && i !== step) || i < step
            const sub = subs[i]
            const skipped = (i === 4 && (d.skipChannel || !d.telegramOn)) || (i === 5 && d.skipRoutine)
            return (
              <button
                key={labelKey}
                type="button"
                className={`bc-step${cur ? ' is-current' : ''}${done && !cur ? ' is-done' : ''}`}
                aria-current={cur ? 'step' : undefined}
                disabled={busy || (i > 0 && !check.ok)}
                onClick={() => go(i)}
              >
                <span className="bc-step-n">{done && !cur && i < SUMMARY ? '✓' : String(i + 1)}</span>
                <span className="bc-step-text">
                  <span className="bc-step-label">{t(labelKey)}</span>
                  {sub && <span className={`bc-step-sub${skipped ? ' is-skipped' : ''}`}>{sub}</span>}
                </span>
              </button>
            )
          })}
          <div className="bc-rail-hint">{busy ? t('bots.wizard.railBusy') : t('bots.wizard.railHint')}</div>
        </nav>
        <div className="bc-main">
          <header className="bc-head">
            <div className="bc-head-text">
              <h2 className="bc-title">{head.title}</h2>
              <span className="bc-sub">{head.sub}</span>
            </div>
            <button type="button" className="bc-close" aria-label={t('bots.progress.close')} onClick={close}>
              ×
            </button>
          </header>
          <div className="bc-body" ref={bodyRef}>
            {run ? (
              <ProgressBody run={run} />
            ) : step === 0 ? (
              <StepBasics {...props} check={check} onOpenBot={(id) => { onClose(); nav.openBot(id) }} />
            ) : step === 1 ? (
              <StepSoul {...props} />
            ) : step === 2 ? (
              <StepModel {...props} rows={rows} />
            ) : step === 3 ? (
              <StepAccess {...props} />
            ) : step === 4 ? (
              <StepChannel {...props} />
            ) : step === 5 ? (
              <StepRoutine {...props} />
            ) : (
              <StepSummary {...props} id={check.id} model={model} go={go} />
            )}
          </div>
          <footer className="bc-foot">
            {run ? (
              <ProgressFoot run={run} onBackground={close} onFinish={() => finish(run)} onBackToWizard={() => { createRunStore.clear(); setStep(0) }} />
            ) : (
              <>
                <Btn onClick={close}>{t('common.cancel')}</Btn>
                <span className="bc-flex" />
                <span className="bc-foot-right">
                  {step < 5 && !nameBlocked && (
                    <Btn kind="link" onClick={() => go(SUMMARY)}>
                      {t('bots.wizard.toSummary')}
                    </Btn>
                  )}
                  {step > 0 && <Btn onClick={() => go(step - 1)}>{t('bots.wizard.back')}</Btn>}
                  {step === 4 && (
                    <Btn onClick={() => { set({ skipChannel: true }); go(5) }}>{t('bots.wizard.skip')}</Btn>
                  )}
                  {step === 5 && (
                    <Btn onClick={() => { set({ skipRoutine: true }); go(SUMMARY) }}>{t('bots.wizard.skip')}</Btn>
                  )}
                  {step < SUMMARY ? (
                    <Btn kind="primary" disabled={nameBlocked} onClick={() => go(step + 1)}>
                      {t('bots.wizard.next')}
                    </Btn>
                  ) : (
                    <Btn kind="primary" disabled={!check.ok} onClick={create}>
                      {t('bots.wizard.create')}
                    </Btn>
                  )}
                </span>
              </>
            )}
          </footer>
        </div>
      </div>
    </div>
  )
}
