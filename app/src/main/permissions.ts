/** Web permissions the renderer may use: sanitized clipboard writes (copy buttons), and the microphone (dictation), below. Everything else is denied. */
const ALLOWED = new Set(['clipboard-sanitized-write'])

export interface PermissionFrame {
  isMainFrame: boolean
  requestingUrl?: string
  /** What a 'media' request wants. */
  mediaTypes?: readonly string[]
  /** What a 'media' check is about. */
  mediaType?: string
}

/** The microphone alone: with the camera beside it, neither. */
function onlySound({ mediaTypes, mediaType }: PermissionFrame): boolean {
  return mediaTypes ? mediaTypes.length === 1 && mediaTypes[0] === 'audio' : mediaType === 'audio'
}

/** Our own renderer page: the packaged index.html (same file, any hash/query) or, in dev, the dev-server origin. */
export function isOwnRenderer(url: string | undefined, rendererUrl: string): boolean {
  if (!url) return false
  try {
    const u = new URL(url)
    const own = new URL(rendererUrl)
    if (own.protocol === 'file:') return u.protocol === 'file:' && u.host === own.host && decodeURIComponent(u.pathname) === decodeURIComponent(own.pathname)
    return u.origin === own.origin
  } catch {
    return false
  }
}

/**
 * Decision for `setPermissionRequestHandler` / `setPermissionCheckHandler`: deny by default; allow an
 * allow-listed permission only for the top frame of our own renderer (never a pane iframe).
 */
export function allowPermission(permission: string, frame: PermissionFrame, own: { rendererUrl: string }): boolean {
  if (!frame.isMainFrame || !isOwnRenderer(frame.requestingUrl, own.rendererUrl)) return false
  return permission === 'media' ? onlySound(frame) : ALLOWED.has(permission)
}

/** The page of the owner's other machine, in its view: the same rule for the microphone and the camera, and Electron's default (yes) for the rest. */
export function allowViewPermission(permission: string, frame: PermissionFrame, homeUrl: string): boolean {
  return permission !== 'media' || allowPermission('media', frame, { rendererUrl: homeUrl })
}

/**
 * The two handlers of a session. Electron does not ask macOS for the microphone by itself: without `askMac` the page
 * would record silence, and never learn that it was refused.
 */
export function permissionHandlers(allow: (permission: string, frame: PermissionFrame) => boolean, askMac: () => Promise<boolean>) {
  return {
    request(_wc: unknown, permission: string, callback: (granted: boolean) => void, details: PermissionFrame): void {
      if (!allow(permission, details)) return callback(false)
      if (permission !== 'media') return callback(true)
      askMac().then(callback, () => callback(false))
    },
    check: (_wc: unknown, permission: string, _origin: string, details: PermissionFrame): boolean => allow(permission, details)
  }
}
