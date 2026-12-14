import { BotsListPage } from '../bots/list/BotsListPage'
import { BotHome } from '../bots/home/BotHome'
import { BotPage } from '../bots/page/BotPage'
import { useNav } from '../shell/Nav'
import { isRemote } from '../../shared/sharing-guest'
import { RemoteBotPage } from '../guest/RemoteBotPage'

/** Bots: the list, or the page of the bot that `nav.bot` names (with the section from `nav.botSection`). */
export function Bots() {
  const nav = useNav()
  if (nav.bot && isRemote(nav.bot)) return <RemoteBotPage key={nav.bot} profile={nav.bot} />
  if (nav.bot && nav.botHome) return <BotHome key={nav.bot} name={nav.bot} />
  return nav.bot ? <BotPage key={nav.bot} name={nav.bot} /> : <BotsListPage />
}
