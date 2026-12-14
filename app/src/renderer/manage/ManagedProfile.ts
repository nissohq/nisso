import { createContext, useContext } from 'react'

/** The bot profile the whole engine page manages. Task 5 adds the switcher; every tab reloads on change. */
export interface ManagedProfile {
  profile: string
  setProfile: (p: string) => void
}

export const ManagedProfileContext = createContext<ManagedProfile>({ profile: 'default', setProfile: () => {} })

export const useManagedProfile = () => useContext(ManagedProfileContext)
