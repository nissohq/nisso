import '@testing-library/jest-dom/vitest'
import { createI18n } from '../shared/i18n'
import { setCurrentPrefs, type Prefs } from '../main/prefs'

// Tests run in English; the instance is registered globally via initReactI18next.
createI18n('en')
// Main-process copy (`tMain`) follows the prefs' language: English here, whatever the machine's locale.
setCurrentPrefs({ languageResolved: () => 'en', get: () => ({ ownerName: 'Anna', documentRoots: [] }) } as unknown as Prefs)

// jsdom lacks the layout APIs assistant-ui's thread viewport uses.
if (typeof window !== 'undefined') {
  if (!('ResizeObserver' in window)) {
    ;(window as any).ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  }
  if (!Element.prototype.scrollTo) Element.prototype.scrollTo = function () {}
  // cmdk (assistant-ui model-selector) scrolls the highlighted item into view.
  if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = function () {}
}

// Pane tabs persist in localStorage: start every test with no restored tabs.
if (typeof window !== 'undefined') {
  afterEach(() => {
    try {
      window.localStorage.clear()
    } catch {
      /* no storage */
    }
  })
}
