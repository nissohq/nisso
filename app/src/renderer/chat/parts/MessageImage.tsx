import { ImageOff } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useOptionalPaneHost } from '../../shell/PaneHost'
import { useT } from '../../i18n/I18nProvider'
import { isRemote } from '../../../shared/sharing-guest'

export interface MessageImageProps {
  path?: string
  url?: string
  profile: string
}

/**
 * An image of a message. `data:` urls and local paths (via chatImage) render as thumbnails that open in the pane;
 * a remote http(s) url is never loaded (privacy/CSP), only offered as a link.
 */
/** Of a lent bot's conversation, none is ever loaded. */
export function MessageImage(props: MessageImageProps) {
  const { t } = useT()
  return isRemote(props.profile) ? <span className="md-img-alt">{t('chat.image.title')}</span> : <OwnImage {...props} />
}

function OwnImage({ path, url, profile }: MessageImageProps) {
  const { t } = useT()
  const host = useOptionalPaneHost()
  const remote = !!url && /^https?:/i.test(url)
  const [src, setSrc] = useState<string | null>(url && /^data:/i.test(url) ? url : null)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    setFailed(false)
    if (url && /^data:/i.test(url)) return setSrc(url)
    setSrc(null)
    if (!path) return
    let live = true
    window.nisso
      .chatImage(path, profile)
      .then((u) => live && (u ? setSrc(u) : setFailed(true)))
      .catch(() => live && setFailed(true))
    return () => {
      live = false
    }
  }, [path, url, profile])

  if (remote) {
    return (
      <a
        className="msg-image-link"
        href={url}
        onClick={(e) => {
          e.preventDefault()
          void window.nisso.openExternal(url!)
        }}
      >
        {t('chat.image.openExternal')}
      </a>
    )
  }
  if (failed) {
    return (
      <span className="msg-image-missing" role="img" aria-label={t('chat.image.failed')}>
        <ImageOff size={14} strokeWidth={1.6} aria-hidden />
      </span>
    )
  }
  if (!src) return null
  const title = path ? (path.split('/').pop() || t('chat.image.title')) : t('chat.image.title')
  const img = <img className="msg-image" src={src} alt={title} onError={() => setFailed(true)} />
  if (!host) return img
  return (
    <button type="button" className="msg-image-btn" title={t('home.detail.open')} onClick={(e) => host.open({ kind: 'image', title, dataUrl: src }, { newColumn: e.metaKey })}>
      {img}
    </button>
  )
}
