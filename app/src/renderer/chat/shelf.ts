import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { adminErrorText } from '../../shared/admin'
import { MAX_ATTACHED_BYTES } from '../../shared/chat'
import { LocalizedError, translateLive } from '../../shared/i18n/errors'
import { MAX_UPLOAD } from '../../shared/mobile'
import { isRemote } from '../../shared/sharing-guest'
import { UPLOAD_LIMIT } from '../../shared/sharing-protocol'
import type { Since } from '../guest/unsent'

export interface Attachment {
  id: number
  name: string
  /** Where it is staged; null while it goes there, and when it is `gone`. */
  path: string | null
  /** How far it is, from 0 to 1, where that is known. */
  share: number | null
  /** One that takes a while to send. */
  isBig: boolean
  /** On the machine of whoever lent the bot. */
  isAtHost?: boolean
  /** It was there and is no more: it has to be attached again. */
  isGone?: boolean
  /** Where that one was. */
  was?: string
}
/** A message that may have gone out, with or without files: no answer came. A bot may be using them, so nothing here deletes them. */
export interface Tried {
  text: string
  paths: string[]
  /** Where the conversation was when it was sent. */
  since: Since
  /** The same for its words alone, whatever the files. */
  sinceText: Since
  /** The text is in the composer again. */
  isBack: boolean
}
interface Shown {
  items: Attachment[]
  tried: Tried[]
  error: string | null
}
export type StagedFile = { name: string; path: string }

function readBytes(file: File): Promise<Uint8Array> {
  if (typeof file.arrayBuffer === 'function') return file.arrayBuffer().then((b) => new Uint8Array(b))
  return new Promise((resolve, reject) => {
    const r = new FileReader()
    r.onload = () => resolve(new Uint8Array(r.result as ArrayBuffer))
    r.onerror = () => reject(r.error)
    r.readAsArrayBuffer(file)
  })
}

/** One of its files is still here. */
export const hasChip = (t: Tried, items: readonly Attachment[]): boolean => items.some((x) => t.paths.includes(x.path ?? x.was ?? ''))
/** The conversation is loaded again for it. Without its files, and with its text in the composer, nothing hangs on it any more. */
export const isWaitedFor = (t: Tried, items: readonly Attachment[]): boolean => !t.isBack || hasChip(t, items)

/**
 * The files of one composer. Apart from the view, as the phone builds a conversation again with every connection: an upload
 * has to outlive that. It ends when nobody has it in `use` any more.
 */
export function createShelf() {
  let shown: Shown = { items: [], tried: [], error: null }
  let seq = 0
  const listeners = new Set<() => void>()
  const stops = new Map<number, () => void>()
  /** Files that a message is being sent with: they are the message's now. */
  const sending = new Set<number>()
  const set = (patch: Partial<Shown>): void => {
    shown = { ...shown, ...patch }
    for (const l of listeners) l()
  }
  const change = (id: number, patch: Partial<Attachment>): void => set({ items: shown.items.map((x) => (x.id === id ? { ...x, ...patch } : x)) })
  const has = (id: number): boolean => shown.items.some((x) => x.id === id)

  /** Other items. Without its files a message stays for its text; `text`: one that has gone out. */
  const withItems = (items: Attachment[], text?: string): Pick<Shown, 'items' | 'tried'> => ({
    items,
    tried: shown.tried.filter((t) => hasChip(t, items) || (!!t.text.trim() && t.text.trim() !== text?.trim()))
  })
  /** Ends what is under way, and has the machine delete what is there. Files on a host's machine stay: there is no call for them. */
  const end = (a: Attachment, tried = shown.tried): void => {
    stops.get(a.id)?.()
    stops.delete(a.id)
    if (a.path && !a.isAtHost && !sending.has(a.id) && !tried.some((t) => t.paths.includes(a.path!))) void window.nisso.chatForgetFile(a.path).catch(() => undefined)
  }

  async function upload(id: number, file: File, profile: string): Promise<string> {
    if (isRemote(profile)) {
      // Before it is read: it would go all the way first.
      if (file.size > UPLOAD_LIMIT) throw new LocalizedError('chat.tooLargeFile', { mb: UPLOAD_LIMIT / 1024 / 1024 })
      return (await window.nisso.chatUpload(await readBytes(file), file.name, profile)).path
    }
    if (file.size > MAX_UPLOAD) throw new LocalizedError('chat.fileOver', { gb: MAX_UPLOAD / 1024 ** 3 })
    const r = await window.nisso.chatUploadFile(file, profile, {
      // Nothing may come back from these: the preload would have to clone it.
      onProgress: (share) => {
        if (has(id)) change(id, { share })
      },
      onStop: (stop) => void stops.set(id, stop)
    })
    return r.path
  }

  let users = 0
  const reset = (): void => {
    const { items, tried } = shown
    if (items.length || tried.length || shown.error) set({ items: [], tried: [], error: null })
    for (const a of items) end(a, tried)
  }

  return {
    /** For an effect. The end waits a moment: React also takes an effect away only to run it again. */
    use: () => {
      users++
      return () => {
        users--
        queueMicrotask(() => users === 0 && reset())
      }
    },
    subscribe: (l: () => void) => {
      listeners.add(l)
      return () => void listeners.delete(l)
    },
    get: () => shown,
    /** Uploads them one after the other; only those that are there can be sent. */
    async add(files: File[], profile: string): Promise<void> {
      const mine = files.map((file) => ({ file, id: ++seq }))
      set({
        error: null,
        items: [
          ...shown.items,
          ...mine.map(({ file, id }) => ({ id, name: file.name, path: null, share: null, isBig: file.size > MAX_ATTACHED_BYTES, ...(isRemote(profile) ? { isAtHost: true } : {}) }))
        ]
      })
      for (const { file, id } of mine) {
        if (!has(id)) continue
        try {
          const path = await upload(id, file, profile)
          if (has(id)) {
            // In the place of one that was missing.
            const old = shown.items.find((x) => x.isGone && x.name === file.name)
            set(withItems(shown.items.filter((x) => x !== old).map((x) => (x.id === id ? { ...x, path, share: null } : x))))
          }
          // Taken off just as it was done.
          else if (!isRemote(profile)) void window.nisso.chatForgetFile(path).catch(() => undefined)
        } catch (e) {
          if (!has(id)) continue
          // Say why (too large, server error, empty file…), not just that it failed.
          const why = adminErrorText(e).trim()
          set({
            items: shown.items.filter((x) => x.id !== id),
            error: why ? translateLive('chat.attach.failedWhy', { name: file.name, why: why.replace(/\.$/, '') }) : translateLive('chat.attach.failed', { name: file.name })
          })
        } finally {
          stops.delete(id)
        }
      }
    },
    /** Taken off by the person. */
    remove(id: number): void {
      const a = shown.items.find((x) => x.id === id)
      const { tried } = shown
      set(withItems(shown.items.filter((x) => x.id !== id)))
      if (a) end(a, tried)
    },
    /** They went out, or are kept elsewhere. */
    removeMany: (ids: number[]): void => set({ items: shown.items.filter((x) => !ids.includes(x.id)) }),
    /** Sends a message with these files. They stay when it did not go out. */
    async sendWith(ids: number[], text: string, go: () => Promise<boolean>): Promise<boolean> {
      for (const id of ids) sending.add(id)
      try {
        const ok = await go()
        if (ok) set(withItems(shown.items.filter((x) => !ids.includes(x.id)), text))
        return ok
      } finally {
        for (const id of ids) sending.delete(id)
      }
    },
    keepTried: (t: Tried): void => set({ tried: [...shown.tried, t] }),
    /** Its text was put into the composer. */
    textIsBack: (t: Tried): void => set({ tried: shown.tried.map((x) => (x === t ? { ...x, isBack: true } : x)) }),
    /** It went out, as the conversation shows. */
    settle(t: Tried): void {
      const next = withItems(shown.items.filter((x) => !t.paths.includes(x.path ?? x.was ?? '')), t.text)
      set({ ...next, tried: next.tried.filter((x) => x !== t) })
    },
    /** These words went out, without files. */
    said: (text: string): void => set(withItems(shown.items, text)),
    /** The finished ones, for another composer or a conversation that begins with them; here they are no more. */
    handOver(): StagedFile[] {
      const files = shown.items.flatMap((a) => (a.path ? [{ name: a.name, path: a.path }] : []))
      set({ items: shown.items.filter((a) => !a.path) })
      return files
    },
    /** Puts already uploaded files (back) here, each once. */
    restore: (files: readonly StagedFile[]): void =>
      set({ items: [...shown.items, ...files.filter((f) => !shown.items.some((x) => x.path === f.path)).map((f) => ({ id: ++seq, name: f.name, path: f.path, share: null, isBig: false }))] }),
    /** The machine does not have these any more: the names that they had there. */
    markGone: (files: readonly string[]): void =>
      set({ items: shown.items.map((a) => (a.path && files.includes(a.path.slice(a.path.lastIndexOf('/') + 1)) ? { ...a, path: null, isGone: true, was: a.path } : a)) }),
    /** Forgets everything: the conversation was left. */
    reset
  }
}
export type Shelf = ReturnType<typeof createShelf>

/** What a composer has in it, for a view that is built again: the files, and the text when the view goes. */
export interface KeptComposer {
  files: Shelf
  text: string
}
export const keepComposer = (): KeptComposer => ({ files: createShelf(), text: '' })

/**
 * The files of a composer. `storedId`: the conversation that they are for; with another one they go. `o.created`: the one that
 * this view made itself, which is no other one. `o.shelf`: from a host that builds the view again, has it in use meanwhile, and
 * has one for each conversation.
 */
export function useAttachments(profile: string, storedId: string | null = null, o: { created?: string | null; shelf?: Shelf } = {}) {
  const [own] = useState(createShelf)
  const shelf = o.shelf ?? own
  const { items, tried, error } = useSyncExternalStore(shelf.subscribe, shelf.get)

  const was = useRef({ profile, storedId, shelf })
  useEffect(() => {
    const before = was.current
    was.current = { profile, storedId, shelf }
    if (before.shelf !== shelf) return
    if (shelf === own && before.storedId !== storedId && !(before.storedId === null && storedId === o.created)) return shelf.reset()
    // A new conversation that is given to another bot of this machine keeps them.
    if (before.profile !== profile && (storedId !== null || isRemote(profile) || isRemote(before.profile))) shelf.reset()
  })
  useEffect(() => shelf.use(), [shelf])
  useEffect(() => {
    // A page that is kept to be shown again goes on with them.
    const closed = (e: PageTransitionEvent): void => {
      if (!e.persisted) shelf.reset()
    }
    window.addEventListener('pagehide', closed)
    return () => window.removeEventListener('pagehide', closed)
  }, [shelf])

  return {
    items,
    tried,
    error,
    /** Not all are there yet, so nothing can be sent. */
    isPending: items.some((a) => !a.path),
    ready: items.filter((a) => a.path).length,
    ...shelf,
    add: (files: File[]) => shelf.add(files, profile)
  }
}
