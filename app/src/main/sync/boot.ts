import { net, powerMonitor, shell } from 'electron'
import { electronHost } from '../host-electron'
import { currentDocumentRoots, kanbanSwitch, ownerSetting, questionsSwitch } from '../prefs'
import type { Services } from '../services'
import { currentMacSync, macSync, setMacSync, type MacSync } from './wiring'

/**
 * (Re)creates the Mac's sync for the current home.json and pairing: at start (its gate runs before the engine), and
 * right after a VPS was added (the engine already runs; the seed made the Mac the owner of every messaging bot).
 */
export function bootMacSync(s: Pick<Services, 'http' | 'engine' | 'inbox' | 'importer' | 'prefs' | 'appPrefs' | 'projectStore' | 'apps'>, userData: string): MacSync | null {
  currentMacSync()?.stop()
  let m: MacSync | null = null
  try {
    if (s.engine?.mode === 'builtin') m = macSync({ userData, box: electronHost().secretBox, http: s.http, engine: s.engine, inbox: s.inbox, projects: s.projectStore, importer: s.importer ?? null, prefs: s.prefs, questions: questionsSwitch(s.prefs, s.appPrefs), kanban: kanbanSwitch(s.prefs, s.appPrefs), owner: ownerSetting(s.prefs, s.appPrefs), files: { root: () => currentDocumentRoots()[0]?.path ?? null, trash: (p) => shell.trashItem(p), apps: s.apps }, isOnline: () => net.isOnline(), power: powerMonitor })
  } catch (e) {
    console.error('Sync setup failed:', e instanceof Error ? e.message : e)
  }
  setMacSync(m)
  return m
}
