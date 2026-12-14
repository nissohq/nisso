// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest'
import type { InboxItem } from '../shared/inbox'
import { menuTemplate } from './app-menu'
import { morningNotification, notificationFor, reminderNotification } from './notify-policy'
import { installPrefs, onLanguageChanged } from './i18n'
import { Prefs, setCurrentPrefs } from './prefs'
import { trayLabels } from './tray-labels'

const prefsIn = (lang: 'hu' | 'en'): Prefs => ({ languageResolved: () => lang, get: () => ({ ownerName: 'G', documentRoots: [], language: lang }) }) as unknown as Prefs
afterEach(() => setCurrentPrefs(prefsIn('hu')))

const item: InboxItem = { key: 'k', kind: 'approval', title: 'Article', who: 'nim', at: 1 }

describe('notification text follows currentLanguage()', () => {
  it('hu', () => {
    setCurrentPrefs(prefsIn('hu'))
    expect(notificationFor(item)).toEqual({ title: 'Jóváhagyásra vár', body: 'nim · Article' })
    expect(reminderNotification(item).title).toBe('Még mindig a válaszodra vár')
    expect(morningNotification([item], 2, 1)).toMatchObject({ title: 'Mai összefoglaló', body: '1 vár rád, 1 rutin hibás' })
  })
  it('en', () => {
    setCurrentPrefs(prefsIn('en'))
    expect(notificationFor(item)).toEqual({ title: 'Waiting for approval', body: 'nim · Article' })
    expect(reminderNotification(item).title).toBe('Still waiting for your answer')
    expect(morningNotification([item], 2, 1)).toMatchObject({ title: "Today's summary", body: '1 waiting for you, 1 routines failing' })
  })
  it('the body of an app-made item uses its titleKey', () => {
    setCurrentPrefs(prefsIn('en'))
    const g = { ...item, title: 'A motor nem indul el', titleKey: 'inbox.title.engineDown' }
    expect(notificationFor(g)?.body).toBe("nim · The engine won't start")
  })
  it('menu and tray labels follow it too', () => {
    setCurrentPrefs(prefsIn('en'))
    const labels = menuTemplate({ isPackaged: true, onClose: () => {} }).map((m) => m.label).filter(Boolean)
    expect(labels).toEqual(['File', 'View', 'Window'])
    expect(trayLabels(3)).toEqual({ open: 'Open', needsYou: 'Needs you (3)', signOut: 'Sign out', quit: 'Quit' })
    setCurrentPrefs(prefsIn('hu'))
    expect(trayLabels(3).needsYou).toBe('Rám vár (3)')
  })
})

describe('startup order', () => {
  it('a menu built before the prefs exist is rebuilt in the chosen language once they load', () => {
    const built: string[] = []
    const build = (): void => void built.push(String(menuTemplate({ isPackaged: true, onClose: () => {} }).map((m) => m.label).filter(Boolean)[0]))
    setCurrentPrefs(prefsIn('hu'))
    build()
    const off = onLanguageChanged(build)
    installPrefs(prefsIn('en'))
    off()
    expect(built).toEqual(['Fájl', 'File'])
  })
})
