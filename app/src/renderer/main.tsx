import './lib/storage-boot'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import '@fontsource-variable/geist'
import '@fontsource-variable/geist-mono'
import './theme.css'
import { rootFor } from './edge/rootFor'
import { I18nProvider } from './i18n/I18nProvider'
import { resolveLanguage, type Lang } from '../shared/i18n'
import { applyChatFontSize, loadChatFontSize } from './lib/chatFont'
import { followOtherWindows } from './lib/windows'

applyChatFontSize(loadChatFontSize())
followOtherWindows()

const Root = rootFor(window.location.search)
const view = new URLSearchParams(window.location.search).get('view')
if (view) document.documentElement.dataset.view = view

async function boot(): Promise<void> {
  const prefs = await window.nisso.getAppPrefs().catch(() => null)
  const lang: Lang = prefs?.languageResolved ?? resolveLanguage('auto', navigator.language)
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <I18nProvider lang={lang}>
        <Root />
      </I18nProvider>
    </StrictMode>
  )
}

void boot()
