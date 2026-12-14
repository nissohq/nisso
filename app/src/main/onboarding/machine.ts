import { STEP_IDS, type StepId } from '../../shared/onboarding'

/** Product decision (2026-12-11): the wizard ends after the team; the phone and the first task are not asked (the
 * phone stays in Settings). A run stored on one of them resumes on the last step. */
const RETIRED: readonly StepId[] = ['phone', 'firstTask']

/** The wizard's steps. `skip` below names those that are not offered now. */
export const STEPS: readonly StepId[] = STEP_IDS.filter((s) => !RETIRED.includes(s))

/** Position of `step` in the full order (stable even for a retired step). */
const order = (step: StepId): number => STEP_IDS.indexOf(step)

export function nextStep(step: StepId, skip: readonly StepId[]): StepId | 'done' {
  return STEPS.find((s) => order(s) > order(step) && !skip.includes(s)) ?? 'done'
}

export function prevStep(step: StepId, skip: readonly StepId[]): StepId | null {
  const before = STEPS.filter((s) => order(s) < order(step) && !skip.includes(s))
  return before.length ? before[before.length - 1] : null
}
