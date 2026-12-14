import { useEffect, useState, type CSSProperties } from 'react'
import { botColor } from '../ui/botColor'
import type { ItemKind } from './appsUtil'

/** The bot-tinted skeleton shown where a real preview is missing (apps without a screenshot, HTML artifacts). */
export function Skeleton() {
  return (
    <span className="ap-skel" aria-hidden="true">
      <span className="ap-skel-bar a" />
      <span className="ap-skel-bar b" />
      <span className="ap-skel-tiles">
        <span />
        <span />
      </span>
      <span className="ap-skel-cta" />
    </span>
  )
}

/** A local image as a data URL (read through main); null until loaded or when it cannot be read. */
export function useImageUrl(path: string | undefined, enabled = true): string | null {
  const [url, setUrl] = useState<string | null>(null)
  useEffect(() => {
    setUrl(null)
    if (!path || !enabled) return
    let live = true
    Promise.resolve()
      .then(() => window.nisso.fsRead(path))
      .then((c) => {
        if (live && c?.kind === 'image' && c.dataUrl) setUrl(c.dataUrl)
      })
      .catch(() => undefined)
    return () => {
      live = false
    }
  }, [path, enabled])
  return url
}

/** 16:10 preview: a real picture when there is one, else the tinted placeholder of the kind. */
export function Thumb({ kind, profile, src, className = '' }: { kind: ItemKind; profile: string; src?: string | null; className?: string }) {
  const style = { ['--ap-bot' as string]: botColor(profile) } as CSSProperties
  const cls = `ap-thumb ${kind === 'image' ? 'is-image' : 'is-tint'} ${className}`.trim()
  return (
    <div className={cls} style={style} aria-hidden="true">
      {src ? <img src={src} alt="" draggable={false} /> : kind === 'image' ? null : <Skeleton />}
    </div>
  )
}
