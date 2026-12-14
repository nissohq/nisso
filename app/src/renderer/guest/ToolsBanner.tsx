import type { ShareMemory } from '../../shared/sharing'
import { useT } from '../i18n/I18nProvider'

/**
 * A conversation in which the guest's own MCP servers were on offer no longer writes to the shared memory (A14): said
 * from the first turn they were on offer, whether or not one was called. Only where the memory is shared.
 */
export function ToolsBanner({ on, memory }: { on: boolean; memory: ShareMemory | undefined }) {
  const { t } = useT()
  if (!on || memory !== 'shared') return null
  return (
    <p className="gs-tools-banner" role="note">
      {t('guest.tool.banner')}
    </p>
  )
}
