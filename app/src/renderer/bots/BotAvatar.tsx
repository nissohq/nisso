import { useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import { translateLive } from '../../shared/i18n/errors'
import { MAIN_BOT } from '../../shared/main-bot'
import nissoTile from '../../../brand/public/svg/nisso-tile.svg'

// One cache for every place that shows a bot (Bots list, settings, Home): a change in the
// settings shows everywhere at once. undefined = not loaded yet, null = the bot has no avatar.
const cache = new Map<string, string | null>()
const inflight = new Map<string, Promise<void>>()
const listeners = new Set<() => void>()
let version = 0

const emit = () => {
  version++
  for (const l of listeners) l()
}
const subscribe = (l: () => void) => {
  listeners.add(l)
  return () => void listeners.delete(l)
}

function load(profile: string): void {
  if (cache.has(profile) || inflight.has(profile)) return
  const p = Promise.resolve()
    .then(() => window.nisso.botAvatar(profile))
    .then((url) => void cache.set(profile, typeof url === 'string' ? url : null))
    // Unreachable gateway: show the initials now, try again on the next mount.
    .catch(() => undefined)
    .finally(() => {
      inflight.delete(profile)
      emit()
    })
  inflight.set(profile, p)
}

/** Sets (data URL) or removes (null) the avatar and updates every view. */
export async function saveBotAvatar(profile: string, dataUrl: string | null): Promise<void> {
  await window.nisso.setBotAvatar(profile, dataUrl)
  cache.set(profile, dataUrl)
  emit()
}

/** The bot's avatar data URL; null while loading or when it has none. */
export function useBotAvatar(profile: string): string | null {
  useSyncExternalStore(subscribe, () => version)
  useEffect(() => load(profile), [profile])
  return cache.get(profile) ?? null
}

/** The Nisso icon's own ground: behind it, so the round crop has no coloured rim. undefined = the bot's colour. */
export const avatarGround = (url: string | null): string | undefined => (url === nissoTile ? '#15171d' : undefined)

/** The picture a view shows: the bot's own avatar, else the Nisso icon for the main assistant; null = initials. */
export function useShownAvatar(profile: string): string | null {
  return useBotAvatar(profile) ?? (profile === MAIN_BOT ? nissoTile : null)
}

/** Avatars of several bots at once (profile -> data URL or null), e.g. for a canvas. */
export function useBotAvatars(profiles: string[]): Record<string, string | null> {
  const v = useSyncExternalStore(subscribe, () => version)
  const key = profiles.join('|')
  useEffect(() => {
    for (const p of profiles) load(p)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key])
  // eslint-disable-next-line react-hooks/exhaustive-deps
  return useMemo(() => Object.fromEntries(profiles.map((p) => [p, cache.get(p) ?? null])), [key, v])
}

/** Test hook: forget cached avatars. */
export function resetAvatarCache(): void {
  cache.clear()
  inflight.clear()
  emit()
}

const HUES = [12, 32, 145, 175, 200, 230, 265, 300, 335]
export function hueOf(name: string): number {
  let h = 0
  for (const c of name) h = (h * 31 + c.charCodeAt(0)) >>> 0
  return HUES[h % HUES.length]
}
export const initials = (label: string) =>
  label
    .split(/[\s_-]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]!.toUpperCase())
    .join('') || '?'

interface Props {
  profile: string
  label: string
  size?: number
  /** Status ring + corner dot. */
  state?: 'working' | 'stuck' | 'idle'
  className?: string
}

/** Round bot avatar: the uploaded image, else the Nisso icon for the main assistant and coloured initials for the others. */
export function BotAvatar({ profile, label, size = 28, state, className }: Props) {
  const url = useShownAvatar(profile)
  const [broken, setBroken] = useState(false)
  useEffect(() => setBroken(false), [url])
  const cls = ['bot-avatar', state ? `bot-avatar-${state}` : '', className ?? ''].filter(Boolean).join(' ')
  return (
    <span className={cls} style={{ width: size, height: size, background: broken ? undefined : avatarGround(url), ['--avatar-hue' as string]: hueOf(profile) }} aria-hidden="true">
      {url && !broken ? (
        <img src={url} alt="" draggable={false} onError={() => setBroken(true)} />
      ) : (
        <span className="bot-avatar-initials" style={{ fontSize: Math.max(9, Math.round(size * 0.4)) }}>
          {initials(label)}
        </span>
      )}
      {state && <span className={`bot-avatar-dot dot-${state}`} />}
    </span>
  )
}

/** Square-crops and scales a picked image to `px` (PNG keeps transparency), well under the 2MB limit. */
export async function toAvatarDataUrl(file: Blob, px = 256): Promise<string> {
  const bitmap = await createImageBitmap(file)
  const side = Math.min(bitmap.width, bitmap.height)
  const canvas = document.createElement('canvas')
  canvas.width = px
  canvas.height = px
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error(translateLive('bots.avatar.unprocessable'))
  ctx.imageSmoothingQuality = 'high'
  ctx.drawImage(bitmap, (bitmap.width - side) / 2, (bitmap.height - side) / 2, side, side, 0, 0, px, px)
  bitmap.close?.()
  return canvas.toDataURL('image/png')
}
