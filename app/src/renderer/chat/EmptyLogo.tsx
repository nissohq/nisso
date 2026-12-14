import { NissoWordmark } from '../ui/NissoWordmark'

/** The faint Nisso wordmark behind a conversation that has not started (paths: brand/public/svg/nisso-logo.svg). */
export function EmptyLogo() {
  return (
    <div className="chat-empty-logo" aria-hidden="true">
      <NissoWordmark />
    </div>
  )
}
