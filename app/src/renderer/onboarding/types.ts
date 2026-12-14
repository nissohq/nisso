import type { AppPrefs } from '../../shared/admin'
import type { AdvancePayload, AdvanceResult, OnboardingState, StepId } from '../../shared/onboarding'

/** What every step component gets from the wizard container. */
export interface StepProps {
  state: OnboardingState
  prefs: AppPrefs | null
  busy: boolean
  error: string | null
  setError: (e: string | null) => void
  /** Sends the step; resolves with the result (null after an error, which is shown in the frame). */
  advance: (p: AdvancePayload) => Promise<AdvanceResult | null>
  back: () => void
  /** Shows a state the step got itself (e.g. after listing team failures). */
  apply: (s: OnboardingState) => void
  /** Leaves a re-run (Leave the setup). */
  cancel: () => void
}

/** Title of each step (rail and heading). */
export const STEP_TITLE_KEYS: Record<StepId, string> = {
  owner: 'onboarding.step.owner',
  mode: 'onboarding.step.mode',
  model: 'onboarding.step.model',
  import: 'onboarding.step.import',
  folders: 'onboarding.step.folders',
  assistant: 'onboarding.step.assistant',
  team: 'onboarding.step.team',
  phone: 'onboarding.step.phone',
  firstTask: 'onboarding.step.firstTask'
}
