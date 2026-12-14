// Service worker: makes the app installable and shows pushes. It caches nothing and never touches /api.
self.addEventListener('install', () => self.skipWaiting())
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()))
self.addEventListener('fetch', () => {
  // No respondWith: every request goes straight to the network.
})

const FALLBACK_URL = '/#/inbox'

function readPayload(event) {
  try {
    const p = event.data ? event.data.json() : null
    return p && typeof p === 'object' ? p : {}
  } catch {
    return {}
  }
}

async function setBadge(n) {
  try {
    const nav = self.navigator
    if (typeof n !== 'number' || !Number.isFinite(n) || !nav) return
    if (n > 0 && typeof nav.setAppBadge === 'function') await nav.setAppBadge(n)
    else if (n <= 0 && typeof nav.clearAppBadge === 'function') await nav.clearAppBadge()
  } catch {
    /* badge is best effort */
  }
}

self.addEventListener('push', (event) => {
  const p = readPayload(event)
  const str = (v) => (typeof v === 'string' && v ? v : undefined)
  const options = {
    body: str(p.body) || 'Something new is waiting for you.',
    data: { url: typeof p.url === 'string' && p.url.startsWith('/#/') ? p.url : FALLBACK_URL },
    icon: '/icons/icon-192.png',
    badge: '/icons/icon-192.png'
  }
  if (str(p.tag)) options.tag = p.tag
  event.waitUntil(
    Promise.all([self.registration.showNotification(str(p.title) || 'Nisso', options), setBadge(p.badge)])
  )
})

self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  const u = event.notification.data && event.notification.data.url
  const url = typeof u === 'string' && u.startsWith('/#/') ? u : FALLBACK_URL
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((wins) => {
      if (wins.length > 0) {
        wins[0].postMessage({ type: 'nisso:open', url })
        return wins[0].focus()
      }
      return self.clients.openWindow(url)
    })
  )
})
