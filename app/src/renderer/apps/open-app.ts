import type { PublishedAppView } from '../../shared/apps'
import { isVpsView } from '../mobile/platform'

/**
 * Where a published app opens in a tab. On the VPS's page it has no address of its own: the tab names the app, and asks
 * for a ticket each time it is shown (viewers/ServerApp.tsx).
 */
const PREFIX = '/apps/'
export const serverAppUrl = (slug: string): string => `${window.location.origin}${PREFIX}${slug}/`
export const appTabUrl = (app: Pick<PublishedAppView, 'slug' | 'url'>): string | null => (isVpsView() ? serverAppUrl(app.slug) : app.url)

export function serverAppOf(url: string): string | null {
  if (!isVpsView()) return null
  try {
    const u = new URL(url)
    return u.origin === window.location.origin ? (/^\/apps\/([a-z0-9][a-z0-9-]{0,63})\/$/.exec(u.pathname)?.[1] ?? null) : null
  } catch {
    return null
  }
}
