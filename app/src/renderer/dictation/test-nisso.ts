import { vi } from 'vitest'
import type { DictationState } from '../../shared/dictation'
import type { NissoApi } from '../../shared/ipc'

/** `window.nisso` with dictation, beside what the test has there already. */
export function withDictation(state: DictationState = { state: 'ready' }, maySwitch = true) {
  let push = (_s: DictationState): void => undefined
  const api = {
    dictationState: vi.fn(async () => state),
    dictationMaySwitch: vi.fn(async () => maySwitch),
    dictationSetOn: vi.fn(async (_on: boolean): Promise<DictationState> => state),
    dictationTranscribe: vi.fn(async (_pcm: Uint8Array) => 'Hello there.'),
    onDictation: vi.fn((cb: (s: DictationState) => void) => ((push = cb), () => undefined)),
    screenOpenSettings: vi.fn(async (_pane: string) => undefined)
  }
  // A new object: the stores are kept by it.
  window.nisso = { ...window.nisso, ...api } as unknown as NissoApi
  return { ...api, push: (s: DictationState) => push(s) }
}
