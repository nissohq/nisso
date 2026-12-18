import { isMobile } from '../mobile/platform'
import { record, type MicProblem, type Recording } from './recorder'

/**
 * The recordings of this window. They live outside the components: a text belongs to the place (a conversation, a
 * document, an answer) where it was started, and the place may be gone by the time the text is there.
 */
export type Take = { readonly id: number; readonly place: string } & (
  /** Until the first sound. */
  | { phase: 'starting' }
  | { phase: 'recording'; seconds: number; level: number }
  | { phase: 'working' }
  /** The sound is kept for another try. */
  | { phase: 'failed'; error: unknown }
  /** Nobody could take it: the owner may copy it. */
  | { phase: 'text'; text: string }
  /** `late`: its place was gone by then. */
  | { phase: 'note'; note: Note; late?: boolean }
)
export type Note = MicProblem | 'nothing'
/** False: it could not take the text. */
export type Insert = (text: string) => void | boolean

/** One mounted use of a place. */
export interface Field {
  place: string
  insert: Insert
}

let takes: readonly Take[] = []
/** What its place cannot show, as it is not on the screen, and texts that nobody took. */
let kept: readonly Take[] = []
let recording: { id: number; run: Recording } | null = null
let nextId = 1
const sounds = new Map<number, Uint8Array>()
const startedBy = new Map<number, Field>()
const fields = new Set<Field>()
const listeners = new Set<() => void>()

export const subscribeTakes = (fn: () => void): (() => void) => {
  listeners.add(fn)
  return () => void listeners.delete(fn)
}
export const takeOf = (place: string): Take | undefined => takes.find((t) => t.place === place && t.phase !== 'text')
export const keptTakes = (): readonly Take[] => kept
/** The place that is being recorded for. */
const isMicOn = (t: Take): boolean => t.phase === 'starting' || t.phase === 'recording'
export const recordingPlace = (): string | null => takes.find(isMicOn)?.place ?? null

const fieldsOf = (place: string): Field[] => [...fields].filter((f) => f.place === place)

function set(next: readonly Take[]): void {
  takes = next
  const now = takes.filter((t) => t.phase === 'text' || ((t.phase === 'failed' || (t.phase === 'note' && t.late)) && !fieldsOf(t.place).length))
  if (now.length !== kept.length || now.some((t, i) => t !== kept[i])) kept = now
  for (const fn of listeners) fn()
}
type Phase = Take extends infer T ? (T extends Take ? Omit<T, 'id' | 'place'> : never) : never
/** Its place may have changed meanwhile (movePlace). Nothing happens to one that was dropped. */
const change = (id: number, to: Phase): void => set(takes.map((t) => (t.id === id ? ({ id, place: t.place, ...to } as Take) : t)))
const tell = (id: number, place: string, note: Note): void => change(id, { phase: 'note', note, ...(!fieldsOf(place).length && { late: true }) })

/** Ends it in any phase, and nothing of it stays. */
export function dropTake(id: number): void {
  endRecording(id)?.cancel()
  sounds.delete(id)
  startedBy.delete(id)
  set(takes.filter((t) => t.id !== id))
}

function endRecording(id: number): Recording | undefined {
  if (recording?.id !== id) return
  const { run } = recording
  recording = null
  window.removeEventListener('keydown', onKey, true)
  document.removeEventListener('visibilitychange', onHidden)
  return run
}

/** Before anything else that Esc would close. */
function onKey(e: KeyboardEvent): void {
  if (e.key !== 'Escape' || e.isComposing || !recording) return
  e.preventDefault()
  e.stopImmediatePropagation()
  dropTake(recording.id)
}

/** A phone stops the microphone in the background, and the window at the side of the screen is hidden when it is closed. The main one may just be covered. */
function onHidden(): void {
  if (document.visibilityState === 'hidden' && (isMobile() || document.documentElement.dataset.view)) recording?.run.stop()
}

/** Does nothing while another one records. */
export function startTake(field: Field): void {
  if (recording) return
  const before = takeOf(field.place)
  if (before?.phase === 'working') return
  if (before) dropTake(before.id)
  const id = nextId++
  startedBy.set(id, field)
  set([...takes, { id, place: field.place, phase: 'starting' }])
  const run = record({
    started: () => change(id, { phase: 'recording', seconds: 0, level: 0 }),
    progress: (seconds, level) => change(id, { phase: 'recording', seconds, level }),
    ending: () => {
      endRecording(id)
      change(id, { phase: 'working' })
    },
    done: (pcm) => {
      if (!pcm) return dropTake(id)
      sounds.set(id, pcm)
      void transcribe(id)
    },
    failed: (note) => {
      endRecording(id)
      change(id, { phase: 'note', note })
    }
  })
  // It may have failed already.
  if (takeOf(field.place)?.phase !== 'starting') return
  recording = { id, run }
  window.addEventListener('keydown', onKey, true)
  document.addEventListener('visibilitychange', onHidden)
}

export function stopTake(id: number): void {
  if (recording?.id === id) recording.run.stop()
}

/** Also another try of a failed one. */
export async function transcribe(id: number): Promise<void> {
  const pcm = sounds.get(id)
  if (!pcm) return
  change(id, { phase: 'working' })
  let text = ''
  let error: unknown
  let failed = false
  try {
    if (pcm.length) text = (await window.nisso.dictationTranscribe(pcm)).trim()
  } catch (e) {
    failed = true
    error = e
  }
  const place = takes.find((x) => x.id === id)?.place
  if (place === undefined) return
  if (failed) return change(id, { phase: 'failed', error })
  sounds.delete(id)
  if (!text) return tell(id, place, 'nothing')
  hand(id, place, text)
}

/** Gives the text to its place: where the press was, or where the place is shown now. */
function hand(id: number, place: string, text: string): void {
  const by = startedBy.get(id)
  const here = fieldsOf(place).sort((a, b) => Number(b === by) - Number(a === by))
  if (here.some((f) => took(f, text))) return dropTake(id)
  change(id, { phase: 'text', text })
}

function took(f: Field, text: string): boolean {
  try {
    return f.insert(text) !== false
  } catch (e) {
    console.error('A dictated text could not be put in:', e instanceof Error ? e.name : typeof e)
    return false
  }
}

export function mountField(field: Field): () => void {
  fields.add(field)
  set(takes)
  // The place's own beginnings first: a composer gets its draft when it is mounted.
  const t = setTimeout(() => {
    for (const x of takes) if (x.place === field.place && x.phase === 'text') hand(x.id, x.place, x.text)
  })
  return () => {
    clearTimeout(t)
    fields.delete(field)
    set(takes)
    // It may be built again in the same moment.
    setTimeout(() => {
      for (const x of takes) {
        if (fieldsOf(x.place).length) continue
        // Only the owner's own cancel drops what was said.
        if (x.phase === 'recording') stopTake(x.id)
        else if (x.phase === 'starting' || (x.phase === 'note' && !x.late)) dropTake(x.id)
      }
    })
  }
}

/** The same place under its new name: a new conversation that has got its id. */
export function movePlace(from: string, to: string): void {
  for (const f of fieldsOf(from)) f.place = to
  set(takes.map((t) => (t.place === from ? { ...t, place: to } : t)))
}

let fresh = 0
/** Of a conversation that has no id yet. Tabs outlive a run of the app, so the place says when it was made. */
export const freshPlace = (): string => `chat:new:${Date.now().toString(36)}-${++fresh}`

/** The places of the conversations that the composers outside a chat (Home, a bot's home) will start next. */
const starts = new Map<string, string>()
export function startPlace(composer: string): string {
  const place = starts.get(composer) ?? freshPlace()
  starts.set(composer, place)
  return place
}

/** The composer is being sent. With something dictated for it on its way, its place goes to the conversation that this starts (`ChatStart.dictation`), and the composer gets another one. */
export function leaveStart(composer: string): string | undefined {
  const place = startPlace(composer)
  if (recording && recordingPlace() === place) stopTake(recording.id)
  const left = pendingPlace(place)
  if (left) {
    starts.set(composer, freshPlace())
    for (const f of fieldsOf(place)) f.place = startPlace(composer)
    set(takes)
  }
  return left
}

/** The place, if something was dictated for it that is not in its field yet. */
export const pendingPlace = (place: string): string | undefined => (takes.some((t) => t.place === place && t.phase !== 'note') ? place : undefined)

/** For tests. */
export function resetTakes(): void {
  if (recording) endRecording(recording.id)?.cancel()
  sounds.clear()
  startedBy.clear()
  fields.clear()
  starts.clear()
  set([])
}
