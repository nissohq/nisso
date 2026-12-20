// Saving a document, apart from any editor: open, autosave guarded by the file hash (one save at a time), live
// changes from bots, presence, the conflict flow (mine is stashed in the history first), version restore, and the
// save on leaving. The editor gives the whole file (`compose`) and takes loaded text (`onLoad`). The phone also
// gives a draft store: what cannot be sent stays on the phone and is sent when the link is back.
import { useCallback, useEffect, useRef, useState } from 'react'
import type { DocFile, DocWriteResult } from '../../shared/docs'
import { encodeError } from '../../shared/i18n/encode'
import { decodeError } from '../../shared/i18n/errors'
import { errorText } from '../ui/errorText'
import type { Conflict } from './ConflictView'

export type SaveState = 'loading' | 'saved' | 'dirty' | 'saving' | 'offline' | 'conflict' | 'error' | 'readonly'

export interface Draft {
  text: string
  baseHash: string
  at: number
}

export interface DraftStore {
  get(path: string): Draft | null
  put(path: string, d: Draft): void
  drop(path: string): void
  clear(): void
}

/** For the highlight of a live change: the text it replaced and who made it. */
export interface LoadFrom {
  before: string
  author: string
}

export interface DocFileOptions {
  /** The whole file as the editor has it. */
  compose(): string
  /** Loaded text to show; awaited, so `compose()` gives it back afterwards. */
  onLoad(text: string, why: 'open' | 'remote' | 'restore', from?: LoadFrom): void | Promise<void>
  /** The phone only: unsent text is kept here. */
  drafts?: DraftStore
  /** Autosave runs this long after the last change (default 800 ms). */
  autosaveMs?: number
  /** The phone only: the link to the machine; while it is down saves wait as a draft, sent when it comes up. */
  onLink?(cb: (s: 'up' | 'down') => void): () => void
  /** The document's history may have changed. */
  onVersions?(): void
  /** A save went through (`text` is what is on disk now). */
  onSaved?(text: string): void
  /**
   * The open document was moved on the Mac (its new path), or is gone (null). Until the editor opens the new path, saves
   * go there; once it is gone nothing more is saved (the text stays on screen and as a draft), unless `keepWhenGone`.
   * Without it, such a notice is ignored.
   */
  onMoved?(to: string | null): void
  /** The desktop: a document gone from under the editor stays editable, and the next save makes it again. */
  keepWhenGone?: boolean
}

export interface DocFileApi {
  state: SaveState
  error: string | null
  editing: string | null
  conflict: Conflict | null
  /** When the open conflict was raised; a new value each time one is raised (asked again), null without one. */
  conflictAt: number | null
  /** When it last changed on disk. */
  mtime: number
  /** Why a document is open read-only ('' when the service gave no reason); null when it is not. */
  readOnly: string | null
  /** Opened for editing (not failed, not read-only): only then is anything ever saved. */
  writable: boolean
  /** An unsent draft from before, found at opening (the phone only). */
  draft: Draft | null
  changed(): void
  flush(): Promise<void>
  settle(keep: 'mine' | 'theirs'): Promise<void>
  merge(text: string): Promise<void>
  restore(versionId: string): Promise<void>
  takeDraft(keep: boolean): Promise<void>
  setEditing(bot: string | null): void
  clearError(): void
}

type Rejected = Extract<DocWriteResult, { ok: false }>

/** Autosave runs this long after the last change. */
const AUTOSAVE_MS = 800

export function useDocFile(path: string, o: DocFileOptions): DocFileApi {
  const opts = useRef(o)
  opts.current = o
  const [state, setState] = useState<SaveState>('loading')
  const [error, setError] = useState<string | null>(null)
  const [editing, setEditing] = useState<string | null>(null)
  const [conflict, setConflict] = useState<Conflict | null>(null)
  const [mtime, setMtime] = useState(0)
  const [readOnly, setReadOnly] = useState<string | null>(null)
  const [draft, setDraft] = useState<Draft | null>(null)
  /** The draft offered at opening, until it is kept or dropped: nothing is saved, and the draft is left as it is. */
  const offered = useRef<Draft | null>(null)
  const [conflictAt, setConflictAt] = useState<number | null>(null)
  const lastRaise = useRef(0)
  const pathRef = useRef(path)
  pathRef.current = path
  const writable = useRef(false)
  const [isWritable, setWritable] = useState(false)
  const hash = useRef<string | null>(null)
  /** The text on disk as far as we know (what was loaded or last saved). */
  const saved = useRef('')
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const stashTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  /** Single-flight saves: the one in progress, and whether another is due after it. */
  const inflight = useRef<Promise<void> | null>(null)
  const again = useRef(false)
  /** Hashes of our own saves (a push of one of them is not someone else's change). */
  const own = useRef(new Set<string>())
  /** Texts of writes whose answer has not come (or never came): finding one on disk means it arrived. */
  const sent = useRef(new Set<string>())
  /** The link is down (the phone only): saves wait as drafts until it is up. */
  const down = useRef(false)
  const conflictRef = useRef(conflict)
  conflictRef.current = conflict
  /** Where the open document went on the Mac (onMoved): saves go there until the new path is opened. */
  const moved = useRef<string | null>(null)
  const where = () => moved.current ?? pathRef.current

  const compose = useCallback(() => opts.current.compose(), [])
  const autosaveMs = () => opts.current.autosaveMs ?? AUTOSAVE_MS
  /** The phone knows its link is down: saves wait on the phone as a draft. */
  const held = () => !!(opts.current.drafts && opts.current.onLink && down.current)
  const versions = useCallback(() => opts.current.onVersions?.(), [])

  const load = useCallback(async (full: string, h: string, why: 'open' | 'remote' | 'restore', from?: LoadFrom) => {
    hash.current = h
    await opts.current.onLoad(full, why, from)
    saved.current = full
  }, [])

  /** Our own text arrived on disk with hash `h` (its answer may have been lost). */
  const arrived = (text: string, h: string, at: number) => {
    own.current.add(h)
    hash.current = h
    saved.current = text
    sent.current.clear()
    setMtime(at)
    opts.current.onSaved?.(text)
  }

  /** While a draft from before is offered, it is the owner's to keep or drop: nothing replaces or drops it. */
  const isOffered = (p: string) => !!offered.current && p === pathRef.current
  const keepDraft = (text: string, p = where()) => {
    if (!opts.current.drafts || !hash.current || isOffered(p)) return
    try {
      opts.current.drafts.put(p, { text, baseHash: hash.current, at: Date.now() })
    } catch {
      /* no room: the text stays on screen */
    }
  }
  const dropDraft = (p = where()) => {
    if (isOffered(p)) return
    try {
      opts.current.drafts?.drop(p)
    } catch {
      /* nothing to drop */
    }
  }

  /** Sets the unsaved text aside in the history ("You (unsaved)"): nothing typed is lost while a conflict is open. */
  const stash = useCallback(
    (text: string, p = where()) => {
      if (!writable.current) return
      void window.nisso
        .docStash(p, text)
        .then(() => {
          if (p === pathRef.current) versions()
        })
        .catch(() => undefined)
    },
    [versions]
  )

  const raise = useCallback(
    (c: Conflict) => {
      if (timer.current) clearTimeout(timer.current)
      timer.current = null
      setConflict(c)
      conflictRef.current = c
      lastRaise.current = Math.max(Date.now(), lastRaise.current + 1)
      setConflictAt(lastRaise.current)
      setState('conflict')
      if (opts.current.drafts) keepDraft(c.mine)
      stash(c.mine)
    },
    [stash]
  )

  /** The disk changed again meanwhile: the conflict is raised anew against the newest text (mine kept). */
  const reraise = (mine: string, r: Rejected) =>
    raise({ mine, mineAt: Date.now(), text: r.conflict.text, hash: r.conflict.hash, author: r.conflict.author, at: r.conflict.at })

  const saveRef = useRef<() => Promise<void>>(async () => undefined)
  const save = useCallback(async (): Promise<void> => {
    if (timer.current) clearTimeout(timer.current)
    timer.current = null
    if (!writable.current || conflictRef.current || offered.current) return
    // One save at a time: another one waits and then runs with the new hash (never against our own save).
    if (inflight.current) {
      again.current = true
      // The phone keeps what waits, as the page may be gone before the save in flight is answered.
      if (opts.current.drafts) {
        const waiting = compose()
        if (waiting !== saved.current) keepDraft(waiting)
      }
      return inflight.current
    }
    const text = compose()
    if (text === saved.current) {
      // Back to what is on disk (an undo): nothing is unsaved, also not on the phone.
      if (opts.current.drafts) dropDraft()
      setState((s) => (s === 'dirty' || s === 'offline' ? 'saved' : s))
      return
    }
    const drafts = opts.current.drafts
    if (held()) {
      // No link: kept on the phone, sent when the link is up.
      keepDraft(text)
      setState('offline')
      return
    }
    const run = (async () => {
      setState('saving')
      sent.current.add(text)
      // On the phone the text is kept before it goes: if the page closes before the answer, it is offered again.
      if (drafts) keepDraft(text)
      try {
        const r = await window.nisso.docWrite(where(), text, hash.current)
        if (r.ok) {
          arrived(text, r.hash, r.mtime)
          // Gone meanwhile (the Mac's notice came during the save): the draft just kept stays, and so does the notice.
          if (!writable.current) return
          if (drafts) dropDraft()
          if (!conflictRef.current) setState(compose() === text ? 'saved' : 'dirty')
          versions()
        } else if (r.conflict.text === text || sent.current.has(r.conflict.text)) {
          // An earlier save did arrive (its answer was lost): no conflict with oneself. What was typed since goes next.
          arrived(r.conflict.text, r.conflict.hash, r.conflict.at)
          if (drafts && compose() === saved.current) dropDraft()
          if (!conflictRef.current) {
            if (compose() === saved.current) setState('saved')
            else {
              setState('dirty')
              again.current = true
            }
          }
          versions()
        } else raise({ mine: compose(), mineAt: Date.now(), text: r.conflict.text, hash: r.conflict.hash, author: r.conflict.author, at: r.conflict.at })
      } catch (e) {
        // On the phone the text stays as a draft either way; only a link known to be down makes it 'offline'.
        if (drafts) keepDraft(compose())
        // Moved or trashed on the Mac, and its notice never came: nothing more is saved here.
        if (decodeError(e)?.code === 'docs.gone') {
          leftRef.current(null)
          return
        }
        if (held()) setState('offline')
        else {
          setError(errorText(e))
          setState('error')
        }
      }
    })()
    inflight.current = run
    try {
      await run
    } finally {
      inflight.current = null
    }
    if (again.current) {
      again.current = false
      if (!conflictRef.current && compose() !== saved.current) await saveRef.current()
    }
  }, [compose, versions, raise]) // eslint-disable-line react-hooks/exhaustive-deps
  saveRef.current = save

  const changed = useCallback(() => {
    if (!writable.current || offered.current) return
    if (conflictRef.current) {
      // Autosave is paused; what is typed now is set aside again (and the comparison gets it).
      if (stashTimer.current) clearTimeout(stashTimer.current)
      stashTimer.current = setTimeout(() => {
        stashTimer.current = null
        const mine = compose()
        setConflict((c) => (c ? { ...c, mine, mineAt: Date.now() } : c))
        if (opts.current.drafts) keepDraft(mine)
        stash(mine)
      }, autosaveMs())
      return
    }
    setState(held() ? 'offline' : 'dirty')
    if (timer.current) clearTimeout(timer.current)
    timer.current = setTimeout(() => void save(), autosaveMs())
  }, [save, compose, stash])

  // ---- open, watch, leave ----
  useEffect(() => {
    moved.current = null
    writable.current = false
    setWritable(false)
    setReadOnly(null)
    setConflict(null)
    conflictRef.current = null
    setDraft(null)
    offered.current = null
    setConflictAt(null)
    sent.current.clear()
    let live = true
    window.nisso
      .docOpen(path)
      .then(async (f: DocFile) => {
        if (!live) return
        if (f.error) {
          setError(errorText(f.error))
          setState('error')
          return
        }
        await load(f.text, f.hash, 'open')
        setMtime(f.mtime)
        setEditing(f.editing ?? null)
        if (f.readOnly) {
          setReadOnly(f.notice ? errorText(f.notice) : '')
          setState('readonly')
          return
        }
        writable.current = true
        setWritable(true)
        const d = opts.current.drafts?.get(path) ?? null
        if (d && d.text === f.text) dropDraft(path)
        else if (d) {
          offered.current = d
          setDraft(d)
        }
        setState('saved')
      })
      .catch((err) => {
        if (!live) return
        setError(errorText(err))
        setState('error')
      })
    versions()
    void window.nisso.docWatch(path).catch(() => undefined)
    return () => {
      live = false
      if (timer.current) clearTimeout(timer.current)
      timer.current = null
      if (stashTimer.current) clearTimeout(stashTimer.current)
      stashTimer.current = null
      if (writable.current && !offered.current) {
        // Leaving: the pending edit is saved (after a save in flight); if it cannot be, it is set aside in the history.
        // A document moved on the Mac meanwhile is saved where it is now.
        const target = moved.current ?? path
        const text = compose()
        const keep = () => window.nisso.docStash(target, text).catch(() => null)
        const drafts = opts.current.drafts
        if (drafts && text !== saved.current) keepDraft(text, target)
        if (conflictRef.current) void keep()
        else if (text !== saved.current)
          void (inflight.current ?? Promise.resolve())
            .then(() => window.nisso.docWrite(target, text, hash.current))
            .then((r) => {
              if (r.ok || r.conflict.text === text) {
                if (drafts) dropDraft(target)
                return null
              }
              return keep()
            })
            .catch(keep)
      }
      writable.current = false
      void window.nisso.docUnwatch(path).catch(() => undefined)
    }
  }, [path]) // eslint-disable-line react-hooks/exhaustive-deps

  // ---- moved or gone on the Mac ----
  const leftRef = useRef<(to: string | null) => void>(() => undefined)
  const left = (to: string | null) => {
    if (to !== null) moved.current = to
    else if (writable.current && !opts.current.keepWhenGone) {
      // Gone: nothing is saved any more (a save would make the file again where it was); the text stays.
      if (timer.current) clearTimeout(timer.current)
      timer.current = null
      const text = compose()
      if (opts.current.drafts && text !== saved.current) keepDraft(text)
      writable.current = false
      setWritable(false)
      setReadOnly(errorText(encodeError('docs.gone')))
      setState('readonly')
    }
    opts.current.onMoved?.(to)
  }
  leftRef.current = left

  // ---- live changes and presence ----
  useEffect(() => {
    const off1 = window.nisso.onDocChanged((c) => {
      if (c.movedTo !== undefined) {
        if (c.path === pathRef.current && opts.current.onMoved) left(c.movedTo)
        return
      }
      if (c.path !== pathRef.current || c.hash === hash.current || own.current.has(c.hash)) return
      if (writable.current && sent.current.has(c.text) && !conflictRef.current) {
        // Our own save, seen before (or without) its answer.
        arrived(c.text, c.hash, c.at)
        if (opts.current.drafts && compose() === saved.current) dropDraft()
        if (!inflight.current && !conflictRef.current) setState(compose() === saved.current ? 'saved' : 'dirty')
        return
      }
      const dirty = compose() !== saved.current
      if (writable.current && (dirty || conflictRef.current || inflight.current)) {
        raise({ mine: compose(), mineAt: Date.now(), text: c.text, hash: c.hash, author: c.author, at: c.at })
        return
      }
      if (timer.current) clearTimeout(timer.current)
      timer.current = null
      const before = saved.current
      void load(c.text, c.hash, 'remote', { before, author: c.author ?? '?' })
      setMtime(c.at)
      versions()
    })
    const off2 = window.nisso.onDocPresence((p) => {
      if (p.path === pathRef.current) setEditing(p.bot)
    })
    return () => {
      off1()
      off2()
    }
  }, [load, compose, versions, raise]) // eslint-disable-line react-hooks/exhaustive-deps

  // The phone: a draft waiting for the link is sent when it is up.
  const hasLink = !!o.onLink
  useEffect(() => {
    if (!hasLink) return
    return opts.current.onLink!((s) => {
      if (s === 'down') {
        down.current = true
        if (!writable.current) return
        const text = compose()
        if (text === saved.current && !conflictRef.current) return
        // What is unsaved stays on the phone; a failed write's error was the link's.
        if (opts.current.drafts) keepDraft(text)
        if (conflictRef.current) return
        setError(null)
        setState('offline')
        return
      }
      if (!down.current) return
      down.current = false
      // The bridge ended this device's watches when its socket closed: taken again, and what changed meanwhile is read.
      const p = pathRef.current
      void window.nisso.docWatch(p).catch(() => undefined)
      if (writable.current && !offered.current) {
        if (conflictRef.current) {
          setState('conflict')
          return
        }
        if (compose() !== saved.current) {
          // Unsaved text goes first, on its own hash: a change made meanwhile comes back as a conflict, never lost.
          void saveRef.current()
          return
        }
        if (opts.current.drafts) dropDraft()
        setState((s) => (s === 'offline' ? 'saved' : s))
      }
      void window.nisso
        .docOpen(p)
        .then((f: DocFile) => {
          if (p !== pathRef.current || f.error || f.hash === hash.current || own.current.has(f.hash)) return
          // Only over text that is all on disk; anything typed since goes the normal way (its save finds the conflict).
          if (writable.current && (compose() !== saved.current || conflictRef.current || inflight.current)) return
          const before = saved.current
          void load(f.text, f.hash, 'remote', { before, author: f.editing ?? '?' })
          setMtime(f.mtime)
          versions()
        })
        .catch(() => undefined)
    })
  }, [hasLink, compose, load, versions]) // eslint-disable-line react-hooks/exhaustive-deps

  // Quitting the app while a conflict is open: the newest unsaved text goes to the history first.
  useEffect(() => {
    const onUnload = () => {
      if (conflictRef.current && writable.current) void window.nisso.docStash(pathRef.current, compose()).catch(() => undefined)
    }
    window.addEventListener('beforeunload', onUnload)
    return () => window.removeEventListener('beforeunload', onUnload)
  }, [compose])

  // ---- the ways out of a conflict, and restore ----
  const close = () => {
    setConflict(null)
    setConflictAt(null)
    conflictRef.current = null
    sent.current.clear()
  }

  const settle = async (keep: 'mine' | 'theirs') => {
    const c = conflictRef.current
    if (!c) return
    if (keep === 'theirs') {
      close()
      await load(c.text, c.hash, 'remote')
      if (opts.current.drafts) dropDraft()
      setState('saved')
      return
    }
    const text = compose()
    if (held()) {
      // No link: the choice waits; mine stays on the phone.
      keepDraft(text)
      setState('offline')
      return
    }
    const r = await window.nisso.docWrite(where(), text, c.hash).catch((e) => {
      setError(errorText(e))
      return null
    })
    if (!r) return
    if (!r.ok) return reraise(text, r)
    own.current.add(r.hash)
    hash.current = r.hash
    saved.current = text
    if (opts.current.drafts) dropDraft()
    opts.current.onSaved?.(text)
    close()
    setState('saved')
    versions()
  }

  const merge = async (text: string) => {
    const c = conflictRef.current
    if (!c) return
    if (held()) {
      keepDraft(compose())
      setState('offline')
      return
    }
    const r = await window.nisso.docWrite(where(), text, c.hash).catch((e) => {
      setError(errorText(e))
      return null
    })
    if (!r) return
    if (!r.ok) return reraise(compose(), r)
    own.current.add(r.hash)
    close()
    await load(text, r.hash, 'restore')
    if (opts.current.drafts) dropDraft()
    setState('saved')
    versions()
  }

  const restore = async (versionId: string) => {
    if (!writable.current) return
    if (timer.current || inflight.current) await save()
    // During a conflict a restore is the user's explicit choice over the disk version (their unsaved text is stashed).
    const open = conflictRef.current
    if (open) stash(compose())
    const p = pathRef.current
    const r = await window.nisso.docRestore(p, versionId, open ? open.hash : hash.current).catch((e) => {
      setError(errorText(e))
      return null
    })
    if (!r) return
    if (r.ok) {
      own.current.add(r.hash)
      close()
      const f = await window.nisso.docOpen(p)
      await load(f.text, f.hash, 'restore')
      setState('saved')
      versions()
    } else reraise(compose(), r)
  }

  /** The draft from before: kept (loaded and saved against the hash it was based on) or dropped. */
  const takeDraft = async (keep: boolean) => {
    const d = draft
    offered.current = null
    setDraft(null)
    if (!d) return
    if (!keep || !writable.current) {
      dropDraft()
      return
    }
    const disk = saved.current
    await opts.current.onLoad(d.text, 'restore')
    // Saved against its own base: if the file changed since, that is a conflict (mine stashed first), never an overwrite.
    hash.current = d.baseHash
    saved.current = disk
    changed()
    await save()
  }

  return {
    state,
    error,
    editing,
    conflict,
    conflictAt,
    mtime,
    readOnly,
    writable: isWritable,
    draft,
    changed,
    flush: save,
    settle,
    merge,
    restore,
    takeDraft,
    setEditing,
    clearError: () => setError(null)
  }
}
