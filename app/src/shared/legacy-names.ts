// Names this app was first built under. They are stored on users' disks, in installed VPSes, in paired phones or in
// published packs, so changing one would lose data or break an install that already works. They live only here: code
// everywhere else uses these constants, and `name-guard.test.ts` fails on a new literal. None of them is shown to the
// user. Shared (main, server and renderer): no Node imports.

/** The VPS user, its home, the app id of the systemd units, and the prefix of every file the install puts on the box. */
export const VPS_USER = 'hermesapp'
/** The brain CLI on the VPS (`/usr/local/bin/<this>`). Every Mac, old or new, calls it by this name over SSH. */
export const BRAIN_CLI_NAME = `${VPS_USER}-brain`
/** The brain's environment variables in `/etc/default/<BRAIN_CLI_NAME>`, written at install time, never rewritten. */
export const SERVER_ENV_PREFIX = 'HERMESAPP_'
const env = <S extends string>(s: S): `HERMESAPP_${S}` => `${SERVER_ENV_PREFIX}${s}`
export const SERVER_ENV = {
  DATA: env('DATA'),
  ENGINE: env('ENGINE'),
  APP_ID: env('APP_ID'),
  BRIDGE_PORT: env('BRIDGE_PORT'),
  MCP_PORT: env('MCP_PORT'),
  OWNER_LOGIN: env('OWNER_LOGIN'),
  STATIC_DIR: env('STATIC_DIR'),
  PUBLIC_ORIGINS: env('PUBLIC_ORIGINS'),
  PUBLIC_PORT: env('PUBLIC_PORT'),
  EDGE_DATA: env('EDGE_DATA'),
  HANDS_KEY: env('HANDS_KEY'),
  LEGACY_TOKENS: env('LEGACY_TOKENS'),
  PG_DB: env('PG_DB'),
  PG_PORT: env('PG_PORT')
} as const
/** Set in the VPS's engine units so bots can tell where they run; a bot's own notes may already name it. */
export const HOME_KIND_ENV = 'HERMES_APP_HOME_KIND'
/** The comment of the VPS's line in this Mac's `authorized_keys`: the only way to find and remove that line again. */
export const HANDS_KEY_MARKER = `${VPS_USER}-hands@`
/** The copy of `authorized_keys` kept before every edit. */
export const HANDS_BACKUP_SUFFIX = `.${VPS_USER}.bak`
/** The note in an engine home that moved away (what "delete the old copy" looks for). */
export const RESTING_MARKER = `.${VPS_USER}-resting.json`

/** The engine's backup in a move bundle. A Mac and a VPS of different versions exchange it. */
export const MOVE_BACKUP_FILE = 'hermes.zip'

/** A bot's browser profile on disk (`Partitions/<this><profile>`): its cookies and logins. */
export const BOT_PARTITION_PREFIX = 'hermes-bot-'

/** The slug key in an installed desktop launcher's Info.plist. */
export const LAUNCHER_SLUG_KEY = 'HermesPublishedAppSlug'

/** Prefix of every localStorage/sessionStorage key up to 0.4.0 (`renderer/lib/storage-migration.ts` takes them over). */
export const OLD_STORAGE_PREFIX = 'hermes.'
export const OLD_PHONE_TOKEN_KEY = `${OLD_STORAGE_PREFIX}mobile.token`
/** Renamed on the way, not only its prefix. */
export const OLD_SETTINGS_TAB_KEY = `${OLD_STORAGE_PREFIX}hermesTab`

/** The notification click of a service worker installed by 0.4.0 or older; it may outlive an app update. */
export const OLD_SW_OPEN = 'hermes:open'

/** The predecessor app as another app on this Mac: the MCP server it writes into an engine config never travels. */
export const PREDECESSOR_APP_MCP = 'hermes-app-goals'

/** Error codes up to 0.4.0 carried the engine's name (`admin.hermesHttp`); a VPS not updated yet still sends them. */
export const currentErrorCode = (code: string): string => code.replace(/hermes/g, 'engine')

/** Who a task without an assignee belonged to in inbox items stored by 0.4.0 (never a bot: the name is reserved); now `default`. */
export const OLD_UNASSIGNED_WHO = 'hermes'

/** The tag that opened the media note in messages sent by older builds; it stays in stored transcripts. */
export const OLD_MEDIA_NOTE_TAG = '[Hermes app:'

/** The documents folder's label in prefs.json before it became `DOCS_PLACE_LABEL`; read and replaced by main/prefs.ts. */
export const OLD_DOCS_PLACE_LABEL = 'Hermes dokumentumok'

/** The raw text of a failed engine HTTP call; a VPS server pack from before the rename still says `Hermes`. */
export const ENGINE_HTTP_ERROR = /^(?:[A-Za-z]*Error: )?(?:Engine|Hermes) HTTP (\d+)$/
