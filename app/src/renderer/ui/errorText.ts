import { errorMessage } from '../../shared/i18n/errors'

/** A user-facing error message: a localized (coded) error is translated into the UI language, anything else loses
 * Electron's "Error invoking remote method '…': Error: " prefix. */
export function errorText(e: unknown): string {
  return errorMessage(e)
}
