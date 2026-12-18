import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import { dirname, join } from 'node:path'
import { DOWNLOAD_RETRY, downloadResumable, withDownloadRetry, type RetryPolicy } from '../../main/engine/download'
import type { DictationPin } from '../../main/engine/lock'
import { sha256File } from '../../main/engine/verify'
import { StateFile } from '../../main/state-file'
import { MAX_PCM, type DictationState } from '../../shared/dictation'
import { decodeError, LocalizedError } from '../../shared/i18n/errors'
import { enoughMemory } from './memory'
import { nodeFork } from './node-fork'
import { createRecognizer } from './recognizer'
import type { Fork, Recognizer } from './types'

/** Stays free on the disk beside the model. */
export const DISK_MARGIN = 500_000_000
const PUSH_EVERY_MS = 250
/** Where the recogniser's library exists. */
const PLATFORMS = new Set(['darwin-arm64', 'linux-x64', 'linux-arm64'])

export interface DictationDeps {
  /** A folder of its own: the switch and the model. It is gone while dictation is off, and a move leaves it where it is. */
  dir: string
  pin: DictationPin | null
  platform?: string
  enoughMemory?: () => boolean
  /** Free bytes on the disk of an existing folder. */
  freeDisk?: (dir: string) => number
  fork?: Fork
  retry?: RetryPolicy
}

type PinnedFile = DictationPin['files'][number]

const isDiskFull = (e: unknown): boolean => (e as NodeJS.ErrnoException | null)?.code === 'ENOSPC'

const sizeOf = (file: string): number => fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0

function freeDiskAt(dir: string): number {
  const s = fs.statfsSync(dir)
  return s.bavail * s.bsize
}

/** null: it is there, but cannot be read or makes no sense. */
function readSwitch(file: string): boolean | null {
  try {
    const on = (JSON.parse(fs.readFileSync(file, 'utf8')) as { on?: unknown } | null)?.on
    return typeof on === 'boolean' ? on : null
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? false : null
  }
}

/** The download helpers speak of the engine; the owner reads of dictation. */
function downloadError(e: unknown): LocalizedError {
  const code = decodeError(e)?.code
  if (code === 'dictation.badDownload' || code === 'engine.downloadSize') return new LocalizedError('dictation.badDownload')
  return new LocalizedError('dictation.downloadFailed')
}

/** Dictation on this machine: its switch, the model's download and the recogniser. Emits `changed` with the new state. */
export class DictationService extends EventEmitter {
  private readonly pin: DictationPin | null
  private readonly bytes: number
  private readonly switchFile: StateFile
  private readonly recognizer: Recognizer
  private readonly enoughMemory: () => boolean
  private isOn: boolean
  /** The switch was not readable at the start: off until a press, but the model stays. */
  private readonly unclear: boolean
  private download: { off: AbortController; ended: Promise<void> } | null = null
  private done = 0
  /** Why the last press, or the download after it, came to nothing. */
  private trouble: DictationState | null = null
  /** Presses are done one after another. */
  private turn: Promise<unknown> = Promise.resolve()
  private readonly quitting = new AbortController()
  private pushedAt = -Infinity

  constructor(private readonly d: DictationDeps) {
    super()
    this.pin = PLATFORMS.has(d.platform ?? `${process.platform}-${process.arch}`) ? d.pin : null
    this.bytes = this.pin?.files.reduce((n, f) => n + f.size, 0) ?? 0
    this.switchFile = new StateFile(join(d.dir, 'switch.json'))
    const saved = readSwitch(this.switchFile.path)
    this.isOn = saved === true
    this.unclear = saved === null
    this.enoughMemory = d.enoughMemory ?? enoughMemory
    const fork = d.fork ?? nodeFork
    this.recognizer = createRecognizer({
      modelDir: this.folder(),
      // Only a call that has to start the child comes here.
      fork: (args) => {
        if (!this.enoughMemory()) throw new LocalizedError('dictation.memory')
        return fork(args)
      }
    })
  }

  state(): DictationState {
    if (!this.pin) return { state: 'cannot', why: 'system' }
    if (this.download) return { state: 'downloading', done: this.done, bytes: this.bytes }
    if (this.trouble) return this.trouble
    return this.isOn && this.missing().length === 0 ? { state: 'ready' } : { state: 'off', bytes: this.bytes }
  }

  /** At the app's start: a download that was cut off goes on, and files that belong to nothing go. */
  start(): Promise<void> {
    return this.inTurn(async () => {
      if (!this.pin) return
      if (this.isOn) await this.fetchMissing()
      else if (!this.unclear) await this.removeAll()
    })
      .catch((e) => console.error('Dictation start failed:', e instanceof Error ? e.message : e))
      .then(() => this.changed())
  }

  /** The owner's press. Resolves when the download has started, not when it is done; `changed` tells the rest. */
  setOn(on: boolean): Promise<DictationState> {
    return this.inTurn(async () => {
      try {
        await (on ? this.turnOn() : this.turnOff())
      } catch (e) {
        console.error('The dictation switch failed:', e instanceof Error ? e.message : e)
        this.changed()
        throw new LocalizedError('dictation.switchFailed')
      }
      return this.state()
    })
  }

  /** `pcm`: 16-bit little-endian, mono, 16 kHz, at most 5 minutes. Neither it nor the text gets into a log or an error. `gone`: nobody waits for the text any more. */
  async transcribe(pcm: unknown, gone?: AbortSignal): Promise<string> {
    if (this.quitting.signal.aborted || this.state().state !== 'ready') throw new LocalizedError('dictation.notReady')
    if (!(pcm instanceof Uint8Array) || pcm.byteLength % 2) throw new LocalizedError('dictation.failed')
    if (pcm.byteLength > MAX_PCM) throw new LocalizedError('dictation.tooLong')
    try {
      return (await this.recognizer.transcribe(pcm, gone)).text
    } catch (e) {
      if (e instanceof LocalizedError || gone?.aborted) throw e
      // Turned off, or the app quits, while it worked.
      if (!this.isOn || this.quitting.signal.aborted) throw new LocalizedError('dictation.notReady')
      console.error('Dictation failed:', e instanceof Error ? e.message : e)
      throw new LocalizedError('dictation.failed')
    }
  }

  /** The app quits. What is downloaded stays, and the next start goes on from there. */
  async stop(): Promise<void> {
    this.quitting.abort()
    await Promise.all([this.recognizer.stop(), this.download?.ended])
  }

  private inTurn<T>(work: () => Promise<T>): Promise<T> {
    const r = this.turn.then(work)
    this.turn = r.catch(() => undefined)
    return r
  }

  private async turnOn(): Promise<void> {
    if (!this.pin || this.download || this.state().state === 'ready') return
    const memory = this.enoughMemory()
    if (!memory) this.trouble = { state: 'cannot', why: 'memory' }
    if (!memory || !(await this.fetchMissing())) {
      // A refused press is off on the disk too: the next start must not download unasked.
      this.switchFile.remove()
      this.isOn = false
    }
    this.changed()
  }

  private async turnOff(): Promise<void> {
    // First, so that a crash in the middle leaves it off; the next start removes the rest.
    this.switchFile.remove()
    this.isOn = false
    this.download?.off.abort()
    await this.download?.ended
    this.trouble = null
    await this.recognizer.stop()
    await this.removeAll()
    this.changed()
  }

  private removeAll = (): Promise<void> => fs.promises.rm(this.d.dir, { recursive: true, force: true })

  /** A model of another pin has another folder. */
  private folder = (): string => join(this.d.dir, this.pin?.id ?? 'none')

  private path = (f: PinnedFile): string => join(this.folder(), f.name)

  /** A file has its own name only after its sha256 was right; until then it is `<name>.new`. */
  private missing = (): PinnedFile[] => this.pin!.files.filter((f) => sizeOf(this.path(f)) !== f.size)

  private downloaded(): number {
    return this.pin!.files.reduce((n, f) => n + Math.max(...['', '.new', '.new.part'].map((end) => Math.min(f.size, sizeOf(this.path(f) + end)))), 0)
  }

  /** Saves the switch and starts the download of what is not there yet. False, with the switch as it was: no room on the disk. */
  private async fetchMissing(): Promise<boolean> {
    const { dir, freeDisk = freeDiskAt } = this.d
    for (const e of fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }) : []) {
      if (e.isDirectory() && e.name !== this.pin!.id) await fs.promises.rm(join(dir, e.name), { recursive: true, force: true })
    }
    this.done = this.downloaded()
    const files = this.missing()
    if (files.length && freeDisk(dirname(dir)) < this.bytes - this.done + DISK_MARGIN) {
      this.trouble = { state: 'cannot', why: 'disk' }
      return false
    }
    fs.mkdirSync(this.folder(), { recursive: true })
    this.switchFile.write({ on: true })
    this.isOn = true
    this.trouble = null
    if (!files.length) return true
    const off = new AbortController()
    // The work starts a moment later, when `download` is set: its first progress may come at once.
    const work = Promise.resolve().then(() => this.fetchAll(off.signal))
    this.download = { off, ended: work.then(() => this.ended(off.signal), (e) => this.ended(off.signal, e)) }
    return true
  }

  private ended(off: AbortSignal, e?: unknown): void {
    this.download = null
    if (off.aborted || this.quitting.signal.aborted) return
    if (e !== undefined) {
      console.error('The dictation download failed:', e instanceof Error ? e.message : e)
      this.trouble = isDiskFull(e) ? { state: 'cannot', why: 'disk' } : { state: 'failed', error: downloadError(e).message }
    }
    this.changed()
  }

  private async fetchAll(off: AbortSignal): Promise<void> {
    const quit = this.quitting.signal
    let before = 0
    for (const f of this.pin!.files) {
      const path = this.path(f)
      if (sizeOf(path) !== f.size) {
        const dest = `${path}.new`
        if (sizeOf(dest) !== f.size) {
          const once = (): Promise<void> =>
            downloadResumable({
              url: f.url,
              dest,
              size: f.size,
              // `signal` deletes what is there, which is right for off only: a quit just cuts the line.
              signal: off,
              fetch: (url, init) => fetch(url, { ...init, signal: AbortSignal.any([quit, ...(init?.signal ? [init.signal] : [])]) }),
              onProgress: (received) => {
                this.done = before + received
                if (performance.now() - this.pushedAt >= PUSH_EVERY_MS) this.changed()
              }
            }).catch((e) => {
              // As it is, so that it is not tried again.
              throw isDiskFull(e.cause) ? e.cause : e
            })
          await withDownloadRetry(once, this.d.retry, AbortSignal.any([off, quit]))
        }
        const sha256 = await sha256File(dest)
        off.throwIfAborted()
        if (sha256 !== f.sha256) {
          fs.rmSync(dest, { force: true })
          throw new LocalizedError('dictation.badDownload')
        }
        fs.renameSync(dest, path)
      }
      before += f.size
    }
  }

  private changed(): void {
    this.pushedAt = performance.now()
    this.emit('changed', this.state())
  }
}

/** Dictation over this app's own data folder. */
export const createDictation = (data: string, pin: DictationPin | null): DictationService =>
  new DictationService({ dir: join(data, 'dictation'), pin, retry: DOWNLOAD_RETRY })
