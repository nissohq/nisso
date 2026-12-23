import { isOnMac } from '../../mobile/platform'
import { BotPlaceSettings } from '../../chat/panel/BotPlaceSettings'
/**
 * Named mount points on the bot page for other rounds. Round 25 lane C mounts the per-bot
 * browser/screen settings card (`BotPlaceSettings`: "Use the browser" + "Where it works") in
 * `BotToolsPlaceSlot`, which sits at the end of the Tools section. Keep the name and the `profile` prop.
 */
export function BotToolsPlaceSlot({ profile }: { profile: string }) {
  return isOnMac() ? <BotPlaceSettings profile={profile} /> : null
}
