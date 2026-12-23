import '../lib/storage-boot'

// The VPS's own page in the Mac app: the interface of the Mac's window (App), with the VPS behind it. The flag is set
// before anything that reads it is imported.
;(window as unknown as { __NISSO_VPS__: boolean }).__NISSO_VPS__ = true

async function boot(): Promise<void> {
  const [{ StrictMode, useEffect }, { createRoot }, { App }, { I18nProvider }, { startDesk }] = await Promise.all([
    import('react'),
    import('react-dom/client'),
    import('../App'),
    import('../i18n/I18nProvider'),
    import('./start'),
    import('@fontsource-variable/geist'),
    import('@fontsource-variable/geist-mono'),
    import('../theme.css')
  ])
  const { applyChatFontSize, loadChatFontSize } = await import('../lib/chatFont')
  const { followOtherWindows } = await import('../lib/windows')
  applyChatFontSize(loadChatFontSize())
  followOtherWindows()

  const info = await startDesk()
  if (!info) return
  function Ready(): null {
    useEffect(() => window.nissoHost?.ready(), [])
    return null
  }
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <I18nProvider lang={info.language}>
        <App />
        <Ready />
      </I18nProvider>
    </StrictMode>
  )
}

void boot()
