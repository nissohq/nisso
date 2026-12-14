/** Web permissions the renderer may use: only sanitized clipboard writes (copy buttons). Everything else is denied. */
const ALLOWED = new Set(['clipboard-sanitized-write'])

export interface PermissionFrame {
  isMainFrame: boolean
  requestingUrl?: string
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
  return ALLOWED.has(permission) && frame.isMainFrame && isOwnRenderer(frame.requestingUrl, own.rendererUrl)
}
