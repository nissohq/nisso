// @vitest-environment node
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * Name guard. Nisso runs a third-party engine, Hermes Agent (Nous Research, MIT). Its name may stand only where the
 * code touches the engine's own names, in its licence and attribution, and in the few places below. Everything that
 * is Nisso's own is called Nisso; what the user or a comment needs to call by a word is "the engine".
 */
const ROOT = join(__dirname, '..')

/** Names that belong to the engine: wherever one of these stands, the code (or the comment) means the engine's own. */
const ENGINE_NAMES: RegExp[] = [
  /\bHermes Agent\b/g, // the product, in attribution and in what its CLI prints
  /\bhermes\/(?:bin|venv|\.venv|python|plugins|hermes-agent|hermes|pm|\$NISSO_\w+|\$HINDSIGHT_\w+|\.\.(?=\/))[\w./-]*/g, // its layout in a pack
  /(?<=(?:join|mkdirSync)\([^()]*(?:\([^()]*\))?[^()]*)['"]hermes['"](?=[,)])/g, // the same, as a path segment
  /(?:\$STAGE|\$work|stage-core|<core>|<core pack>)\/hermes\b|\btool\.hermes\b|\["hermes"\]|\['hermes'\]/g,
  /`hermes`|`hermes \[/g, // its command, quoted in prose
  /HERMES_[A-Z_]*/g, // its environment variables and Python constants
  /\bhermes_(?:cli|constants|state|time|logging|home|bootstrap|subprocess_env|tools_mcp_server|yaml|tools|scope)\b[\w./]*/g, // its Python modules
  /\b(?:\w+_)?hermes_(?:home|root)\w*\b/g, // its Python functions and parameters
  /\bhermes-(?:agent|cli|gateway|backup|api-reference|kanban-mcp|brand-new)\b/g, // its package, toolsets, processes and files
  /\b(?:ai|com\.nousresearch|com\\\.nousresearch)(?:\.|\\\.)hermes\b/g, // its launchd jobs
  /(?<!\w)\.hermes(?![\w-]*\.(?:zip|bak))\b/g, // its home folder
  /\.local\/state\/hermes\b/g, // its state folder
  /\.?\bHERMES\.md\b|(?<=['"`])\.?hermes\.md(?=['"`])/g, // its instruction file
  /\bhindsight-integrations\/hermes\b/g, // Hindsight's adapter for it, upstream
  /\bbin\/hermes\b/g, // its executable
  /\bhermes (?:-p|--?\w+|"?\$|chat|kanban|profile|gateway|mcp|memory|skills?|update|serve|dashboard|config|vault|auth|cron|import|backup|resume|pause)/g, // its commands
  /(?<=['"])hermes(?=['"], ?['"](?:chat|vault|-p)\b)/g,
  /\b(?:python|m|core|lock|out|manifest)\.hermes\b|\bhermes\.(?:version|commit|tag|entry|python)\b|(?<![\w.])["']?hermes["']?: (?=[{z"'])/g // its entry in pack.json and engine.lock.json
]

/** Everything else, file by file, with the reason. Keep it short: a new entry needs a reason that is not convenience. */
const ALLOWED: [file: RegExp, pattern: RegExp, reason: string][] = [
  [/^src\/shared\/legacy-names\.ts$/, /hermes/gi, 'the constants for names that users, VPSes, phones and packs already have'],
  [/^src\/(?:core|server|main\/homebase)\/.*\.test\.ts$/, /hermesapp/gi, 'pin the VPS names of legacy-names.ts: an installed VPS has them'],
  [/^scripts\/server\//, /hermesapp/g, 'the VPS user, a server pack is extracted into its home'],
  [/\.(?:ts|mjs)$/, /(?:\[|^ *\*? ?)'hermes'(?=, 'default')|(?<='default', )'hermes'|(?<=name: |Name\(|id: |\}, \[\]\), )'[Hh]ermes'/g, 'the profile name that the engine reserves'],
  [/^src\/renderer\/lib\/storage-migration(?:\.test)?\.ts$/, /\bhermes\.[\w.*]*/g, 'the storage keys of 0.4.0'],
  [/^src\/renderer\/mobile\/push-client\.test\.ts$/, /\bhermes:open\b/g, 'pins OLD_SW_OPEN'],
  [/^src\/main\/apps\/desktop\.test\.ts$/, /\bHermesPublishedAppSlug\b/g, 'pins LAUNCHER_SLUG_KEY'],
  [/^src\/main\/browser\/manager\.test\.ts$/, /\bhermes-bot-mira\b/g, 'pins BOT_PARTITION_PREFIX'],
  [/^src\/core\/sync\/config-wiring\.test\.ts$/, /\bhermes-app-goals\b|nhermes-app-goals/g, 'pins PREDECESSOR_APP_MCP'],
  [/^src\/main\/chat\/slash\.ts$/, /\/Hermes\(\?: Agent\)\?\/g/g, "takes the engine's name out of its command descriptions"],
  [/^scripts\/release\/export-public(?:\.test)?\.mjs$/, /\bhermesapp\b/g, 'the VPS user is nobody\'s real name'],
  [/^scripts\/screenshots\/take\.mjs$/, /(?<=of \[)'hermes'/g, 'refuses a picture that shows the name'],
  [/\.test\.tsx?$/, /\/hermes(?:\|nous research)?\/i/g, 'checks that the name is not shown'],
  [/^src\/main\/engine\/profile-cli(?:\.test)?\.ts$/, /\bhermes(?:\*|\.txt)|startsWith\('hermes'\)/g, "finds the engine's processes by name"],
  [/^engine\/(?:board\/nisso_board|engine-tests\/test_board)\.py$/, /\/ "hermes"|\btest_hermes_in_the_terminal|(?:execute|path_entries)\("hermes"/g, "the engine's command, in a bot's terminal"],
  [/^engine\/engine-tests\/test_web_extract_resolution\.py$/, /\("Hermes"(?=, "Exa")/g, 'the test that no text names the engine'],
  [/^engine\/plugins\/nisso_projects\/cards\.py$/, /\bhermes(?=\\s\+kanban)/g, "the engine's command, in a bot's terminal"],
  [/^src\/main\/vault\/(?:add|cli)(?:\.test)?\.ts$/, /hermes/g, "runs the engine's command, also from the user's login shell"],
  [/^src\/main\/sharing\/profile-files(?:\.test)?\.ts$/, /\bno_mcp hermes\b|\^hermes-|`hermes-`|'hermes'/g, "the engine's toolset names"],
  [/^src\/main\/files\/sensitive\.test\.ts$/, /\/\.Hermes\//g, "the engine's home, in another case"],
  [/^src\/main\/engine(?:-home-guard|\/home-literal-guard)\.test\.ts$/, /\.hermesx\b|\.hermesapp\b/g, "a name that only looks like the engine's home"],
  [/^src\/main\/engine\/builtin(?:\.test)?\.ts$/, /\bhermes(?=: NonNullable| version)/g, "the engine's entry and output"],
  [/^src\/main\/engine\/pack-manifest\.test\.ts$|^src\/core\/vps\/systemd-engine\.ts$/, /\bhermes(?=: _h| \}|: m\b|: ?$|\\\\)|\bhermes: m\.hermes\b|dir, hermes: /g, "the engine's entry in pack.json"],
  [/^src\/core\/vps\/units\.ts$/, /\bunder hermes\//g, 'the layout of a pack'],
  [/^engine\/plugins\/nisso_jail\/environment\.py$/, /"hermes-\*-/g, "the engine's temp files"],
  [/^src\/core\/move\/.*\.test\.ts$|^src\/server\/cli\.test\.ts$/, /\bhermes\.zip\b/g, 'pin MOVE_BACKUP_FILE'],

  // The import: there the name is the source that the user brings things over from (shown as `importer.source.hermes`)
  [/^src\/shared\/importer\.ts$|^src\/main\/(?:importer\/[\w-]+|engine\/import-sources)(?:\.test)?\.ts$|^src\/renderer\/importer\/\w+(?:\.test)?\.tsx?$/, /(?:kind(?:: | [!=]== |: z\.enum\(\[)|ImportKind = |--kind=|\? |toEqual\(\[|^ +\[)'?hermes'/g, 'the source kind'],
  [/^engine\/(?:importer\/nisso_import|tests\/test_importer_(?:engine|tasks)|engine-tests\/test_importer_(?:sessions|tasks_engine))\.py$/, /"--kind", "hermes"|\{"hermes": "engine_source"/g, 'the source kind, as the helper takes it'],
  [/^src\/locales\/(?:en|hu)\/importer\.json$/, /^ +(?:"hermes": )?"Hermes",$/g, "the source's name, the only text that says it"],
  [/^src\/renderer\/importer\/(?:words(?:\.test)?\.ts|ImportPanel\.test\.tsx)$|^src\/(?:locales\/no-engine-name|shared\/i18n-copy)\.test\.ts$/, /\{ hermes: 'importer|\bimporter\.source\.hermes\b|contains "Hermes"|, 'Hermes'\]|"source":\{"hermes":"Hermes"|\/Hermes\/|\/hermes\|nous research\/i|\/hermes\/i/g, "the source's name on the screen, and only there"],
  [/^src\/main\/importer\/hindsight(?:\.test)?\.ts$|^src\/main\/importer\/write-memories\.test\.ts$|^engine\/(?:importer\/engine_source|tests\/test_importer_engine)\.py$/, /BANK = 'hermes'|, 'hermes'\]|bank "hermes"|\bhermes: 4|(?:bankId|name): 'hermes'|(?:get\(|or |"bank_id": )"hermes"/g, "the engine's default Hindsight bank"],
  [/^src\/main\/importer\/write-agents\.ts$/, /\^hermes\(-\|\$\)/g, "the engine's own toolsets"],
  [/^engine\/(?:importer\/openclaw_source|tests\/test_importer_openclaw)\.py$|^scripts\/engine\/(?:notices(?:\.test)?\.mjs|openclaw-importer\.(?:lock\.json|test\.mjs))$/, /\bopenclaw_to_hermes\.py\b|\bNousResearch\/hermes-official-plugins\b/g, 'the vendored script and where it is from']
]

const VENDORED = /^engine\/(?:plugins\/claude-subscription-directsdk|importer\/vendor)\//
const BINARY = /\.(png|icns|ico|gz|zst|woff2?|onnx|db)$/

function leftovers(file: string, text: string): string[] {
  const out: string[] = []
  const allowed = ALLOWED.filter(([f]) => f.test(file)).map(([, p]) => p)
  text.split('\n').forEach((line, i) => {
    if (!/hermes/i.test(line)) return
    const rest = [...ENGINE_NAMES, ...allowed].reduce((l, p) => l.replace(p, ''), line)
    if (/hermes/i.test(rest)) out.push(`${file}:${i + 1}: ${line.trim().slice(0, 160)}`)
  })
  return out
}

const files = execFileSync('git', ['ls-files', '-co', '--exclude-standard', '.'], { cwd: ROOT, encoding: 'utf8' })
  .split('\n')
  .filter((f) => f && !VENDORED.test(f) && !BINARY.test(f) && f !== 'pnpm-lock.yaml' && f !== 'src/name-guard.test.ts')

const read = (f: string): string => {
  try {
    return readFileSync(join(ROOT, f), 'utf8')
  } catch {
    return '' // deleted, not committed yet
  }
}

describe('name guard', () => {
  it('sees what it is for', () => {
    const bad = ['const hermes = 1', "x('hermes')", '// Hermes runs it', 'hermes-app', 'window.hermes', "'hermes:chatSend'", "'hermes.pane.v1'", 'HermesApi', '<p>Hermes</p>', 'hermesapp']
    expect(leftovers('src/a.ts', bad.join('\n'))).toHaveLength(bad.length)
    const fine = ["join(home, '.hermes')", 'process.env.HERMES_HOME', 'from hermes_cli import x', '// Hermes Agent by Nous Research', "'hermes/bin/hermes'", '`hermes -p nim kanban`']
    expect(leftovers('src/a.ts', fine.join('\n'))).toEqual([])
  })

  it('no file or folder carries the name', () => {
    expect(files.filter((f) => /hermes/i.test(f))).toEqual([])
  })

  it("the engine's name stands only where it is the engine's", () => {
    expect(files.flatMap((f) => leftovers(f, read(f)))).toEqual([])
  })
})
