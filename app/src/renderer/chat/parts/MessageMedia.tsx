import { Film, Music } from 'lucide-react'
import { useContext, useState } from 'react'
import { mediaKind } from '../../../shared/media'
import { openLink } from '../../artifacts/links'
import { useOptionalPaneHost } from '../../shell/PaneHost'
import { LinkHandlerContext } from '../../ui/Markdown'
import { MessageImage } from './MessageImage'
import { useT } from '../../i18n/I18nProvider'
import { isRemote } from '../../../shared/sharing-guest'

const nameOf = (path: string): string => path.split('/').pop() || path

/** A local image: straight from disk on the desktop (any size), else (phone, or the file is not on this Mac) via the engine. */
function LocalImage({ path, profile }: { path: string; profile: string }) {
  const { t } = useT()
  const host = useOptionalPaneHost()
  const url = window.nisso.mediaUrl?.(path)
  const [failed, setFailed] = useState(false)
  if (!url || failed) return <MessageImage path={path} profile={profile} />
  const img = <img className="msg-image" src={url} alt={nameOf(path)} loading="lazy" onError={() => setFailed(true)} />
  if (!host) return img
  return (
    <button type="button" className="msg-image-btn" title={t('chat.media.open', { name: nameOf(path) })} onClick={(e) => openLink(host, { kind: 'file', path }, e.metaKey)}>
      {img}
    </button>
  )
}

/** A video or audio file that cannot play here (the phone, or it is gone): its name, opening it like a file link. */
function MediaChip({ path, kind }: { path: string; kind: 'video' | 'audio' }) {
  const links = useContext(LinkHandlerContext)
  const Icon = kind === 'video' ? Film : Music
  const off = links?.disabled?.(path) ?? null
  return (
    <button
      type="button"
      className="msg-media-chip"
      title={off ?? path}
      disabled={!links || !!off}
      onClick={(e) => links?.onLink(path, { metaKey: e.metaKey })}
    >
      <Icon size={14} strokeWidth={1.6} aria-hidden />
      <span>{nameOf(path)}</span>
    </button>
  )
}

function LocalPlayable({ path, kind }: { path: string; kind: 'video' | 'audio' }) {
  const url = window.nisso.mediaUrl?.(path)
  const [failed, setFailed] = useState(false)
  if (!url || failed) return <MediaChip path={path} kind={kind} />
  const title = nameOf(path)
  return kind === 'video' ? (
    <video className="msg-video" src={url} controls preload="metadata" title={title} aria-label={title} onError={() => setFailed(true)} />
  ) : (
    <figure className="msg-audio">
      <figcaption>{title}</figcaption>
      <audio src={url} controls preload="metadata" aria-label={title} onError={() => setFailed(true)} />
    </figure>
  )
}

export function MessageMedia({ path, profile }: { path: string; profile: string }) {
  if (isRemote(profile)) return null
  const kind = mediaKind(path)
  if (kind === 'image') return <LocalImage path={path} profile={profile} />
  if (kind === 'video' || kind === 'audio') return <LocalPlayable path={path} kind={kind} />
  return null
}

/** At most this many previews under one reply (a long file listing stays readable). */
export const MAX_MEDIA = 12

/** The media a reply points at, under its text: images as thumbnails, videos and audio as players. */
export function MediaGallery({ paths, profile }: { paths: string[]; profile: string }) {
  const { t } = useT()
  if (!paths.length) return null
  const shown = paths.slice(0, MAX_MEDIA)
  return (
    <div className="msg-media" data-count={shown.length}>
      {shown.map((p) => (
        <MessageMedia key={p} path={p} profile={profile} />
      ))}
      {paths.length > shown.length && <span className="msg-media-more">{t('chat.media.more', { count: paths.length - shown.length })}</span>}
    </div>
  )
}
