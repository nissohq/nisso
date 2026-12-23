import '../lib/storage-boot'

// Phone entry. The flag is set before anything that reads it is imported.
;(window as unknown as { __NISSO_MOBILE__: boolean }).__NISSO_MOBILE__ = true

async function boot(): Promise<void> {
  const [{ StrictMode, useEffect }, { createRoot }, { createBridgeClient }] = await Promise.all([
    import('react'),
    import('react-dom/client'),
    import('../../shared/bridge/client'),
    import('@fontsource-variable/geist'),
    import('@fontsource-variable/geist-mono'),
    import('../theme.css')
  ])
  const { MobileApp } = await import('./MobileApp')
  const { I18nProvider } = await import('../i18n/I18nProvider')
  const { mobileScreens } = await import('./screens')
  const { listenForSwOpen, resyncPush } = await import('./push-client')
  const { initialPhoneLanguage, usePhoneLanguage } = await import('./language')

  const { idbKeyStore } = await import('./key-store')
  const { readPairLink } = await import('../../shared/bridge/device-auth')
  const { sourceOf } = await import('./file-source')
  const { authFor, NEEDS_PAIRING_URL } = await import('./sign-in')
  const { followHost, hostPort, sayReady } = await import('./host')
  const { createHostAuth } = await import('./host-auth')
  const { keepDrafts } = await import('./drafts')
  const { pageDrafts } = await import('./docs/drafts')

  const base = (import.meta.env.VITE_BRIDGE_URL as string | undefined) ?? location.origin
  // Spec https pairing §8.4: a key and sessions on a public address; the token flow stays on the tailnet.
  // Inside the iPhone app the app signs in.
  const host = hostPort()
  const chooseAuth = () => (host ? createHostAuth(host) : authFor(base, window.localStorage, idbKeyStore))
  let auth = chooseAuth()
  await auth?.load()
  // `/pair#code=…`: the code leaves the address bar (and the history) at once.
  const link = readPairLink(location)
  const view = link?.kind === 'view' || new URLSearchParams(location.search).get('view') === '1'
  if (link) history.replaceState(null, '', view ? '/mobile.html?view=1' : '/')
  /** The Mac's own view of the VPS (§8.5): it asks the Mac to pair it again instead of showing a code form. */
  const askMac = (): void => {
    if (view && auth) location.href = NEEDS_PAIRING_URL
  }

  const client = createBridgeClient({
    base,
    storage: host ? null : window.localStorage,
    client: {
      openExternal: async (url) => (host ? host.post({ type: 'open', url }) : void window.open(url, '_blank', 'noopener')),
      copyText: (text) => navigator.clipboard.writeText(text),
      readFile: sourceOf
    },
    auth,
    authAfter: () => (auth = chooseAuth()),
    // Unpaired: the document drafts typed here go too.
    forgetLocal: () => pageDrafts().clear(),
    onUnauthorized: () => {
      window.dispatchEvent(new Event('nisso:unauthorized'))
      askMac()
    }
  })
  if (view && auth && link) {
    await client.pair(link.code, link.name || 'Mac', 'view').catch((e) => console.error('Pairing this view failed:', e))
  } else if (view && auth && !auth.paired()) askMac()
  window.nisso = client.api
  // Task 10's shell uses this for pairing and the link indicator.
  ;(window as unknown as { __nissoBridge: typeof client }).__nissoBridge = client

  const visible = (): boolean => document.visibilityState === 'visible'
  document.addEventListener('visibilitychange', () => client.setVisible(visible()))
  window.addEventListener('pageshow', () => client.setVisible(visible()))
  client.setVisible(visible())

  if (host) {
    document.documentElement.dataset.host = ''
    followHost(host)
    keepDrafts(window.sessionStorage)
  }

  // The app has notifications of its own.
  if (!host && import.meta.env.PROD && 'serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => {})
    listenForSwOpen(navigator.serviceWorker, (h) => {
      location.hash = h
    })
    if (client.paired()) void resyncPush(client, navigator.serviceWorker.ready)
  }

  // Render at once (the "Mac not reachable" banner must not wait on the Mac): start in the last known language and
  // switch when the Mac answers, after pairing and after every reconnect.
  const storage = (() => {
    try {
      return window.localStorage
    } catch {
      return null
    }
  })()
  function PhoneLanguage(): null {
    usePhoneLanguage(client, storage)
    return null
  }
  /** Until something is drawn the app shows its own screen. */
  function Ready(): null {
    useEffect(() => {
      if (host) sayReady(host)
    }, [])
    return null
  }

  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <I18nProvider lang={initialPhoneLanguage(storage, navigator.language)}>
        <PhoneLanguage />
        <MobileApp screens={mobileScreens} pairCode={view ? undefined : link?.code} view={view && !!auth} />
        <Ready />
      </I18nProvider>
    </StrictMode>
  )
}

void boot()
