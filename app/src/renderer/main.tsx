import './lib/storage-boot'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import '@fontsource-variable/geist'
import '@fontsource-variable/geist-mono'
import './theme.css'
import { App } from './App'
import { I18nProvider } from './i18n/I18nProvider'
import { resolveLanguage, type Lang } from '../shared/i18n'
import { applyChatFontSize, loadChatFontSize } from './lib/chatFont'

applyChatFontSize(loadChatFontSize())

async function boot(): Promise<void> {
  const prefs = await window.nisso.getAppPrefs().catch(() => null)
  const lang: Lang = prefs?.languageResolved ?? resolveLanguage('auto', navigator.language)
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <I18nProvider lang={lang}>
        <App />
      </I18nProvider>
    </StrictMode>
  )
}

void boot()
