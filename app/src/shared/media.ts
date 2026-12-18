// Media in chat text: `MEDIA:<path>` tags and bare local paths of images, videos and audio.

import { OLD_MEDIA_NOTE_TAG } from './legacy-names'

export type MediaKind = 'image' | 'video' | 'audio'

const KIND: Record<string, MediaKind> = {
  png: 'image', jpg: 'image', jpeg: 'image', gif: 'image', webp: 'image', bmp: 'image', svg: 'image', avif: 'image',
  mp4: 'video', m4v: 'video', mov: 'video', webm: 'video',
  mp3: 'audio', m4a: 'audio', wav: 'audio', ogg: 'audio', oga: 'audio', aac: 'audio', flac: 'audio'
}

export const MEDIA_MIME: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp',
  svg: 'image/svg+xml', avif: 'image/avif',
  mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm',
  mp3: 'audio/mpeg', m4a: 'audio/mp4', wav: 'audio/wav', ogg: 'audio/ogg', oga: 'audio/ogg', aac: 'audio/aac', flac: 'audio/flac'
}

const extOf = (path: string): string => {
  const name = path.slice(path.lastIndexOf('/') + 1)
  const m = /\.([A-Za-z0-9]{1,5})$/.exec(name)
  return m ? m[1].toLowerCase() : ''
}

/** The media kind of a path by its extension; null when it is not an image, video or audio file. */
export function mediaKind(path: string): MediaKind | null {
  return KIND[extOf(path)] ?? null
}

export function mediaMime(path: string): string | null {
  return MEDIA_MIME[extOf(path)] ?? null
}

const isLocal = (p: string): boolean => p.startsWith('/') || p.startsWith('~/')
// Trailing punctuation a sentence glues to a path ("…/a.png." or "(…/a.png)").
const trimPath = (p: string): string => p.replace(/[.,;:!?)\]}>'"`]+$/, '')

// MEDIA:<path>, the path quoted/backticked or up to whitespace (the engine's own delivery tag).
const MEDIA_TAG = /MEDIA:\s*(?:`([^`\n]+)`|"([^"\n]+)"|'([^'\n]+)'|(\S+))/g
// A backticked local path (may hold spaces), or a bare one up to whitespace / a quote / a bracket.
const BACKTICK_PATH = /`((?:\/|~\/)[^`\n]+)`/g
const BARE_PATH = /(^|[\s(\["'<*])((?:\/|~\/)[^\s`"'<>()[\]]+)/g
// Markdown images and links whose target is a local path: ![a](/x.png) or [a](file:///x.png).
const MD_TARGET = /!?\[[^\]\n]*\]\(\s*<?((?:file:\/\/)?(?:\/|~\/)[^)\s>]+)>?\s*\)/g

export interface ExtractedMedia {
  /** The text with the MEDIA: tags taken out (a line left empty or a bare bullet goes too). */
  text: string
  /** Local media paths in order of appearance, each once. */
  paths: string[]
}

/** Local media a reply points at: MEDIA: tags (removed from the text) and media paths written in it (kept). */
export function extractMedia(text: string): ExtractedMedia {
  const paths: string[] = []
  const add = (raw: string | undefined) => {
    if (!raw) return
    let p = trimPath(raw.trim())
    if (p.startsWith('file://')) {
      try {
        p = decodeURIComponent(p.slice('file://'.length))
      } catch {
        return
      }
    }
    if (isLocal(p) && mediaKind(p) && !paths.includes(p)) paths.push(p)
  }
  let tagged = false
  const lines: string[] = []
  for (const line of text.split('\n')) {
    const out = line.replace(MEDIA_TAG, (_m, a?: string, b?: string, c?: string, d?: string) => {
      add(a ?? b ?? c ?? d)
      return ''
    })
    if (out === line) lines.push(line)
    else {
      tagged = true
      // A line the tag removal emptied (or left a bare bullet) goes.
      if (!/^\s*(?:[-*+]|\d+[.)])?\s*$/.test(out)) lines.push(out.replace(/[ \t]+$/, ''))
    }
  }
  const stripped = lines.join('\n')
  // Fenced code shows commands and listings, not deliverables: paths in it are left alone.
  const prose = stripped.replace(/```[\s\S]*?(```|$)/g, '')
  for (const m of prose.matchAll(MD_TARGET)) add(m[1])
  for (const m of prose.matchAll(BACKTICK_PATH)) add(m[1])
  for (const m of prose.replace(BACKTICK_PATH, ' ').matchAll(BARE_PATH)) add(m[2])
  const cleaned = tagged ? stripped.replace(/\n{3,}/g, '\n\n').trim() : text
  return { text: cleaned, paths }
}

/** Opens the note below; a preview may cut the rest off. */
const MEDIA_NOTE_TAG = '[This app:'

/**
 * Appended once per opened session to the first message the app sends, so the bot knows this surface shows media.
 * Hidden again when the transcript is shown (`stripMediaNote`), and from the task cards (nisso_projects/cards.py).
 */
export const MEDIA_NOTE =
  MEDIA_NOTE_TAG + ' this chat shows images, videos and audio files. Send a local file like this: ' +
  'MEDIA:/absolute/path (one per line); do not say that you cannot attach it.]'

/** The notes as older versions sent them: still in stored transcripts, so they are hidden too. */
const LEGACY_MEDIA_NOTES = [
  MEDIA_NOTE.replace(MEDIA_NOTE_TAG, OLD_MEDIA_NOTE_TAG),
  OLD_MEDIA_NOTE_TAG + ' ez a chatfelület megjeleníti a képeket, videókat és hangfájlokat. Helyi fájlt így küldj: ' + // i18n-ignore: legacy note as stored in old transcripts
  'MEDIA:/abszolút/útvonal (soronként egyet), ne írd, hogy nem tudod csatolni.]' // i18n-ignore: legacy note as stored in old transcripts
]
const NOTES = [MEDIA_NOTE, ...LEGACY_MEDIA_NOTES]

export function withMediaNote(text: string): string {
  return text ? `${text}\n\n${MEDIA_NOTE}` : MEDIA_NOTE
}

/** The text without the media note; also a note a preview cut short ("…[This app: this chat sh…"). */
export function stripMediaNote(text: string): string {
  for (const note of NOTES) {
    const i = text.indexOf(note)
    if (i >= 0) return (text.slice(0, i) + text.slice(i + note.length)).replace(/\n{3,}/g, '\n\n').trim()
  }
  const j = Math.max(text.lastIndexOf(MEDIA_NOTE_TAG), text.lastIndexOf(OLD_MEDIA_NOTE_TAG))
  if (j < 0) return text
  const tail = text.slice(j).replace(/(?:…|\.\.\.)$/, '').replace(/\s+/g, ' ')
  const cut = NOTES.some((n) => n.replace(/\s+/g, ' ').startsWith(tail))
  return cut ? text.slice(0, j).trim() : text
}

/** The app's local media URL of an absolute path (main serves it, see main/media/protocol.ts). */
export const MEDIA_SCHEME = 'nisso-media'
export function mediaUrlOf(absPath: string): string {
  return `${MEDIA_SCHEME}://local${absPath.split('/').map(encodeURIComponent).join('/')}`
}
