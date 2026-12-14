import { Paperclip, X } from 'lucide-react'
import { useCallback, useRef, useState } from 'react'
import { adminErrorText } from '../../shared/admin'
import { useT } from '../i18n/I18nProvider'
import { translateLive } from '../../shared/i18n/errors'

export interface Attachment {
  id: number
  name: string
  /** Host path from the upload; null while uploading. */
  path: string | null
}

function readBytes(file: File): Promise<Uint8Array> {
  if (typeof file.arrayBuffer === 'function') return file.arrayBuffer().then((b) => new Uint8Array(b))
  return new Promise((resolve, reject) => {
    const r = new FileReader()
    r.onload = () => resolve(new Uint8Array(r.result as ArrayBuffer))
    r.onerror = () => reject(r.error)
    r.readAsArrayBuffer(file)
  })
}

/** Picked files, uploaded to the host via the main process; only finished uploads count as sendable. */
export function useAttachments(profile: string) {
  const [items, setItems] = useState<Attachment[]>([])
  const [error, setError] = useState<string | null>(null)
  const seq = useRef(0)
  const gen = useRef(0)

  const add = useCallback(
    async (files: File[]) => {
      const g = gen.current
      setError(null)
      for (const file of files) {
        const id = ++seq.current
        setItems((l) => [...l, { id, name: file.name, path: null }])
        try {
          const up = await window.nisso.chatUpload(await readBytes(file), file.name, profile)
          if (g !== gen.current) return
          setItems((l) => l.map((x) => (x.id === id ? { ...x, path: up.path } : x)))
        } catch (e) {
          if (g !== gen.current) return
          setItems((l) => l.filter((x) => x.id !== id))
          // Say why (too large, server error, empty file…), not just that it failed.
          const why = adminErrorText(e).trim()
          setError(why ? translateLive('chat.attach.failedWhy', { name: file.name, why: why.replace(/\.$/, '') }) : translateLive('chat.attach.failed', { name: file.name }))
        }
      }
    },
    [profile]
  )
  const remove = useCallback((id: number) => setItems((l) => l.filter((x) => x.id !== id)), [])
  const removeMany = useCallback((ids: number[]) => setItems((l) => l.filter((x) => !ids.includes(x.id))), [])
  const clear = useCallback(() => {
    setItems([])
    setError(null)
  }, [])
  /** Puts already uploaded files back (a first message that could not be sent). */
  const restore = useCallback((files: { name: string; path: string }[]) => setItems((l) => [...l, ...files.map((f) => ({ id: ++seq.current, name: f.name, path: f.path }))]), [])
  /** Forget everything (conversation/profile switched); in-flight uploads are dropped when they finish. */
  const reset = useCallback(() => {
    gen.current++
    clear()
  }, [clear])
  return { items, error, add, remove, removeMany, restore, clear, reset }
}

export function AttachButton({ onFiles }: { onFiles: (files: File[]) => void }) {
  const { t } = useT()
  const input = useRef<HTMLInputElement>(null)
  return (
    <>
      <button type="button" className="composer-attach" aria-label={t('chat.attach.button')} title={t('chat.attach.button')} onClick={() => input.current?.click()}>
        <Paperclip size={15} strokeWidth={1.6} aria-hidden />
      </button>
      <input
        ref={input}
        type="file"
        multiple
        hidden
        tabIndex={-1}
        onChange={(e) => {
          const files = Array.from(e.target.files ?? [])
          e.target.value = ''
          if (files.length) onFiles(files)
        }}
      />
    </>
  )
}

export function AttachChips({ items, error, onRemove }: { items: Attachment[]; error: string | null; onRemove: (id: number) => void }) {
  const { t } = useT()
  if (!items.length && !error) return null
  return (
    <div className="composer-chips">
      {items.map((a) => (
        <span key={a.id} className={`composer-chip${a.path ? '' : ' busy'}`}>
          <span className="composer-chip-name">{a.name}</span>
          <button type="button" className="composer-chip-x" aria-label={t('chat.attach.remove', { name: a.name })} onClick={() => onRemove(a.id)}>
            <X size={11} strokeWidth={1.8} aria-hidden />
          </button>
        </span>
      ))}
      {error && (
        <span className="composer-attach-error" role="alert">
          {error}
        </span>
      )}
    </div>
  )
}
