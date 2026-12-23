import type { InboxItem } from '../../shared/inbox'
import { isShared } from '../../shared/machines-inbox'
import { useT } from '../i18n/I18nProvider'
import { isVpsView } from '../mobile/platform'
import { useOthers } from './others'

/** Which machine an item waits on; nothing while there is one machine only, or when it is on both. */
export function MachineTag({ item }: { item: InboxItem }) {
  const { t } = useT()
  const others = useOthers()
  if (!others.length || isShared(item)) return null
  const kind = item.machine?.kind ?? (isVpsView() ? 'vps' : 'mac')
  return <span className="mc-tag">{t(kind === 'vps' ? 'machines.vps.name' : 'machines.mac.short')}</span>
}
