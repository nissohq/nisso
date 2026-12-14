import type { Session } from 'electron'

type Headers = Record<string, string[]>

/**
 * The apps server sends `frame-ancestors 'none'` so no web page can frame a published app.
 * The app's own pane tab is the one exception: for a sub-frame whose top frame is our renderer,
 * the directive is dropped (only for that response, only in this app's session). `*` would not do: it never
 * matches our packaged renderer's file:// origin.
 */
const dropFrameAncestors = (policy: string): string =>
  policy
    .split(';')
    .map((d) => d.trim())
    .filter((d) => d && !/^frame-ancestors\b/i.test(d))
    .join('; ')

export function relaxFrameAncestors(headers: Headers | undefined): Headers | undefined {
  if (!headers) return headers
  const out: Headers = {}
  for (const [k, v] of Object.entries(headers)) {
    out[k] = k.toLowerCase() === 'content-security-policy' ? v.map(dropFrameAncestors) : v
  }
  return out
}

/** Our renderer: the packaged file:// page, or the dev server URL. */
export function isRendererUrl(url: string | undefined, devUrl: string | undefined): boolean {
  if (!url) return false
  if (devUrl) return url.startsWith(devUrl)
  return url.startsWith('file://')
}

export function allowAppsInPaneTabs(ses: Session, port: number, devUrl: string | undefined): void {
  const urls = [`http://127.0.0.1:${port}/*`, `http://localhost:${port}/*`]
  ses.webRequest.onHeadersReceived({ urls }, (details, cb) => {
    let top: string | undefined
    try {
      top = details.frame?.top?.url ?? details.webContents?.getURL()
    } catch {
      top = undefined
    }
    if (details.resourceType === 'subFrame' && isRendererUrl(top, devUrl)) cb({ responseHeaders: relaxFrameAncestors(details.responseHeaders) })
    else cb({})
  })
}
