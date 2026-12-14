import { createContext, useContext } from 'react'

/**
 * Bumps on every link reconnect (a new socket whose hello the Mac accepted). Screens that
 * follow something on the Mac fetch it again when this changes.
 */
const ResumeKeyContext = createContext(0)
export const ResumeKeyProvider = ResumeKeyContext.Provider
export const useResumeKey = (): number => useContext(ResumeKeyContext)
