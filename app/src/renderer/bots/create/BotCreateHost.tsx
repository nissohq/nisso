import { useEffect, useState } from 'react'
import { LIFECYCLE_EVENT } from '../../hooks/useBotNames'
import { BotCreateDialog } from './BotCreateDialog'
import { OPEN_BOT_CREATE_EVENT } from './events'


/** App-level owner of the wizard, so a create that went to the background keeps reporting on any page. */
export function BotCreateHost() {
  const [open, setOpen] = useState(false)
  useEffect(() => {
    const on = () => setOpen(true)
    window.addEventListener(OPEN_BOT_CREATE_EVENT, on)
    return () => window.removeEventListener(OPEN_BOT_CREATE_EVENT, on)
  }, [])
  return <BotCreateDialog open={open} onClose={() => setOpen(false)} onCreated={() => {
        setOpen(false)
        window.dispatchEvent(new CustomEvent(LIFECYCLE_EVENT))
      }} />
}
