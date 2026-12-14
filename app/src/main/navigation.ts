/** Window navigation guard: only a reload of the current page, or (dev) the renderer dev-server origin. */
export function allowNavigation(target: string, current: string, devRendererUrl?: string): boolean {
  if (target === current) return true
  if (!devRendererUrl) return false
  try {
    return new URL(target).origin === new URL(devRendererUrl).origin
  } catch {
    return false
  }
}

/**
 * Dev only (`devRendererUrl` set): a subframe (the pane's url tab) must never load the renderer's own
 * dev-server origin. Same origin plus allow-scripts + allow-same-origin would let it reach `window.nisso`.
 */
export function refuseFrameNavigation(target: string, isMainFrame: boolean, devRendererUrl?: string): boolean {
  if (isMainFrame || !devRendererUrl) return false
  try {
    return new URL(target).origin === new URL(devRendererUrl).origin
  } catch {
    return true
  }
}
