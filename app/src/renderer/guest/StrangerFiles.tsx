import { Download, FileText } from 'lucide-react'
import { createContext, useContext, useMemo, useState } from 'react'
import { useT } from '../i18n/I18nProvider'
import { errorText } from '../ui/errorText'

/** The remote id of the bot whose files can be had, or null. */
export const FilesContext = createContext<string | null>(null)

const MAX_FILES = 12
const MAX_TEXT = 50_000
const END = /\.[A-Za-z0-9]{1,8}$/
/** A word of running text that is a file; not those of programs, whose endings also end names ("Node.js"). */
const WORD = /^[\p{L}\p{N}_][\p{L}\p{N}_.\-/]*\.(?:md|txt|csv|json|xml|html?|pdf|docx?|xlsx?|pptx?|odt|ods|png|jpe?g|gif|webp|svg|heic|mp3|m4a|wav|mp4|mov|zip)$/iu

/**
 * The files a bot's answer names: in code marks, as a link, after MEDIA:, or plainly by a usual ending. The bot may
 * write anything, so every pattern here is bounded.
 */
export function namedFiles(text: string): string[] {
  const out = new Set<string>()
  const add = (path: string): void => {
    const p = path.trim().replace(/^file:\/\//i, '').replace(/^\.\//, '')
    // An address is none.
    if (p && p.length <= 500 && END.test(p) && !/^[a-z][a-z0-9+.-]{0,20}:|^\/\/|^www\.|[\p{Cc}\p{Bidi_Control}@]/iu.test(p)) out.add(p)
  }
  let fenced = false
  for (const line of text.slice(0, MAX_TEXT).split('\n')) {
    if (/^\s{0,3}(```|~~~)/.test(line)) fenced = !fenced
    else if (!fenced) {
      let rest = line
      const take = (re: RegExp): void => {
        rest = rest.replace(re, (_m, path: string) => {
          add(path)
          return ' '
        })
      }
      take(/MEDIA:\s{0,9}`?([^\s`]{1,500})`?/g)
      take(/`([^`]{1,500})`/g)
      take(/\]\(<?([^()<>]{1,500})>?\)/g)
      for (const w of rest.split(/[\s[\]()"'„”»«,;!?*<>]+/)) {
        const word = w.replace(/[.:]+$/, '')
        if (word.length <= 500 && WORD.test(word)) add(word)
      }
    }
    if (out.size >= MAX_FILES) break
  }
  return [...out].slice(0, MAX_FILES)
}

function FileRow({ bot, path }: { bot: string; path: string }) {
  const { t } = useT()
  const [busy, setBusy] = useState(false)
  const [said, setSaid] = useState<{ text: string; bad: boolean } | null>(null)
  const name = path.split('/').pop() || path
  const save = async () => {
    setBusy(true)
    setSaid(null)
    try {
      const target = await window.nisso.guestDownload(bot, path)
      if (target !== null) setSaid({ text: t('guest.file.saved'), bad: false })
    } catch (e) {
      setSaid({ text: errorText(e), bad: true })
    } finally {
      setBusy(false)
    }
  }
  return (
    <li className="gs-file">
      <FileText size={14} strokeWidth={1.6} aria-hidden />
      <span className="gs-file-name" title={path}>
        {name}
      </span>
      {said && (
        <span className={said.bad ? 'gs-file-said gs-bad' : 'gs-file-said'} role={said.bad ? 'alert' : 'status'}>
          {said.text}
        </span>
      )}
      <button type="button" className="gs-file-get" aria-label={t('guest.file.getNamed', { name })} disabled={busy} onClick={() => void save()}>
        <Download size={13} strokeWidth={1.8} aria-hidden />
        {busy ? t('guest.file.saving') : t('guest.file.get')}
      </button>
    </li>
  )
}

/** The files a lent bot's answer names, each with a button that saves it here. */
export function StrangerFiles({ text }: { text: string }) {
  const { t } = useT()
  const bot = useContext(FilesContext)
  const files = useMemo(() => (bot ? namedFiles(text) : []), [bot, text])
  if (!bot || !files.length) return null
  return (
    <ul className="gs-files" aria-label={t('guest.file.list')}>
      {files.map((f) => (
        <FileRow key={f} bot={bot} path={f} />
      ))}
    </ul>
  )
}
