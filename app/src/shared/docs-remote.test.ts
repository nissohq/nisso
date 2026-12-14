import { describe, expect, it } from 'vitest'
import { IPC } from './ipc'
import { LOCAL_ONLY_PUSH, REMOTE_POLICY } from './remote'

describe('Documents on the phone', () => {
  it('only the browsing reads are remote; every write and the editor stay denied', () => {
    const docKeys = Object.keys(IPC).filter((k) => /^docs?[A-Z]/.test(k))
    expect(docKeys.length).toBeGreaterThan(20)
    const remote = docKeys.filter((k) => REMOTE_POLICY[k] === 'remote').sort()
    expect(remote).toEqual(['docsList', 'docsPlaces', 'docsPrefs'])
    for (const k of ['docWrite', 'docCreate', 'docMkdir', 'docRename', 'docMove', 'docTrash', 'docSaveImage', 'docRestore', 'docStash', 'docToolsEnabled', 'docSetToolsEnabled', 'docSetFavorite', 'docShare', 'docExportPdf'])
      expect(REMOTE_POLICY[k], k).toBe('denied')
  })
  it('the document pushes are window-only', () => {
    expect(LOCAL_ONLY_PUSH).toEqual(expect.arrayContaining(['onDocChanged', 'onDocPresence']))
  })
})
