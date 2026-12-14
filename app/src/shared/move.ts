/** The move between two machines (spec 30 §4): its steps and progress, shared with the UI. */

export type MoveStep = 'prepare' | 'pause' | 'backup' | 'transfer' | 'restore' | 'verify' | 'switch' | 'rest'
export type StepState = 'pending' | 'running' | 'done' | 'failed' | 'rolledBack'

export const MOVE_STEPS: readonly MoveStep[] = ['prepare', 'pause', 'backup', 'transfer', 'restore', 'verify', 'switch', 'rest']

export interface MoveProgress {
  steps: Record<MoveStep, StepState>
  /** An error code (`homebase.*`, translated as `errors.<code>`), or null. */
  error: string | null
  errorParams: Record<string, string>
}

/** The seven labels the UI shows; `switch` and `rest` share "Switching". */
export const MOVE_STEP_KEYS: Record<MoveStep, string> = {
  prepare: 'homebase.step.prepare',
  pause: 'homebase.step.pause',
  backup: 'homebase.step.backup',
  transfer: 'homebase.step.transfer',
  restore: 'homebase.step.restore',
  verify: 'homebase.step.verify',
  switch: 'homebase.step.switch',
  rest: 'homebase.step.switch'
}
