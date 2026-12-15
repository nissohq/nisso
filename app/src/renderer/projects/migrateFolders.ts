import { useCallback, useEffect, useState } from 'react'
import { readFolderState, type FolderState } from '../../shared/projects'
import { isMobile } from '../mobile/platform'
import { refreshProjects, useProjects } from './useProjects'

/** Where the folders of conversations were kept before there were projects. It is only read: nothing is taken out of it. */
export const FOLDERS_KEY = 'nisso.sessionFolders'
const RETRY_MS = 30_000

export function readFolders(): FolderState {
  try {
    return readFolderState(JSON.parse(localStorage.getItem(FOLDERS_KEY) ?? 'null'))
  } catch {
    return readFolderState(null)
  }
}

/**
 * Turns the folders that this window has kept into projects, once on this computer. `waiting` or `failed` while they
 * are not projects yet, so that nobody takes them for lost; `retry` asks again at once.
 */
export function useFolderImport(): { state: 'none' | 'waiting' | 'failed'; retry: () => void } {
  const { enabled, foldersImported } = useProjects()
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const retry = useCallback(() => setAttempt((n) => n + 1), [])
  const [folders] = useState(readFolders)
  const isDue = enabled && !foldersImported && !isMobile() && folders.folders.length > 0
  useEffect(() => {
    if (!isDue) return
    let live = true
    let timer: ReturnType<typeof setTimeout> | undefined
    setFailed(false)
    void Promise.resolve()
      .then(() => window.nisso.projectsImportFolders(folders))
      .then(refreshProjects)
      .catch(() => {
        if (!live) return
        setFailed(true)
        timer = setTimeout(retry, RETRY_MS)
      })
    return () => {
      live = false
      clearTimeout(timer)
    }
  }, [isDue, folders, attempt, retry])
  return { state: !isDue ? 'none' : failed ? 'failed' : 'waiting', retry }
}
