import type { TextMessagePartProps } from '@assistant-ui/react'
import { useContext, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { Components } from 'react-markdown'
import { extractMedia } from '../../../shared/media'
import { Markdown } from '../../ui/Markdown'
import { StrangerFiles } from '../../guest/StrangerFiles'
import { useChatContext, useStranger } from '../context'
import { MediaGallery } from './MessageMedia'
import { StrangerTextsContext, type StrangerText as StrangerTextEntry } from './strangerGate'

// An inline `data:image` (the engine's API server turns a MEDIA: image into one) shows as the image itself;
// a markdown image of a local path is left to the gallery under the text, so it shows once.
const chatComponents: Components = {
  img: ({ src, alt }) =>
    typeof src === 'string' && /^data:image\//i.test(src) ? (
      <img className="msg-image" src={src} alt={alt ?? ''} />
    ) : typeof src === 'string' && /^(file:|\/|~\/)/.test(src) ? null : (
      <span className="md-img-alt">{alt}</span>
    )
}

/** Message text as markdown (no raw HTML: the shared Markdown component renders it as text). */
export function TextPart({ text }: TextMessagePartProps) {
  const stranger = useStranger()
  if (!text) return null
  if (stranger) return <StrangerText text={text} />
  return (
    <div className="chat-text">
      <Markdown components={chatComponents}>{text}</Markdown>
    </div>
  )
}

/** Of a lent bot's conversation: no picture, no path, and no link that opens by itself. Plain until it has been parsed. */
function StrangerText({ text }: { text: string }) {
  const texts = useContext(StrangerTextsContext)
  const el = useRef<HTMLDivElement>(null)
  const mine = useRef<StrangerTextEntry | null>(null)
  const [drawn, show] = useState<ReactNode>(null)
  useLayoutEffect(() => {
    const x = (mine.current = texts.add(el.current!, show))
    return () => texts.remove(x)
  }, [texts])
  useLayoutEffect(() => {
    // Exactly what is parsed is what is measured.
    mine.current!.text = text.replace(/\bMEDIA:\s*/g, '').replace(/^\uFEFF+/, '')
    texts.changed()
  }, [text, texts])
  return (
    <div className="chat-text" ref={el}>
      {drawn ?? <div className="gs-plain">{text}</div>}
    </div>
  )
}

/** A reply's text, with the images, videos and audio it points at (MEDIA: tags, local paths) shown under it. */
export function AssistantTextPart({ text, running = false }: { text: string; running?: boolean }) {
  if (!useStranger()) return <OwnText text={text} />
  return (
    <>
      <TextPart {...({ text } as TextMessagePartProps)} />
      {!running && <StrangerFiles text={text} />}
    </>
  )
}

function OwnText({ text }: { text: string }) {
  const { profile } = useChatContext()
  const media = useMemo(() => extractMedia(text ?? ''), [text])
  if (!text) return null
  return (
    <div className="chat-text">
      {media.text && <Markdown components={chatComponents}>{media.text}</Markdown>}
      <MediaGallery paths={media.paths} profile={profile} />
    </div>
  )
}
