import { describe, expect, it } from 'vitest'
import { IPC } from './ipc'
import { LOCAL_ONLY_PUSH, PUSH_CHANNELS, REMOTE_POLICY, SLOW_RPCS } from './remote'

describe('Documents on the phone', () => {
  it('the editor and its writes are remote; which bots may use documents and the save dialog stay on the Mac', () => {
    const docKeys = Object.keys(IPC).filter((k) => /^docs?[A-Z]/.test(k))
    expect(docKeys.length).toBeGreaterThan(20)
    const remote = docKeys.filter((k) => REMOTE_POLICY[k] === 'remote').sort()
    expect(remote).toEqual(['docCreate', 'docImage', 'docLinks', 'docMkdir', 'docMove', 'docOpen', 'docPdf', 'docRename', 'docRestore', 'docSaveImage', 'docSetFavorite', 'docShare', 'docStash', 'docTrash', 'docUnwatch', 'docVersion', 'docVersions', 'docWatch', 'docWrite', 'docsAvailable', 'docsList', 'docsPlaces', 'docsPrefs'])
    for (const k of ['docExportPdf', 'docToolsEnabled', 'docSetToolsEnabled']) expect(REMOTE_POLICY[k], k).toBe('denied')
  })
  it('the document pushes reach the phone', () => {
    expect(PUSH_CHANNELS.onDocChanged).toBe('docChanged')
    expect(PUSH_CHANNELS.onDocPresence).toBe('docPresence')
    expect(LOCAL_ONLY_PUSH).not.toContain('onDocChanged')
    expect(LOCAL_ONLY_PUSH).not.toContain('onDocPresence')
  })
  it('a photo and a PDF have the time of a large call', () => {
    expect(SLOW_RPCS.has('docSaveImage')).toBe(true)
    expect(SLOW_RPCS.has('docPdf')).toBe(true)
  })
})
