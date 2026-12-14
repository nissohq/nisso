import { useCallback, useEffect, useState, type ComponentType } from 'react'
import type { AppPrefs } from '../../shared/admin'
import type { AdvancePayload, AdvanceResult, OnboardingState, StepId } from '../../shared/onboarding'
import { useT } from '../i18n/I18nProvider'
import { errorText } from '../ui/errorText'
import { Frame } from './Frame'
import { OwnerStep } from './steps/OwnerStep'
import { ModeStep } from './steps/ModeStep'
import { ModelStep } from './steps/ModelStep'
import { ImportStep } from './steps/ImportStep'
import { FoldersStep } from './steps/FoldersStep'
import { AssistantStep } from './steps/AssistantStep'
import { TeamStep } from './steps/TeamStep'
import { PhoneStep } from './steps/PhoneStep'
import { FirstTaskStep } from './steps/FirstTaskStep'
import type { StepProps } from './types'
import './onboarding.css'

const RELAUNCH_HINT_MS = 20_000

/** One component per step; a step without one shows an empty frame. */
export const STEP_COMPONENTS: Partial<Record<StepId, ComponentType<StepProps>>> = {
  owner: OwnerStep,
  mode: ModeStep,
  model: ModelStep,
  import: ImportStep,
  folders: FoldersStep,
  assistant: AssistantStep,
  team: TeamStep,
  phone: PhoneStep,
  firstTask: FirstTaskStep
}

function EmptyStep(p: StepProps) {
  return <Frame p={p}>{null}</Frame>
}

/** The first-run wizard (28): replaces the whole window until the main side says `done`. */
export function Onboarding({ onDone }: { onDone: () => void }) {
  const { t } = useT()
  const [state, setState] = useState<OnboardingState | null>(null)
  const [prefs, setPrefs] = useState<AppPrefs | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [loadFailed, setLoadFailed] = useState(false)
  const [relaunching, setRelaunching] = useState(false)

  const apply = useCallback(
    (s: OnboardingState) => {
      setState(s)
      if (s.status === 'done') onDone()
    },
    [onDone]
  )

  const load = useCallback(() => {
    setLoadFailed(false)
    Promise.resolve()
      .then(() => window.nisso.onboardingState())
      .then((s) => apply(s))
      .catch(() => setLoadFailed(true))
    Promise.resolve()
      .then(() => window.nisso.getAppPrefs())
      .then((pr) => setPrefs(pr))
      .catch(() => undefined)
  }, [apply])

  useEffect(() => {
    let live = true
    load()
    const off = window.nisso.onOnboardingState?.((s) => live && apply(s))
    return () => {
      live = false
      off?.()
    }
  }, [apply, load])

  // M3: a relaunch that never happens (a quit held up) does not leave the user without a hint.
  const [relaunchStuck, setRelaunchStuck] = useState(false)
  useEffect(() => {
    if (!relaunching) return
    const timer = setTimeout(() => setRelaunchStuck(true), RELAUNCH_HINT_MS)
    return () => clearTimeout(timer)
  }, [relaunching])

  // A new step starts without the previous step's error.
  const step = state?.step
  useEffect(() => setError(null), [step])

  const advance = useCallback(
    async (p: AdvancePayload): Promise<AdvanceResult | null> => {
      setBusy(true)
      setError(null)
      try {
        const r = await window.nisso.onboardingAdvance(p)
        if (r.ok) {
          apply(r.state)
          // The owner (and other prefs-backed values) may have changed: the next steps prefill from fresh prefs.
          void Promise.resolve()
            .then(() => window.nisso.getAppPrefs())
            .then(setPrefs)
            .catch(() => undefined)
        } else if ('relaunching' in r) setRelaunching(true)
        return r
      } catch (e) {
        setError(errorText(e))
        return null
      } finally {
        setBusy(false)
      }
    },
    [apply]
  )

  const cancel = useCallback(() => {
    setBusy(true)
    setError(null)
    Promise.resolve()
      .then(() => window.nisso.onboardingCancel())
      .then(apply)
      .catch((e) => setError(errorText(e)))
      .finally(() => setBusy(false))
  }, [apply])

  const back = useCallback(() => {
    setBusy(true)
    setError(null)
    Promise.resolve()
      .then(() => window.nisso.onboardingBack())
      .then(apply)
      .catch((e) => setError(errorText(e)))
      .finally(() => setBusy(false))
  }, [apply])

  if (loadFailed) {
    return (
      <div className="ob-root ob-center">
        <p className="ob-err" role="alert">
          {t('onboarding.loadFailed')}
        </p>
        <button type="button" className="bc-btn is-primary" onClick={load}>
          {t('onboarding.retry')}
        </button>
      </div>
    )
  }
  if (relaunching) {
    return (
      <div className="ob-root">
        <div className="ob-relaunch" role="status">
          <p>{t('onboarding.relaunching')}</p>
          {relaunchStuck ? <p className="bc-hint">{t('onboarding.relaunchStuck')}</p> : null}
        </div>
      </div>
    )
  }
  if (!state) return <div className="ob-root" />
  const Step = STEP_COMPONENTS[state.step] ?? EmptyStep
  return <Step key={state.step} state={state} prefs={prefs} busy={busy} error={error} setError={setError} advance={advance} back={back} apply={apply} cancel={cancel} />
}
