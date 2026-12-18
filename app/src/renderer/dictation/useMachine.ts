import { useEffect, useSyncExternalStore } from 'react'
import type { DictationState } from '../../shared/dictation'
import type { NissoApi } from '../../shared/ipc'
import { useResumeKey } from '../mobile/resume'

interface Snap {
  /** Null until the machine that writes the speech down has answered. */
  state: DictationState | null
  /** The switch works from this page. */
  maySwitch: boolean
}

/** One question and one subscription for every microphone button and the settings. */
class MachineStore {
  private snap: Snap = { state: null, maySwitch: false }
  private readonly listeners = new Set<() => void>()
  private off: (() => void) | null = null
  private askedFor: number | null = null

  constructor(private readonly api: Partial<NissoApi>) {}

  get = (): Snap => this.snap

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn)
    this.off ??= this.api.onDictation?.((state) => this.set({ state })) ?? null
    return () => {
      this.listeners.delete(fn)
      if (this.listeners.size) return
      this.off?.()
      this.off = null
      // What changes from now on is not heard.
      this.askedFor = null
    }
  }

  /** `link`: changes when the phone's link was made again; nothing is pushed on connecting. */
  ask = (link: number): void => {
    if (this.askedFor === link) return
    this.askedFor = link
    this.api.dictationState?.().then(
      (state) => this.set({ state }),
      () => void (this.askedFor = null)
    )
    this.api.dictationMaySwitch?.().then(
      (maySwitch) => this.set({ maySwitch }),
      () => undefined
    )
  }

  switchTo = async (on: boolean): Promise<void> => this.set({ state: await this.api.dictationSetOn!(on) })

  private set(patch: Partial<Snap>): void {
    this.snap = { ...this.snap, ...patch }
    for (const fn of this.listeners) fn()
  }
}

// By the api object, so that a replaced `window.nisso` (tests) starts from nothing.
const stores = new WeakMap<object, MachineStore>()
const NO_API = {}
function storeOf(api: Partial<NissoApi>): MachineStore {
  let s = stores.get(api)
  if (!s) stores.set(api, (s = new MachineStore(api)))
  return s
}

/** Dictation on the machine that this page belongs to. */
export function useMachine(): Snap & { switchTo: (on: boolean) => Promise<void> } {
  const store = storeOf(window.nisso ?? NO_API)
  const link = useResumeKey()
  const snap = useSyncExternalStore(store.subscribe, store.get)
  useEffect(() => store.ask(link), [store, link])
  return { ...snap, switchTo: store.switchTo }
}
